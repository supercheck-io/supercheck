/** @jest-environment node */
import { NextRequest } from "next/server";

jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(),
  isAuthError: jest.fn(() => false),
}));
jest.mock("@/lib/rbac/middleware", () => ({
  checkPermissionWithContext: jest.fn(() => true),
}));
jest.mock("@/sre/lib/background-alert-triage-queue", () => ({
  enqueueSreAlertTriageJob: jest.fn(),
}));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkSreAlertHistoryWriteRateLimit: jest.fn(async () => ({ allowed: true, remaining: 1 })) }));
jest.mock("@/utils/db", () => ({ db: { select: jest.fn(), insert: jest.fn(), execute: jest.fn() } }));

import { GET, POST } from "./route";

const { requireAuthContext } = jest.requireMock("@/lib/auth-context") as { requireAuthContext: jest.Mock };
const { db } = jest.requireMock("@/utils/db") as { db: { select: jest.Mock; insert: jest.Mock; execute: jest.Mock } };
const { enqueueSreAlertTriageJob } = jest.requireMock("@/sre/lib/background-alert-triage-queue") as {
  enqueueSreAlertTriageJob: jest.Mock;
};

const MONITOR_ID = "018f0000-0000-7000-8000-0000000000aa";
const CHANNEL_ID = "018f0000-0000-7000-8000-0000000000cc";

function mockSourceLookup(rows: Array<{ id: string }>) {
  const chain = { from: () => chain, where: () => chain, limit: () => Promise.resolve(rows) };
  db.select.mockReturnValue(chain);
}

function mockInsert() {
  const values = jest.fn(() => ({ returning: () => Promise.resolve([{ id: "h1" }]) }));
  db.insert.mockReturnValue({ values });
  return values;
}

const post = (body: Record<string, unknown>) =>
  POST(new NextRequest("http://localhost/api/alerts/history", {
    method: "POST",
    body: JSON.stringify({
      type: "monitor_recovery",
      message: "up",
      target: "https://example.com",
      targetType: "monitor",
      provider: CHANNEL_ID,
      status: "sent",
      ...body,
    }),
  }));

