/** @jest-environment node */

jest.mock("bullmq", () => ({
  QueueEvents: jest.fn((name, opts) => {
    const { EventEmitter } = jest.requireActual("node:events");
    const events = Object.assign(new EventEmitter(), {
      name,
      opts,
      closed: false,
      waitUntilReady: jest.fn().mockResolvedValue(undefined),
      close: jest.fn(),
    });
    events.close.mockImplementation(async () => { events.closed = true; });
    return events;
  }),
}));
jest.mock("@/lib/queue", () => ({
  getQueues: jest.fn(),
  buildRedisOptions: jest.fn((overrides) => ({ host: "localhost", maxRetriesPerRequest: null, ...overrides })),
  PLAYWRIGHT_QUEUE: "playwright",
  k6QueueName: (code: string) => `k6-${code}`,
  monitorQueueName: (code: string) => `monitor-${code}`,
}));
jest.mock("@/utils/db", () => ({ db: { query: { runs: { findFirst: jest.fn() } } } }));
jest.mock("@/db/schema", () => ({ runs: { id: "id" } }));
jest.mock("./logger/index", () => ({
  createLogger: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
}));

import type { EventEmitter } from "node:events";
import { QueueEvents } from "bullmq";
import { getQueues, buildRedisOptions } from "@/lib/queue";
import { getQueueEventHub, invalidateQueueEventHub } from "./queue-event-hub";

type EventClient = EventEmitter & {
  name: string;
  opts: { connection: Record<string, unknown> };
  closed: boolean;
  waitUntilReady: jest.Mock;
  close: jest.Mock;
};
const mockGetQueues = getQueues as jest.Mock;
const mockQueueEvents = QueueEvents as unknown as jest.Mock<EventClient, [string, EventClient["opts"]]>;
const createEvents = mockQueueEvents.getMockImplementation()!;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function queuesFor(codes = ["eu"]) {
  const queue = (name: string) => ({ name });
  return {
    playwrightQueues: { global: queue("playwright") },
    k6Queues: Object.fromEntries(["global", ...codes].map((code) => [code, queue(`k6-${code}`)])),
    monitorExecutionQueue: Object.fromEntries(codes.map((code) => [code, queue(`monitor-${code}`)])),
  };
}

function clients() {
  return mockQueueEvents.mock.results.map((result) => result.value as EventClient);
}

function expectOneSourcePerQueue() {
  const live = clients().filter((client) => !client.closed);
  expect(live.map((client) => client.name).sort()).toEqual(["k6-eu", "k6-global", "monitor-eu", "playwright"]);
  for (const client of live) {
    expect(client.opts.connection).toEqual({ host: "localhost", maxRetriesPerRequest: null, lazyConnect: false });
    expect(client.opts.connection).not.toHaveProperty("duplicate");
    for (const event of ["waiting", "active", "completed", "failed", "stalled"]) {
      expect(client.listenerCount(event)).toBe(1);
    }
  }
}

