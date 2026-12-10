/** @jest-environment node */
/**
 * Job schedules are BullMQ job schedulers under `scheduled-job-<id>`: schedule and unschedule touch one id; init and
 * the periodic repair scan the queue once, migrate legacy repeatables and skip schedules that are already current.
 */
import type { Job } from "bullmq";

const redis = { ping: jest.fn(), set: jest.fn(), eval: jest.fn(), exists: jest.fn(), zrange: jest.fn(), zscore: jest.fn(), hget: jest.fn() };
const queue = {
  getJobSchedulers: jest.fn(),
  upsertJobScheduler: jest.fn(),
  removeJobScheduler: jest.fn(),
  removeRepeatable: jest.fn(),
  removeRepeatableByKey: jest.fn(),
  remove: jest.fn(),
  getJobState: jest.fn(),
  getJobScheduler: jest.fn(),
  keys: { delayed: "q:delayed", repeat: "q:repeat" },
  toKey: (key: string) => `q:${key}`,
  client: Promise.resolve(redis),
};
const mockAssertReady = jest.fn();
const selects: unknown[][] = [];
const updates: unknown[] = [];
const events: string[] = [];

jest.mock("./queue", () => ({
  assertExecutionQueueReady: () => mockAssertReady(),
  getQueues: async () => ({ jobSchedulerQueue: queue, redisConnection: {} }),
}));
/** A drizzle-like builder: every step returns itself; awaiting it yields the next queued select result. */
function chain(result: unknown[]) {
  const builder: Record<string, unknown> = {};
  for (const step of ["from", "where", "orderBy", "limit"]) builder[step] = () => builder;
  builder.then = (resolve: (value: unknown[]) => unknown, reject: (reason: unknown) => unknown) => {
    events.push("select");
    return Promise.resolve(result).then(resolve, reject);
  };
  return builder;
}
jest.mock("@/utils/db", () => ({
  db: {
    select: () => chain(selects.shift() ?? []),
    update: () => ({ set: (v: unknown) => ({ where: () => Object.assign(Promise.resolve().then(() => void updates.push(v)), { catch: () => Promise.resolve() }) }) }),
  },
}));
jest.mock("./scheduler/job-scheduler", () => ({
  jobSchedulerId: (id: string) => `scheduled-job-${id}`,
  JOB_SCHEDULE_TZ: "UTC",
  upsertJobSchedule: (q: typeof queue, id: string, data: unknown, pattern: string, tz: string) =>
    q.upsertJobScheduler(id, { pattern, tz }, { name: id, data, opts: { removeOnComplete: true, removeOnFail: 100, attempts: 3, backoff: { type: "exponential", delay: 5000 } } }),
  removeLegacyJobRepeatable: (q: typeof queue, id: string, pattern: string, tz: string) => q.removeRepeatable(id, { pattern, tz }, id),
  processScheduledJob: jest.fn(),
}));
jest.mock("./data-lifecycle-service", () => ({ createDataLifecycleService: jest.fn(), setDataLifecycleInstance: jest.fn() }));
jest.mock("@/lib/sentry-lazy", () => ({ checkedTick: jest.fn() }));
jest.mock("@/lib/middleware/plan-limit-lock", () => ({ notInDeletedProject: jest.fn() }));
jest.mock("@/lib/deletion/visibility", () => ({ liveJob: jest.fn(), notInPendingOrganization: jest.fn() }));
jest.mock("@/lib/cron-utils", () => ({ getNextRunDate: jest.fn(() => new Date("2026-01-01T00:00:00Z")) }));

import { cleanupJobScheduler, deleteScheduledJob, handleScheduledJobTrigger, initializeJobSchedulers, scheduleJob } from "./job-scheduler";
import { processScheduledJob } from "./scheduler/job-scheduler";

type Mod = typeof import("./job-scheduler");
let repairJobSchedules: Mod["repairJobSchedules"];

const CRON = "0 * * * *";
const jobRow = (id: string, over: Record<string, unknown> = {}) => ({ id, name: `Job ${id}`, projectId: "p", organizationId: "o", cronSchedule: CRON, deletingAt: null, ...over });
const listed = (id: string, over: Record<string, unknown> = {}) => ({ id, name: `Job ${id}`, cron: CRON, scheduledJobId: id, ...over });
const fresh = (cron = CRON) => [{ cron, deletingAt: null }];
const scheduler = (id: string, over: Record<string, unknown> = {}) => ({ key: `scheduled-job-${id}`, name: `scheduled-job-${id}`, pattern: CRON, tz: "UTC", next: Date.now() + 60_000, ...over });
const legacy = (id: string, key = `md5:${id}`, pattern = CRON) => ({ key, name: `scheduled-job-${id}`, pattern, tz: "UTC", next: Date.now() + 60_000 });
const upserted = () => queue.upsertJobScheduler.mock.calls.map(([id]) => id);

