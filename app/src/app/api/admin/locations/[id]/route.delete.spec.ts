/** @jest-environment node */

const rows: { current: Array<Record<string, unknown>> } = { current: [] };
const obliterate = jest.fn();
const close = jest.fn();
const resume = jest.fn();
const pause = jest.fn();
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
  Queue: jest.fn((name: string) => ({ name, on: jest.fn(), getJobCounts: jobCounts, obliterate, pause, resume, close })),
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

  it("pauses and counts again before obliterating, and resumes a queue that gained a job in between", async () => {
    let lookups = 0;
    Object.defineProperty(rows, "current", { configurable: true, get: () => (lookups++ === 0 ? [{ id, code: "eu-old", isEnabled: false }] : []) });
    // Empty on the first count, one waiting job once paused.
    jobCounts.mockResolvedValueOnce({ waiting: 0 }).mockResolvedValueOnce({ waiting: 1 }).mockResolvedValue({ waiting: 0 });
    expect((await remove()).status).toBe(200);
    expect(pause).toHaveBeenCalledTimes(2);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(obliterate).toHaveBeenCalledTimes(1); // only the second queue
    expect(pause.mock.invocationCallOrder[1]).toBeLessThan(obliterate.mock.invocationCallOrder[0]);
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
