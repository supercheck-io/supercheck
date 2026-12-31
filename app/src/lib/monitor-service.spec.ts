jest.mock("@/utils/db", () => ({
  db: {
    query: { monitors: { findFirst: jest.fn() } },
    update: jest.fn(),
    select: jest.fn(),
    transaction: jest.fn(),
  },
}));
jest.mock("@/lib/monitor-schedule-reconcile", () => ({ reconcileMonitorSchedule: jest.fn().mockResolvedValue(undefined) }));
// The SQL merge of worker keys is covered in monitor-write.spec.ts and monitor-service.db.spec.ts; here the written config is inspected as an object.
jest.mock("@/lib/monitor-write", () => ({ ...jest.requireActual("@/lib/monitor-write"), configKeepingWorkerKeys: (config: unknown) => config, assertAgentMonitorRunnable: jest.fn() }));
jest.mock("@/lib/queue", () => ({ addMonitorExecutionJobToQueue: jest.fn(), assertExecutionQueueReady: jest.fn() }));
jest.mock("@/lib/monitor-scheduler", () => ({
  scheduleMonitor: jest.fn(),
  deleteScheduledMonitor: jest.fn(),
}));
import { db } from "@/utils/db";
import { addMonitorExecutionJobToQueue } from "@/lib/queue";
import { reconcileMonitorSchedule } from "@/lib/monitor-schedule-reconcile";
import {
  scheduleMonitor,
  deleteScheduledMonitor,
} from "@/lib/monitor-scheduler";
import { InvalidNotificationProvidersError, MonitorScheduleError, assertAgentMonitorRunnable } from "@/lib/monitor-write";
import { updateMonitorHandler, scheduleCreatedMonitor, insertMonitorRecord, MonitorTargetChangedError, triggerImmediateMonitorExecution } from "./monitor-service";

