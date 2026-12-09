/** @jest-environment node */
import { NextRequest } from "next/server";

jest.mock("@/utils/db", () => ({ db: { query: { monitors: { findFirst: jest.fn() } } } }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(),
  isAuthError: (error: unknown) => error instanceof Error && error.message === "Authentication required",
  authErrorStatus: () => 401,
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn() }));
jest.mock("@/lib/logger/index", () => ({ createLogger: () => ({ error: jest.fn() }) }));
jest.mock("@/lib/maintenance/monitor-spans", () => ({ listMonitorMaintenanceSpans: jest.fn() }));
jest.mock("@/lib/monitor-result-retention", () => ({ getAggregateRetentionDays: jest.fn() }));
jest.mock("@/lib/monitor-aggregation-service", () => ({
  validTimeZone: (zone: string | null) => (zone === "Asia/Kolkata" ? zone : "UTC"),
  RAW_GAP_LOOKBACK_MS: 48 * 3_600_000,
  HISTORY_RANGES: { "24h": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000 },
  monitorAggregationService: {
    getHistory: jest.fn(),
    getWindowMetrics: jest.fn(),
    getRawP95: jest.fn(),
    monitorHasLocation: jest.fn(),
  },
}));

import { GET } from "./route";

const { listMonitorMaintenanceSpans } = jest.requireMock("@/lib/maintenance/monitor-spans") as { listMonitorMaintenanceSpans: jest.Mock };

const { getAggregateRetentionDays } = jest.requireMock("@/lib/monitor-result-retention") as { getAggregateRetentionDays: jest.Mock };

const { db } = jest.requireMock("@/utils/db") as { db: { query: { monitors: { findFirst: jest.Mock } } } };
const { requireAuthContext } = jest.requireMock("@/lib/auth-context") as { requireAuthContext: jest.Mock };
const { checkPermissionWithContext } = jest.requireMock("@/lib/rbac/middleware") as { checkPermissionWithContext: jest.Mock };
const { monitorAggregationService: service } = jest.requireMock("@/lib/monitor-aggregation-service") as {
  monitorAggregationService: Record<"getHistory" | "getWindowMetrics" | "getRawP95" | "monitorHasLocation", jest.Mock>;
};

const ID = "0196a1b2-3c4d-7e8f-9a0b-1c2d3e4f5a6b";
const call = (query = "", id = ID) =>
  GET(new NextRequest(`http://localhost/api/monitors/${id}/history${query}`), { params: Promise.resolve({ id }) });
const monitor = {
  id: ID,
  organizationId: "org-1",
  projectId: "proj-1",
  frequencyMinutes: 5,
  config: { aiEndpoint: { model: "m" }, locationConfig: { locations: ["eu-central"] } },
  rawPurgedBefore: null as Date | null,
};
const window = { totalChecks: 10, successfulChecks: 9, uptimePercentage: 90, avgResponseMs: 120, p95ResponseMs: 300 };

beforeEach(() => {
  jest.clearAllMocks();
  requireAuthContext.mockResolvedValue({ organizationId: "org-1", project: { id: "proj-1" } });
  checkPermissionWithContext.mockReturnValue(true);
  db.query.monitors.findFirst.mockResolvedValue(monitor);
  service.getHistory.mockImplementation(async (_id, _range, now: Date) => ({ bucketMs: 900_000, from: now.getTime() - 86_400_000, buckets: [] }));
  service.getWindowMetrics.mockResolvedValue(window);
  service.getRawP95.mockResolvedValue(250);
  service.monitorHasLocation.mockResolvedValue(true);
  getAggregateRetentionDays.mockResolvedValue(90);
  listMonitorMaintenanceSpans.mockResolvedValue([]);
});