describe("POST /api/alerts/history", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    requireAuthContext.mockResolvedValue({
      userId: "u1",
      organizationId: "org-a",
      project: { id: "project-a", name: "A", organizationId: "org-a", userRole: "project_editor" },
      isCliAuth: false,
    });
  });

  describe("request hardening", () => {
    const H = jest.requireActual("@/lib/security/request-hardening.spec-helpers") as typeof import("@/lib/security/request-hardening.spec-helpers");
    const valid = { type: "monitor_recovery", message: "up", target: "https://example.com", targetType: "monitor", provider: CHANNEL_ID, status: "sent", monitorId: MONITOR_ID };
    it("refuses a cross-origin cookie request before writing", async () => {
      const values = mockInsert();
      const res = await POST(H.jsonRequest("/api/alerts/history", "POST", valid, { origin: H.CROSS_ORIGIN }));
      expect(res.status).toBe(403);
      expect(values).not.toHaveBeenCalled();
    });
    it("accepts a same-origin cookie request and a cross-origin CLI token", async () => {
      mockSourceLookup([{ id: MONITOR_ID }]);
      mockInsert();
      expect((await POST(H.jsonRequest("/api/alerts/history", "POST", valid, { origin: H.SAME_ORIGIN }))).status).toBe(200);
      requireAuthContext.mockResolvedValue({ userId: "u1", organizationId: "org-a", project: { id: "project-a", name: "A", organizationId: "org-a", userRole: "project_editor" }, isCliAuth: true });
      mockSourceLookup([{ id: MONITOR_ID }]);
      expect((await POST(H.jsonRequest("/api/alerts/history", "POST", valid, { origin: H.CROSS_ORIGIN }))).status).toBe(200);
    });
    it("refuses an oversize body with 413, declared or streamed, and a non-object body with 400", async () => {
      const values = mockInsert();
      expect((await POST(H.declaredOversizeRequest("/api/alerts/history", "POST", 70_000))).status).toBe(413);
      expect((await POST(H.streamedOversizeRequest("/api/alerts/history", "POST", 70_000))).status).toBe(413);
      expect((await POST(H.jsonRequest("/api/alerts/history", "POST", [1]))).status).toBe(400);
      expect(values).not.toHaveBeenCalled();
    });
  });

  it("rejects a monitor outside the caller's project without writing or opening an incident", async () => {
    mockSourceLookup([]);
    const values = mockInsert();

    const response = await post({ monitorId: MONITOR_ID });

    expect(response.status).toBe(404);
    expect(values).not.toHaveBeenCalled();
    expect(enqueueSreAlertTriageJob).not.toHaveBeenCalled();
  });

  it("rejects a channel that is not one of the caller's project channels, or not an id", async () => {
    const chain = (rows: unknown[]) => { const c = { from: () => c, where: () => c, limit: () => Promise.resolve(rows) }; return c; };
    db.select.mockReturnValueOnce(chain([{ id: MONITOR_ID }])).mockReturnValueOnce(chain([]));
    const values = mockInsert();
    expect((await post({ monitorId: MONITOR_ID })).status).toBe(404);
    mockSourceLookup([{ id: MONITOR_ID }]);
    expect((await post({ monitorId: MONITOR_ID, provider: "slack" })).status).toBe(404);
    expect(values).not.toHaveBeenCalled();
    expect(enqueueSreAlertTriageJob).not.toHaveBeenCalled();
  });

  it("requires incident update rights as well as monitor manage", async () => {
    const { checkPermissionWithContext } = jest.requireMock("@/lib/rbac/middleware") as { checkPermissionWithContext: jest.Mock };
    checkPermissionWithContext.mockImplementation((resource: string) => resource === "monitor");
    expect((await post({ monitorId: MONITOR_ID })).status).toBe(403);
    expect(checkPermissionWithContext).toHaveBeenCalledWith("sre_incident", "update", expect.anything());
    checkPermissionWithContext.mockImplementation(() => true);
  });

  it("requires the id that matches targetType", async () => {
    mockInsert();
    expect((await post({ jobId: MONITOR_ID })).status).toBe(400);
    expect((await post({ monitorId: MONITOR_ID, jobId: MONITOR_ID })).status).toBe(400);
    expect((await post({ monitorId: "not-a-uuid" })).status).toBe(400);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("records and enqueues an alert for the caller's own monitor", async () => {
    mockSourceLookup([{ id: MONITOR_ID }]);
    const values = mockInsert();

    const response = await post({ monitorId: MONITOR_ID });

    expect(response.status).toBe(200);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ monitorId: MONITOR_ID, jobId: null }));
    expect(enqueueSreAlertTriageJob).toHaveBeenCalledWith({ alertHistoryId: "h1" });
  });

  it("accepts the SSL renewed type and rejects an unknown one", async () => {
    mockSourceLookup([{ id: MONITOR_ID }]);
    const values = mockInsert();
    expect((await post({ monitorId: MONITOR_ID, type: "ssl_renewed" })).status).toBe(200);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ type: "ssl_renewed" }));
    expect((await post({ monitorId: MONITOR_ID, type: "made_up" })).status).toBe(400);
  });

  it("accepts a warning-only alert and never sends it to incident triage", async () => {
    mockSourceLookup([{ id: MONITOR_ID }]);
    const values = mockInsert();
    expect((await post({ monitorId: MONITOR_ID, type: "monitor_warning" })).status).toBe(200);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ type: "monitor_warning" }));
    expect(enqueueSreAlertTriageJob).not.toHaveBeenCalled();
  });

  it("rejects oversized text fields before writing", async () => {
    const values = mockInsert();
    expect((await post({ monitorId: MONITOR_ID, message: "x".repeat(2001) })).status).toBe(400);
    expect((await post({ monitorId: MONITOR_ID, errorMessage: "x".repeat(2001) })).status).toBe(400);
    expect((await post({ monitorId: MONITOR_ID, target: "x".repeat(256) })).status).toBe(400);
    expect((await post({ monitorId: MONITOR_ID, provider: "x".repeat(101) })).status).toBe(400);
    expect(values).not.toHaveBeenCalled();
  });

  it("rate limits writes per user", async () => {
    const { checkSreAlertHistoryWriteRateLimit } = jest.requireMock("@/lib/sre/sre-rate-limiter") as { checkSreAlertHistoryWriteRateLimit: jest.Mock };
    checkSreAlertHistoryWriteRateLimit.mockResolvedValueOnce({ allowed: false, remaining: 0 });
    mockSourceLookup([{ id: MONITOR_ID }]);
    const values = mockInsert();
    expect((await post({ monitorId: MONITOR_ID })).status).toBe(429);
    expect(values).not.toHaveBeenCalled();
  });
});

describe("GET /api/alerts/history errors", () => {
  it("rejects pagination params outside the safe integer range with 400", async () => {
    db.execute.mockClear();
    expect((await GET(new NextRequest("http://localhost/api/alerts/history?page=1e309"))).status).toBe(400);
    expect((await GET(new NextRequest("http://localhost/api/alerts/history?limit=99999999999999999999"))).status).toBe(400);
    expect(db.execute).not.toHaveBeenCalled();
  });

  it("does not leak internal error messages", async () => {
    requireAuthContext.mockRejectedValue(new Error("relation alert_history_secret does not exist"));
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    const response = await GET(new NextRequest("http://localhost/api/alerts/history"));
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toMatch(/alert_history_secret/);
  });
});