describe("updateMonitorHandler schedule synchronization", () => {
  const existing = {
    id: "monitor-1",
    projectId: "project-1",
    type: "http_request",
    target: "https://example.com",
    config: {},
    frequencyMinutes: 5,
    enabled: true,
    status: "up",
    scheduledJobId: "old-schedule",
  };
  beforeEach(() => {
    jest.clearAllMocks();
    (db.query.monitors.findFirst as jest.Mock).mockResolvedValue(existing);
    (scheduleMonitor as jest.Mock).mockResolvedValue("new-schedule");
  });
  function mockUpdate(changes: object) {
    const updated = { ...existing, ...changes };
    const chain = {
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      returning: jest.fn().mockResolvedValue([updated]),
    };
    (db.update as jest.Mock).mockReturnValue(chain);
    return updated;
  }
  it.each([
    { target: "https://example.org" },
    { type: "ping_host" as const },
    { config: { method: "HEAD" as const } },
  ])("refreshes execution settings for %j", async (changes) => {
    const updated = mockUpdate(changes);
    await updateMonitorHandler(existing.id, changes);
    expect(updated).toMatchObject(changes);
    expect(reconcileMonitorSchedule).toHaveBeenCalledWith(existing.id, "project-1");
  });
  it("does not reschedule an equivalent config with reordered keys", async () => {
    (db.query.monitors.findFirst as jest.Mock).mockResolvedValue({ ...existing, config: { method: "GET", timeout: 30 } });
    mockUpdate({ config: { timeout: 30, method: "GET" } });
    await updateMonitorHandler(existing.id, { config: { timeout: 30, method: "GET" } });
    expect(reconcileMonitorSchedule).not.toHaveBeenCalled();
  });
  it.each([
    { alertChannels: ["new-channel"] },
    { regions: ["eu-central"] },
    { locationConfig: { enabled: true, locations: ["eu-central"], threshold: 1 } },
    { sslLastCheckedAt: "2026-10-22T00:00:00.000Z" },
    { testTitle: "Renamed test" },
  ])("does not reschedule a nonexecution config update %j", async (config) => {
    mockUpdate({ config });
    await updateMonitorHandler(existing.id, { config });
    expect(reconcileMonitorSchedule).not.toHaveBeenCalled();
  });
  it("preserves an explicit PATCH observed status", async () => {
    mockUpdate({status:"down"});
    await updateMonitorHandler(existing.id, {status:"down",enabled:true});
    expect((db.update as jest.Mock).mock.results[0].value.set).toHaveBeenCalledWith(expect.objectContaining({status:"down"}));
    expect(reconcileMonitorSchedule).not.toHaveBeenCalled();
  });
  it.each(["up", "down", "pending"] as const)("waits for a first check after a resume, also when the caller sends %s", async (status) => {
    (db.query.monitors.findFirst as jest.Mock).mockResolvedValue({...existing,status:"paused",enabled:false});
    mockUpdate({status:"pending",enabled:true});
    await updateMonitorHandler(existing.id, {status,enabled:true});
    expect((db.update as jest.Mock).mock.results[0].value.set).toHaveBeenCalledWith(expect.objectContaining({status:"pending",enabled:true}));
    expect(reconcileMonitorSchedule).toHaveBeenCalled();
  });
  it("keeps a paused monitor paused when the caller sends paused", async () => {
    (db.query.monitors.findFirst as jest.Mock).mockResolvedValue({...existing,status:"paused",enabled:false});
    mockUpdate({status:"paused",enabled:false});
    await updateMonitorHandler(existing.id, {status:"paused",enabled:false});
    expect((db.update as jest.Mock).mock.results[0].value.set).toHaveBeenCalledWith(expect.objectContaining({status:"paused"}));
  });
  it("does not reschedule a metadata-only update", async () => {
    mockUpdate({ name: "Renamed" });
    await updateMonitorHandler(existing.id, { name: "Renamed" });
    expect(reconcileMonitorSchedule).not.toHaveBeenCalled();
  });
  it("keeps paused monitors unscheduled after configuration changes", async () => {
    (db.query.monitors.findFirst as jest.Mock).mockResolvedValue({
      ...existing,
      enabled: false,
      status: "paused",
      scheduledJobId: null,
    });
    mockUpdate({
      enabled: false,
      status: "paused",
      target: "https://example.org",
    });
    await updateMonitorHandler(existing.id, { target: "https://example.org" });
    // Reconcile removes any stray job for a paused monitor and never adds one.
    expect(reconcileMonitorSchedule).toHaveBeenCalledWith(existing.id, "project-1");
  });
  it.each([false, true])(
    "persists enabled=%s before reconciling the schedule",
    async (enabled) => {
      const chain = {
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        returning: jest
          .fn()
          .mockResolvedValue([
            { ...existing, enabled, status: enabled ? "pending" : "paused" },
          ]),
      };
      (db.update as jest.Mock).mockReturnValue(chain);
      await updateMonitorHandler(existing.id, { enabled });
      expect(chain.set).toHaveBeenCalledWith(
        expect.objectContaining({ enabled }),
      );
    },
  );
});

