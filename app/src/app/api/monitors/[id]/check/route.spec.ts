/** @jest-environment node */
const mockContext = jest.fn();
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: () => mockContext(),
  isAuthError: (error: unknown) => (error as Error).message === "Authentication required",
  authErrorResponse: () => Response.json({ error: "Authentication required" }, { status: 401 }),
}));
const mockCan = jest.fn();
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: (...args: unknown[]) => mockCan(...args) }));
jest.mock("@/lib/deletion/org-state", () => ({ permissionDeniedResponse: async () => Response.json({ error: "denied" }, { status: 403 }) }));
jest.mock("@/lib/deletion/visibility", () => ({ liveMonitor: () => undefined }));
const mockBlock = jest.fn();
jest.mock("@/lib/services/subscription-service", () => ({ subscriptionService: { blockUntilSubscribed: (...args: unknown[]) => mockBlock(...args) } }));
jest.mock("@/lib/execution/trial-interval-response", () => ({
  subscriptionDeniedResponse: (error: Error) => (error.message === "no plan" ? Response.json({ error: "no plan" }, { status: 402 }) : null),
}));
jest.mock("@/lib/logger/index", () => ({ createLogger: () => ({ error: jest.fn() }) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
const mockQueue = { getJob: jest.fn(), add: jest.fn() };
const mockRedis = { set: jest.fn(), eval: jest.fn() };
jest.mock("@/lib/queue", () => ({ getRedisConnection: async () => mockRedis, getQueues: async () => ({ monitorSchedulerQueue: mockQueue }) }));
const mockRows = jest.fn();
jest.mock("@/utils/db", () => ({ db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => mockRows() }) }) }) } }));

import { logAuditEvent } from "@/lib/audit-logger";
import { POST } from "./route";

const ID = "0199aaaa-7460-7139-b3b8-920f69f95082";
const monitor = { id: ID, name: "API", type: "http_request", status: "up", enabled: true, target: "https://example.com" };
const check = (id = ID, headers = {}) => POST(new Request("http://localhost/api", { method: "POST", headers }), { params: Promise.resolve({ id }) });

beforeEach(() => {
  jest.clearAllMocks();
  mockContext.mockResolvedValue({ userId: "u", organizationId: "o", project: { id: "p" }, isCliAuth: false });
  mockCan.mockReturnValue(true);
  mockBlock.mockResolvedValue(undefined);
  mockRows.mockReturnValue([monitor]);
  mockQueue.getJob.mockResolvedValue(undefined);
  mockRedis.set.mockResolvedValue("OK");
  mockRedis.eval.mockResolvedValue(1);
});

it("queues one normal check and records who asked", async () => {
  const before = Date.now();
  const response = await check();
  expect(response.status).toBe(202);
  expect(Date.parse((await response.json()).requestedAt)).toBeGreaterThanOrEqual(before);
  expect(mockCan).toHaveBeenCalledWith("monitor", "update", expect.anything());
  expect(mockQueue.add).toHaveBeenCalledWith(`check-now-${ID}`, expect.objectContaining({ monitorId: ID, jobData: { monitorId: ID, type: "http_request", target: "https://example.com" } }), expect.objectContaining({ jobId: expect.stringContaining(ID) }));
  expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "monitor_check_requested", resourceId: ID }));
});

it("does not run a second check a moment later", async () => {
  mockQueue.getJob.mockResolvedValue({});
  const response = await check();
  expect(response.status).toBe(429);
  expect(response.headers.get("Retry-After")).toBe("30");
  expect(mockQueue.add).not.toHaveBeenCalled();
});

it("still counts the 30 seconds when the clock passes a half minute", async () => {
  jest.useFakeTimers({ now: 30_100 });
  mockQueue.getJob.mockImplementation(async (id: string) => (id.endsWith("-0") ? { timestamp: 29_900 } : undefined));
  expect((await check()).status).toBe(429);
  jest.setSystemTime(59_950);
  expect((await check()).status).toBe(202);
  jest.useRealTimers();
});

it("admits only one concurrent request across a slot boundary", async () => {
  mockRedis.set.mockResolvedValueOnce("OK").mockResolvedValueOnce(null);
  jest.useFakeTimers({ now: 29_999 });
  try {
    let started!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    let finish!: () => void;
    mockQueue.add.mockImplementationOnce(() => new Promise<void>(resolve => {
      finish = resolve;
      started();
    }));
    const first = check();
    await waiting;
    jest.setSystemTime(30_001);
    const second = await check();
    finish();
    const responses = [await first, second];
    expect(responses.map(response => response.status).sort()).toEqual([202, 429]);
    expect(mockQueue.add).toHaveBeenCalledTimes(1);
    expect(mockRedis.set).toHaveBeenCalledWith(expect.stringContaining(ID), expect.any(String), "EX", 30, "NX");
  } finally {
    jest.useRealTimers();
  }
});

it("releases only its own cooldown if enqueue fails", async () => {
  mockQueue.add.mockRejectedValueOnce(new Error("offline"));
  expect((await check()).status).toBe(500);
  const [key, token] = mockRedis.set.mock.calls[0];
  expect(mockRedis.eval).toHaveBeenCalledWith(expect.stringContaining("del"), 1, key, token);
  expect((await check()).status).toBe(202);
});

it.each([
  ["another site's request", 403, () => {}, { Origin: "https://evil.example" }, ID],
  ["a viewer", 403, () => mockCan.mockReturnValue(false), {}, ID],
  ["another project's monitor", 404, () => mockRows.mockReturnValue([]), {}, ID],
  ["a malformed id", 404, () => {}, {}, "nope"],
  ["a heartbeat monitor", 409, () => mockRows.mockReturnValue([{ ...monitor, type: "heartbeat" }]), {}, ID],
  ["a paused monitor", 409, () => mockRows.mockReturnValue([{ ...monitor, status: "paused" }]), {}, ID],
  ["an ended subscription", 402, () => mockBlock.mockRejectedValue(new Error("no plan")), {}, ID],
  ["nobody", 401, () => mockContext.mockRejectedValue(new Error("Authentication required")), {}, ID],
])("refuses %s", async (_name, status, arrange, headers, id) => {
  arrange();
  expect((await check(id, headers)).status).toBe(status);
  expect(mockQueue.add).not.toHaveBeenCalled();
});
