/** @jest-environment node */
jest.mock("@/lib/deletion/org-state");
import { EventEmitter } from "node:events";

describe("queue location refresh", () => {
  let enabledCodes: string[];
  let databaseError: boolean;
  let queueModule: typeof import("./queue");
  let subscribers: EventEmitter[];
  let subscriptionError: boolean;
  let jobCounts: Map<string, Record<string, number>>;
  const scan = jest.fn();
  const publish = jest.fn().mockResolvedValue(0);
  const setupCapacityManagement = jest.fn().mockResolvedValue(undefined);
  const watchConsumer = jest.fn(<T,>(consumer: T) => consumer);
  const invalidateQueueEventHub = jest.fn().mockResolvedValue(undefined);
  const invalidateBullBoard = jest.fn();
  const getActiveWorkerQueueNames = jest.fn();
  const queuesMissingCapability = jest.fn().mockResolvedValue([]);
  const reserveSlot = jest.fn();
  const enqueue = jest.fn();
  const getExecutionPolicy = jest.fn();
  const assertExecutionWorkload = jest.fn().mockResolvedValue(undefined);
  class MockExecutionWorkloadError extends Error {
    constructor(message: string, readonly status: 400 | 402 | 503 = 400, readonly inFlightOnly = false) { super(message); }
  }
  const expire = jest.fn();
  const persist = jest.fn();
  const flowAddBulk = jest.fn();
  const flowClose = jest.fn();
  const persistMonitorCycle = jest.fn().mockResolvedValue({ created: true });
  const abortMonitorCycle = jest.fn().mockResolvedValue(undefined);
  const markMonitorCyclePublished = jest.fn().mockResolvedValue(undefined);
  const MonitorCycleClosedError = class extends Error { cycleId = "c"; status = "closed"; };
  const set = jest.fn().mockResolvedValue("OK");
  const appShutdowns = {
    statusPage: jest.fn().mockResolvedValue(undefined),
    renotify: jest.fn().mockResolvedValue(undefined),
    mobilePush: jest.fn().mockResolvedValue(undefined),
    triageWorker: jest.fn().mockResolvedValue(undefined),
    triageQueue: jest.fn().mockResolvedValue(undefined),
    dataLifecycle: jest.fn().mockResolvedValue(undefined),
  };
  const resolveMonitorLocations = jest.fn();
  const partitionMonitorLocationsByAvailability = jest.fn();
  const recordSchedulingFailure = jest.fn().mockResolvedValue(undefined);
  const pipeline = jest.fn(() => {
    const results: Array<[null, string | number]> = [];
    return {
      type: (_key: string) => results.push([null, "hash"]),
      persist: (key: string) => { persist(key); results.push([null, 1]); },
      exec: async () => results,
    };
  });

  beforeEach(async () => {
    jest.resetModules();
    jest.clearAllMocks();
    jest.useFakeTimers();
    jest.spyOn(process, "once").mockReturnValue(process);
    Reflect.deleteProperty(globalThis, "__SUPERCHECK_QUEUE_SINGLETON__");
    enabledCodes = ["eu-central"];
    databaseError = false;
    subscribers = [];
    subscriptionError = false;
    jobCounts = new Map();
    flowClose.mockResolvedValue(undefined);
    flowAddBulk.mockImplementation(async (flows: unknown[]) => flows.map(() => ({ job: { getState: async () => "waiting" } })));
    scan.mockResolvedValue(["0", []]);
    getActiveWorkerQueueNames.mockResolvedValue(new Set());
    reserveSlot.mockResolvedValue(0);
    enqueue.mockResolvedValue({ id: "run" });
    getExecutionPolicy.mockResolvedValue({ tier: "paid", priority: 0, runningCapacity: 5, queuedCapacity: 50 });
    jest.doMock("ioredis", () => ({
      __esModule: true,
      default: class extends EventEmitter {
        status = "ready";
        constructor() {
          super();
          Promise.resolve().then(() => this.emit("ready"));
        }
        duplicate() {
          const subscriber = new EventEmitter();
          Object.assign(subscriber, {
            subscribe: jest.fn(async () => {
              if (subscriptionError) throw new Error("subscription unavailable");
              return 1;
            }),
            status: "ready",
            unsubscribe: jest.fn().mockResolvedValue(0),
            quit: jest.fn().mockResolvedValue("OK"),
            disconnect: jest.fn(),
          });
          subscribers.push(subscriber);
          return subscriber;
        }
        scan = scan;
        publish = publish;
        ttl = jest.fn().mockResolvedValue(-1);
        expire = expire;
        persist = persist;
        type = jest.fn().mockResolvedValue("hash");
        pipeline = pipeline;
        set = set;
        quit = jest.fn().mockResolvedValue("OK");
      },
    }));
    jest.doMock("bullmq", () => ({
      FlowProducer: class extends EventEmitter { addBulk = flowAddBulk; close = flowClose; },
      Queue: class extends EventEmitter {
        constructor(public name: string, public opts: object) { super(); }
        add = enqueue;
        close = jest.fn().mockResolvedValue(undefined);
        clean = jest.fn().mockResolvedValue([]);
        trimEvents = jest.fn().mockResolvedValue(0);
        getJobCounts = jest.fn(async () => jobCounts.get(this.name) ?? { active: 0, waiting: 0, delayed: 0 });
      },
      QueueEvents: class extends EventEmitter {
        constructor(public name: string) { super(); }
        close = jest.fn().mockResolvedValue(undefined);
      },
    }));
    jest.doMock("./consumer-watchdog", () => ({ watchConsumer }));
    jest.doMock("./location-registry", () => ({
      getAllEnabledLocationCodes: jest.fn(async () => {
        if (databaseError) throw new Error("database unavailable");
        return [...enabledCodes];
      }),
      invalidateLocationCache: jest.fn(),
    }));
    jest.doMock("./logger/index", () => ({ createLogger: () => ({
      debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(),
    }) }));
    jest.doMock("./capacity-manager", () => ({
      setupCapacityManagement,
      CapacityReservationUnavailableError: class extends Error {},
      getCapacityManager: jest.fn(async () => ({ reserveSlot, trackJobOrganization: jest.fn(), releaseRunningSlot: jest.fn(), addToQueue: jest.fn().mockResolvedValue(1) })),
      reconcileCapacityCounters: jest.fn().mockResolvedValue(undefined),
      resetCapacityManager: jest.fn(),
    }));
    jest.doMock("./scheduler", () => ({
      initializeSchedulerWorkers: jest.fn().mockResolvedValue(undefined),
      shutdownSchedulerWorkers: jest.fn().mockResolvedValue(undefined),
    }));
    jest.doMock("./status-page-scheduler", () => ({ shutdownStatusPageScheduler: appShutdowns.statusPage }));
    jest.doMock("./sre/incident-renotify", () => ({ shutdownIncidentRenotifyScheduler: appShutdowns.renotify }));
    jest.doMock("./mobile/push-queue", () => ({ shutdownMobilePush: appShutdowns.mobilePush }));
    jest.doMock("@/sre/lib/background-alert-triage-processor", () => ({ shutdownSreAlertTriageProcessor: appShutdowns.triageWorker }));
    jest.doMock("@/sre/lib/background-alert-triage-queue", () => ({ closeSreAlertTriageQueue: appShutdowns.triageQueue }));
    jest.doMock("./job-scheduler", () => ({ cleanupDataLifecycleService: appShutdowns.dataLifecycle }));
    jest.doMock("./queue-event-hub", () => ({ invalidateQueueEventHub }));
    jest.doMock("./bull-board/state", () => ({ invalidateBullBoard }));
    jest.doMock("./monitor-location-routing", () => ({ resolveMonitorLocations, partitionMonitorLocationsByAvailability }));
    jest.doMock("./monitor-scheduling-failure", () => ({ recordSchedulingFailure }));
    jest.doMock("./monitor-cycles", () => ({
      ...jest.requireActual("./monitor-cycles"),
      persistMonitorCycle,
      abortMonitorCycle,
      markMonitorCyclePublished,
      MonitorCycleClosedError,
    }));
    jest.doMock("./execution/execution-policy", () => ({
      getExecutionPolicy,
      assertExecutionWorkload,
      ExecutionWorkloadError: MockExecutionWorkloadError,
    }));
    jest.doMock("./worker-registry", () => ({ getActiveWorkerQueueNames, queuesMissingCapability }));
    queueModule = await import("./queue");
  });

  afterEach(async () => {
    await queueModule.closeQueue();
    jest.useRealTimers();
    jest.restoreAllMocks();
    Reflect.deleteProperty(globalThis, "__SUPERCHECK_QUEUE_SINGLETON__");
  });

  it("confirms capacity drift found at startup within seconds, then every 5 minutes", async () => {
    const { reconcileCapacityCounters } = await import("./capacity-manager");
    await queueModule.getQueues();
    await jest.advanceTimersByTimeAsync(0);
    expect(reconcileCapacityCounters).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(reconcileCapacityCounters).toHaveBeenCalledTimes(2);
    // Workers may still be starting: only the regular passes may fail runs for having no worker.
    expect((reconcileCapacityCounters as jest.Mock).mock.calls.map(([, autoCorrect, sweepUnserved]) => [autoCorrect, sweepUnserved])).toEqual([[true, true], [true, false]]);
    await jest.advanceTimersByTimeAsync(4 * 60_000);
    expect(reconcileCapacityCounters).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(reconcileCapacityCounters).toHaveBeenCalledTimes(3);
  });

  it.each(["addTestToQueue", "addJobToQueue", "addK6TestToQueue", "addK6JobToQueue"] as const)("%s queues a trial run whose allowance is only held by in-flight runs", async (producer) => {
    reserveSlot.mockResolvedValue(2);
    getExecutionPolicy.mockResolvedValue({ tier: "trial", priority: 1, runningCapacity: 1, queuedCapacity: 5 });
    getActiveWorkerQueueNames.mockResolvedValue(new Set(["k6-eu-central"]));
    assertExecutionWorkload.mockRejectedValueOnce(new MockExecutionWorkloadError("Trial load-testing allowance exhausted", 402, true));
    const task = { runId: "run", testId: "test", jobId: "job", organizationId: "org", projectId: "project", location: "eu-central", code: "code", script: "code", tests: [{ id: "test", script: "code" }], testScripts: [{ id: "test", script: "code" }] };
    await expect(queueModule[producer](task)).resolves.toMatchObject({ status: "queued" });
    expect(reserveSlot).toHaveBeenCalled();
    expect(assertExecutionWorkload).toHaveBeenCalledWith("org", expect.objectContaining({ tier: "trial" }), producer.startsWith("addK6") ? "k6" : "playwright");
  });

  it.each(["addTestToQueue", "addJobToQueue", "addK6TestToQueue", "addK6JobToQueue"] as const)("%s waits up to 2 s, then fails with a retryable queue error while Redis stays down", async (producer) => {
    const redis = await queueModule.getRedisConnection();
    Object.assign(redis, { status: "reconnecting" }); // still down after the 2 s bounded wait
    getActiveWorkerQueueNames.mockResolvedValue(new Set(["k6-eu-central"]));
    const task = { runId: "run", testId: "test", jobId: "job", organizationId: "org", projectId: "project", location: "eu-central", code: "code", script: "code", tests: [{ id: "test", script: "code" }], testScripts: [{ id: "test", script: "code" }] };
    const result = expect(queueModule[producer](task)).rejects.toMatchObject({ name: "ExecutionQueueError", code: "queue_unavailable" });
    await jest.advanceTimersByTimeAsync(2_000);
    await result;
    expect(reserveSlot).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([
    ["addTestToQueue", { testType: "agent" }],
    ["addJobToQueue", { testScripts: [{ id: "a", script: "code" }, { id: "b", script: "code", type: "agent" }] }],
  ] as const)("%s refuses an agent test until every Playwright worker reports agent-test", async (producer, extra) => {
    getExecutionPolicy.mockResolvedValue({ tier: "plus", priority: 1, runningCapacity: 1, queuedCapacity: 5 });
    queuesMissingCapability.mockResolvedValueOnce(["playwright-global"]);
    const task = { runId: "run", testId: "test", jobId: "job", organizationId: "org", projectId: "project", code: "code", testScripts: [{ id: "test", script: "code" }], ...extra };
    await expect(queueModule[producer](task as never)).rejects.toMatchObject({ name: "ExecutionQueueError", code: "agent_workers_pending", message: expect.stringContaining("updated workers") });
    expect(queuesMissingCapability).toHaveBeenCalledWith(["playwright-global"], "agent-test");
    expect(reserveSlot).not.toHaveBeenCalled();
  });

  it("does not check capabilities for non-agent runs", async () => {
    getExecutionPolicy.mockResolvedValue({ tier: "plus", priority: 1, runningCapacity: 1, queuedCapacity: 5 });
    reserveSlot.mockResolvedValue(2);
    await queueModule.addTestToQueue({ runId: "run", testId: "test", organizationId: "org", projectId: "project", code: "code" });
    expect(queuesMissingCapability).not.toHaveBeenCalled();
  });

  it("assertExecutionQueueReady rides out a short reconnect (failover) instead of failing", async () => {
    const redis = await queueModule.getRedisConnection();
    Object.assign(redis, { status: "reconnecting" });
    const ready = queueModule.assertExecutionQueueReady();
    await jest.advanceTimersByTimeAsync(1_000);
    Object.assign(redis, { status: "ready" });
    redis.emit("ready");
    await expect(ready).resolves.toBeUndefined();
  });

  it("assertExecutionQueueReady passes once the client is ready", async () => {
    await expect(queueModule.assertExecutionQueueReady()).resolves.toBeUndefined();
  });

  it("hands an in-flight-only shortfall to the worker when a running slot is free; worker admission defers it", async () => {
    reserveSlot.mockResolvedValue(1);
    getExecutionPolicy.mockResolvedValue({ tier: "trial", priority: 1, runningCapacity: 1, queuedCapacity: 5 });
    getActiveWorkerQueueNames.mockResolvedValue(new Set(["k6-eu-central"]));
    assertExecutionWorkload.mockRejectedValueOnce(new MockExecutionWorkloadError("Trial load-testing allowance exhausted", 402, true));
    await expect(queueModule.addK6TestToQueue({ runId: "run", testId: "test", organizationId: "org", projectId: "project", location: "eu-central", script: "code", tests: [] }))
      .resolves.toMatchObject({ status: "running" });
    expect(enqueue).toHaveBeenCalled();
  });

  it.each(["addTestToQueue", "addJobToQueue", "addK6TestToQueue", "addK6JobToQueue"] as const)("%s still rejects an exhausted trial allowance", async (producer) => {
    getExecutionPolicy.mockResolvedValue({ tier: "trial", priority: 1, runningCapacity: 1, queuedCapacity: 5 });
    getActiveWorkerQueueNames.mockResolvedValue(new Set(["k6-eu-central"]));
    assertExecutionWorkload.mockRejectedValueOnce(new MockExecutionWorkloadError("Trial load-testing allowance exhausted", 402, false));
    const task = { runId: "run", testId: "test", jobId: "job", organizationId: "org", projectId: "project", location: "eu-central", code: "code", script: "code", tests: [{ id: "test", script: "code" }], testScripts: [{ id: "test", script: "code" }] };
    await expect(queueModule[producer](task)).rejects.toMatchObject({ status: 402 });
    expect(reserveSlot).not.toHaveBeenCalled();
  });

  it.each(["addTestToQueue", "addJobToQueue", "addK6TestToQueue", "addK6JobToQueue"] as const)("%s stamps authoritative tier and priority after caller input", async (producer) => {
    reserveSlot.mockResolvedValue(1);
    getExecutionPolicy.mockResolvedValue({ tier: "trial", priority: 1, runningCapacity: 1, queuedCapacity: 10 });
    getActiveWorkerQueueNames.mockResolvedValue(new Set(["k6-eu-central"]));
    const task = { runId: "run", testId: "test", jobId: "job", organizationId: "org", projectId: "project", location: "eu-central", code: "code", script: "code", tests: [{ id: "test", script: "code" }], testScripts: [{ id: "test", script: "code" }], _executionTier: "paid" };
    await queueModule[producer](task);
    expect(enqueue).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ _executionTier: "trial" }), { jobId: "run", priority: 1 });
    expect(getExecutionPolicy).toHaveBeenCalledWith("org");
  });

  it("adds locations while preserving global, scheduler, and existing regional clients", async () => {
    const original = await queueModule.getQueues();
    const euQueue = original.k6Queues["eu-central"];
    enabledCodes.push("us-east", "asia-pacific");
    await queueModule.invalidateQueueMaps();
    const current = await queueModule.getQueues();
    expect(Object.keys(current.monitorExecutionQueue).sort()).toEqual(enabledCodes.slice().sort());
    expect(current.playwrightQueues.global).toBe(original.playwrightQueues.global);
    expect(current.jobSchedulerQueue).toBe(original.jobSchedulerQueue);
    expect(current.k6Queues["eu-central"]).toBe(euQueue);
    expect(euQueue.close).not.toHaveBeenCalled();
    expect(setupCapacityManagement.mock.calls[1][1].playwrightEvents).toEqual({});
    expect(Object.keys(setupCapacityManagement.mock.calls[1][1].k6Events)).toEqual(["us-east", "asia-pacific"]);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("waits for overlapping refreshes before returning queue clients", async () => {
    const original = await queueModule.getQueues();
    const removed = original.monitorExecutionQueue["eu-central"];
    let finishClose!: () => void;
    jest.mocked(removed.close).mockImplementation(() => new Promise<void>((resolve) => { finishClose = resolve; }));
    enabledCodes = ["us-east"];
    const refresh = queueModule.invalidateQueueMaps({ publish: false });
    const secondRefresh = queueModule.invalidateQueueMaps({ publish: false });
    let returned = false;
    const request = queueModule.getQueues().then((queues) => { returned = true; return queues; });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(returned).toBe(false);
    finishClose();
    await Promise.all([refresh, secondRefresh]);
    const current = await request;
    expect(Object.keys(current.monitorExecutionQueue)).toEqual(["us-east"]);
    expect(removed.close).toHaveBeenCalledTimes(1);
  });

  it("retains disabled k6 jobs for capacity tracking and reuses their clients on re-enable", async () => {
    const original = await queueModule.getQueues();
    const euQueue = original.k6Queues["eu-central"];
    jest.mocked(euQueue.getJobCounts).mockResolvedValue({ active: 1, waiting: 1, delayed: 1 });
    enabledCodes = [];
    await queueModule.invalidateQueueMaps({ publish: false });
    expect((await queueModule.getQueues()).k6Queues["eu-central"]).toBeUndefined();
    expect((await queueModule.getCapacityQueues()).k6Queues["eu-central"]).toBe(euQueue);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(euQueue.close).not.toHaveBeenCalled();
    enabledCodes = ["eu-central"];
    await queueModule.invalidateQueueMaps({ publish: false });
    expect((await queueModule.getQueues()).k6Queues["eu-central"]).toBe(euQueue);
    expect(setupCapacityManagement).toHaveBeenCalledTimes(1);
  });

  it("closes retired capacity clients once admitted work is drained", async () => {
    const euQueue = (await queueModule.getQueues()).k6Queues["eu-central"];
    enabledCodes = [];
    await queueModule.invalidateQueueMaps({ publish: false });
    expect(euQueue.close).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(euQueue.close).toHaveBeenCalledTimes(1);
    expect((await queueModule.getCapacityQueues()).k6Queues["eu-central"]).toBeUndefined();
    expect(invalidateBullBoard).toHaveBeenCalled();
  });

  it("restores disabled-region admitted work for capacity accounting after an app restart", async () => {
    enabledCodes = ["us-east"];
    scan.mockResolvedValue(["0", ["bull:k6-eu-central:wait"]]);
    jobCounts.set("k6-eu-central", { active: 1, waiting: 1, delayed: 1 });
    const queues = await queueModule.getQueues();
    expect(queues.k6Queues["eu-central"]).toBeUndefined();
    const retained = (await queueModule.getCapacityQueues()).k6Queues["eu-central"];
    expect(retained).toBeDefined();
    expect(setupCapacityManagement.mock.calls[0][0].k6Queues["eu-central"]).toBe(retained);
    expect(setupCapacityManagement.mock.calls[0][1].k6Events["eu-central"]).toBeDefined();
  });

  it("never restores a leftover scheduler queue as execution capacity", async () => {
    scan.mockResolvedValue(["0", ["bull:k6-job-scheduler:delayed"]]);
    jobCounts.set("k6-job-scheduler", { delayed: 1 });
    expect((await queueModule.getCapacityQueues()).k6Queues["job-scheduler"]).toBeUndefined();
  });

  it("still restores a location whose code ends in -scheduler", async () => {
    scan.mockResolvedValue(["0", ["bull:k6-eu-scheduler:delayed"]]);
    jobCounts.set("k6-eu-scheduler", { delayed: 1 });
    expect((await queueModule.getCapacityQueues()).k6Queues["eu-scheduler"]).toBeDefined();
  });

  it.each(["addK6TestToQueue", "addK6JobToQueue"] as const)(
    "%s rejects an offline location before reserving capacity", async (method) => {
      await expect(queueModule[method]({
        runId: "run-1", testId: "test-1", organizationId: "org-1",
        projectId: "project-1", script: "", tests: [], location: "eu-central",
      })).rejects.toMatchObject({ code: "queue_unavailable" });
      expect(reserveSlot).not.toHaveBeenCalled();
    },
  );

  it("fails closed when worker heartbeat lookup fails", async () => {
    getActiveWorkerQueueNames.mockRejectedValue(new Error("redis unavailable"));
    await expect(queueModule.addK6TestToQueue({
      runId: "run-1", testId: "test-1", organizationId: "org-1",
      projectId: "project-1", script: "", tests: [], location: "global",
    })).rejects.toMatchObject({ code: "queue_unavailable" });
    expect(reserveSlot).not.toHaveBeenCalled();
  });

  describe("immediate monitor runs", () => {
    const task = { monitorId: "monitor-1", projectId: "project-1", type: "website" as const, target: "https://example.com" };

    it("does not record downtime when no expected location has a live worker", async () => {
      resolveMonitorLocations.mockResolvedValue(["eu-central"]);
      partitionMonitorLocationsByAvailability.mockResolvedValue({ enqueuedLocations: [], skippedLocations: ["eu-central"] });
      await expect(queueModule.addMonitorExecutionJobToQueue(task)).rejects.toThrow("have live workers");
      expect(recordSchedulingFailure).not.toHaveBeenCalled();
      expect(flowAddBulk).not.toHaveBeenCalled();
    });

    it("closes a partial cycle over the enqueued regions only", async () => {
      process.env.MISSING_CYCLE_CLOSURE_ENABLED = "true";
      enabledCodes = ["eu-central", "us-east", "ap-south"];
      resolveMonitorLocations.mockResolvedValue(["eu-central", "us-east", "ap-south"]);
      partitionMonitorLocationsByAvailability.mockResolvedValue({ enqueuedLocations: ["eu-central", "us-east"], skippedLocations: ["ap-south"] });
      try {
        await queueModule.addMonitorExecutionJobToQueue(task);
      } finally { delete process.env.MISSING_CYCLE_CLOSURE_ENABLED; }
      expect(persistMonitorCycle).toHaveBeenCalledWith(expect.objectContaining({ configuredLocations: ["eu-central", "us-east"] }));
    });

    it("never marks a run-now job as a scheduled check, so a worker never skips it as stale", async () => {
      enabledCodes = ["eu-central"];
      resolveMonitorLocations.mockResolvedValue(["eu-central"]);
      partitionMonitorLocationsByAvailability.mockResolvedValue({ enqueuedLocations: ["eu-central"], skippedLocations: [] });
      flowAddBulk.mockImplementation(async (flows: unknown[]) => flows.map(() => ({ job: { getState: async () => "waiting" } })));
      await queueModule.addMonitorExecutionJobToQueue(task);
      const [flow] = flowAddBulk.mock.calls[0][0];
      expect(flow.data).not.toHaveProperty("scheduledCheck");
    });

    it("refuses a heartbeat: it has no check to run (B9)", async () => {
      await expect(queueModule.addMonitorExecutionJobToQueue({ ...task, type: "heartbeat" as never, target: "" })).rejects.toThrow("heartbeat");
      expect(resolveMonitorLocations).not.toHaveBeenCalled();
      expect(flowAddBulk).not.toHaveBeenCalled();
      expect(recordSchedulingFailure).not.toHaveBeenCalled();
    });

    it("still records a real scheduling failure", async () => {
      resolveMonitorLocations.mockRejectedValue(new Error("project restricts all locations"));
      await expect(queueModule.addMonitorExecutionJobToQueue(task)).rejects.toThrow("project restricts all locations");
      expect(recordSchedulingFailure).toHaveBeenCalledWith("monitor-1", "project restricts all locations");
    });
  });

  it("never expires BullMQ control keys or unfinished job payloads during cleanup", async () => {
    await queueModule.getQueues();
    scan.mockResolvedValue(["0", ["bull:playwright-global:id", "bull:playwright-global:paused", "bull:playwright-global:marker", "bull:playwright-global:run-1"]]);
    await jest.advanceTimersByTimeAsync(12 * 60 * 60 * 1000);
    expect(expire).not.toHaveBeenCalled();
    expect(persist).toHaveBeenCalledWith("bull:playwright-global:run-1");
  });

  it("repairs legacy job expiry in a retained disabled region after restart", async () => {
    enabledCodes = [];
    scan.mockImplementation(async (_cursor: string, _match: string, pattern: string) =>
      ["0", pattern === "bull:k6-*:*" || pattern === "bull:*" ? ["bull:k6-retired:run-1"] : []]);
    jobCounts.set("k6-retired", { waiting: 1 });
    await queueModule.getQueues();
    for (let i = 0; i < 20; i++) await Promise.resolve(); // Startup cleanup runs in the background
    expect(persist).toHaveBeenCalledWith("bull:k6-retired:run-1");
  });

  it("publishes all regional monitor jobs in one transaction with one expected-location snapshot", async () => {
    enabledCodes = ["eu-central", "us-east"];
    const { monitorExecutionQueue } = await queueModule.getQueues();
    const task = { monitorId: "monitor-1", type: "website" as const, target: "https://example.com" };
    const group = await queueModule.enqueueMonitorLocationJobs(monitorExecutionQueue, task, enabledCodes, { attempts: 3 });
    expect(flowAddBulk).toHaveBeenCalledTimes(1);
    const flows = flowAddBulk.mock.calls[0][0];
    expect(flows.map((flow: { queueName: string }) => flow.queueName)).toEqual(["monitor-eu-central", "monitor-us-east"]);
    for (const flow of flows) {
      expect(flow.data).toMatchObject({ executionGroupId: group, expectedLocations: enabledCodes });
      expect(flow.opts.jobId).not.toContain(":");
    }
    expect(flowClose).toHaveBeenCalledTimes(1);
  });

  it("surfaces an individual Redis enqueue script failure and closes the flow", async () => {
    const { monitorExecutionQueue } = await queueModule.getQueues();
    flowAddBulk.mockResolvedValue([{ job: { getState: async () => "unknown" } }]);
    await expect(queueModule.enqueueMonitorLocationJobs(monitorExecutionQueue,
      { monitorId: "monitor-1", type: "website", target: "https://example.com" },
      enabledCodes, { attempts: 3 })).rejects.toThrow("incomplete cycle enqueue");
    expect(flowClose).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith(expect.stringMatching(/^monitor:aggr:aborted:/), "1", "EX", 604800);
  });

  describe("missing-cycle closure", () => {
    const task = { monitorId: "monitor-1", type: "website" as const, target: "https://example.com" };
    const cycle = (overrides: Record<string, unknown> = {}) => ({
      key: "repeat:abc:1000",
      configuredLocations: ["eu-central", "us-east", "ap-south"],
      policy: { strategy: "majority" as const, threshold: 50 },
      abortOnFailure: true,
      ...overrides,
    });
    afterEach(() => { delete process.env.MISSING_CYCLE_CLOSURE_ENABLED; });

    it("leaves publication untouched while the flag is off", async () => {
      enabledCodes = ["eu-central", "us-east"];
      const { monitorExecutionQueue } = await queueModule.getQueues();
      await queueModule.enqueueMonitorLocationJobs(monitorExecutionQueue, task, enabledCodes, { attempts: 3 }, cycle());
      expect(persistMonitorCycle).not.toHaveBeenCalled();
      expect(flowAddBulk.mock.calls[0][0][0].opts.jobId).toMatch(/^monitor-1-[0-9a-f-]{36}-eu-central$/);
    });

    it("persists the configured-region snapshot before publishing, under a stable bullmq-safe id", async () => {
      process.env.MISSING_CYCLE_CLOSURE_ENABLED = "true";
      enabledCodes = ["eu-central", "us-east"];
      const { monitorExecutionQueue } = await queueModule.getQueues();
      const order: string[] = [];
      persistMonitorCycle.mockImplementation(async () => { order.push("persist"); return { created: true }; });
      markMonitorCyclePublished.mockImplementation(async () => { order.push("mark"); });
      flowAddBulk.mockImplementation(async (flows: unknown[]) => { order.push("publish"); return flows.map(() => ({ job: { getState: async () => "waiting" } })); });
      const first = await queueModule.enqueueMonitorLocationJobs(monitorExecutionQueue, task, enabledCodes, { attempts: 3 }, cycle());
      const retry = await queueModule.enqueueMonitorLocationJobs(monitorExecutionQueue, task, enabledCodes, { attempts: 3 }, cycle());
      // Published is confirmed only after addBulk, so a crash in between leaves the cycle flagged unpublished.
      expect(order.slice(0, 3)).toEqual(["persist", "publish", "mark"]);
      expect(retry).toBe(first);
      expect(first).not.toContain(":");
      // enqueueMonitorLocationJobs persists exactly the configuredLocations it is given (callers pass enqueued regions only).
      expect(persistMonitorCycle).toHaveBeenCalledWith(expect.objectContaining({
        id: first,
        monitorId: "monitor-1",
        configuredLocations: ["eu-central", "us-east", "ap-south"],
      }));
      for (const flow of flowAddBulk.mock.calls[0][0]) expect(flow.data.executionGroupId).toBe(first);
    });

    it("still returns the cycle id when marking it published fails", async () => {
      jest.useRealTimers(); // the mark retry backs off on a real timer
      process.env.MISSING_CYCLE_CLOSURE_ENABLED = "true";
      enabledCodes = ["eu-central"];
      const { monitorExecutionQueue } = await queueModule.getQueues();
      markMonitorCyclePublished.mockRejectedValueOnce(new Error("database unavailable"));
      flowAddBulk.mockImplementation(async (flows: unknown[]) => flows.map(() => ({ job: { getState: async () => "waiting" } })));
      await expect(queueModule.enqueueMonitorLocationJobs(monitorExecutionQueue, task, enabledCodes, {}, cycle())).resolves.toEqual(expect.any(String));
      expect(abortMonitorCycle).not.toHaveBeenCalled();
    });

    it("retries marking the cycle published and logs an error when all attempts fail", async () => {
      jest.useRealTimers(); // the mark retry backs off on a real timer
      process.env.MISSING_CYCLE_CLOSURE_ENABLED = "true";
      enabledCodes = ["eu-central"];
      const { monitorExecutionQueue } = await queueModule.getQueues();
      flowAddBulk.mockImplementation(async (flows: unknown[]) => flows.map(() => ({ job: { getState: async () => "waiting" } })));
      markMonitorCyclePublished.mockRejectedValueOnce(new Error("blip")).mockResolvedValueOnce(undefined);
      await queueModule.enqueueMonitorLocationJobs(monitorExecutionQueue, task, enabledCodes, {}, cycle());
      expect(markMonitorCyclePublished).toHaveBeenCalledTimes(2);
      markMonitorCyclePublished.mockClear();
      markMonitorCyclePublished.mockRejectedValue(new Error("down"));
      await queueModule.enqueueMonitorLocationJobs(monitorExecutionQueue, task, enabledCodes, {}, cycle());
      expect(markMonitorCyclePublished).toHaveBeenCalledTimes(3);
      markMonitorCyclePublished.mockResolvedValue(undefined);
    });

    it("uses distinct cycles for different scheduled runs", async () => {
      process.env.MISSING_CYCLE_CLOSURE_ENABLED = "true";
      enabledCodes = ["eu-central"];
      const { monitorExecutionQueue } = await queueModule.getQueues();
      flowAddBulk.mockImplementation(async (flows: unknown[]) => flows.map(() => ({ job: { getState: async () => "waiting" } })));
      const a = await queueModule.enqueueMonitorLocationJobs(monitorExecutionQueue, task, enabledCodes, {}, cycle({ key: "repeat:abc:1000" }));
      const b = await queueModule.enqueueMonitorLocationJobs(monitorExecutionQueue, task, enabledCodes, {}, cycle({ key: "repeat:abc:2000" }));
      expect(a).not.toBe(b);
    });

    it("keeps the cycle open for a scheduler retry and never sets the sticky abort marker", async () => {
      process.env.MISSING_CYCLE_CLOSURE_ENABLED = "true";
      const { monitorExecutionQueue } = await queueModule.getQueues();
      flowAddBulk.mockResolvedValue([{ job: { getState: async () => "unknown" } }]);
      await expect(queueModule.enqueueMonitorLocationJobs(monitorExecutionQueue, task, enabledCodes, {}, cycle({ abortOnFailure: false }))).rejects.toThrow("incomplete cycle enqueue");
      expect(abortMonitorCycle).not.toHaveBeenCalled();
      expect(markMonitorCyclePublished).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();
    });

    it("aborts when the cycle cannot be persisted or Redis setup fails after a final attempt", async () => {
      process.env.MISSING_CYCLE_CLOSURE_ENABLED = "true";
      const { monitorExecutionQueue } = await queueModule.getQueues();
      persistMonitorCycle.mockRejectedValueOnce(new Error("database unavailable"));
      await expect(queueModule.enqueueMonitorLocationJobs(monitorExecutionQueue, task, enabledCodes, {}, cycle())).rejects.toThrow("database unavailable");
      expect(abortMonitorCycle).toHaveBeenCalledTimes(1);
      expect(flowAddBulk).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();
    });

    it("refuses to publish into a cycle that already closed and leaves its outcome alone", async () => {
      process.env.MISSING_CYCLE_CLOSURE_ENABLED = "true";
      const { monitorExecutionQueue } = await queueModule.getQueues();
      persistMonitorCycle.mockRejectedValueOnce(new MonitorCycleClosedError());
      await expect(queueModule.enqueueMonitorLocationJobs(monitorExecutionQueue, task, enabledCodes, {}, cycle())).rejects.toBeInstanceOf(MonitorCycleClosedError);
      expect(flowAddBulk).not.toHaveBeenCalled();
      expect(abortMonitorCycle).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();
    });

    it("aborts the cycle when no retry remains so it can never close as downtime", async () => {
      process.env.MISSING_CYCLE_CLOSURE_ENABLED = "true";
      const { monitorExecutionQueue } = await queueModule.getQueues();
      flowAddBulk.mockResolvedValue([{ job: { getState: async () => "unknown" } }]);
      await expect(queueModule.enqueueMonitorLocationJobs(monitorExecutionQueue, task, enabledCodes, {}, cycle())).rejects.toThrow("incomplete cycle enqueue");
      expect(abortMonitorCycle).toHaveBeenCalledTimes(1);
      expect(set).not.toHaveBeenCalled();
    });
  });

  it("applies a remote notification without publishing it again", async () => {
    await queueModule.getQueues();
    await Promise.resolve();
    enabledCodes.push("us-east");
    const subscriber = subscribers.find((candidate) => candidate.listenerCount("message"));
    expect(subscriber).toBeDefined();
    subscriber!.emit("message", queueModule.QUEUE_REFRESH_CHANNEL, JSON.stringify({ origin: "another-replica" }));
    for (let i = 0; i < 30; i++) await Promise.resolve();
    expect(Object.keys((await queueModule.getQueues()).monitorExecutionQueue)).toEqual(enabledCodes);
    expect(invalidateQueueEventHub).toHaveBeenCalled();
    expect(invalidateBullBoard).toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("retains healthy execution clients when a concurrent refresh cannot read the database", async () => {
    const original = await queueModule.getQueues();
    databaseError = true;
    const refresh = queueModule.invalidateQueueMaps({ publish: false });
    const request = queueModule.getQueues();
    await expect(refresh).rejects.toThrow("database unavailable");
    const current = await request;
    expect(current.playwrightQueues.global).toBe(original.playwrightQueues.global);
    expect(current.k6Queues["eu-central"]).toBe(original.k6Queues["eu-central"]);
    expect(current.playwrightQueues.global.close).not.toHaveBeenCalled();
  });

  it("reconciles a missed enable message after every location was disabled", async () => {
    enabledCodes = [];
    await queueModule.getQueues();
    enabledCodes = ["us-east"];
    await jest.advanceTimersByTimeAsync(15_000);
    expect(Object.keys((await queueModule.getQueues()).monitorExecutionQueue)).toEqual(["us-east"]);
    expect(publish).not.toHaveBeenCalled();
  });

  it("closes a failed subscriber and retries without disabling reconciliation", async () => {
    subscriptionError = true;
    await queueModule.getQueues();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect((subscribers[0] as EventEmitter & { disconnect: jest.Mock }).disconnect).toHaveBeenCalled();
    subscriptionError = false;
    enabledCodes = ["us-east"];
    await jest.advanceTimersByTimeAsync(15_000);
    expect(subscribers).toHaveLength(2);
    expect(Object.keys((await queueModule.getQueues()).monitorExecutionQueue)).toEqual(["us-east"]);
  });

  it("replaces a permanently ended subscription on the next reconciliation tick", async () => {
    await queueModule.getQueues();
    Object.assign(subscribers[0], { status: "end" });
    await jest.advanceTimersByTimeAsync(15_000);
    expect(subscribers).toHaveLength(2);
    expect(subscribers[1].listenerCount("message")).toBe(1);
  });

  it("no longer creates or returns an email template queue", async () => {
    const queues = await queueModule.getQueues();
    expect(queues).not.toHaveProperty("emailTemplateQueue");
    expect(queueModule).not.toHaveProperty("EMAIL_TEMPLATE_QUEUE");
  });

  it("closes every app worker and queue at shutdown even when one fails", async () => {
    await queueModule.getQueues();
    appShutdowns.renotify.mockRejectedValueOnce(new Error("close failed"));
    await queueModule.closeQueue();
    for (const shutdown of Object.values(appShutdowns)) expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it("does not let a stuck app worker block the rest of shutdown", async () => {
    await queueModule.getQueues();
    appShutdowns.triageWorker.mockReturnValueOnce(new Promise(() => {}));
    let closed = false;
    const closing = queueModule.closeQueue().then(() => {
      closed = true;
    });
    await jest.advanceTimersByTimeAsync(queueModule.APP_WORKER_SHUTDOWN_TIMEOUT_MS);
    await closing;
    expect(closed).toBe(true);
  });

  it("disconnects an offline refresh subscriber without waiting on Redis commands at shutdown", async () => {
    await queueModule.getQueues();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    const subscriber = subscribers[0] as EventEmitter & {
      unsubscribe: jest.Mock; quit: jest.Mock; disconnect: jest.Mock;
    };
    subscriber.unsubscribe.mockReturnValue(new Promise(() => {}));
    subscriber.quit.mockReturnValue(new Promise(() => {}));
    await queueModule.closeQueue();
    expect(subscriber.disconnect).toHaveBeenCalledTimes(1);
    expect(subscriber.unsubscribe).not.toHaveBeenCalled();
    expect(subscriber.quit).not.toHaveBeenCalled();
  });

  it("recovers from a startup database outage without exhausting a retry budget", async () => {
    databaseError = true;
    await queueModule.getQueues();
    await jest.advanceTimersByTimeAsync(600_000);
    databaseError = false;
    await jest.advanceTimersByTimeAsync(15_000);
    expect(Object.keys((await queueModule.getQueues()).monitorExecutionQueue)).toEqual(["eu-central"]);
  });

  it("shares queue clients across separately loaded server modules", async () => {
    const first = await queueModule.getQueues();
    jest.resetModules();
    queueModule = await import("./queue");
    const second = await queueModule.getQueues();
    expect(second.playwrightQueues.global).toBe(first.playwrightQueues.global);
    expect(second.redisConnection).toBe(first.redisConnection);
  });
});

describe("buildRedisOptions", () => {
  it("reconnects through Sentinel and resends a command a read-only replica rejected", async () => {
    const { buildRedisOptions } = await import("./queue");
    const previous = process.env.REDIS_SENTINELS;
    process.env.REDIS_SENTINELS = "sentinel-0:26379";
    try {
      const sentinelOptions = buildRedisOptions();
      const { reconnectOnError } = sentinelOptions;
      expect(reconnectOnError?.(new Error("READONLY You can't write against a read only replica."))).toBe(2);
      expect(reconnectOnError?.(new Error("NOSCRIPT"))).toBe(false);
      // The ready check is where ioredis rejects a Sentinel-resolved node that is not the master.
      expect(sentinelOptions.enableReadyCheck).toBe(true);
      delete process.env.REDIS_SENTINELS;
      // Standalone reconnects to the same node, so resending would loop forever.
      expect(buildRedisOptions().reconnectOnError?.(new Error("READONLY"))).toBe(false);
      // Without Sentinel ioredis never checks the role, so the ready check (INFO) would only add a failure mode.
      expect(buildRedisOptions().enableReadyCheck).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.REDIS_SENTINELS;
      else process.env.REDIS_SENTINELS = previous;
    }
  });
});