beforeEach(() => {
  jest.clearAllMocks();
  jest.isolateModules(() => {
    repairJobSchedules = jest.requireActual<Mod>("./job-scheduler").repairJobSchedules; // fresh in-memory cursor per test
  });
  selects.length = 0;
  updates.length = 0;
  events.length = 0;
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  mockAssertReady.mockResolvedValue(undefined);
  redis.ping.mockResolvedValue("PONG");
  redis.set.mockResolvedValue("OK");
  redis.eval.mockResolvedValue(1);
  redis.exists.mockResolvedValue(0);
  queue.getJobState.mockResolvedValue("unknown");
  redis.zrange.mockResolvedValue([]);
  redis.zscore.mockResolvedValue(null);
  redis.hget.mockResolvedValue(null);
  queue.getJobSchedulers.mockResolvedValue([]);
  // The lost-tick re-check reads the scheduler again: by default it has not moved since the scan.
  queue.getJobScheduler.mockImplementation(async (key: string) => ((await queue.getJobSchedulers()) as { key: string }[]).find((entry) => entry.key === key));
  queue.upsertJobScheduler.mockResolvedValue({});
  queue.removeJobScheduler.mockResolvedValue(true);
  queue.removeRepeatable.mockResolvedValue(false);
  queue.removeRepeatableByKey.mockResolvedValue(true);
  queue.remove.mockResolvedValue(1);
});

describe("scheduleJob", () => {
  it("upserts the job's cron scheduler with an identifier-only payload, then removes a legacy repeatable for the same cron", async () => {
    selects.push([jobRow("a")]);
    await expect(scheduleJob({ name: "Job a", cron: CRON, jobId: "a" })).resolves.toBe("a");
    expect(queue.upsertJobScheduler).toHaveBeenCalledWith("scheduled-job-a", { pattern: CRON, tz: "UTC" }, {
      name: "scheduled-job-a",
      data: { jobId: "a", name: "Job a", retryLimit: 3, projectId: "p", organizationId: "o" },
      opts: { removeOnComplete: true, removeOnFail: 100, attempts: 3, backoff: { type: "exponential", delay: 5000 } },
    });
    expect(queue.removeRepeatable).toHaveBeenCalledWith("scheduled-job-a", { pattern: CRON, tz: "UTC" }, "scheduled-job-a");
    expect(queue.upsertJobScheduler.mock.invocationCallOrder[0]).toBeLessThan(queue.removeRepeatable.mock.invocationCallOrder[0]);
    expect(updates).toEqual([{ nextRunAt: new Date("2026-01-01T00:00:00Z") }]);
  });

  it("uses a given timezone", async () => {
    selects.push([jobRow("a")]);
    await scheduleJob({ name: "Job a", cron: CRON, jobId: "a", timezone: "Europe/Berlin" });
    expect(queue.upsertJobScheduler.mock.calls[0][1]).toEqual({ pattern: CRON, tz: "Europe/Berlin" });
  });

  it("refuses a missing job and a job being deleted, without touching the queue", async () => {
    selects.push([], [jobRow("a", { deletingAt: new Date() })]);
    await expect(scheduleJob({ name: "x", cron: CRON, jobId: "a" })).rejects.toThrow("not found");
    await expect(scheduleJob({ name: "x", cron: CRON, jobId: "a" })).rejects.toThrow("being deleted");
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });

  it("fails fast when Redis is not ready", async () => {
    mockAssertReady.mockRejectedValue(new Error("not ready"));
    await expect(scheduleJob({ name: "x", cron: CRON, jobId: "a" })).rejects.toThrow("not ready");
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });
});

it("keeps the live scheduler when removing a legacy repeatable fails afterwards", async () => {
  selects.push([jobRow("a")]);
  queue.removeRepeatable.mockRejectedValue(new Error("blip"));
  await expect(scheduleJob({ name: "Job a", cron: CRON, jobId: "a" })).resolves.toBe("a");
  expect(updates).toEqual([{ nextRunAt: new Date("2026-01-01T00:00:00Z") }]);
});

