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
const mockPlan = jest.fn();
jest.mock("@/lib/services/subscription-service", () => ({
  subscriptionService: { blockUntilSubscribed: (...args: unknown[]) => mockBlock(...args), getOrganizationPlan: (...args: unknown[]) => mockPlan(...args) },
}));
const mockBilling = jest.fn();
jest.mock("@/lib/feature-flags", () => ({ isPolarEnabled: () => mockBilling() }));
jest.mock("@/lib/execution/trial-interval-response", () => ({
  subscriptionDeniedResponse: (error: Error) => (error.message === "no plan" ? Response.json({ error: "no plan" }, { status: 402 }) : null),
}));
jest.mock("@/lib/logger/index", () => ({ createLogger: () => ({ error: jest.fn() }) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
const mockQueue = { getJob: jest.fn(), add: jest.fn() };
const mockRedis = { set: jest.fn(), eval: jest.fn(), ttl: jest.fn() };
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
  mockBilling.mockReturnValue(true);
  mockPlan.mockResolvedValue({ minCheckIntervalMinutes: 1 });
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

describe("how often", () => {
  const person = `monitor:check-now:${ID}`;
  const api = `monitor:check-now:api:${ID}`;
  const asApiKey = () => mockContext.mockResolvedValue({ userId: "u", organizationId: "o", project: { id: "p" }, isCliAuth: true });
  const locks = () => mockRedis.set.mock.calls.map(([key, , , seconds]) => [key, seconds]);
  /** Redis with real NX, so one request's wait is seen by the next. */
  const keepKeys = () => {
    const held = new Map<string, string>();
    mockRedis.set.mockImplementation(async (key: string, token: string) => (held.has(key) ? null : (held.set(key, token), "OK")));
    mockRedis.eval.mockImplementation(async (_script: string, _count: number, key: string, token: string) => (held.get(key) === token && held.delete(key) ? 1 : 0));
    return held;
  };

  it("lets a signed-in person check every 30 seconds whatever the plan", async () => {
    expect((await check()).status).toBe(202);
    expect(locks()).toEqual([[person, 30]]);
    expect(mockPlan).not.toHaveBeenCalled();
  });

  it.each([["a paid plan", 1, 60], ["a trial", 5, 300]])("holds an API key on %s to the plan's shortest interval", async (_plan, minutes, seconds) => {
    asApiKey();
    mockPlan.mockResolvedValue({ minCheckIntervalMinutes: minutes });
    expect((await check()).status).toBe(202);
    expect(locks()).toEqual([[api, seconds], [person, 30]]);
  });

  it("tells a refused API key how long is left, and takes no other wait", async () => {
    asApiKey();
    mockRedis.set.mockResolvedValue(null);
    mockRedis.ttl.mockResolvedValue(42);
    const response = await check();
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("42");
    expect(locks()).toEqual([[api, 60]]);
    expect(mockQueue.add).not.toHaveBeenCalled();
  });

  it("says how long an API key has left, also right after a check", async () => {
    asApiKey();
    mockQueue.getJob.mockResolvedValue({});
    mockRedis.set.mockResolvedValue(null);
    mockRedis.ttl.mockResolvedValue(55);
    expect((await check()).headers.get("Retry-After")).toBe("55");
  });

  it("frees the API key's wait when a check just queued refuses it", async () => {
    const held = keepKeys();
    asApiKey();
    mockQueue.getJob.mockResolvedValue({});
    const response = await check();
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("30");
    expect(held.size).toBe(0);
  });

  it("does not make an API key that started nothing wait", async () => {
    const held = keepKeys();
    held.set(person, "someone");
    asApiKey();
    const response = await check();
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("30");
    expect([...held.keys()]).toEqual([person]);
  });

  it("releases both waits when the check cannot be queued", async () => {
    const held = keepKeys();
    asApiKey();
    mockQueue.add.mockRejectedValueOnce(new Error("offline"));
    expect((await check()).status).toBe(500);
    expect(held.size).toBe(0);
  });

  it("keeps 30 seconds for API keys without billing (self-hosted)", async () => {
    asApiKey();
    mockBilling.mockReturnValue(false);
    expect((await check()).status).toBe(202);
    expect(locks()).toEqual([[person, 30]]);
    expect(mockPlan).not.toHaveBeenCalled();
  });
});