describe("GET /api/monitors/[id]/history", () => {
  it("defaults to 24h: hourly totals with the exact raw p95, and the first-token series for an AI endpoint", async () => {
    const response = await call();
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data.range).toBe("24h");
    expect(data.summary).toEqual({ totalChecks: 10, upChecks: 9, uptimePercentage: 90, avgResponseTimeMs: 120, p95ResponseTimeMs: 250 });
    expect(service.getWindowMetrics.mock.calls[0][1]).toBe("hourly");
    expect(service.getHistory).toHaveBeenCalledWith(ID, "24h", expect.any(Date), { intervalMinutes: 5, location: null, firstToken: true, timeZone: "UTC" });
    expect(getAggregateRetentionDays).not.toHaveBeenCalled();
    // Same instant for the chart and the cards.
    expect(service.getWindowMetrics.mock.calls[0][3]).toBe(service.getHistory.mock.calls[0][2]);
  });

  it("counts 7d and 30d from hourly aggregates like the bars, with p95 from the daily histograms", async () => {
    service.getWindowMetrics.mockImplementation(async (_id, period: string) =>
      period === "hourly" ? { ...window, p95ResponseMs: 999 } : { ...window, totalChecks: 1, p95ResponseMs: 300 },
    );
    for (const range of ["7d", "30d"]) {
      service.getWindowMetrics.mockClear();
      const { data } = await (await call(`?range=${range}`)).json();
      expect(data.range).toBe(range);
      expect(service.getWindowMetrics.mock.calls.map((c) => c[1])).toEqual(["hourly", "daily"]);
      expect(data.summary.totalChecks).toBe(10);
      expect(data.summary.p95ResponseTimeMs).toBe(300);
      expect(data.retainedFrom).toBeNull();
    }
    expect(service.getRawP95).not.toHaveBeenCalled();
  });

  it("returns the maintenance spans of this monitor's own organization and project, over the range", async () => {
    listMonitorMaintenanceSpans.mockResolvedValue([{ start: 1, end: 2 }]);
    const { data } = await (await call("?range=7d")).json();
    expect(data.maintenance).toEqual([{ start: 1, end: 2 }]);
    const [scope, from, to] = listMonitorMaintenanceSpans.mock.calls[0];
    expect(scope).toEqual({ organizationId: "org-1", projectId: "proj-1", monitorId: ID });
    expect(to - from).toBe(7 * 86_400_000);
  });

  it("still returns the history, without spans, when the maintenance read fails", async () => {
    listMonitorMaintenanceSpans.mockRejectedValueOnce(new Error("db down"));
    const response = await call();
    expect(response.status).toBe(200);
    expect((await response.json()).data.maintenance).toEqual([]);
  });

  it("reports purged raw history inside the 24h range", async () => {
    const purged = new Date(Date.now() - 3_600_000);
    db.query.monitors.findFirst.mockResolvedValue({ ...monitor, rawPurgedBefore: purged });
    const { data } = await (await call()).json();
    expect(data.retainedFrom).toBe(purged.getTime());
  });

  it("starts the 24h cards where the raw rows start when retention purged part of the day", async () => {
    const purged = new Date(Date.now() - 3_600_000);
    db.query.monitors.findFirst.mockResolvedValue({ ...monitor, rawPurgedBefore: purged });
    await call();
    expect(service.getWindowMetrics.mock.calls[0][2]).toEqual(purged);
    expect(service.getRawP95.mock.calls[0][1]).toEqual(purged);
  });

  it("passes a known location and rejects an unknown one", async () => {
    await call("?range=7d&location=eu-central");
    expect(service.getHistory.mock.calls[0][3].location).toBe("eu-central");
    service.monitorHasLocation.mockResolvedValue(false);
    expect((await call("?location=mars")).status).toBe(400);
  });

  it("rejects an unknown range before reading anything", async () => {
    const response = await call("?range=90d");
    expect(response.status).toBe(400);
    expect(requireAuthContext).not.toHaveBeenCalled();
  });

  it("returns 401 without a session and 403 without view permission", async () => {
    requireAuthContext.mockRejectedValueOnce(new Error("Authentication required"));
    expect((await call()).status).toBe(401);
    checkPermissionWithContext.mockReturnValueOnce(false);
    expect((await call()).status).toBe(403);
    expect(service.getHistory).not.toHaveBeenCalled();
    expect(listMonitorMaintenanceSpans).not.toHaveBeenCalled();
  });

  it("returns 404 for a malformed id, a missing monitor and another project's monitor", async () => {
    expect((await call("", "not-a-uuid")).status).toBe(404);
    expect(db.query.monitors.findFirst).not.toHaveBeenCalled();
    db.query.monitors.findFirst.mockResolvedValueOnce(undefined);
    expect((await call()).status).toBe(404);
    db.query.monitors.findFirst.mockResolvedValueOnce({ ...monitor, projectId: "proj-2" });
    expect((await call()).status).toBe(404);
    db.query.monitors.findFirst.mockResolvedValueOnce({ ...monitor, organizationId: "org-2" });
    expect((await call()).status).toBe(404);
    expect(service.getHistory).not.toHaveBeenCalled();
    // A denied caller never reaches the maintenance read.
    expect(listMonitorMaintenanceSpans).not.toHaveBeenCalled();
  });

  it("hides internal errors behind a stable message", async () => {
    service.getHistory.mockRejectedValueOnce(new Error("connection reset"));
    const response = await call();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Failed to fetch monitor history" });
  });
});

describe("GET /api/monitors/[id]/history time zone and retention", () => {
  it("passes a known zone through and falls back to UTC", async () => {
    await call("?tz=Asia/Kolkata");
    expect(service.getHistory.mock.calls[0][3].timeZone).toBe("Asia/Kolkata");
    await call("?tz=Mars/Olympus");
    expect(service.getHistory.mock.calls[1][3].timeZone).toBe("UTC");
  });

  it("marks a 30d range cut by a short aggregate window (a self-hosted unlimited row of 14 days)", async () => {
    getAggregateRetentionDays.mockResolvedValue(14);
    service.getHistory.mockImplementation(async (_id, _range, now: Date) => ({ bucketMs: 6 * 3_600_000, from: now.getTime() - 30 * 86_400_000, buckets: [] }));
    const { data } = await (await call("?range=30d")).json();
    expect(getAggregateRetentionDays).toHaveBeenCalledWith("org-1");
    expect(data.to - data.retainedFrom).toBe(14 * 86_400_000);
  });

  it("caps the cards' raw reads like the bars on 7d and 30d, not on 24h", async () => {
    await call("?range=7d");
    await call("");
    const hourly = service.getWindowMetrics.mock.calls.filter((c: unknown[]) => c[1] === "hourly");
    expect((hourly[0][3] as Date).getTime() - (hourly[0][5] as number)).toBe(48 * 3_600_000);
    expect(hourly[1][5]).toBeUndefined();
  });

  it("leaves the range whole when the window covers it or is unknown", async () => {
    getAggregateRetentionDays.mockResolvedValue(30);
    expect((await (await call("?range=7d")).json()).data.retainedFrom).toBeNull();
    getAggregateRetentionDays.mockResolvedValue(undefined);
    expect((await (await call("?range=30d")).json()).data.retainedFrom).toBeNull();
  });
});