describe("deleteScheduledJob", () => {
  it("removes the scheduler by id and reports whether one existed", async () => {
    await expect(deleteScheduledJob("a")).resolves.toBe(true);
    expect(queue.removeJobScheduler).toHaveBeenCalledWith("scheduled-job-a");
    queue.removeJobScheduler.mockResolvedValueOnce(false);
    await expect(deleteScheduledJob("a")).resolves.toBe(false);
  });

  it("returns false on a failure, and rethrows when the caller asks to retry", async () => {
    queue.removeJobScheduler.mockRejectedValue(new Error("redis down"));
    await expect(deleteScheduledJob("a")).resolves.toBe(false);
    await expect(deleteScheduledJob("a", { throwOnError: true })).rejects.toThrow("redis down");
  });

  it("does not touch the queue when Redis is not ready", async () => {
    mockAssertReady.mockRejectedValue(new Error("not ready"));
    await expect(deleteScheduledJob("a")).resolves.toBe(false);
    expect(queue.removeJobScheduler).not.toHaveBeenCalled();
  });
});

describe("handleScheduledJobTrigger", () => {
  it("delegates to the scheduler processor and bubbles its errors", async () => {
    const job = { id: "t", data: { jobId: "a" } } as unknown as Job;
    (processScheduledJob as jest.Mock).mockResolvedValueOnce({ success: true }).mockRejectedValueOnce(new Error("boom"));
    await handleScheduledJobTrigger(job);
    expect(processScheduledJob).toHaveBeenCalledWith(job);
    await expect(handleScheduledJobTrigger(job)).rejects.toThrow("boom");
  });
});