describe("updateMonitorHandler write safety", () => {
  const existing = {
    id: "monitor-1", projectId: "project-1", type: "http_request", target: "https://example.com",
    config: { timeoutSeconds: 30, aggregatedAlertState: { n: 4 }, sslLastCheckedAt: "t", sslCertificate: { valid: true } },
    frequencyMinutes: 5, enabled: true, status: "up", scheduledJobId: "old-schedule",
  };
  const chain = (row: object) => ({
    set: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    returning: jest.fn().mockResolvedValue([row]),
  });
  beforeEach(() => {
    jest.clearAllMocks();
    (db.query.monitors.findFirst as jest.Mock).mockResolvedValue(existing);
  });

  it("refuses the write when the target changed since the secret checks read it", async () => {
    const c = { ...chain({}), returning: jest.fn().mockResolvedValue([]) };
    (db.update as jest.Mock).mockReturnValue(c);
    (db.select as jest.Mock).mockReturnValue({ from: () => ({ where: async () => [{ id: existing.id }] }) });
    await expect(
      updateMonitorHandler(existing.id, { name: "x" }, { expectSecretState: { target: "https://example.com", config: {} } }),
    ).rejects.toBeInstanceOf(MonitorTargetChangedError);
    // Without the guard a missing row is the old 404 path.
    await expect(updateMonitorHandler(existing.id, { name: "x" })).rejects.toMatchObject({ statusCode: 404 });
  });

  it("keeps worker-owned config keys when config is replaced (c2)", async () => {
    const c = chain({ ...existing });
    (db.update as jest.Mock).mockReturnValue(c);
    await updateMonitorHandler(existing.id, { config: { timeoutSeconds: 10 } });
    expect(c.set).toHaveBeenCalledWith(expect.objectContaining({
      config: { timeoutSeconds: 10, aggregatedAlertState: { n: 4 }, sslLastCheckedAt: "t", sslCertificate: { valid: true } },
    }));
  });

  describe("pending SSL renewed state (worker-owned, deletion only)", () => {
    const warned = { id: "w1", host: "example.com", warnedAt: "t" };
    const sslOn = { enabled: true, alertOnSslExpiration: true };
    const stored = { ...existing, config: { ...existing.config, enableSslCheck: true, sslAlertState: warned }, alertConfig: sslOn };
    const written = async (changes: Record<string, unknown>) => {
      (db.query.monitors.findFirst as jest.Mock).mockResolvedValue(stored);
      const c = chain({ ...stored });
      (db.update as jest.Mock).mockReturnValue(c);
      await updateMonitorHandler(stored.id, changes as never);
      return (c.set as jest.Mock).mock.calls[0][0] as { config?: Record<string, unknown> };
    };

    it("keeps it while SSL alerts stay on, even when config is replaced", async () => {
      const set = await written({ config: { timeoutSeconds: 10, enableSslCheck: true } });
      expect(set.config).toMatchObject({ sslAlertState: warned });
    });

    it.each([
      ["SSL Check is turned off in config", { config: { timeoutSeconds: 10, enableSslCheck: false } }],
      ["SSL alerts are turned off", { alertConfig: { ...sslOn, alertOnSslExpiration: false } }],
      ["alerts are turned off", { alertConfig: { ...sslOn, enabled: false } }],
      ["alerts are removed", { alertConfig: null }],
    ])("drops it when %s, at write time", async (_name, changes) => {
      const set = await written(changes);
      expect(set.config).toBeDefined();
      expect(set.config).not.toHaveProperty("sslAlertState");
      // Everything else worker-owned is still kept.
      expect(set.config).toMatchObject({ aggregatedAlertState: { n: 4 }, sslCertificate: { valid: true } });
    });

    it("never lets a client forge it", async () => {
      const set = await written({ config: { enableSslCheck: true, sslAlertState: { id: "forged" } } });
      expect(set.config).toMatchObject({ sslAlertState: warned });
    });
  });

  it("does not reschedule when only worker bookkeeping differs (c2)", async () => {
    (db.update as jest.Mock).mockReturnValue(chain({ ...existing }));
    await updateMonitorHandler(existing.id, { config: { timeoutSeconds: 30 } });
    expect(reconcileMonitorSchedule).not.toHaveBeenCalled();
  });

  it("surfaces a scheduling failure instead of reporting success (c5)", async () => {
    const c = chain({ ...existing, frequencyMinutes: 10 });
    (db.update as jest.Mock).mockReturnValue(c);
    (reconcileMonitorSchedule as jest.Mock).mockRejectedValue(new Error("redis down"));
    await expect(updateMonitorHandler(existing.id, { frequencyMinutes: 10 })).rejects.toBeInstanceOf(MonitorScheduleError);
    // The row is saved; reconcile owns scheduledJobId, so a retry converges.
    expect(c.set).toHaveBeenCalledWith(expect.objectContaining({ frequencyMinutes: 10 }));
  });

  it("surfaces a scheduling failure after create (c5)", async () => {
    (scheduleMonitor as jest.Mock).mockRejectedValue(new Error("redis down"));
    (db.update as jest.Mock).mockReturnValue(chain({}));
    await expect(scheduleCreatedMonitor({ ...existing, frequencyMinutes: 5 } as never, true)).rejects.toThrow("redis down");
  });

  it("fails fast without touching the scheduler when Redis is not ready", async () => {
    const { assertExecutionQueueReady } = jest.requireMock("@/lib/queue") as { assertExecutionQueueReady: jest.Mock };
    const { ExecutionQueueError } = jest.requireActual("@/lib/execution-errors");
    assertExecutionQueueReady.mockRejectedValueOnce(new ExecutionQueueError("queue_unavailable", "Execution queue is temporarily unavailable"));
    await expect(scheduleCreatedMonitor({ ...existing, frequencyMinutes: 5 } as never, true)).rejects.toThrow("temporarily unavailable");
    expect(scheduleMonitor).not.toHaveBeenCalled();
  });

  it("creates a heartbeat without checking Redis: it is never scheduled", async () => {
    const { assertExecutionQueueReady } = jest.requireMock("@/lib/queue") as { assertExecutionQueueReady: jest.Mock };
    await scheduleCreatedMonitor({ ...existing, type: "heartbeat", frequencyMinutes: 60 } as never, true);
    expect(assertExecutionQueueReady).not.toHaveBeenCalled();
    expect(scheduleMonitor).not.toHaveBeenCalled();
  });

  it("removes the queued repeatable job when recording its id fails after create", async () => {
    (scheduleMonitor as jest.Mock).mockResolvedValue("new-schedule");
    (db.update as jest.Mock).mockReturnValue({ set: jest.fn().mockReturnThis(), where: jest.fn().mockRejectedValue(new Error("db down")) });
    await expect(scheduleCreatedMonitor({ ...existing, frequencyMinutes: 5 } as never, true)).rejects.toThrow("db down");
    expect(deleteScheduledMonitor).toHaveBeenCalledWith("new-schedule");
  });

  it("replaces the delivery rows in the same transaction as the row when asked to (alertConfig write)", async () => {
    const c = chain({ ...existing });
    const txDeleteWhere = jest.fn().mockResolvedValue(undefined);
    const txValues = jest.fn().mockReturnValue({ onConflictDoNothing: jest.fn() });
    const tx = {
      update: jest.fn().mockReturnValue(c),
      select: () => ({ from: () => ({ where: async () => [{ id: "00000000-0000-4000-8000-0000000000aa" }] }) }),
      delete: () => ({ where: txDeleteWhere }),
      insert: () => ({ values: txValues }),
    };
    (db.transaction as jest.Mock).mockImplementation(async (cb: (t: unknown) => unknown) => cb(tx));
    await updateMonitorHandler(existing.id, { alertConfig: null }, {
      providerSync: { ids: ["00000000-0000-4000-8000-0000000000aa"], organizationId: "org-1", projectId: "project-1" },
    });
    expect(tx.update).toHaveBeenCalled();
    expect(txDeleteWhere).toHaveBeenCalled();
    expect(txValues).toHaveBeenCalledWith([{ monitorId: existing.id, notificationProviderId: "00000000-0000-4000-8000-0000000000aa" }]);
  });

  it("writes nothing when a provider is outside the project", async () => {
    const tx = {
      update: jest.fn().mockReturnValue(chain({ ...existing })),
      select: () => ({ from: () => ({ where: async () => [] }) }),
      delete: jest.fn(),
      insert: jest.fn(),
    };
    (db.transaction as jest.Mock).mockImplementation(async (cb: (t: unknown) => unknown) => cb(tx));
    await expect(
      updateMonitorHandler(existing.id, {}, { providerSync: { ids: ["00000000-0000-4000-8000-0000000000bb"], organizationId: "org-1", projectId: "project-1" } }),
    ).rejects.toBeInstanceOf(InvalidNotificationProvidersError);
    expect(tx.delete).not.toHaveBeenCalled();
  });

  it("rejects config null instead of wiping the stored config", async () => {
    await expect(updateMonitorHandler(existing.id, { config: null })).rejects.toMatchObject({ statusCode: 400 });
    expect(db.update).not.toHaveBeenCalled();
  });
});

