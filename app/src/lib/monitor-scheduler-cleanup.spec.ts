/** @jest-environment node */
const redis = { ping: jest.fn(), set: jest.fn(), eval: jest.fn(), zrange: jest.fn(), zscore: jest.fn(), hget: jest.fn(), exists: jest.fn() };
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
const selects: unknown[][] = [];
const updates: unknown[] = [];
const events: string[] = [];

jest.mock("@/utils/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => {
          events.push("select");
          const rows = Promise.resolve(selects.shift() ?? []);
          return Object.assign(rows, { orderBy: () => rows, limit: () => rows });
        },
      }),
    }),
    update: () => ({ set: (v: unknown) => ({ where: async () => void updates.push(v) }) }),
  },
}));
jest.mock("./queue", () => ({ getQueues: async () => ({ monitorSchedulerQueue: queue }) }));

import { initializeMonitorSchedulers, monitorOffsetMs, repairMonitorSchedules, startMonitorScheduleRepair } from "./monitor-scheduler";

const A = "11111111-1111-1111-1111-111111111111";
const B = "22222222-2222-2222-2222-222222222222";
const C = "33333333-3333-3333-3333-333333333333";
const D = "44444444-4444-4444-4444-444444444444";
const E = "55555555-5555-5555-5555-555555555555";
const activeRow = (id: string, frequencyMinutes = 1) => ({ id, projectId: "p", type: "http_request", target: "t", config: {}, frequencyMinutes, enabled: true, status: "up", deletingAt: null, scheduledJobId: id });
const orphanRow = (id: string, over: Record<string, unknown> = {}) => ({ id, enabled: true, status: "up", scheduledJobId: id, type: "http_request", frequencyMinutes: 1, deletingAt: null, ...over });
/** A current job scheduler as BullMQ returns it. */
const scheduler = (id: string, minutes = 1, over: Record<string, unknown> = {}) => {
  const every = minutes * 60_000;
  return { key: `scheduled-monitor-${id}`, name: `scheduled-monitor-${id}`, every, offset: monitorOffsetMs(id, every), next: Date.now() + 10_000, ...over };
};
/** A legacy repeatable of the previous release: md5 key, same job name. */
const legacy = (id: string, minutes = 1, key = `md5:${id}`) => ({ key, name: `scheduled-monitor-${id}`, every: minutes * 60_000, next: Date.now() + 10_000 });
const upserted = () => queue.upsertJobScheduler.mock.calls.map(([id]) => id).sort();

beforeEach(() => {
  jest.resetAllMocks();
  selects.length = 0;
  updates.length = 0;
  events.length = 0;
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  redis.ping.mockResolvedValue("PONG");
  redis.set.mockResolvedValue("OK");
  redis.eval.mockResolvedValue(1);
  redis.zrange.mockResolvedValue([]);
  redis.zscore.mockResolvedValue(null);
  redis.hget.mockResolvedValue(null);
  redis.exists.mockResolvedValue(0);
  queue.getJobState.mockResolvedValue("unknown");
  queue.getJobSchedulers.mockResolvedValue([]);
  // The lost-tick re-check reads the scheduler again: by default it has not moved since the scan.
  queue.getJobScheduler.mockImplementation(async (key: string) => ((await queue.getJobSchedulers()) as { key: string }[]).find((entry) => entry.key === key));
  queue.removeJobScheduler.mockResolvedValue(true);
  queue.removeRepeatableByKey.mockResolvedValue(true);
  queue.removeRepeatable.mockResolvedValue(false);
  queue.remove.mockResolvedValue(1);
});