describe("queue event hub refresh", () => {
  beforeEach(() => {
    delete globalThis.__SUPER_CHECK_QUEUE_EVENT_HUB__;
    jest.clearAllMocks();
    mockQueueEvents.mockImplementation(createEvents);
    mockGetQueues.mockResolvedValue(queuesFor());
    // Keep test hubs from registering shutdown hooks on the Jest process.
    jest.spyOn(process, "once").mockImplementation(() => process);
  });

  afterEach(() => {
    delete globalThis.__SUPER_CHECK_QUEUE_EVENT_HUB__;
    jest.restoreAllMocks();
  });

  it("gives BullMQ owned connection options and shares the hub singleton", async () => {
    const hub = getQueueEventHub();
    await hub.ready();
    expect(getQueueEventHub()).toBe(hub);
    expect(mockQueueEvents).toHaveBeenCalledTimes(4);
    expectOneSourcePerQueue();
    expect(buildRedisOptions).toHaveBeenCalledTimes(4);
  });

  it("serializes overlapping refreshes without duplicate listeners", async () => {
    const hub = getQueueEventHub();
    await hub.ready();
    const initial = clients();
    const closing = deferred<void>();
    initial[0].close.mockImplementation(async () => {
      await closing.promise;
      initial[0].closed = true;
    });
    const listener = jest.fn();
    const unsubscribe = hub.subscribe(listener);
    const first = invalidateQueueEventHub();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(initial[0].close).toHaveBeenCalledTimes(1);
    const second = invalidateQueueEventHub();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(mockGetQueues).toHaveBeenCalledTimes(1);
    expect(mockQueueEvents).toHaveBeenCalledTimes(4);

    closing.resolve(undefined);
    await Promise.all([first, second]);
    expect(mockGetQueues).toHaveBeenCalledTimes(3);
    expect(mockQueueEvents).toHaveBeenCalledTimes(12);
    expectOneSourcePerQueue();
    for (const client of clients().filter((source) => source.closed)) {
      expect(client.close).toHaveBeenCalledTimes(1);
    }
    for (const client of clients().filter((source) => !source.closed)) {
      client.emit("active", { jobId: "run-1" });
    }
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(4);
    unsubscribe();
    expect(hub.listenerCount("event")).toBe(0);
  });

  it("drains pending initial event attachment before refreshing", async () => {
    const ready = deferred<void>();
    mockQueueEvents.mockImplementation((name, opts) => {
      const client = createEvents(name, opts);
      client.waitUntilReady.mockReturnValue(ready.promise);
      return client;
    });
    const hub = getQueueEventHub();
    void hub.ready();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    const initial = clients();
    expect(initial).toHaveLength(4);
    const refreshing = invalidateQueueEventHub();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(mockGetQueues).toHaveBeenCalledTimes(1);
    for (const client of initial) expect(client.close).not.toHaveBeenCalled();

    ready.resolve(undefined);
    await hub.ready();
    await refreshing;
    expect(mockQueueEvents).toHaveBeenCalledTimes(8);
    for (const client of initial) expect(client.close).toHaveBeenCalledTimes(1);
    expectOneSourcePerQueue();
  });

  it("creates QueueEvents only on demand and closes them when the last subscriber leaves", async () => {
    const hub = getQueueEventHub();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(mockQueueEvents).not.toHaveBeenCalled();
    await invalidateQueueEventHub(); // No listeners: nothing to rebuild
    expect(mockQueueEvents).not.toHaveBeenCalled();

    await hub.ready();
    const first = hub.subscribe(jest.fn());
    const second = hub.subscribe(jest.fn());
    first();
    first(); // Idempotent
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expectOneSourcePerQueue();
    second();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(clients().every((client) => client.closed)).toBe(true);

    await hub.ready(); // Next subscriber starts fresh sources
    expect(clients().filter((client) => !client.closed)).toHaveLength(4);
  });

  it("closes the sources of a caller that aborted between ready() and subscribe()", async () => {
    jest.useFakeTimers();
    try {
      const hub = getQueueEventHub();
      await hub.ready(); // never subscribes
      expect(clients().filter((client) => !client.closed)).toHaveLength(4);
      await jest.advanceTimersByTimeAsync(30_000);
      expect(clients().every((client) => client.closed)).toBe(true);

      await hub.ready();
      hub.subscribe(jest.fn()); // a caller that does subscribe keeps them
      await jest.advanceTimersByTimeAsync(30_000);
      expect(clients().filter((client) => !client.closed)).toHaveLength(4);
    } finally {
      jest.useRealTimers();
    }
  });

  it("restarts sources when a subscriber arrives after an idle stop", async () => {
    const hub = getQueueEventHub();
    await hub.ready();
    hub.subscribe(jest.fn())();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(clients().every((client) => client.closed)).toBe(true);
    hub.subscribe(jest.fn()); // ready() was awaited before the stop
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(clients().filter((client) => !client.closed)).toHaveLength(4);
  });

  it("lets a subscriber arriving during a refresh join it without duplicate sources", async () => {
    const hub = getQueueEventHub();
    await hub.ready();
    const first = clients()[0];
    const closing = deferred<void>();
    first.close.mockImplementation(async () => { await closing.promise; first.closed = true; });
    const refreshing = invalidateQueueEventHub();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    hub.subscribe(jest.fn()); // arrives while old sources are still closing
    closing.resolve(undefined);
    await refreshing;
    await hub.ready();
    expectOneSourcePerQueue();
  });

  it.each([
    ["completed", { returnvalue: { success: false, error: "Cancellation requested by user" } }, "error"],
    ["completed", { returnvalue: { success: false, error: "Interrupted by worker restart" } }, "error"],
    ["failed", { failedReason: "Interrupted by worker restart" }, "error"],
    ["completed", { returnvalue: { success: false, error: "1 test failed" } }, "failed"],
    ["failed", { failedReason: "boom" }, "failed"],
  ])("tells a stopped run from a failed one: %s %j", async (event, payload, status) => {
    const hub = getQueueEventHub();
    await hub.ready();
    const listener = jest.fn();
    hub.subscribe(listener);
    clients()[0].emit(event, { jobId: "run-1", ...payload });
    await new Promise((resolve) => setImmediate(resolve));
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ status }));
  });

  it("does not create an unused hub during invalidation", async () => {
    await invalidateQueueEventHub();
    expect(mockGetQueues).not.toHaveBeenCalled();
    expect(mockQueueEvents).not.toHaveBeenCalled();
  });
});


it("bounds metadata cache while keeping recent events available", async () => {
  delete globalThis.__SUPER_CHECK_QUEUE_EVENT_HUB__;
  mockGetQueues.mockResolvedValue(queuesFor());
  jest.spyOn(process, "once").mockImplementation(() => process);
  const hub = getQueueEventHub();
  await hub.ready();
  const monitorId = "00000000-0000-4000-8000-000000000001";
  const normalize = hub["normalizeEvent"].bind(hub);
  for (let i = 0; i < 5001; i++) {
    const event = await normalize("monitor", "monitor-eu", "active", { jobId: `${monitorId}:${i}:eu` });
    expect(event?.entityId).toBe(monitorId);
  }
  expect(hub["runMetaCache"].size).toBe(5000);
  expect(hub["runMetaCache"].has(`${monitorId}:0:eu`)).toBe(false);
  expect(hub["runMetaCache"].has(`${monitorId}:5000:eu`)).toBe(true);
  jest.restoreAllMocks();
  delete globalThis.__SUPER_CHECK_QUEUE_EVENT_HUB__;
});
