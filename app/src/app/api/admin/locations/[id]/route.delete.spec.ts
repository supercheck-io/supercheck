/** @jest-environment node */

const rows: { current: Array<Record<string, unknown>> } = { current: [] };
const obliterate = jest.fn();
const close = jest.fn();
const resume = jest.fn();
const jobCounts = jest.fn();
const redis = { llen: jest.fn().mockResolvedValue(0), zcard: jest.fn().mockResolvedValue(0), scan: jest.fn().mockResolvedValue(["0", []]) };

jest.mock("@/lib/admin", () => ({ requireAdmin: jest.fn().mockResolvedValue({}) }));
jest.mock("@/utils/db", () => ({
  db: {
    select: jest.fn(() => ({ from: () => ({ where: () => ({ limit: async () => rows.current }) }) })),
    transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn({ delete: () => ({ where: jest.fn() }) })),
  },
}));
jest.mock("bullmq", () => ({
  Queue: jest.fn((name: string) => ({ name, on: jest.fn(), getJobCounts: jobCounts, obliterate, resume, close })),
}));
jest.mock("@/lib/location-registry", () => ({
  invalidateLocationCache: jest.fn(),
  LOCAL_LOCATION_CODE: "local",
  shouldExcludeLocal: () => false,
}));
jest.mock("@/lib/queue", () => ({
  getRedisConnection: jest.fn(async () => redis),
  invalidateQueueMaps: jest.fn(),
  k6QueueName: (code: string) => `k6-${code}`,
  monitorQueueName: (code: string) => `monitor-${code}`,
  queueLogger: { warn: jest.fn() },
}));
jest.mock("@/lib/queue-event-hub", () => ({ invalidateQueueEventHub: jest.fn() }));
jest.mock("@/lib/bull-board/state", () => ({ invalidateBullBoard: jest.fn() }));
jest.mock("@/lib/session", () => ({ getCurrentUser: jest.fn(async () => ({ id: "admin-1" })) }));
jest.mock("@/lib/audit-logger", () => ({ logAdminEvent: jest.fn(async () => undefined) }));

import { NextRequest } from "next/server";
import { DELETE } from "./route";

const id = "00000000-0000-4000-8000-000000000001";
const remove = () =>
  DELETE(new NextRequest(`http://localhost/api/admin/locations/${id}`, { method: "DELETE", headers: { origin: "http://localhost", host: "localhost" } }), {
    params: Promise.resolve({ id }),
  });

describe("DELETE /api/admin/locations/[id] Redis cleanup", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jobCounts.mockResolvedValue({ active: 0, waiting: 0 });
    obliterate.mockResolvedValue(undefined);
    close.mockResolvedValue(undefined);
  });

  it("obliterates the empty k6 and monitor queues of a deleted location", async () => {
    // First lookup finds the location; the post-delete lookups find nothing.
    let lookups = 0;
    Object.defineProperty(rows, "current", { configurable: true, get: () => (lookups++ === 0 ? [{ id, code: "eu-old", isEnabled: false }] : []) });
    const response = await remove();
    expect(response.status).toBe(200);
    expect(jest.requireMock("@/lib/audit-logger").logAdminEvent).toHaveBeenCalledWith("admin-1", "location_deleted", undefined, "location", expect.any(String), expect.any(Object));
    expect(obliterate).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("never touches a queue that gained work or whose code was re-created", async () => {
    let lookups = 0;
    Object.defineProperty(rows, "current", { configurable: true, get: () => (lookups++ === 0 ? [{ id, code: "eu-old", isEnabled: false }] : []) });
    jobCounts.mockResolvedValue({ active: 0, waiting: 1 });
    expect((await remove()).status).toBe(200);
    expect(obliterate).not.toHaveBeenCalled();

    lookups = 0;
    Object.defineProperty(rows, "current", { configurable: true, get: () => (lookups++ === 0 ? [{ id, code: "eu-old", isEnabled: false }] : [{ id: "new" }]) });
    jobCounts.mockResolvedValue({ active: 0, waiting: 0 });
    expect((await remove()).status).toBe(200);
    expect(obliterate).not.toHaveBeenCalled();
  });

  it("resumes a queue whose obliterate fails so a re-created code is not left paused", async () => {
    let lookups = 0;
    Object.defineProperty(rows, "current", { configurable: true, get: () => (lookups++ === 0 ? [{ id, code: "eu-old", isEnabled: false }] : []) });
    obliterate.mockRejectedValue(new Error("active jobs"));
    expect((await remove()).status).toBe(200);
    expect(resume).toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });
});