describe("cron heartbeat interval", () => {
  const ids = { organizationId: "00000000-0000-4000-8000-000000000001", projectId: "00000000-0000-4000-8000-000000000002" };
  it("insert stores the schedule's longest gap as frequencyMinutes, and keeps the sent one for an interval heartbeat", async () => {
    const values = jest.fn().mockReturnValue({ returning: jest.fn().mockResolvedValue([{}]) });
    const ex = { insert: jest.fn().mockReturnValue({ values }) };
    const heartbeat = { name: "h", type: "heartbeat", target: "", ...ids };
    await insertMonitorRecord({ ...heartbeat, frequencyMinutes: 60, config: { heartbeat: { cron: "0 2 * * *", timezone: "UTC" } } } as never, ex as never);
    expect(values).toHaveBeenLastCalledWith(expect.objectContaining({ frequencyMinutes: 1440 }));
    await insertMonitorRecord({ ...heartbeat, frequencyMinutes: 60, config: { heartbeat: { graceMinutes: 5 } } } as never, ex as never);
    expect(values).toHaveBeenLastCalledWith(expect.objectContaining({ frequencyMinutes: 60 }));
  });

  it("update re-derives it from the stored cron when only the interval is sent", async () => {
    jest.clearAllMocks();
    (reconcileMonitorSchedule as jest.Mock).mockReset().mockResolvedValue(undefined);
    (db.transaction as jest.Mock).mockReset().mockResolvedValue(undefined);
    const existing = { id: "h1", projectId: "p", organizationId: "o", type: "heartbeat", target: "", config: { heartbeat: { cron: "*/10 * * * *" } }, frequencyMinutes: 10, enabled: true, status: "up", scheduledJobId: null };
    (db.query.monitors.findFirst as jest.Mock).mockResolvedValue(existing);
    const chain = { set: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), returning: jest.fn().mockResolvedValue([existing]) };
    (db.update as jest.Mock).mockReturnValue(chain);
    await updateMonitorHandler("h1", { frequencyMinutes: 1 });
    expect(chain.set).toHaveBeenCalledWith(expect.objectContaining({ frequencyMinutes: 10 }));
  });
});

