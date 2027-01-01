/** @jest-environment node */
jest.mock("@/lib/deletion/org-state");

const mockResolveMonitorLocations = jest.fn();
const mockResolveDefaultMonitorLocations = jest.fn();
const mockGetFirstVisibleProjectRestrictionCode = jest.fn();

const mockUpdateWhere = jest.fn().mockResolvedValue(undefined);
const mockUpdateSet = jest.fn().mockReturnValue({ where: mockUpdateWhere });
const mockUpdate = jest.fn().mockReturnValue({ set: mockUpdateSet });

const mockInsertValues = jest.fn().mockResolvedValue(undefined);
const mockInsert = jest.fn().mockReturnValue({ values: mockInsertValues });

jest.mock("@/lib/queue", () => ({
  getQueues: jest.fn(),
  enqueueMonitorLocationJobs: jest.fn(),
  monitorQueueName: (location: string) => `monitor-${location}`,
  queueLogger: {
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
  },
}));

jest.mock("@/lib/monitor-cycles", () => ({
  ...jest.requireActual("@/lib/monitor-cycles"),
  abortMonitorCycle: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@/lib/location-registry", () => ({
  PROJECT_RESTRICTED_LOCATIONS_DISABLED_ERROR:
    "All restricted locations for this project are currently disabled. Enable at least one assigned location or remove the project restrictions.",
  getFirstVisibleProjectRestrictionCode: jest.fn(),
}));

jest.mock("@/lib/monitor-location-routing", () => ({
  partitionMonitorLocationsByAvailability: jest.fn(),
  resolveDefaultMonitorLocations: jest.fn(),
  resolveMonitorLocations: jest.fn(),
  // Real: it decides whether a failure is the customer's to fix or ours.
  isMonitorLocationResolutionError: jest.requireActual("@/lib/monitor-location-routing").isMonitorLocationResolutionError,
}));

jest.mock("@/utils/db", () => {
  const database = {
    update: jest.fn(() => mockUpdate()),
    insert: jest.fn(() => mockInsert()),
    select: jest.fn(() => ({ from: jest.fn().mockReturnThis(), where: jest.fn(() => {
      const rows = mockMonitorsFindFirst().then((monitor: unknown) => (monitor ? [monitor] : []));
      return Object.assign(rows, { for: () => rows });
    }) })),
    query: { monitors: { findFirst: jest.fn() }, monitorResults: { findFirst: jest.fn() } },
  };
  return { db: { ...database, transaction: jest.fn(async (callback: (tx: typeof database) => Promise<unknown>) => callback(database)) } };
});

jest.mock("@/lib/unchecked-monitors", () => ({ checkedStatuses: async () => new Map() }));

jest.mock("@/db/schema", () => ({
  monitors: {},
  monitorResults: {},
}));

jest.mock("drizzle-orm", () => ({
  and: jest.fn(),
  desc: jest.fn(),
  eq: jest.fn(),
  isNull: jest.fn(),
  sql: jest.fn(),
}));

jest.mock("./constants", () => ({
  EXECUTE_MONITOR_JOB_NAME: "executeMonitorJob",
}));

import { getQueues, enqueueMonitorLocationJobs } from "@/lib/queue";
import { partitionMonitorLocationsByAvailability } from "@/lib/monitor-location-routing";
import { db } from "@/utils/db";
import {
  getFirstVisibleProjectRestrictionCode,
  PROJECT_RESTRICTED_LOCATIONS_DISABLED_ERROR,
} from "@/lib/location-registry";
import {
  resolveDefaultMonitorLocations,
  resolveMonitorLocations,
} from "@/lib/monitor-location-routing";
import { MAX_WAITING_MONITOR_JOBS, processScheduledMonitor } from "./monitor-scheduler";
import { abortMonitorCycle, MonitorCycleClosedError, monitorCycleId } from "@/lib/monitor-cycles";