describe("orphaned schedule cleanup", () => {
  it("keeps the scheduler of an enabled monitor whose scheduledJobId is not written yet", async () => {
    queue.getJobSchedulers.mockResolvedValue([scheduler(A)]);
    selects.push([orphanRow(A, { scheduledJobId: null })]);
    await initializeMonitorSchedulers();
    expect(queue.removeJobScheduler).not.toHaveBeenCalled();
  });

  it("removes schedulers of deleted, deleting, disabled and differently scheduled monitors only", async () => {
    queue.getJobSchedulers.mockResolvedValue([scheduler(A), scheduler(B), scheduler(C), scheduler(D), scheduler(E)]);
    selects.push([
      orphanRow(A), // same id: keep
      orphanRow(B, { enabled: false }),
      orphanRow(C, { scheduledJobId: "other" }),
      orphanRow(E, { deletingAt: new Date() }),
      // D has no row: deleted
    ]);
    await initializeMonitorSchedulers();
    expect(queue.removeJobScheduler.mock.calls.map(([key]) => key).sort()).toEqual(
      [B, C, D, E].map((id) => `scheduled-monitor-${id}`).sort(),
    );
  });

  it("removes the scheduler of a paused monitor and a stray heartbeat schedule", async () => {
    queue.getJobSchedulers.mockResolvedValue([scheduler(A), scheduler(B)]);
    selects.push([orphanRow(A, { status: "paused" }), orphanRow(B, { type: "heartbeat" })]);
    await initializeMonitorSchedulers();
    expect(queue.removeJobScheduler.mock.calls.map(([key]) => key).sort()).toEqual([`scheduled-monitor-${A}`, `scheduled-monitor-${B}`]);
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });

  it("re-adds a monitor resumed between the cleanup read and its removal: the active read runs after removal", async () => {
    queue.getJobSchedulers.mockResolvedValue([scheduler(A)]);
    queue.removeJobScheduler.mockImplementation(async () => void events.push("remove"));
    queue.upsertJobScheduler.mockImplementation(async () => void events.push("upsert"));
    selects.push(
      [orphanRow(A, { status: "paused" })], // cleanup saw it paused
      [activeRow(A)], // resume committed
      [activeRow(A)], // per-monitor re-read
    );
    await initializeMonitorSchedulers();
    expect(events).toEqual(["select", "remove", "select", "select", "upsert"]);
  });

  it("releases its tokenised lock with compare-and-delete, also when no monitor is active", async () => {
    await initializeMonitorSchedulers();
    const [script, , key, token] = redis.eval.mock.calls[0];
    expect(script).toContain("redis.call('get'");
    expect(key).toBe("monitor:scheduler:init:lock");
    expect(redis.set).toHaveBeenCalledWith(key, token, "EX", 120, "NX");
  });

  it("leaves schedules whose name is not a monitor schedule alone and skips the lookup when none exist", async () => {
    queue.getJobSchedulers.mockResolvedValue([{ name: "something-else", key: "k" }]);
    await initializeMonitorSchedulers();
    expect(events).toEqual(["select"]); // only the active-monitor query
    expect(queue.removeJobScheduler).not.toHaveBeenCalled();
    expect(queue.removeRepeatableByKey).not.toHaveBeenCalled();
  });

  it("does not touch the queue when another replica holds the init lock", async () => {
    redis.set.mockResolvedValue(null);
    await expect(initializeMonitorSchedulers()).resolves.toEqual({ success: true, scheduled: 0, failed: 0 });
    expect(queue.getJobSchedulers).not.toHaveBeenCalled();
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });

  it("takes the lock before scanning, and a failed scan still schedules every active monitor", async () => {
    queue.getJobSchedulers.mockImplementation(async () => {
      events.push("scan");
      throw new Error("redis down");
    });
    redis.set.mockImplementation(async () => {
      events.push("lock");
      return "OK";
    });
    selects.push([activeRow(A)], [activeRow(A)]);
    await expect(initializeMonitorSchedulers()).resolves.toMatchObject({ success: true, scheduled: 1 });
    expect(events.slice(0, 2)).toEqual(["lock", "scan"]);
    expect(upserted()).toEqual([`scheduled-monitor-${A}`]);
  });

  it("chunks the monitor lookup of a large fleet", async () => {
    const ids = Array.from({ length: 1001 }, (_, n) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`);
    queue.getJobSchedulers.mockResolvedValue(ids.map((id) => scheduler(id)));
    selects.push(ids.slice(0, 1000).map((id) => orphanRow(id)), [orphanRow(ids[1000])]);
    await initializeMonitorSchedulers();
    expect(events.slice(0, 3)).toEqual(["select", "select", "select"]); // two chunks, then the active list
    expect(queue.removeJobScheduler).not.toHaveBeenCalled();
  });
});

describe("migration from legacy repeatables", () => {
  it("upserts the scheduler of an active monitor that only has a legacy repeatable, then removes the legacy one", async () => {
    queue.getJobSchedulers.mockResolvedValue([legacy(A, 5)]);
    queue.upsertJobScheduler.mockImplementation(async () => void events.push("upsert"));
    queue.removeRepeatableByKey.mockImplementation(async () => void events.push("remove-legacy"));
    selects.push([orphanRow(A)], [activeRow(A)], [activeRow(A)]);
    await expect(initializeMonitorSchedulers()).resolves.toEqual({ success: true, scheduled: 1, failed: 0 });
    const [id, repeat, template] = queue.upsertJobScheduler.mock.calls[0];
    expect(id).toBe(`scheduled-monitor-${A}`);
    expect(repeat).toEqual({ every: 60_000, offset: monitorOffsetMs(A, 60_000) });
    expect(template).toMatchObject({ name: `scheduled-monitor-${A}`, opts: { removeOnComplete: true, removeOnFail: 100 } });
    expect(events.filter((e) => e !== "select")).toEqual(["upsert", "remove-legacy"]); // never unscheduled in between
    expect(queue.removeRepeatableByKey).toHaveBeenCalledWith(`md5:${A}`);
  });

  it("removes a legacy repeatable next to an existing scheduler in the cleanup, and one of a paused monitor", async () => {
    queue.getJobSchedulers.mockResolvedValue([scheduler(A), legacy(A, 5), legacy(B)]);
    selects.push([orphanRow(A), orphanRow(B, { status: "paused" })], [activeRow(A)]);
    await initializeMonitorSchedulers();
    expect(queue.removeRepeatableByKey.mock.calls.map(([key]) => key).sort()).toEqual([`md5:${A}`, `md5:${B}`]);
    expect(queue.removeJobScheduler).not.toHaveBeenCalled();
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled(); // A's scheduler is current
  });

  it("keeps the legacy repeatable next to a lost scheduler until the re-upsert, and still reports success when its removal fails", async () => {
    queue.getJobSchedulers.mockResolvedValue([scheduler(A, 1, { next: Date.now() - 10 * 60_000 }), legacy(A, 5)]);
    queue.upsertJobScheduler.mockImplementation(async () => void events.push("upsert"));
    queue.removeRepeatableByKey.mockImplementation(async () => {
      events.push("remove-legacy");
      throw new Error("redis down");
    });
    selects.push([orphanRow(A)], [activeRow(A)], [activeRow(A)]);
    await expect(initializeMonitorSchedulers()).resolves.toEqual({ success: true, scheduled: 1, failed: 0 });
    expect(events.filter((e) => e !== "select")).toEqual(["upsert", "remove-legacy"]);
  });
});

describe("init skips schedules that are already correct", () => {
  it("leaves a current scheduler alone without a re-read", async () => {
    queue.getJobSchedulers.mockResolvedValue([scheduler(A), scheduler(B, 5, { offset: 1 })]);
    selects.push([orphanRow(A), orphanRow(B, { frequencyMinutes: 1, type: "synthetic_test" })], [activeRow(A), { ...activeRow(B), type: "synthetic_test" }]);
    // B is a synthetic monitor below the floor: 5 min is its cadence, but its offset is wrong.
    selects.push([{ ...activeRow(B), type: "synthetic_test" }]);
    await initializeMonitorSchedulers();
    expect(upserted()).toEqual([`scheduled-monitor-${B}`]);
    expect(queue.upsertJobScheduler.mock.calls[0][1].every).toBe(5 * 60_000);
  });

  it("re-upserts a scheduler whose next tick is past due or whose cadence changed", async () => {
    queue.getJobSchedulers.mockResolvedValue([scheduler(A, 1, { next: Date.now() - 6 * 60_000 }), scheduler(B, 5), scheduler(C, 1, { next: Date.now() - 60_000 })]);
    selects.push([orphanRow(A), orphanRow(B), orphanRow(C)], [activeRow(A), activeRow(B, 1), activeRow(C)], [activeRow(A)], [activeRow(B, 1)]);
    await initializeMonitorSchedulers();
    expect(upserted()).toEqual([`scheduled-monitor-${A}`, `scheduled-monitor-${B}`]); // C is only a minute late
  });

  it("leaves a past-due scheduler whose tick is still waiting (the scheduler worker is behind, not lost)", async () => {
    const next = Date.now() - 10 * 60_000;
    queue.getJobSchedulers.mockResolvedValue([scheduler(A, 1, { next })]);
    queue.getJobState.mockImplementation(async (id: string) => (id === `repeat:scheduled-monitor-${A}:${next}` ? "waiting" : "unknown"));
    selects.push([orphanRow(A)], [activeRow(A)]);
    await initializeMonitorSchedulers();
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });

  it("treats a past-due scheduler whose tick was kept as failed as lost (the next tick was never created)", async () => {
    const next = Date.now() - 10 * 60_000;
    queue.getJobSchedulers.mockResolvedValue([scheduler(A, 1, { next })]);
    queue.getJobState.mockResolvedValue("failed");
    selects.push([orphanRow(A)], [activeRow(A)], [activeRow(A)]);
    await initializeMonitorSchedulers();
    expect(upserted()).toEqual([`scheduled-monitor-${A}`]);
  });
});

describe("orphaned delayed ticks", () => {
  it("removes a delayed scheduler tick whose schedule is gone and keeps a live schedule's retry", async () => {
    redis.zrange.mockResolvedValueOnce([`repeat:scheduled-monitor-${A}:100`, `repeat:scheduled-monitor-${B}:200`, "plain-job"]);
    redis.zscore.mockImplementation(async (_key: string, member: string) => (member === `scheduled-monitor-${B}` ? "300" : null));
    await initializeMonitorSchedulers();
    expect(queue.remove.mock.calls).toEqual([[`repeat:scheduled-monitor-${A}:100`]]);
  });

  it("keeps going when BullMQ refuses to remove one tick (it became a live scheduler's current tick)", async () => {
    redis.zrange.mockResolvedValueOnce([`repeat:scheduled-monitor-${A}:100`, `repeat:scheduled-monitor-${B}:200`]);
    queue.remove.mockRejectedValueOnce(new Error("-8")).mockResolvedValueOnce(1);
    await initializeMonitorSchedulers();
    expect(queue.remove).toHaveBeenCalledTimes(2);
  });

  it("checks a tick's stored repeat key, not its id", async () => {
    redis.zrange.mockResolvedValueOnce(["repeat:hashed:100"]);
    redis.hget.mockResolvedValue("name:id::tz:every");
    redis.zscore.mockImplementation(async (_key: string, member: string) => (member === "name:id::tz:every" ? "100" : null));
    await initializeMonitorSchedulers();
    expect(queue.remove).not.toHaveBeenCalled();
  });
});

describe("init sync against concurrent edits", () => {
  it("schedules from the current row when the frequency changed after the active list was read", async () => {
    selects.push([activeRow(A, 1)], [activeRow(A, 15)]);
    await initializeMonitorSchedulers();
    expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(1);
    expect(queue.upsertJobScheduler.mock.calls[0][1].every).toBe(15 * 60_000);
  });

  it("does not schedule a monitor paused, disabled or being deleted after the list was read", async () => {
    selects.push([activeRow(A), activeRow(B), activeRow(C)], [{ ...activeRow(A), status: "paused" }], [{ ...activeRow(B), enabled: false }], [{ ...activeRow(C), deletingAt: new Date() }]);
    await initializeMonitorSchedulers();
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });

  it("does not schedule a monitor that was marked for deletion after the list was read", async () => {
    selects.push([activeRow(A)], [{ ...activeRow(A), deletingAt: new Date() }]);
    await initializeMonitorSchedulers();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("renews the init lock during a long sync and stops when it was lost", async () => {
    jest.useFakeTimers({ now: 0 });
    try {
      selects.push([activeRow(A), activeRow(B), activeRow(C)], [activeRow(A)], [activeRow(B)], [activeRow(C)]);
      queue.upsertJobScheduler.mockImplementation(async () => void jest.setSystemTime(Date.now() + 31_000));
      await expect(initializeMonitorSchedulers()).resolves.toMatchObject({ scheduled: 3 });
      const renewal = redis.eval.mock.calls.find(([script]) => String(script).includes("expire"));
      expect(renewal?.slice(2, 3)).toEqual(["monitor:scheduler:init:lock"]);
      expect(renewal?.[4]).toBe(120);

      jest.resetAllMocks();
      redis.ping.mockResolvedValue("PONG");
      redis.set.mockResolvedValue("OK");
      redis.eval.mockResolvedValue(0);
      redis.zrange.mockResolvedValue([]);
      queue.removeRepeatable.mockResolvedValue(false);
      queue.getJobSchedulers.mockResolvedValue([]);
      selects.push([activeRow(A), activeRow(B)], [activeRow(A)]);
      queue.upsertJobScheduler.mockImplementation(async () => void jest.setSystemTime(Date.now() + 31_000));
      await expect(initializeMonitorSchedulers()).resolves.toEqual({ success: false, scheduled: 1, failed: 1 });
      expect(queue.upsertJobScheduler).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it("survives a renewal eval error by retrying the whole init", async () => {
    jest.useFakeTimers({ now: 0 });
    try {
      selects.push([activeRow(A), activeRow(B)], [activeRow(A)]);
      queue.upsertJobScheduler.mockImplementation(async () => void jest.setSystemTime(Date.now() + 31_000));
      redis.eval.mockRejectedValueOnce(new Error("redis down")); // renewal
      redis.eval.mockResolvedValue(1);
      const pending = initializeMonitorSchedulers();
      await jest.advanceTimersByTimeAsync(10_000);
      await expect(pending).resolves.toBeDefined();
      expect(redis.set).toHaveBeenCalledTimes(2); // first attempt aborted, second re-acquired the lock
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("periodic repair sweep", () => {
  it("reschedules enabled monitors with no scheduledJobId or no scheduler, and leaves healthy ones alone", async () => {
    queue.getJobSchedulers.mockResolvedValue([scheduler(A)]);
    selects.push(
      [orphanRow(A)], // orphan check: A keeps its scheduler
      [activeRow(A), { ...activeRow(B), scheduledJobId: null }, activeRow(C)], // active list
      [activeRow(B)], // re-read of B (null scheduledJobId)
      [activeRow(C)], // re-read of C (scheduler lost)
    );
    await expect(repairMonitorSchedules()).resolves.toEqual({ repaired: 2, failed: 0 });
    expect(upserted()).toEqual([`scheduled-monitor-${B}`, `scheduled-monitor-${C}`]);
    expect(updates).toHaveLength(2);
    expect(queue.getJobSchedulers).toHaveBeenCalledTimes(1); // one scan per sweep, none per monitor
  });

  it("skips a monitor paused between the list and the re-read, and counts a failing one without stopping", async () => {
    queue.upsertJobScheduler.mockRejectedValueOnce(new Error("redis blip"));
    selects.push([activeRow(A), activeRow(B), activeRow(C)], [activeRow(A)], [{ ...activeRow(B), status: "paused" }], [activeRow(C)]);
    await expect(repairMonitorSchedules()).resolves.toEqual({ repaired: 1, failed: 1 });
  });

  it("skips and does not touch the queue while another holder has the lock", async () => {
    redis.set.mockResolvedValue(null);
    await expect(repairMonitorSchedules()).resolves.toEqual({ repaired: 0, failed: 0, skipped: true });
    expect(queue.getJobSchedulers).not.toHaveBeenCalled();
  });

  it("repairs at most one bounded batch per sweep and releases the lock", async () => {
    const ids = Array.from({ length: 150 }, (_, n) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`);
    selects.push(ids.map((id) => ({ ...activeRow(id), scheduledJobId: null })), ...ids.slice(0, 100).map((id) => [activeRow(id)]));
    await expect(repairMonitorSchedules()).resolves.toEqual({ repaired: 100, failed: 0 });
    expect(redis.eval).toHaveBeenCalledTimes(1);
  });

  it("skips a monitor whose frequency became 0, or that was deleted, by the re-read", async () => {
    selects.push([{ ...activeRow(A), scheduledJobId: null }, { ...activeRow(B), scheduledJobId: null }], [{ ...activeRow(A), frequencyMinutes: 0 }], []);
    await expect(repairMonitorSchedules()).resolves.toEqual({ repaired: 0, failed: 0 });
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });

  it("skips a monitor marked for deletion between the list and the re-read", async () => {
    queue.getRepeatableJobs.mockResolvedValue([]);
    selects.push([{ id: A, scheduledJobId: null }], [{ ...activeRow(A), deletingAt: new Date() }]);
    await expect(repairMonitorSchedules()).resolves.toEqual({ repaired: 0, failed: 0 });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("stops the batch once the time budget is spent and says how many were left", async () => {
    jest.useFakeTimers({ now: 0 });
    try {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      queue.upsertJobScheduler.mockImplementation(async () => void jest.setSystemTime(Date.now() + 30_000));
      selects.push([A, B, C].map((id) => ({ ...activeRow(id), scheduledJobId: null })), [activeRow(A)], [activeRow(B)], [activeRow(C)]);
      await expect(repairMonitorSchedules()).resolves.toEqual({ repaired: 2, failed: 0 });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("1 monitor(s) left"));
    } finally {
      jest.useRealTimers();
    }
  });

  it("rotates past rows that keep failing so they cannot starve the rest", async () => {
    const ids = Array.from({ length: 101 }, (_, n) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`);
    queue.upsertJobScheduler.mockRejectedValue(new Error("always fails"));
    selects.push(ids.map((id) => ({ ...activeRow(id), scheduledJobId: null })), ...ids.slice(0, 100).map((id) => [activeRow(id)]));
    await expect(repairMonitorSchedules()).resolves.toEqual({ repaired: 0, failed: 100 });
    queue.upsertJobScheduler.mockReset();
    selects.push(ids.map((id) => ({ ...activeRow(id), scheduledJobId: null })), [activeRow(ids[100])]);
    await expect(repairMonitorSchedules()).resolves.toMatchObject({ repaired: 1 });
    expect(queue.upsertJobScheduler.mock.calls[0][0]).toBe(`scheduled-monitor-${ids[100]}`);
  });

  it("starts only one timer per process", () => {
    jest.useFakeTimers();
    const g = globalThis as { __monitorRepairTimer?: ReturnType<typeof setInterval> };
    delete g.__monitorRepairTimer;
    try {
      startMonitorScheduleRepair();
      const first = g.__monitorRepairTimer;
      startMonitorScheduleRepair();
      expect(g.__monitorRepairTimer).toBe(first);
      expect(jest.getTimerCount()).toBe(1);
    } finally {
      clearInterval(g.__monitorRepairTimer);
      delete g.__monitorRepairTimer;
      jest.useRealTimers();
    }
  });

  it("does not schedule a heartbeat row", async () => {
    selects.push([{ ...activeRow(A), scheduledJobId: null }], [{ ...activeRow(A), type: "heartbeat" }]);
    await expect(repairMonitorSchedules()).resolves.toEqual({ repaired: 0, failed: 0 });
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });
});