describe("insertMonitorRecord enabled flag", () => {
  const base = { name: "m", type: "http_request", target: "https://example.com", frequencyMinutes: 5, organizationId: "00000000-0000-4000-8000-000000000001", projectId: "00000000-0000-4000-8000-000000000002" };
  const executor = () => {
    const values = jest.fn().mockReturnValue({ returning: jest.fn().mockResolvedValue([{}]) });
    return { values, executor: { insert: jest.fn().mockReturnValue({ values }) } };
  };
  it("stores enabled=false with status paused", async () => {
    const { values, executor: ex } = executor();
    await insertMonitorRecord({ ...base, enabled: false } as never, ex as never);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ enabled: false, status: "paused" }));
  });
  it("stores enabled=true by default", async () => {
    const { values, executor: ex } = executor();
    await insertMonitorRecord(base as never, ex as never);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ enabled: true, status: "pending" }));
  });
});

describe("agent monitor gate wiring", () => {
  const base = { name: "m", type: "synthetic_test", target: "", frequencyMinutes: 5, config: { testId: "t" }, organizationId: "00000000-0000-4000-8000-000000000001", projectId: "00000000-0000-4000-8000-000000000002" };
  const existing = { id: "m1", projectId: "p", organizationId: "o", type: "synthetic_test", target: "", config: { testId: "t" }, frequencyMinutes: 5, enabled: true, status: "up", scheduledJobId: null };
  beforeEach(() => {
    jest.clearAllMocks();
    (db.query.monitors.findFirst as jest.Mock).mockResolvedValue(existing);
    (db.update as jest.Mock).mockReset();
    (db.transaction as jest.Mock).mockReset().mockResolvedValue(undefined);
  });

  it("insertMonitorRecord never gates (the route gates before its transaction opens)", async () => {
    const values = jest.fn().mockReturnValue({ returning: jest.fn().mockResolvedValue([{}]) });
    await insertMonitorRecord(base as never, { insert: jest.fn().mockReturnValue({ values }) } as never);
    expect(assertAgentMonitorRunnable).not.toHaveBeenCalled();
  });

  it("updateMonitorHandler gates a config change with the merged config and refuses the write", async () => {
    const refusal = new Error("pending");
    (assertAgentMonitorRunnable as jest.Mock).mockRejectedValueOnce(refusal);
    await expect(updateMonitorHandler("m1", { config: { testId: "t2" } } as never)).rejects.toBe(refusal);
    expect(assertAgentMonitorRunnable).toHaveBeenCalledWith(expect.objectContaining({ type: "synthetic_test", config: { testId: "t2" }, projectId: "p", organizationId: "o" }));
    expect(db.update).not.toHaveBeenCalled();
  });

  it("updateMonitorHandler does not gate a paused or disabled monitor", async () => {
    (db.query.monitors.findFirst as jest.Mock).mockResolvedValue({ ...existing, status: "paused" });
    await updateMonitorHandler("m1", { config: { testId: "t2" } } as never).catch(() => undefined);
    expect(assertAgentMonitorRunnable).not.toHaveBeenCalled();
  });
});

