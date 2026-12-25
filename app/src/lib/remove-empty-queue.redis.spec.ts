/** @jest-environment node */
// Real-Redis tests. Skipped unless TEST_REDIS_URL is set (throwaway Redis only). Every key lives under a random prefix.
import { randomUUID } from "node:crypto";
import Redis from "ioredis";
import { Queue, Worker } from "bullmq";

jest.mock("bullmq", () => jest.requireActual("bullmq"));
jest.mock("ioredis", () => jest.requireActual("ioredis"));

import { LIVE_JOB_TYPES, removeQueueIfEmpty } from "./remove-empty-queue";

const suite = process.env.TEST_REDIS_URL ? describe : describe.skip;

suite("removeQueueIfEmpty (real Redis)", () => {
  const prefix = `test-remove-${randomUUID()}`;
  let redis: Redis;
  let queue: Queue;

  beforeAll(() => {
    redis = new Redis(process.env.TEST_REDIS_URL!, { maxRetriesPerRequest: null });
  });
  beforeEach(() => {
    queue = new Queue(`monitor-${randomUUID()}`, { connection: redis, prefix });
  });
  afterEach(async () => {
    await queue.obliterate({ force: true });
    await queue.close();
  });
  afterAll(() => redis.quit());

  const keys = () => redis.keys(`${queue.toKey("")}*`);

  /** Runs every waiting job; "bad" jobs fail. */
  async function finish(jobs: number) {
    const worker = new Worker(queue.name, async (job) => { if (job.name === "bad") throw new Error("no"); }, { connection: redis, prefix, metrics: { maxDataPoints: 10 } });
    let done = 0;
    await new Promise<void>((resolve) => {
      const count = () => { if (++done === jobs) resolve(); };
      worker.on("completed", count);
      worker.on("failed", count);
    });
    await worker.close();
  }

  it("keeps work paused before the BullMQ 6 upgrade visible until resume", async () => {
    const job = await queue.add("legacy", {});
    await queue.pause();
    await redis.rename(queue.toKey("wait"), queue.toKey("paused"));
    expect(await queue.getRanges(LIVE_JOB_TYPES, 0, 249)).toContain(job.id);
    expect(await queue.getJobCounts(...LIVE_JOB_TYPES)).toMatchObject({ paused: 1 });
    expect(await removeQueueIfEmpty(queue, redis)).toBe(false);
    await queue.resume();
    expect(await queue.getRanges(LIVE_JOB_TYPES, 0, 249)).toContain(job.id);
  });

  it("leaves no key behind, finished jobs included", async () => {
    await queue.add("ok", {});
    await (await queue.add("bad", {})).log("line");
    await finish(2);
    expect((await keys()).length).toBeGreaterThan(0);
    expect(await removeQueueIfEmpty(queue, redis)).toBe(true);
    expect(await keys()).toEqual([]);
  });

  it.each([
    ["waiting", {}],
    ["delayed", { delay: 60_000 }],
    ["prioritized", { priority: 5 }],
  ])("keeps a queue with a %s job", async (_state, opts) => {
    const job = await queue.add("check", {}, opts);
    expect(await removeQueueIfEmpty(queue, redis)).toBe(false);
    expect(await queue.getJob(job.id!)).toBeDefined();
  });

  it.each([
    ["waiting", {}],
    ["delayed", { delay: 60_000 }],
    ["prioritized", { priority: 5 }],
  ])("keeps a %s job added after the first count, and the queue is not paused", async (_state, opts) => {
    const count = queue.getJobCounts.bind(queue);
    jest.spyOn(queue, "getJobCounts").mockImplementationOnce(async (...types) => {
      const counts = await count(...types);
      await queue.add("late", {}, { ...opts, jobId: "late" });
      return counts;
    });
    expect(await removeQueueIfEmpty(queue, redis)).toBe(false);
    expect(await queue.getJob("late")).toBeDefined();
    expect(await queue.isPaused()).toBe(false);
  });
});