describe("initializeJobSchedulers", () => {
  it("skips without touching the queue while another replica holds the lock, and releases only its own token", async () => {
    redis.set.mockResolvedValueOnce(null);
    await expect(initializeJobSchedulers()).resolves.toEqual({ success: true, initialized: 0, failed: 0 });
    expect(queue.getJobSchedulers).not.toHaveBeenCalled();
    await initializeJobSchedulers();
    const [script, , key, token] = redis.eval.mock.calls.at(-1)!;
    expect(script).toContain("redis.call('del'");
    expect(key).toBe("job:scheduler:init:lock");
    expect(redis.set).toHaveBeenLastCalledWith(key, token, "EX", 120, "NX");
  });

  it("scans before it reads the rows, skips current schedulers, and schedules missing or past-due ones", async () => {
    // One instant: the lost-tick re-check reads the schedulers again and must see the same past-due tick.
    const pastDue = Date.now() - 6 * 60_000;
    queue.getJobSchedulers.mockImplementation(async () => {
      events.push("scan");
      return [scheduler("a"), scheduler("b", { next: pastDue })];
    });
    selects.push([listed("a"), listed("b"), listed("c")], fresh(), [jobRow("b")], fresh(), [jobRow("c")]);
    await expect(initializeJobSchedulers()).resolves.toEqual({ success: true, initialized: 2, failed: 0 });
    expect(events.slice(0, 2)).toEqual(["scan", "select"]);
    expect(upserted()).toEqual(["scheduled-job-b", "scheduled-job-c"]);
    expect(queue.removeJobScheduler).not.toHaveBeenCalled();
  });

  it("leaves a past-due scheduler whose tick is still waiting, so a backlog never drops a cron run", async () => {
    const next = Date.now() - 10 * 60_000;
    queue.getJobSchedulers.mockResolvedValue([scheduler("a", { next })]);
    queue.getJobState.mockImplementation(async (id: string) => (id === `repeat:scheduled-job-a:${next}` ? "delayed" : "unknown"));
    selects.push([listed("a")]);
    await initializeJobSchedulers();
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });

  it("reschedules a past-due scheduler whose tick is gone or kept as completed", async () => {
    const next = Date.now() - 10 * 60_000;
    queue.getJobSchedulers.mockResolvedValue([scheduler("a", { next }), scheduler("b", { next })]);
    queue.getJobState.mockImplementation(async (id: string) => (id.includes("scheduled-job-b") ? "completed" : "unknown"));
    selects.push([listed("a"), listed("b")], fresh(), [jobRow("a")], fresh(), [jobRow("b")]);
    await initializeJobSchedulers();
    expect(upserted()).toEqual(["scheduled-job-a", "scheduled-job-b"]);
  });

  it("does not reschedule a past-due scheduler whose worker created the next tick since the scan", async () => {
    const next = Date.now() - 10 * 60_000;
    queue.getJobSchedulers.mockResolvedValue([scheduler("a", { next })]);
    queue.getJobScheduler.mockResolvedValue({ key: "scheduled-job-a", next: Date.now() + 60_000 });
    selects.push([listed("a")]);
    await initializeJobSchedulers();
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });

  it("keeps a past-due scheduler whose tick is still waiting even with a legacy repeatable next to it, and drops the legacy one", async () => {
    const next = Date.now() - 10 * 60_000;
    queue.getJobSchedulers.mockResolvedValue([scheduler("a", { next }), { key: "md5:a", name: "scheduled-job-a", pattern: "*/5 * * * *", next }]);
    queue.getJobState.mockImplementation(async (id: string) => (id === `repeat:scheduled-job-a:${next}` ? "waiting" : "unknown"));
    selects.push([listed("a")]);
    await initializeJobSchedulers();
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
    expect(queue.removeRepeatableByKey).toHaveBeenCalledWith("md5:a");
  });

  it("reschedules a scheduler on a stale cron or an unrecorded scheduledJobId", async () => {
    queue.getJobSchedulers.mockResolvedValue([scheduler("a", { pattern: "*/5 * * * *" }), scheduler("b")]);
    selects.push([listed("a"), listed("b", { scheduledJobId: null })], fresh(), [jobRow("a")], fresh(), [jobRow("b")]);
    await initializeJobSchedulers();
    expect(upserted()).toEqual(["scheduled-job-a", "scheduled-job-b"]);
    expect(updates).toContainEqual({ scheduledJobId: "b", nextRunAt: new Date("2026-01-01T00:00:00Z") });
  });

  it("removes schedulers of jobs that are not live cron jobs, and non-job names", async () => {
    queue.getJobSchedulers.mockResolvedValue([scheduler("a"), scheduler("gone"), { key: "other", name: "other" }]);
    selects.push([listed("a")]);
    await initializeJobSchedulers();
    expect(queue.removeJobScheduler.mock.calls.map(([key]) => key).sort()).toEqual(["other", "scheduled-job-gone"]);
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });

  it("migrates a legacy repeatable: upserts the scheduler first, then removes every legacy key of the job", async () => {
    queue.getJobSchedulers.mockResolvedValue([legacy("a"), legacy("a", "md5:old", "*/5 * * * *")]);
    queue.upsertJobScheduler.mockImplementation(async () => void events.push("upsert"));
    queue.removeRepeatableByKey.mockImplementation(async () => void events.push("remove-legacy"));
    selects.push([listed("a")], fresh(), [jobRow("a")]);
    await expect(initializeJobSchedulers()).resolves.toMatchObject({ initialized: 1, failed: 0 });
    expect(events.filter((e) => e !== "select")).toEqual(["upsert", "remove-legacy", "remove-legacy"]);
    expect(queue.removeRepeatableByKey.mock.calls.map(([key]) => key).sort()).toEqual(["md5:a", "md5:old"]);
  });

  it("drops a legacy repeatable next to a current scheduler, and one of a job that should not run", async () => {
    queue.getJobSchedulers.mockResolvedValue([scheduler("a"), legacy("a"), legacy("gone")]);
    selects.push([listed("a")]);
    await initializeJobSchedulers();
    expect(queue.removeRepeatableByKey.mock.calls.map(([key]) => key).sort()).toEqual(["md5:a", "md5:gone"]);
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });

  it("upserts every live job when the scan fails", async () => {
    queue.getJobSchedulers.mockRejectedValue(new Error("redis blip"));
    selects.push([listed("a")], fresh(), [jobRow("a")]);
    await expect(initializeJobSchedulers()).resolves.toMatchObject({ success: true, initialized: 1 });
  });

  it("leaves a job whose cron changed or that is being deleted since the list was read", async () => {
    selects.push([listed("a", { scheduledJobId: null }), listed("b", { scheduledJobId: null })], fresh("*/5 * * * *"), [{ cron: CRON, deletingAt: new Date() }]);
    await expect(initializeJobSchedulers()).resolves.toMatchObject({ initialized: 0, failed: 0 });
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });

  it("counts one failing job and keeps going", async () => {
    queue.upsertJobScheduler.mockRejectedValueOnce(new Error("blip"));
    selects.push([listed("a", { scheduledJobId: null }), listed("b", { scheduledJobId: null })], fresh(), [jobRow("a")], fresh(), [jobRow("b")]);
    await expect(initializeJobSchedulers()).resolves.toEqual({ success: true, initialized: 1, failed: 1 });
  });

  it("stops and counts the rest as failed once the renewal finds another replica holds the lock", async () => {
    jest.useFakeTimers({ now: 0 });
    try {
      redis.eval.mockResolvedValue(0); // renewal: not the owner any more
      selects.push([listed("a", { scheduledJobId: null }), listed("b", { scheduledJobId: null })], fresh(), [jobRow("a")]);
      queue.upsertJobScheduler.mockImplementation(async () => {
        await jest.advanceTimersByTimeAsync(30_000);
      });
      await expect(initializeJobSchedulers()).resolves.toEqual({ success: false, initialized: 1, failed: 1 });
      expect(redis.eval.mock.calls.some(([script]) => String(script).includes("expire"))).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("cleanupJobScheduler", () => {
  it("removes orphaned schedules and keeps live ones", async () => {
    queue.getJobSchedulers.mockResolvedValue([scheduler("a"), scheduler("gone")]);
    selects.push([{ id: "a" }]);
    await expect(cleanupJobScheduler()).resolves.toBe(true);
    expect(queue.removeJobScheduler.mock.calls).toEqual([["scheduled-job-gone"]]);
  });

  it("reports a failure as false", async () => {
    queue.getJobSchedulers.mockRejectedValue(new Error("redis down"));
    await expect(cleanupJobScheduler()).resolves.toBe(false);
  });
});

describe("repairJobSchedules", () => {
  it("schedules only live jobs whose scheduler is missing, with one scan", async () => {
    queue.getJobSchedulers.mockResolvedValue([scheduler("a")]);
    selects.push([listed("a"), listed("b")], fresh(), [jobRow("b")]);
    await expect(repairJobSchedules()).resolves.toEqual({ repaired: 1, failed: 0 });
    expect(upserted()).toEqual(["scheduled-job-b"]);
    expect(queue.getJobSchedulers).toHaveBeenCalledTimes(1);
  });

  it("keeps going after one job fails", async () => {
    selects.push([listed("b", { scheduledJobId: null }), listed("c", { scheduledJobId: null })], fresh(), [], fresh(), [jobRow("c")]); // b vanished inside scheduleJob
    await expect(repairJobSchedules()).resolves.toEqual({ repaired: 1, failed: 1 });
    expect(upserted()).toEqual(["scheduled-job-c"]);
  });

  it("skips while another sweep holds its lock, and backs off (never blocks) while init runs", async () => {
    redis.set.mockResolvedValue(null);
    await expect(repairJobSchedules()).resolves.toEqual({ repaired: 0, failed: 0, skipped: true });
    redis.set.mockResolvedValue("OK");
    redis.exists.mockResolvedValue(1);
    await expect(repairJobSchedules()).resolves.toEqual({ repaired: 0, failed: 0, skipped: true });
    expect(redis.set).toHaveBeenCalledTimes(1); // init's key only read, never taken
    expect(redis.set.mock.calls[0][0]).toBe("job:scheduler:repair:lock");
    expect(queue.getJobSchedulers).not.toHaveBeenCalled();
  });

  it("starts after the last job handled, so failing rows cannot starve the rest", async () => {
    selects.push([listed("b", { scheduledJobId: null }), listed("c", { scheduledJobId: null })], fresh(), [], fresh(), []); // both fail; cursor ends at c
    await repairJobSchedules();
    selects.push([listed("b", { scheduledJobId: null }), listed("c", { scheduledJobId: null }), listed("d", { scheduledJobId: null })], fresh(), [jobRow("d")]);
    await repairJobSchedules();
    expect(upserted()).toEqual(["scheduled-job-d"]);
  });

  it("removes a delayed tick whose schedule is gone", async () => {
    redis.zrange.mockResolvedValueOnce(["repeat:scheduled-job-gone:100", "repeat:scheduled-job-a:200"]);
    redis.zscore.mockImplementation(async (_key: string, member: string) => (member === "scheduled-job-a" ? "200" : null));
    selects.push([listed("a")]);
    queue.getJobSchedulers.mockResolvedValue([scheduler("a")]);
    await repairJobSchedules();
    expect(queue.remove.mock.calls).toEqual([["repeat:scheduled-job-gone:100"]]);
  });
});
