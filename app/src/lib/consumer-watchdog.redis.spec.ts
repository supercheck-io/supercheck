/** @jest-environment node */
// The watchdog reads clients BullMQ keeps private, so fakes cannot show that they moved. Runs against the installed
// BullMQ. Skipped unless TEST_REDIS_URL is set (throwaway Redis only).
import { randomUUID } from "crypto";
import Redis from "ioredis";

jest.unmock("bullmq");
jest.mock("./logger/index", () => ({
  createLogger: () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import { Queue, QueueEvents, Worker } from "bullmq";
import { blockingClient, commandClient } from "./bullmq-clients";
import { DEAD_AFTER_MS, isConsumerHealthy, probeConsumers, resetConsumerWatchdogForTests, watchConsumer } from "./consumer-watchdog";

const suite = process.env.TEST_REDIS_URL ? describe : describe.skip;

suite("consumer watchdog (real Redis, BullMQ)", () => {
  let redis: Redis;
  let queue: Queue;
  let worker: Worker;
  let events: QueueEvents;

  beforeEach(async () => {
    const name = `test-watchdog-${randomUUID()}`;
    redis = new Redis(process.env.TEST_REDIS_URL!, { maxRetriesPerRequest: null });
    queue = new Queue(name, { connection: redis });
    worker = new Worker(name, async () => undefined, { connection: redis });
    events = new QueueEvents(name, { connection: redis });
    await Promise.all([worker.waitUntilReady(), events.waitUntilReady()]);
    watchConsumer(worker);
    watchConsumer(events);
  });
  afterEach(async () => {
    resetConsumerWatchdogForTests();
    await Promise.all([worker.close(true), events.close()]);
    await queue.obliterate({ force: true });
    await queue.close();
    await redis.quit();
  });

  it("keeps a working Worker and QueueEvents healthy", async () => {
    await probeConsumers(1000);
    await probeConsumers(1000 + DEAD_AFTER_MS);
    expect(isConsumerHealthy(1000 + 2 * DEAD_AFTER_MS)).toBe(true);
  });

  it.each([
    ["Worker", () => blockingClient(worker)!],
    ["QueueEvents", () => commandClient(events)],
  ])("watches the real blocking connection of a %s: an ended one is counted and reconnected", async (_kind, get) => {
    const blocking = await get();
    expect(blocking).not.toBe(await commandClient(worker));
    expect(blocking.status).toBe("ready");
    // Marked ended, not disconnected: BullMQ 5.81 reopens a plainly closed Worker connection before a probe sees it.
    const original = blocking.connect;
    const connect = jest.fn().mockResolvedValue(undefined);
    blocking.connect = connect; // BullMQ wraps the client in a proxy, which jest.spyOn cannot patch
    blocking.status = "end";
    await probeConsumers(1000);
    expect(connect).toHaveBeenCalled(); // BullMQ may try as well
    expect(isConsumerHealthy(1000 + DEAD_AFTER_MS)).toBe(false);
    blocking.status = "ready";
    blocking.connect = original;
    await probeConsumers(2000);
    expect(isConsumerHealthy(2000 + DEAD_AFTER_MS)).toBe(true);
  });
});
