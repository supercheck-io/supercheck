/** @jest-environment node */
// Real-Redis upgrade tests: state left by the previous release must migrate to
// exactly one schedule per job/entity. Skipped unless TEST_REDIS_URL is set
// (throwaway Redis only). Every key lives under a random BullMQ prefix.
import { createHash } from "crypto";
import Redis from "ioredis";
import { Queue, type JobsOptions } from "bullmq";
import { CronExpressionParser } from "cron-parser";

jest.mock("bullmq", () => {
  const actual = jest.requireActual("bullmq");
  const prefix = `test-sched-${require("crypto").randomUUID()}`;
  return {
    ...actual,
    __prefix: prefix,
    Queue: class extends actual.Queue {
      constructor(name: string, opts: object) {
        super(name, { ...opts, prefix });
      }
    },
    Worker: class extends actual.Worker {
      constructor(name: string, processor: unknown, opts: object) {
        super(name, processor, { ...opts, prefix, autorun: false });
      }
    },
  };
});

type Row = Record<string, unknown>;
const jobRows: Row[] = [];
let monitorSelects: Row[][] = [];
jest.mock("@/utils/db", () => {
  const schema = jest.requireActual("@/db/schema");
  return {
    db: {
      select: () => ({
        from: (table: unknown) => ({
          where: () => {
            const rows = table === schema.jobs ? jobRows : (monitorSelects.shift() ?? []);
            const result = Promise.resolve(rows);
            return Object.assign(result, { limit: async () => rows, orderBy: () => result });
          },
        }),
      }),
      update: () => ({ set: () => ({ where: async () => undefined }) }),
    },
  };
});
jest.mock("@/lib/monitor-aggregation-service", () => ({ monitorAggregationService: {} }));
jest.mock("./queue", () => ({
  assertExecutionQueueReady: jest.fn(),
  getQueues: jest.fn(),
  DATA_LIFECYCLE_CLEANUP_QUEUE: "data-lifecycle-cleanup",
  DATA_LIFECYCLE_URGENT_QUEUE: "data-lifecycle-urgent",
}));
jest.mock("./scheduler/job-scheduler", () => ({
  jobSchedulerId: (id: string) => `scheduled-job-${id}`,
  JOB_SCHEDULE_TZ: "UTC",
  upsertJobSchedule: (q: Queue, id: string, data: Record<string, unknown>, pattern: string, tz: string) =>
    q.upsertJobScheduler(id, { pattern, tz }, { name: id, data, opts: { removeOnComplete: true, removeOnFail: 100, attempts: 3, backoff: { type: "exponential", delay: 5000 } } }),
  processScheduledJob: jest.fn(),
}));

import { getQueues } from "./queue";
import { initializeMonitorSchedulers, monitorOffsetMs, removeScheduledMonitor, repairMonitorSchedules, scheduleMonitor } from "./monitor-scheduler";
import { initializeJobSchedulers, repairJobSchedules, scheduleJob } from "./job-scheduler";
import { DataLifecycleService, redisCursorStore, type CleanupStrategyConfig } from "./data-lifecycle-service";
import { acquireOwnedLock } from "./cleanup-lock";

const prefix: string = jest.requireMock("bullmq").__prefix;
const suite = process.env.TEST_REDIS_URL ? describe : describe.skip;