describe("GET /api/alerts/history rows", () => {
  const DELETED = "018f0000-0000-7000-8000-0000000000bb";
  const row = (id: string, providerId: string, extra: Record<string, unknown> = {}) => ({
    id, targetType: "monitor", monitorId: MONITOR_ID, jobId: null, target: "t", type: "monitor_failure",
    message: "m", status: "failed", timestamp: new Date(), providerId, providerName: null, providerType: null,
    errorMessage: null, deliveryMetadata: null, jobName: null, monitorName: "mon", ...extra,
  });

  it("orders ties deterministically and hides raw ids of deleted channels", async () => {
    requireAuthContext.mockResolvedValue({
      userId: "u1", organizationId: "org-a",
      project: { id: "project-a", name: "A", organizationId: "org-a", userRole: "project_editor" }, isCliAuth: false,
    });
    const queries: string[] = [];
    db.execute.mockImplementation(async (q: { queryChunks: unknown[] }) => {
      const text = JSON.stringify(q.queryChunks);
      queries.push(text);
      if (text.includes("information_schema")) return [{ exists: true }];
      if (text.includes("ORDER BY")) {
        return [
          row("a1", DELETED),
          row("a2", DELETED, { deliveryMetadata: { provider: { id: DELETED, type: "slack" } } }),
          row("a3", "legacy-email"),
        ];
      }
      return [];
    });
    const body = await (await GET(new NextRequest("http://localhost/api/alerts/history"))).json();
    expect(queries.some((q) => q.includes('DESC, id DESC'))).toBe(true);
    expect(body.map((r: { notificationProvider: string }) => r.notificationProvider)).toEqual([
      "Deleted channel", "slack", "legacy-email",
    ]);
  });

  it("flags an alert of a deleted target and gives it no target id to link to", async () => {
    requireAuthContext.mockResolvedValue({
      userId: "u1", organizationId: "org-a",
      project: { id: "project-a", name: "A", organizationId: "org-a", userRole: "project_editor" }, isCliAuth: false,
    });
    db.execute.mockImplementation(async (q: { queryChunks: unknown[] }) => {
      const text = JSON.stringify(q.queryChunks);
      if (text.includes("information_schema")) return [{ exists: true }];
      if (text.includes("ORDER BY")) return [row("d1", "legacy-email", { monitorId: "m1", targetDeleted: true, target: "Old API", monitorName: null, jobName: null }), row("l1", "legacy-email", { monitorId: "m2", targetDeleted: false })];
      return [];
    });
    const body = await (await GET(new NextRequest("http://localhost/api/alerts/history"))).json();
    expect(body[0]).toMatchObject({ id: "d1", targetDeleted: true, targetId: "", targetName: "Old API" });
    expect(body[1]).toMatchObject({ id: "l1", targetDeleted: false, targetId: "m2" });
  });

  it("returns the warning kind from delivery metadata for warning-only alerts", async () => {
    requireAuthContext.mockResolvedValue({
      userId: "u1", organizationId: "org-a",
      project: { id: "project-a", name: "A", organizationId: "org-a", userRole: "project_editor" }, isCliAuth: false,
    });
    db.execute.mockImplementation(async (q: { queryChunks: unknown[] }) => {
      const text = JSON.stringify(q.queryChunks);
      if (text.includes("information_schema")) return [{ exists: true }];
      if (text.includes("ORDER BY")) {
        return [row("w1", "legacy-email", { type: "monitor_warning", deliveryMetadata: { warning: { kind: "heartbeat_late" } } }), row("f1", "legacy-email")];
      }
      return [];
    });
    const body = await (await GET(new NextRequest("http://localhost/api/alerts/history"))).json();
    expect(body[0]).toMatchObject({ type: "monitor_warning", metadata: { warning: { kind: "heartbeat_late" } } });
    expect(body[1].metadata).not.toHaveProperty("warning");
  });

  it("serialises raw timestamptz text as ISO and keeps a missing sent_at null", async () => {
    requireAuthContext.mockResolvedValue({
      userId: "u1", organizationId: "org-a",
      project: { id: "project-a", name: "A", organizationId: "org-a", userRole: "project_editor" }, isCliAuth: false,
    });
    db.execute.mockImplementation(async (q: { queryChunks: unknown[] }) => {
      const text = JSON.stringify(q.queryChunks);
      if (text.includes("information_schema")) return [{ exists: true }];
      if (text.includes("ORDER BY")) {
        return [
          row("t1", "legacy-email", { timestamp: "2026-11-02 08:00:00.123456+00" }),
          row("t2", "legacy-email", { timestamp: null }),
        ];
      }
      return [];
    });
    const body = await (await GET(new NextRequest("http://localhost/api/alerts/history"))).json();
    expect(body.map((r: { timestamp: string | null }) => r.timestamp)).toEqual(["2026-11-02T08:00:00.123Z", null]);
  });
});