describe("heartbeat monitors in the service", () => {
  const base = { name: "hb", type: "heartbeat", target: "", frequencyMinutes: 60, organizationId: "00000000-0000-4000-8000-000000000001", projectId: "00000000-0000-4000-8000-000000000002" };
  beforeEach(() => {
    jest.clearAllMocks();
    (reconcileMonitorSchedule as jest.Mock).mockResolvedValue(undefined);
  });

  it("insertMonitorRecord stores a token hash, ciphertext and anchor, and returns the token once", async () => {
    const values = jest.fn().mockReturnValue({ returning: jest.fn().mockResolvedValue([{ id: "m" }]) });
    const result = await insertMonitorRecord(base as never, { insert: jest.fn().mockReturnValue({ values }) } as never);
    expect(result.heartbeatToken).toMatch(/^hb_[0-9a-f]{32}$/);
    const row = values.mock.calls[0][0];
    expect(row.heartbeatTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.heartbeatTokenEncrypted).not.toContain(result.heartbeatToken);
    expect(row.heartbeatState).toBeDefined();
  });

  it("insertMonitorRecord ignores token or state columns a caller passes for another type", async () => {
    const values = jest.fn().mockReturnValue({ returning: jest.fn().mockResolvedValue([{ id: "m" }]) });
    const result = await insertMonitorRecord(
      { ...base, type: "http_request", target: "https://example.com", heartbeatTokenHash: "f".repeat(64), heartbeatState: { pingSeq: 9 } } as never,
      { insert: jest.fn().mockReturnValue({ values }) } as never,
    );
    expect(result.heartbeatToken).toBeNull();
    expect(values.mock.calls[0][0]).not.toHaveProperty("heartbeatTokenHash");
    expect(values.mock.calls[0][0]).not.toHaveProperty("heartbeatState");
  });

  it("scheduleCreatedMonitor never schedules or runs a heartbeat (B9)", async () => {
    const { addMonitorExecutionJobToQueue } = jest.requireMock("@/lib/queue") as { addMonitorExecutionJobToQueue: jest.Mock };
    await scheduleCreatedMonitor({ id: "m", type: "heartbeat", frequencyMinutes: 60 } as never, true);
    expect(scheduleMonitor).not.toHaveBeenCalled();
    expect(addMonitorExecutionJobToQueue).not.toHaveBeenCalled();
  });

  it("updateMonitorHandler refuses a type change to or from heartbeat before writing", async () => {
    (db.query.monitors.findFirst as jest.Mock).mockResolvedValue({ id: "m", type: "heartbeat", status: "up", enabled: true, frequencyMinutes: 60, config: {} });
    await expect(updateMonitorHandler("m", { type: "http_request" })).rejects.toMatchObject({ statusCode: 400 });
    expect(db.update).not.toHaveBeenCalled();
  });

  it("updateMonitorHandler does not trigger a run for a heartbeat whose interval changed", async () => {
    const existing = { id: "m", projectId: "p", type: "heartbeat", target: "", status: "up", enabled: true, frequencyMinutes: 60, config: {}, scheduledJobId: null };
    (db.query.monitors.findFirst as jest.Mock).mockResolvedValue(existing);
    const chain = { set: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), returning: jest.fn().mockResolvedValue([{ ...existing, frequencyMinutes: 120 }]) };
    (db.update as jest.Mock).mockReturnValue(chain);
    await updateMonitorHandler("m", { frequencyMinutes: 120 });
    expect(reconcileMonitorSchedule).toHaveBeenCalledWith("m", "p");
    await new Promise((resolve) => setTimeout(resolve, 0));
    // No immediate run: that path would read the monitor a second time and enqueue it.
    expect(db.query.monitors.findFirst).toHaveBeenCalledTimes(1);
    expect(chain.set.mock.calls[0][0]).not.toHaveProperty("heartbeatState");
  });
});

describe("triggerImmediateMonitorExecution", () => {
  it("queues the check without writing the target's credentials to the log", async () => {
    const target = "https://user:hunter2@example.com/health?api_key=s3cr3t-value";
    (db.query.monitors.findFirst as jest.Mock).mockResolvedValue({
      id: "monitor-1", projectId: "project-1", organizationId: "org-1", type: "http_request", target, config: {},
      frequencyMinutes: 5, enabled: true, status: "up",
    });
    const log = jest.spyOn(console, "log").mockImplementation(() => undefined);

    await triggerImmediateMonitorExecution("monitor-1");

    expect(addMonitorExecutionJobToQueue).toHaveBeenCalledWith(expect.objectContaining({ target }));
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/hunter2|s3cr3t-value/);
    log.mockRestore();
  });
});
