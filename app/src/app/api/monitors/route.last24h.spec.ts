/** @jest-environment node */
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn().mockResolvedValue({ organizationId: "org-1", project: { id: "project-1" } }),
  isAuthError: jest.fn(() => false),
}));
const mockCan = jest.fn(() => true);
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => mockCan() }));
jest.mock("@/lib/creators", () => ({ loadCreators: jest.fn(async () => () => ({})) }));
jest.mock("@/lib/maintenance/predicate", () => ({ monitorsInMaintenance: jest.fn(async () => new Set()) }));
jest.mock("@/lib/services/subscription-service", () => ({ subscriptionService: {}, SubscriptionAccessDeniedError: class extends Error {} }));
const mockLogError = jest.fn();
jest.mock("@/lib/logger/index", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: (...args: unknown[]) => mockLogError(...args) }),
}));
const mockDays = jest.fn();
jest.mock("@/lib/monitor-day", () => ({ getMonitorDays: (...args: unknown[]) => mockDays(...args) }));
const rows = ["m1", "m2"].map((id) => ({ id, name: id, type: "website", status: "up", target: "https://x.test", config: null }));
const mockSelect = jest.fn((fields: object) => {
  const result = "count" in fields ? [{ count: 2 }] : "monitorId" in fields ? [] : rows;
  const q: Record<string, unknown> = {};
  for (const m of ["from", "where", "orderBy", "innerJoin", "limit", "offset"]) q[m] = () => q;
  q.then = (resolve: (v: unknown[]) => unknown) => Promise.resolve(result).then(resolve);
  return q;
});
jest.mock("@/utils/db", () => ({ db: { select: (fields: object) => mockSelect(fields) } }));

import { GET } from "./route";

const day = { uptime: 75, checks: 4, failed: 1, avgResponseMs: 100, bars: ["up", "partial"] };
const list = async (search = "") => (await GET(new Request(`http://localhost/api/monitors${search}`))).json();
beforeEach(() => jest.clearAllMocks());

describe("GET /api/monitors last 24 hours", () => {
  it.each(["", "?page=1", "?include=other"])("leaves the default answer as it is (%s)", async (search) => {
    const body = await list(search);
    expect(body.data).toHaveLength(2);
    expect(body.data[0]).not.toHaveProperty("last24h");
    expect(mockDays).not.toHaveBeenCalled();
  });

  it.each(["?include=last24h", "?include=last24h&page=1"])("adds them for all listed monitors in one call (%s)", async (search) => {
    mockDays.mockResolvedValue([{ id: "m1", ...day }]);
    const body = await list(search);
    expect(mockDays).toHaveBeenCalledTimes(1);
    expect(mockDays).toHaveBeenCalledWith({ organizationId: "org-1", projectId: "project-1" }, ["m1", "m2"], expect.any(Date), { partial: true });
    expect(body.data.map((monitor: { last24h: unknown }) => monitor.last24h)).toEqual([day, null]);
  });

  it("keeps the list, with null for each monitor, when they cannot be read", async () => {
    mockDays.mockRejectedValue(new Error("boom"));
    const body = await list("?include=last24h");
    expect(body.data.map((monitor: { id: string; last24h: unknown }) => [monitor.id, monitor.last24h])).toEqual([["m1", null], ["m2", null]]);
    expect(mockLogError).toHaveBeenCalledWith({ err: expect.any(Error) }, "Error loading the last 24 hours of the monitor list");
  });

  it("refuses someone who cannot view monitors before it reads anything", async () => {
    mockCan.mockReturnValueOnce(false);
    expect((await GET(new Request("http://localhost/api/monitors?include=last24h"))).status).toBe(403);
    expect(mockSelect).not.toHaveBeenCalled();
    expect(mockDays).not.toHaveBeenCalled();
  });
});