const mockMonitorsFindFirst = db.query.monitors.findFirst as jest.Mock;
const mockMonitorResultsFindFirst = db.query.monitorResults.findFirst as jest.Mock;

describe("monitor-scheduler", () => {
  const currentMonitor = { config: null, projectId: "project-1", type: "website", target: "https://example.com", frequencyMinutes: 5, enabled: true, status: "up" };
  beforeEach(() => {
    jest.clearAllMocks();

    mockResolveMonitorLocations.mockReset();
    mockResolveDefaultMonitorLocations.mockReset();
    mockGetFirstVisibleProjectRestrictionCode.mockReset();

    (resolveMonitorLocations as jest.Mock).mockImplementation(
      mockResolveMonitorLocations
    );
    (resolveDefaultMonitorLocations as jest.Mock).mockImplementation(
      mockResolveDefaultMonitorLocations
    );
    (getFirstVisibleProjectRestrictionCode as jest.Mock).mockImplementation(
      mockGetFirstVisibleProjectRestrictionCode
    );

    mockMonitorsFindFirst.mockResolvedValue(currentMonitor);
    mockMonitorResultsFindFirst.mockResolvedValue(null);
  });

  it.each([false, true])("refreshes changed routing config at the scheduled trigger (nested=%s)", async (nested) => {
    const oldConfig = { headers: { Authorization: "Bearer old-target-key" }, locationConfig: { enabled: true, locations: ["us-east"], threshold: 1 } };
    const config = { headers: { Authorization: "Bearer current-target-key" }, locationConfig: { enabled: true, locations: ["eu-central"], threshold: 1 }, alertChannels: ["new-channel"] };
    mockMonitorsFindFirst.mockResolvedValue({ ...currentMonitor, config });
    mockResolveMonitorLocations.mockResolvedValue(["eu-central"]);
    (getQueues as jest.Mock).mockResolvedValue({ monitorExecutionQueue: { "eu-central": {} } });
    (partitionMonitorLocationsByAvailability as jest.Mock).mockResolvedValue({ enqueuedLocations: ["eu-central"], skippedLocations: [] });
    (enqueueMonitorLocationJobs as jest.Mock).mockResolvedValue("group");
    const data = { monitorId: "monitor-1", projectId: "project-1", type: "website", target: "https://old.example.com", config: oldConfig };
    await processScheduledMonitor({ data: nested ? { monitorId: data.monitorId, jobData: data } : data } as never);
    expect(resolveMonitorLocations).toHaveBeenCalledWith(config.locationConfig, "project-1", { monitorType: "website" });
    expect(enqueueMonitorLocationJobs).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ config, target: currentMonitor.target, type: currentMonitor.type, projectId: currentMonitor.projectId, scheduledCheck: true }), ["eu-central"], expect.anything(), expect.anything());
  });

  it("skips a region whose queue is over the cap with nothing active, and keeps a busy one", async () => {
    mockMonitorsFindFirst.mockResolvedValue({ ...currentMonitor, config: {} });
    mockResolveMonitorLocations.mockResolvedValue(["eu-central", "asia-pacific"]);
    (getQueues as jest.Mock).mockResolvedValue({
      monitorExecutionQueue: {
        "eu-central": { getWaitingCount: jest.fn().mockResolvedValue(MAX_WAITING_MONITOR_JOBS + 1), getActiveCount: jest.fn().mockResolvedValue(4) },
        "asia-pacific": { getWaitingCount: jest.fn().mockResolvedValue(MAX_WAITING_MONITOR_JOBS + 1), getActiveCount: jest.fn().mockResolvedValue(0) },
      },
    });
    (partitionMonitorLocationsByAvailability as jest.Mock).mockResolvedValue({ enqueuedLocations: ["eu-central", "asia-pacific"], skippedLocations: [] });
    (enqueueMonitorLocationJobs as jest.Mock).mockResolvedValue("group");
    await processScheduledMonitor({ data: { monitorId: "monitor-1", projectId: "project-1", type: "website", target: "https://x.example.com" } } as never);
    expect(enqueueMonitorLocationJobs).toHaveBeenCalledWith(expect.anything(), expect.anything(), ["eu-central"], expect.anything(), expect.anything());
  });

  it.each([null, { enabled: false }, { status: "paused" }])("skips a removed or paused monitor %j", async monitor => {
    mockMonitorsFindFirst.mockResolvedValue(monitor);
    const result = await processScheduledMonitor({ data: { monitorId: "monitor-1", type: "website", target: "https://example.com" } } as never);
    expect(result).toEqual({ success: false });
    expect(resolveMonitorLocations).not.toHaveBeenCalled();
    expect(enqueueMonitorLocationJobs).not.toHaveBeenCalled();
  });

  it("removes its own repeatable schedule when the monitor is gone", async () => {
    mockMonitorsFindFirst.mockResolvedValue(null);
    const removeJobScheduler = jest.fn().mockResolvedValue(true);
    (getQueues as jest.Mock).mockResolvedValue({ monitorSchedulerQueue: { removeJobScheduler } });
    const job = { data: { monitorId: "monitor-1", type: "website", target: "https://example.com" }, repeatJobKey: "repeat-key" };
    await expect(processScheduledMonitor(job as never)).resolves.toEqual({ success: false });
    expect(removeJobScheduler).toHaveBeenCalledWith("repeat-key");
  });

  it("keeps the scheduler of a paused monitor, which a resume may be re-adding under the same id", async () => {
    mockMonitorsFindFirst.mockResolvedValue({ status: "paused" });
    const removeJobScheduler = jest.fn().mockResolvedValue(true);
    (getQueues as jest.Mock).mockResolvedValue({ monitorSchedulerQueue: { removeJobScheduler } });
    const job = { data: { monitorId: "monitor-1", type: "website", target: "https://example.com" }, repeatJobKey: "scheduled-monitor-monitor-1" };
    await expect(processScheduledMonitor(job as never)).resolves.toEqual({ success: false });
    expect(removeJobScheduler).not.toHaveBeenCalled();
  });

  it("drops a legacy repeatable of a paused monitor (resume never re-creates one)", async () => {
    mockMonitorsFindFirst.mockResolvedValue({ status: "paused" });
    const removeJobScheduler = jest.fn().mockResolvedValue(true);
    (getQueues as jest.Mock).mockResolvedValue({ monitorSchedulerQueue: { removeJobScheduler } });
    const job = { data: { monitorId: "monitor-1", type: "website", target: "https://example.com" }, repeatJobKey: "md5-key" };
    await expect(processScheduledMonitor(job as never)).resolves.toEqual({ success: false });
    expect(removeJobScheduler).toHaveBeenCalledWith("md5-key");
  });

  it("a legacy tick next to the monitor's scheduler removes itself and does not run", async () => {
    const removeJobScheduler = jest.fn().mockResolvedValue(true);
    // Fired twice a minute apart: its first fire (a minute ago) was before this tick's slot.
    const getJobScheduler = jest.fn().mockResolvedValue({ key: "scheduled-monitor-monitor-1", iterationCount: 3, every: 60_000, next: Date.now() + 60_000 });
    (getQueues as jest.Mock).mockResolvedValue({ monitorSchedulerQueue: { removeJobScheduler, getJobScheduler } });
    const job = { data: { monitorId: "monitor-1", type: "website", target: "https://example.com" }, repeatJobKey: "md5-key", attemptsMade: 0, timestamp: Date.now(), opts: { delay: 0 } };
    await expect(processScheduledMonitor(job as never)).resolves.toEqual({ success: false });
    expect(getJobScheduler).toHaveBeenCalledWith("scheduled-monitor-monitor-1");
    expect(removeJobScheduler).toHaveBeenCalledWith("md5-key");
    expect(enqueueMonitorLocationJobs).not.toHaveBeenCalled();
  });

  it("still skips a covered legacy tick when removing its repeatable fails", async () => {
    const removeJobScheduler = jest.fn().mockRejectedValue(new Error("redis down"));
    const getJobScheduler = jest.fn().mockResolvedValue({ key: "scheduled-monitor-monitor-1", iterationCount: 3, every: 60_000, next: Date.now() + 60_000 });
    (getQueues as jest.Mock).mockResolvedValue({ monitorSchedulerQueue: { removeJobScheduler, getJobScheduler } });
    const job = { data: { monitorId: "monitor-1", type: "website", target: "https://example.com" }, repeatJobKey: "md5-key", attemptsMade: 0, timestamp: Date.now(), opts: { delay: 0 } };
    await expect(processScheduledMonitor(job as never)).resolves.toEqual({ success: false });
    expect(enqueueMonitorLocationJobs).not.toHaveBeenCalled();
  });

  it.each([
    ["a retry of an admitted legacy tick", { attemptsMade: 1, timestamp: Date.now() }],
    ["a legacy tick from before the scheduler's first fire", { attemptsMade: 0, timestamp: Date.now() - 5 * 60_000 }],
  ])("%s still publishes its cycle", async (_label, tick) => {
    const removeJobScheduler = jest.fn().mockResolvedValue(true);
    const getJobScheduler = jest.fn().mockResolvedValue({ key: "scheduled-monitor-monitor-1", iterationCount: 3, every: 60_000, next: Date.now() + 60_000 });
    (getQueues as jest.Mock).mockResolvedValue({ monitorSchedulerQueue: { removeJobScheduler, getJobScheduler }, monitorExecutionQueue: { "eu-central": {} } });
    mockResolveMonitorLocations.mockResolvedValue(["eu-central"]);
    (partitionMonitorLocationsByAvailability as jest.Mock).mockResolvedValue({ enqueuedLocations: ["eu-central"], skippedLocations: [] });
    (enqueueMonitorLocationJobs as jest.Mock).mockResolvedValue("group");
    const job = { data: { monitorId: "monitor-1", type: "website", target: "https://example.com" }, repeatJobKey: "md5-key", opts: { delay: 0, attempts: 3 }, ...tick };
    await processScheduledMonitor(job as never);
    expect(removeJobScheduler).toHaveBeenCalledWith("md5-key");
    expect(enqueueMonitorLocationJobs).toHaveBeenCalled();
  });

  it("a legacy tick whose slot came before the new scheduler's first fire still runs once, and drops its repeatable", async () => {
    const removeJobScheduler = jest.fn().mockResolvedValue(true);
    const getJobScheduler = jest.fn().mockResolvedValue({ key: "scheduled-monitor-monitor-1", iterationCount: 1, next: Date.now() + 60_000 });
    (getQueues as jest.Mock).mockResolvedValue({ monitorSchedulerQueue: { removeJobScheduler, getJobScheduler }, monitorExecutionQueue: { "eu-central": {} } });
    mockResolveMonitorLocations.mockResolvedValue(["eu-central"]);
    (partitionMonitorLocationsByAvailability as jest.Mock).mockResolvedValue({ enqueuedLocations: ["eu-central"], skippedLocations: [] });
    (enqueueMonitorLocationJobs as jest.Mock).mockResolvedValue("group");
    const job = { data: { monitorId: "monitor-1", type: "website", target: "https://example.com" }, repeatJobKey: "md5-key", timestamp: Date.now() - 120_000, opts: { delay: 0 } };
    await processScheduledMonitor(job as never);
    expect(removeJobScheduler).toHaveBeenCalledWith("md5-key");
    expect(enqueueMonitorLocationJobs).toHaveBeenCalled();
  });

  it("a legacy tick of a monitor not yet migrated runs normally", async () => {
    const removeJobScheduler = jest.fn();
    const getJobScheduler = jest.fn().mockResolvedValue(undefined);
    (getQueues as jest.Mock).mockResolvedValue({ monitorSchedulerQueue: { removeJobScheduler, getJobScheduler }, monitorExecutionQueue: { "eu-central": {} } });
    mockResolveMonitorLocations.mockResolvedValue(["eu-central"]);
    (partitionMonitorLocationsByAvailability as jest.Mock).mockResolvedValue({ enqueuedLocations: ["eu-central"], skippedLocations: [] });
    (enqueueMonitorLocationJobs as jest.Mock).mockResolvedValue("group");
    const job = { data: { monitorId: "monitor-1", type: "website", target: "https://example.com" }, repeatJobKey: "md5-key" };
    await processScheduledMonitor(job as never);
    expect(removeJobScheduler).not.toHaveBeenCalled();
    expect(enqueueMonitorLocationJobs).toHaveBeenCalled();
  });

  it("never runs a heartbeat and drops its stray repeatable (B9)", async () => {
    mockMonitorsFindFirst.mockResolvedValue({ ...currentMonitor, type: "heartbeat", target: "" });
    const removeJobScheduler = jest.fn().mockResolvedValue(true);
    (getQueues as jest.Mock).mockResolvedValue({ monitorSchedulerQueue: { removeJobScheduler } });
    const job = { data: { monitorId: "monitor-1", type: "website", target: "" }, repeatJobKey: "repeat-key" };
    await expect(processScheduledMonitor(job as never)).resolves.toEqual({ success: false });
    expect(removeJobScheduler).toHaveBeenCalledWith("repeat-key");
    expect(jest.requireMock("@/lib/queue").enqueueMonitorLocationJobs).not.toHaveBeenCalled();
  });

  it("does nothing and drops its schedule for a monitor being deleted", async () => {
    mockMonitorsFindFirst.mockResolvedValue({ status: "up", enabled: true, deletingAt: new Date() });
    const removeJobScheduler = jest.fn().mockResolvedValue(true);
    (getQueues as jest.Mock).mockResolvedValue({ monitorSchedulerQueue: { removeJobScheduler } });
    const job = { data: { monitorId: "monitor-1", type: "website", target: "https://example.com" }, repeatJobKey: "repeat-key" };
    await expect(processScheduledMonitor(job as never)).resolves.toEqual({ success: false });
    expect(removeJobScheduler).toHaveBeenCalledWith("repeat-key");
    expect(jest.requireMock("@/lib/queue").enqueueMonitorLocationJobs).not.toHaveBeenCalled();
  });

  it("does nothing for a monitor of a pending-deletion organization, reading the database fresh and keeping the schedule", async () => {
    mockMonitorsFindFirst.mockResolvedValue({ status: "up", enabled: true, deletingAt: null, organizationId: "org-1" });
    const { isOrgPendingDeletion } = jest.requireMock("@/lib/deletion/org-state");
    isOrgPendingDeletion.mockResolvedValueOnce(true);
    const removeJobScheduler = jest.fn().mockResolvedValue(true);
    (getQueues as jest.Mock).mockResolvedValue({ monitorSchedulerQueue: { removeJobScheduler } });
    const job = { data: { monitorId: "monitor-1", type: "website", target: "https://example.com" }, repeatJobKey: "repeat-key" };
    await expect(processScheduledMonitor(job as never)).resolves.toEqual({ success: false });
    expect(isOrgPendingDeletion).toHaveBeenCalledWith("org-1", { fresh: true });
    expect(removeJobScheduler).not.toHaveBeenCalled();
    expect(jest.requireMock("@/lib/queue").enqueueMonitorLocationJobs).not.toHaveBeenCalled();
  });

  it("does not fail the job when removing its stale schedule fails", async () => {
    mockMonitorsFindFirst.mockResolvedValue(null);
    const removeJobScheduler = jest.fn().mockRejectedValue(new Error("redis down"));
    (getQueues as jest.Mock).mockResolvedValue({ monitorSchedulerQueue: { removeJobScheduler } });
    const job = { data: { monitorId: "monitor-1", type: "website", target: "https://example.com" }, repeatJobKey: "repeat-key" };
    await expect(processScheduledMonitor(job as never)).resolves.toEqual({ success: false });
  });

  it("records scheduling failures when project restrictions disable all allowed locations", async () => {
    const disabledRestrictionsError =
      "All restricted locations for this project are currently disabled. Enable at least one assigned location or remove the project restrictions.";

    mockResolveMonitorLocations
      .mockRejectedValueOnce(new Error(disabledRestrictionsError))
      .mockRejectedValueOnce(new Error(disabledRestrictionsError));
    mockResolveDefaultMonitorLocations.mockRejectedValue(
      new Error(disabledRestrictionsError)
    );
    mockGetFirstVisibleProjectRestrictionCode.mockResolvedValue("eu-central");

    await expect(
      processScheduledMonitor({
        data: {
          monitorId: "monitor-1",
          projectId: "project-1",
          type: "website",
          target: "https://example.com",
        },
      } as never)
    ).rejects.toThrow(disabledRestrictionsError);

    expect(db.update).toHaveBeenCalled();
    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        monitorId: "monitor-1",
        location: "eu-central",
        status: "error",
        isUp: false,
      })
    );
    expect(mockGetFirstVisibleProjectRestrictionCode).toHaveBeenCalledWith(
      "project-1"
    );
  });

  it("leaves the monitor as it is when Redis fails, even when some regional commands succeeded", async () => {
    mockResolveMonitorLocations.mockResolvedValue(["eu-central", "us-east"]);
    (getQueues as jest.Mock).mockResolvedValue({ monitorExecutionQueue: { "eu-central": {}, "us-east": {} } });
    (partitionMonitorLocationsByAvailability as jest.Mock).mockResolvedValue({ enqueuedLocations: ["eu-central", "us-east"], skippedLocations: [] });
    (enqueueMonitorLocationJobs as jest.Mock).mockRejectedValue(new Error("incomplete cycle enqueue"));
    await expect(processScheduledMonitor({ data: { monitorId: "monitor-1", type: "website", target: "https://example.com" } } as never)).rejects.toThrow("incomplete cycle enqueue");
    expect(mockUpdateSet).not.toHaveBeenCalled();
    expect(mockInsertValues).not.toHaveBeenCalled();
  });

  it.each(["Connection is closed.", "Unable to verify active monitor workers: connect ETIMEDOUT", "No enabled locations available. Create and enable at least one location in Super Admin."])(
    "never records our own failure as downtime, even with no retry left (%s)",
    async (message) => {
      mockResolveMonitorLocations.mockResolvedValue(["eu-central"]);
      (getQueues as jest.Mock).mockResolvedValue({ monitorExecutionQueue: { "eu-central": {} } });
      (partitionMonitorLocationsByAvailability as jest.Mock).mockResolvedValue({ enqueuedLocations: ["eu-central"], skippedLocations: [] });
      (enqueueMonitorLocationJobs as jest.Mock).mockRejectedValue(new Error(message));
      for (const attemptsMade of [0, 1, 2]) {
        // Rethrown, so the failed scheduler job still shows in queue alerting.
        await expect(processScheduledMonitor({ data: { monitorId: "monitor-1", type: "website", target: "https://example.com" }, attemptsMade, opts: { attempts: 3 } } as never)).rejects.toThrow(message);
      }
      expect(mockUpdateSet).not.toHaveBeenCalled();
      expect(mockInsertValues).not.toHaveBeenCalled();
    },
  );

  it("records a location setup the customer must fix once, only when no retry is left", async () => {
    const message = "Monitor has locations explicitly configured [eu-central] but none are currently enabled.";
    mockResolveMonitorLocations.mockRejectedValue(new Error(message));
    mockGetFirstVisibleProjectRestrictionCode.mockResolvedValue("eu-central");
    const attempt = (attemptsMade: number) =>
      processScheduledMonitor({ data: { monitorId: "monitor-1", type: "website", target: "https://example.com" }, attemptsMade, opts: { attempts: 3 } } as never);
    for (const attemptsMade of [0, 1]) {
      await expect(attempt(attemptsMade)).rejects.toThrow(message);
      expect(mockUpdateSet).not.toHaveBeenCalled();
    }
    await expect(attempt(2)).rejects.toThrow(message);
    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ status: "down" }));
    expect(mockInsertValues).toHaveBeenCalledTimes(1);
  });

  it("retries on a database read failure without recording the monitor as down", async () => {
    mockMonitorsFindFirst.mockRejectedValueOnce(new Error("connection pool exhausted"));
    await expect(processScheduledMonitor({ data: { monitorId: "monitor-1", type: "website", target: "https://example.com" } } as never)).rejects.toThrow("connection pool exhausted");
    expect(mockUpdateSet).not.toHaveBeenCalled();
    expect(mockInsertValues).not.toHaveBeenCalled();
    expect(enqueueMonitorLocationJobs).not.toHaveBeenCalled();
  });

  it("does not record downtime when no expected location has a live worker (closure flag off)", async () => {
    mockResolveMonitorLocations.mockResolvedValue(["eu-central"]);
    (getQueues as jest.Mock).mockResolvedValue({ monitorExecutionQueue: { "eu-central": {} } });
    (partitionMonitorLocationsByAvailability as jest.Mock).mockResolvedValue({ enqueuedLocations: [], skippedLocations: ["eu-central"] });
    await expect(processScheduledMonitor({ data: { monitorId: "monitor-1", type: "website", target: "https://example.com" } } as never)).rejects.toThrow("no jobs enqueued");
    expect(mockUpdateSet).not.toHaveBeenCalled();
    expect(mockInsertValues).not.toHaveBeenCalled();
  });

  describe("missing-cycle closure", () => {
    const data = { monitorId: "monitor-1", type: "website", target: "https://example.com" };
    const job = (overrides: Record<string, unknown> = {}) =>
      ({ id: "repeat:abc:1000", attemptsMade: 0, opts: { attempts: 3 }, data, ...overrides }) as never;
    beforeEach(() => {
      process.env.MISSING_CYCLE_CLOSURE_ENABLED = "true";
      mockResolveMonitorLocations.mockResolvedValue(["eu-central", "us-east"]);
      (getQueues as jest.Mock).mockResolvedValue({ monitorExecutionQueue: { "eu-central": {}, "us-east": {} } });
      (partitionMonitorLocationsByAvailability as jest.Mock).mockResolvedValue({ enqueuedLocations: ["eu-central", "us-east"], skippedLocations: [] });
    });
    afterEach(() => { delete process.env.MISSING_CYCLE_CLOSURE_ENABLED; });

    it("passes the scheduler job id and the configured regions, retrying until the last attempt", async () => {
      (enqueueMonitorLocationJobs as jest.Mock).mockResolvedValue("group");
      await processScheduledMonitor(job({ attemptsMade: 1 }));
      expect(enqueueMonitorLocationJobs).toHaveBeenCalledWith(
        expect.anything(), expect.anything(), ["eu-central", "us-east"], expect.anything(),
        expect.objectContaining({ key: "repeat:abc:1000", configuredLocations: ["eu-central", "us-east"], abortOnFailure: false }),
      );
      await processScheduledMonitor(job({ attemptsMade: 2 }));
      expect(enqueueMonitorLocationJobs).toHaveBeenLastCalledWith(
        expect.anything(), expect.anything(), expect.anything(), expect.anything(),
        expect.objectContaining({ abortOnFailure: true }),
      );
    });

    it("passes only the enqueued regions as configured when some have no live worker", async () => {
      (partitionMonitorLocationsByAvailability as jest.Mock).mockResolvedValue({ enqueuedLocations: ["eu-central"], skippedLocations: ["us-east"] });
      (enqueueMonitorLocationJobs as jest.Mock).mockResolvedValue("group");
      await processScheduledMonitor(job());
      expect(enqueueMonitorLocationJobs).toHaveBeenCalledWith(
        expect.anything(), expect.anything(), ["eu-central"], expect.anything(),
        expect.objectContaining({ configuredLocations: ["eu-central"] }),
      );
    });

    it("aborts the cycle on a final failure that happens before publication", async () => {
      (partitionMonitorLocationsByAvailability as jest.Mock).mockResolvedValue({ enqueuedLocations: [], skippedLocations: ["eu-central", "us-east"] });
      await expect(processScheduledMonitor(job({ attemptsMade: 2 }))).rejects.toThrow("no jobs enqueued");
      expect(abortMonitorCycle).toHaveBeenCalledWith(monitorCycleId("monitor-1", "repeat:abc:1000"));
    });

    it("skips the cycle without recording a scheduling failure when no expected location has a live worker", async () => {
      (partitionMonitorLocationsByAvailability as jest.Mock).mockResolvedValue({ enqueuedLocations: [], skippedLocations: ["eu-central", "us-east"] });
      mockUpdateSet.mockClear();
      mockInsertValues.mockClear();
      await expect(processScheduledMonitor(job({ attemptsMade: 2 }))).rejects.toThrow("no jobs enqueued");
      expect(mockUpdateSet).not.toHaveBeenCalled();
      expect(mockInsertValues).not.toHaveBeenCalled();
      expect(abortMonitorCycle).toHaveBeenCalled();
    });

    it("keeps the cycle for a retry while attempts remain", async () => {
      (partitionMonitorLocationsByAvailability as jest.Mock).mockResolvedValue({ enqueuedLocations: [], skippedLocations: ["eu-central"] });
      await expect(processScheduledMonitor(job({ attemptsMade: 0 }))).rejects.toThrow();
      expect(abortMonitorCycle).not.toHaveBeenCalled();
    });

    it("does not abort or double-count when the flag is off", async () => {
      delete process.env.MISSING_CYCLE_CLOSURE_ENABLED;
      (partitionMonitorLocationsByAvailability as jest.Mock).mockResolvedValue({ enqueuedLocations: [], skippedLocations: ["eu-central"] });
      await expect(processScheduledMonitor(job({ attemptsMade: 2 }))).rejects.toThrow();
      expect(abortMonitorCycle).not.toHaveBeenCalled();
    });

    it("skips publication into an already closed cycle without a second scheduling failure", async () => {
      (enqueueMonitorLocationJobs as jest.Mock).mockRejectedValue(new MonitorCycleClosedError("c", "closed"));
      mockUpdateSet.mockClear();
      expect(await processScheduledMonitor(job({ attemptsMade: 1 }))).toEqual({ success: false });
      expect(mockUpdateSet).not.toHaveBeenCalled();
      expect(abortMonitorCycle).not.toHaveBeenCalled();
    });
  });

  it.each(["up", "down"])("updates status-change time only when changing %s to down", async (status) => {
    mockMonitorsFindFirst.mockResolvedValue({ ...currentMonitor, status });
    mockResolveMonitorLocations.mockRejectedValue(new Error(PROJECT_RESTRICTED_LOCATIONS_DISABLED_ERROR));
    mockGetFirstVisibleProjectRestrictionCode.mockResolvedValue("eu-central");
    await expect(processScheduledMonitor({ data: { monitorId: "monitor-1", type: "website", target: "https://example.com" } } as never)).rejects.toThrow();
    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({
      lastStatusChangeAt: status === "up" ? expect.any(Date) : undefined,
    }));
  });
});