suite("scheduler upgrade (real Redis, BullMQ)", () => {
  let redis: Redis;
  let monitorQueue: Queue;
  let jobQueue: Queue;
  let lifecycleQueue: Queue;
  let urgentLifecycleQueue: Queue;
  const services: DataLifecycleService[] = [];

  const clear = async () => {
    const keys = await redis.keys(`${prefix}:*`);
    if (keys.length) await redis.del(...keys);
    await redis.del("job:scheduler:init:lock", "monitor:scheduler:init:lock");
  };

  beforeAll(async () => {
    redis = new Redis(process.env.TEST_REDIS_URL!, { maxRetriesPerRequest: null });
    monitorQueue = new Queue("monitor-scheduler", { connection: redis });
    jobQueue = new Queue("job-scheduler", { connection: redis });
    lifecycleQueue = new Queue("data-lifecycle-cleanup", { connection: redis });
    urgentLifecycleQueue = new Queue("data-lifecycle-urgent", { connection: redis });
    (getQueues as jest.Mock).mockResolvedValue({
      monitorSchedulerQueue: monitorQueue,
      jobSchedulerQueue: jobQueue,
      redisConnection: redis,
    });
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  beforeEach(async () => {
    monitorSelects = [];
    jobRows.length = 0;
    await clear();
  });
  afterEach(async () => {
    await Promise.all(services.splice(0).map((s) => s.shutdown()));
  });
  afterAll(async () => {
    await clear();
    await Promise.all([monitorQueue, jobQueue, lifecycleQueue, urgentLifecycleQueue].map((q) => q.close()));
    await redis.quit();
  });

  // ---- what the previous release wrote ------------------------------------
  /**
   * Stores a legacy repeatable and its next tick as `queue.add(name, data, { repeat })` did in BullMQ 5: an md5 key in
   * the `repeat` set, its options hash and one delayed job. Written directly because BullMQ 6 no longer has `repeat`.
   */
  const addLegacyRepeatable = async (
    queue: Queue, name: string, data: object,
    { repeat, jobId, ...opts }: JobsOptions & { jobId: string; repeat: { pattern?: string; tz?: string; every?: number; offset?: number } },
  ) => {
    const now = Date.now();
    const { pattern, tz, every, offset = 0 } = repeat;
    const next = every ? (Math.floor(now / every) + 1) * every : CronExpressionParser.parse(pattern!, { currentDate: new Date(now), tz }).next().getTime();
    const key = createHash("md5").update(`${name}:${jobId}::${tz ?? ""}:${pattern ?? every}`).digest("hex");
    const tickId = `repeat:${key}:${next}`;
    await redis.zadd(queue.toKey("repeat"), next, key);
    await redis.hset(queue.toKey(`repeat:${key}`), { name, ...(tz && { tz }), ...(pattern ? { pattern } : { every }) });
    const tick = await queue.add(name, data, { ...opts, jobId: tickId, timestamp: now, delay: next - now + offset });
    await redis.hset(queue.toKey(tickId), { rjk: key, opts: JSON.stringify({ ...tick.opts, prevMillis: next, repeat: { ...repeat, jobId, count: 1 } }) });
  };
  /** BullMQ returns undefined for a schedule that is removed while the list is read. */
  const schedules = async (queue: Queue) => (await queue.getJobSchedulers(0, -1, true)).filter((entry) => entry !== undefined);

  const oldScheduleCleanup = async (config: CleanupStrategyConfig) => {
    const existing = (await schedules(lifecycleQueue)).find((j) => j.name === `${config.entityType}-cleanup`);
    if (existing) await lifecycleQueue.removeJobScheduler(existing.key);
    await addLegacyRepeatable(
      lifecycleQueue,
      `${config.entityType}-cleanup`,
      { entityType: config.entityType, scheduledAt: new Date().toISOString(), manual: false, dryRun: false, config },
      { jobId: `${config.entityType}-cleanup-recurring`, repeat: { pattern: config.cronSchedule } },
    );
  };

  const shape = async (q: Queue) =>
    (await schedules(q)).map((j) => ({ name: j.name, pattern: j.pattern, tz: j.tz, next: j.next })).sort((a, b) => a.name.localeCompare(b.name));
  const noImmediateFire = async (q: Queue) => {
    const c = await q.getJobCounts("waiting", "active", "delayed");
    expect(c.waiting + c.active).toBe(0);
    expect(c.delayed).toBeGreaterThan(0);
  };

  describe("data-lifecycle repeat", () => {
    const config = { entityType: "monitor_results", enabled: true, cronSchedule: "0 2 * * *", retentionDays: 30 } as CleanupStrategyConfig;
    const config2 = { entityType: "job_runs", enabled: true, cronSchedule: "30 4 * * *", retentionDays: 30 } as CleanupStrategyConfig;
    const start = async () => {
      const service = new DataLifecycleService([config, config2]);
      services.push(service);
      await service.initialize(redis);
    };

    it("replaces legacy repeatables with one scheduler per entity, keeping pattern and next fire", async () => {
      await oldScheduleCleanup(config);
      await oldScheduleCleanup(config2);
      const before = await shape(lifecycleQueue);
      expect((await schedules(lifecycleQueue)).every((j) => j.key !== j.name)).toBe(true);

      await start();

      const after = await schedules(lifecycleQueue);
      expect(after.map((j) => j.key).sort()).toEqual(["job_runs-cleanup", "monitor_results-cleanup"]);
      expect((await shape(lifecycleQueue)).map(({ name, pattern, next }) => ({ name, pattern, next }))).toEqual(before.map(({ name, pattern, next }) => ({ name, pattern, next })));
      const scheduler = await lifecycleQueue.getJobScheduler("monitor_results-cleanup");
      expect(scheduler?.pattern).toBe("0 2 * * *");
      expect(scheduler?.template?.data).toMatchObject({ entityType: "monitor_results", manual: false, dryRun: false });
      expect((await schedules(lifecycleQueue)).map((j) => j.next).sort()).toEqual(before.map((b) => b.next).sort());
      await noImmediateFire(lifecycleQueue);
      expect(await lifecycleQueue.getJobCounts("delayed")).toMatchObject({ delayed: 2 });
    });

    it("second start is a no-op", async () => {
      await start();
      const first = await shape(lifecycleQueue);
      await services.pop()!.shutdown();
      await start();
      expect(await shape(lifecycleQueue)).toEqual(first);
      expect(await lifecycleQueue.getJobCounts("delayed", "waiting")).toMatchObject({ delayed: 2, waiting: 0 });
    });

    it("old replica start after a new one leaves one schedule per entity, and the next new start converges", async () => {
      await start();
      await oldScheduleCleanup(config); // old code finds our scheduler by name, removes it, adds its legacy repeatable
      await oldScheduleCleanup(config2);
      const names = (await schedules(lifecycleQueue)).map((j) => j.name).sort();
      expect(names).toEqual(["job_runs-cleanup", "monitor_results-cleanup"]);

      await start();
      const after = await schedules(lifecycleQueue);
      expect(after.map((j) => j.key).sort()).toEqual(["job_runs-cleanup", "monitor_results-cleanup"]);
      expect(await lifecycleQueue.getJobCounts("delayed", "waiting")).toMatchObject({ delayed: 2, waiting: 0 });
    });

    it("converges when old and new starts run concurrently", async () => {
      await oldScheduleCleanup(config);
      await Promise.all([oldScheduleCleanup(config), oldScheduleCleanup(config2), start()]);
      await start();
      const after = await schedules(lifecycleQueue);
      expect(after.map((j) => j.key).sort()).toEqual(["job_runs-cleanup", "monitor_results-cleanup"]);
    });
  });

  describe("urgent lifecycle queue", () => {
    const sweep = { entityType: "deletion_sweep", enabled: true, cronSchedule: "*/2 * * * *" } as CleanupStrategyConfig;
    const results = { entityType: "monitor_results", enabled: true, cronSchedule: "10 * * * *" } as CleanupStrategyConfig;
    const start = async () => {
      const service = new DataLifecycleService([sweep, results]);
      services.push(service);
      await service.initialize(redis);
    };
    const keys = async (q: Queue) => (await schedules(q)).map((j) => j.key).sort();

    it("moves an urgent schedule the previous release kept on the heavy queue, from a scheduler or a legacy repeatable", async () => {
      await lifecycleQueue.upsertJobScheduler("deletion_sweep-cleanup", { pattern: "*/2 * * * *" }, { name: "deletion_sweep-cleanup", data: { entityType: "deletion_sweep" } });
      await start();
      expect(await keys(lifecycleQueue)).toEqual(["monitor_results-cleanup"]);
      expect(await keys(urgentLifecycleQueue)).toEqual(["deletion_sweep-cleanup"]);

      await oldScheduleCleanup(sweep); // an old replica re-adds its legacy repeatable on the heavy queue
      await start();
      expect(await keys(lifecycleQueue)).toEqual(["monitor_results-cleanup"]);
      expect(await keys(urgentLifecycleQueue)).toEqual(["deletion_sweep-cleanup"]);
    });
  });

  describe("owned cleanup lock (real Redis scripts)", () => {
    const key = `${prefix}:cleanup:test:lock`;
    const options = { ttlMs: 60_000, renewEveryMs: 50 };

    it("renews its own key, leaves a foreign token alone and deletes only its own key", async () => {
      const lock = (await acquireOwnedLock(redis, key, options))!;
      expect(await acquireOwnedLock(redis, key, options)).toBeNull();
      await redis.pexpire(key, 1_000);
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(await redis.pttl(key)).toBeGreaterThan(30_000);
      expect(lock.signal.aborted).toBe(false);

      await redis.set(key, "foreign", "PX", 60_000);
      jest.spyOn(console, "error").mockImplementation(() => {});
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(lock.signal.aborted).toBe(true);
      await lock.release();
      expect(await redis.get(key)).toBe("foreign");
      await redis.del(key);

      const own = (await acquireOwnedLock(redis, key, options))!;
      await own.release();
      expect(await redis.exists(key)).toBe(0);
    });

    it("writes the resume cursor only while holding the lock", async () => {
      const cursorKey = `${prefix}:cleanup:test:cursor`;
      const lock = (await acquireOwnedLock(redis, key, options))!;
      const store = redisCursorStore(redis, lock);
      await store.set(cursorKey, "org-1");
      expect(await redis.get(cursorKey)).toBe("org-1");
      expect(await redis.ttl(cursorKey)).toBeGreaterThan(6 * 24 * 3600);

      await redis.set(key, "successor", "PX", 60_000); // another owner took over
      await store.set(cursorKey, "org-0");
      await store.set(cursorKey, null);
      expect(await redis.get(cursorKey)).toBe("org-1");

      await redis.set(key, lock.token, "PX", 60_000);
      await store.set(cursorKey, null);
      expect(await redis.exists(cursorKey)).toBe(0);
      jest.spyOn(console, "error").mockImplementation(() => {});
      await lock.release();
    });
  });

  const M_ENABLED = "11111111-1111-1111-1111-111111111111";
  const M_DELETED = "22222222-2222-2222-2222-222222222222";
  const M_DISABLED = "33333333-3333-3333-3333-333333333333";
  const M_PAUSED = "55555555-5555-5555-5555-555555555555";
  const J = "66666666-6666-6666-6666-666666666666";
  const FIVE_MIN = 300_000;
  const monitorRow = (id: string, over: Row = {}) => ({ id, projectId: "p", type: "http_request", target: "t", config: {}, frequencyMinutes: 5, enabled: true, status: "up", deletingAt: null, scheduledJobId: id, ...over });

  // ---- what the previous release wrote: a legacy repeatable, the offset shifted back one interval when past ----
  const oldScheduleMonitor = (id: string, every = FIVE_MIN) => {
    const hash = createHash("sha1").update(id).digest().readUInt32BE(0) % every;
    const offset = hash > Date.now() % every ? hash - every : hash;
    return addLegacyRepeatable(monitorQueue, `scheduled-monitor-${id}`, { monitorId: id }, { repeat: { every, offset }, removeOnComplete: true, removeOnFail: 100, jobId: `scheduled-monitor-${id}` });
  };
  /** The previous release's scheduleMonitor on an edit: scan, remove every match (also our scheduler), add a legacy repeatable. */
  const oldEditMonitor = async (id: string) => {
    for (const job of await schedules(monitorQueue)) if (job.key.includes(id) || job.name === `scheduled-monitor-${id}`) await monitorQueue.removeJobScheduler(job.key);
    await oldScheduleMonitor(id);
  };
  const oldScheduleJob = (id: string, pattern = "0 * * * *") =>
    addLegacyRepeatable(jobQueue, `scheduled-job-${id}`, { jobId: id }, { repeat: { pattern, tz: "UTC" }, removeOnComplete: true, removeOnFail: 100, jobId: `scheduled-job-${id}`, attempts: 3, backoff: { type: "exponential", delay: 5000 } });
  const entries = async (q: Queue) => (await q.getJobSchedulers()).map((e) => ({ key: e.key, name: e.name, every: e.every, pattern: e.pattern, next: e.next }));
  const delayedIds = async (q: Queue) => (await q.getDelayed()).map((j) => j.id).sort();

  describe("monitor job schedulers", () => {
    it("migrates a legacy repeatable to one scheduler on the same series, without an extra or immediate check", async () => {
      await oldScheduleMonitor(M_ENABLED);
      const [legacyTick] = await monitorQueue.getDelayed();
      const legacyFireAt = legacyTick.timestamp + legacyTick.delay; // the legacy zset score is the slot start, not the fire time
      monitorSelects = [[monitorRow(M_ENABLED)], [monitorRow(M_ENABLED)], [monitorRow(M_ENABLED)]];
      await expect(initializeMonitorSchedulers()).resolves.toMatchObject({ success: true, scheduled: 1 });
      const after = await entries(monitorQueue);
      expect(after).toEqual([{ key: `scheduled-monitor-${M_ENABLED}`, name: `scheduled-monitor-${M_ENABLED}`, every: FIVE_MIN, pattern: undefined, next: legacyFireAt }]);
      expect(await delayedIds(monitorQueue)).toEqual([`repeat:scheduled-monitor-${M_ENABLED}:${legacyFireAt}`]);
      await noImmediateFire(monitorQueue);
      expect((await monitorQueue.getJobScheduler(`scheduled-monitor-${M_ENABLED}`))?.offset).toBe(monitorOffsetMs(M_ENABLED, FIVE_MIN));

      // A second start finds it current and leaves it as it is.
      monitorSelects = [[monitorRow(M_ENABLED)], [monitorRow(M_ENABLED)]];
      await initializeMonitorSchedulers();
      expect(await entries(monitorQueue)).toEqual(after);
      expect(await delayedIds(monitorQueue)).toEqual([`repeat:scheduled-monitor-${M_ENABLED}:${legacyFireAt}`]);
    });

    it("removes deleted, disabled and paused monitors' legacy repeatables, keeps an unrecorded enabled one", async () => {
      await Promise.all([M_ENABLED, M_DELETED, M_DISABLED, M_PAUSED].map((id) => oldScheduleMonitor(id)));
      monitorSelects = [
        [monitorRow(M_ENABLED, { scheduledJobId: null }), monitorRow(M_DISABLED, { enabled: false }), monitorRow(M_PAUSED, { status: "paused" })],
        [], // no active monitors to re-schedule (the enabled one is scheduled by its own write path)
      ];
      await initializeMonitorSchedulers();
      expect((await schedules(monitorQueue)).map((j) => j.name)).toEqual([`scheduled-monitor-${M_ENABLED}`]);
      expect(await redis.exists("monitor:scheduler:init:lock")).toBe(0); // released after success
    });

    it("an old replica's edit after the migration is folded back into one scheduler by the next schedule and repair", async () => {
      monitorSelects = [[]];
      await scheduleMonitor({ monitorId: M_ENABLED, frequencyMinutes: 5, jobData: { monitorId: M_ENABLED, type: "http_request", target: "t" } as never });
      // The previous release sees the scheduler as a repeatable of the monitor (name and cadence).
      expect((await schedules(monitorQueue)).map((j) => ({ name: j.name, every: Number(j.every) }))).toEqual([{ name: `scheduled-monitor-${M_ENABLED}`, every: FIVE_MIN }]);
      await oldEditMonitor(M_ENABLED);
      expect((await entries(monitorQueue)).map((e) => e.key)).not.toContain(`scheduled-monitor-${M_ENABLED}`);

      monitorSelects = [[]];
      await scheduleMonitor({ monitorId: M_ENABLED, frequencyMinutes: 5, jobData: { monitorId: M_ENABLED, type: "http_request", target: "t" } as never });
      expect((await entries(monitorQueue)).map((e) => e.key)).toContain(`scheduled-monitor-${M_ENABLED}`);

      // The repair sweep removes the old replica's repeatable, and one at another cadence.
      await oldScheduleMonitor(M_ENABLED, 60_000);
      monitorSelects = [[monitorRow(M_ENABLED)], [monitorRow(M_ENABLED)]];
      await repairMonitorSchedules();
      expect((await entries(monitorQueue)).map((e) => e.key)).toEqual([`scheduled-monitor-${M_ENABLED}`]);
      expect(await monitorQueue.getJobCounts("delayed")).toMatchObject({ delayed: 1 });
    });

    it("unschedules with the next delayed tick, and repair drops a delayed tick whose schedule is gone", async () => {
      monitorSelects = [[]];
      await scheduleMonitor({ monitorId: M_ENABLED, frequencyMinutes: 5, jobData: { monitorId: M_ENABLED, type: "http_request", target: "t" } as never });
      await expect(removeScheduledMonitor(M_ENABLED)).resolves.toBe(true);
      await expect(removeScheduledMonitor(M_ENABLED)).resolves.toBe(false);
      expect(await monitorQueue.getJobCounts("delayed")).toMatchObject({ delayed: 0 });

      monitorSelects = [[]];
      await scheduleMonitor({ monitorId: M_DELETED, frequencyMinutes: 5, jobData: { monitorId: M_DELETED, type: "http_request", target: "t" } as never });
      await redis.zrem(`${prefix}:monitor-scheduler:repeat`, `scheduled-monitor-${M_DELETED}`); // a zombie tick
      monitorSelects = [[]];
      await repairMonitorSchedules();
      expect(await monitorQueue.getJobCounts("delayed")).toMatchObject({ delayed: 0 });
    });
  });

  describe("job schedulers", () => {
    const row = { id: J, name: "Job", cron: "0 * * * *", cronSchedule: "0 * * * *", scheduledJobId: J, projectId: "p", organizationId: "o", deletingAt: null };

    it("migrates a legacy cron repeatable to one scheduler with the same next fire; repair removes an old replica's re-add", async () => {
      await oldScheduleJob(J);
      const [before] = await schedules(jobQueue);
      jobRows.push(row);
      await expect(initializeJobSchedulers()).resolves.toMatchObject({ success: true, initialized: 1 });
      const after = await entries(jobQueue);
      expect(after).toEqual([{ key: `scheduled-job-${J}`, name: `scheduled-job-${J}`, every: undefined, pattern: "0 * * * *", next: before.next }]);
      await noImmediateFire(jobQueue);
      expect((await jobQueue.getJobScheduler(`scheduled-job-${J}`))?.tz).toBe("UTC");

      await initializeJobSchedulers(); // current: untouched
      expect(await entries(jobQueue)).toEqual(after);

      await oldScheduleJob(J); // an old replica's save adds the legacy repeatable again
      await scheduleJob({ name: "Job", cron: "0 * * * *", jobId: J });
      expect(await entries(jobQueue)).toHaveLength(2);
      await expect(repairJobSchedules()).resolves.toEqual({ repaired: 0, failed: 0 });
      expect((await entries(jobQueue)).map((e) => e.key)).toEqual([`scheduled-job-${J}`]);
      expect(await jobQueue.getJobCounts("delayed")).toMatchObject({ delayed: 1 });
    });
  });
});
