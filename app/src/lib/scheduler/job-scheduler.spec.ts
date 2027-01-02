jest.mock("@/lib/deletion/org-state");
import { getExecutionPolicy } from "@/lib/execution/execution-policy";
jest.mock("@/lib/execution/execution-policy", () => ({
  ...jest.requireActual("@/lib/execution/execution-policy"),
  getExecutionPolicy: jest.fn(async (organizationId: string) => {
    const { subscriptionService } = jest.requireMock("@/lib/services/subscription-service");
    await subscriptionService.blockUntilSubscribed(organizationId);
    await subscriptionService.requireValidPolarCustomer(organizationId);
    return { tier: "paid", priority: 0, runningCapacity: 5, queuedCapacity: 50 };
  }),
}));
jest.mock("@/lib/execution-api-responses", () => ({
  getSafeExecutionQueueErrorDetails: jest.fn(() => "Failed to queue execution"),
}));
jest.mock("@/lib/job-scheduler", () => ({ deleteScheduledJob: jest.fn().mockResolvedValue(true) }));
jest.mock("@/utils/db", () => ({
  db: {
    select: jest.fn(),
    insert: jest.fn(),
    update: jest.fn(),
    transaction: jest.fn(),
  },
}));
jest.mock("@/lib/queue", () => ({
  addJobToQueue: jest.fn(),
  addK6JobToQueue: jest.fn(),
  assertExecutionQueueReady: jest.fn().mockResolvedValue(undefined),
  getQueues: jest.fn(),
  queueLogger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));
jest.mock("@/lib/job-execution-utils", () => ({
  prepareJobTestScripts: jest.fn(),
}));
jest.mock("@/lib/location-registry", () => ({
  resolveProjectK6Location: jest.fn(),
  assertProjectSupportsBrowser: jest.fn().mockResolvedValue(undefined),
  LocationWorkloadUnavailableError: class LocationWorkloadUnavailableError extends Error {
    workload = "browser";
  },
}));
jest.mock("@/lib/services/subscription-service", () => {
  class SubscriptionAccessDeniedError extends Error {
    constructor(
      message: string,
      readonly reason: string,
    ) {
      super(message);
    }
  }
  return {
    SubscriptionAccessDeniedError,
    subscriptionService: {
      blockUntilSubscribed: jest.fn(),
      requireValidPolarCustomer: jest.fn(),
    },
  };
});
jest.mock("@/lib/services/polar-usage.service", () => ({
  polarUsageService: { shouldBlockUsage: jest.fn() },
}));

import { db } from "@/utils/db";
import {
  SubscriptionAccessDeniedError,
  subscriptionService,
} from "@/lib/services/subscription-service";
import { polarUsageService } from "@/lib/services/polar-usage.service";
import {
  assertProjectSupportsBrowser,
  resolveProjectK6Location,
} from "@/lib/location-registry";
import { processScheduledJob } from "./job-scheduler";
import { addK6JobToQueue, assertExecutionQueueReady } from "@/lib/queue";
import { prepareJobTestScripts } from "@/lib/job-execution-utils";
import { deleteScheduledJob } from "@/lib/job-scheduler";
import { isOrgPendingDeletion } from "@/lib/deletion/org-state";

const scheduledJob = {
  data: {
    jobId: "job-1",
    projectId: "project-1",
    organizationId: "org-1",
  },
} as Parameters<typeof processScheduledJob>[0];

function selectRows(rows: unknown[]) {
  const limit = jest.fn().mockResolvedValue(rows);
  return {
    from: jest.fn().mockReturnValue({
      where: jest.fn().mockReturnValue({
        limit,
        orderBy: jest.fn().mockReturnValue({ limit }),
      }),
    }),
  };
}

describe("scheduled execution admission", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (db.update as jest.Mock).mockReturnValue({
      set: jest.fn().mockReturnValue({ where: jest.fn().mockResolvedValue(undefined) }),
    });
    (polarUsageService.shouldBlockUsage as jest.Mock).mockResolvedValue({
      blocked: false,
    });
    (subscriptionService.blockUntilSubscribed as jest.Mock).mockResolvedValue(
      undefined,
    );
    (
      subscriptionService.requireValidPolarCustomer as jest.Mock
    ).mockResolvedValue(undefined);
  });

  it("does nothing and drops its schedule for a job being deleted", async () => {
    (db.select as jest.Mock).mockReturnValueOnce(
      selectRows([{ id: "job-1", projectId: "project-1", organizationId: "org-1", jobType: "playwright", cronSchedule: "*/5 * * * *", deletingAt: new Date() }]),
    );
    const values = jest.fn();
    (db.insert as jest.Mock).mockReturnValue({ values });
    await expect(processScheduledJob(scheduledJob)).resolves.toEqual({ success: true });
    expect(values).not.toHaveBeenCalled();
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it("does nothing for a pending-deletion organization, reads the database fresh, and leaves the schedule to quiescing", async () => {
    (db.select as jest.Mock).mockReturnValueOnce(
      selectRows([{ id: "job-1", projectId: "project-1", organizationId: "org-1", jobType: "playwright", cronSchedule: "*/5 * * * *", deletingAt: null }]),
    );
    (isOrgPendingDeletion as jest.Mock).mockResolvedValueOnce(true);
    const values = jest.fn();
    (db.insert as jest.Mock).mockReturnValue({ values });
    await expect(processScheduledJob(scheduledJob)).resolves.toEqual({ success: true });
    expect(isOrgPendingDeletion).toHaveBeenCalledWith("org-1", { fresh: true });
    expect(values).not.toHaveBeenCalled();
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(deleteScheduledJob).not.toHaveBeenCalled(); // a tick racing a cancellation must not strip the restored schedule
  });

  it("records only one blocked run while the job stays blocked for the same reason", async () => {
    (db.select as jest.Mock)
      .mockReturnValueOnce(
        selectRows([{ id: "job-1", projectId: "project-1", organizationId: "org-1", jobType: "playwright", cronSchedule: "*/5 * * * *" }]),
      )
      .mockReturnValueOnce(selectRows([{ status: "active" }]))
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([{ status: "blocked", errorDetails: "Spending limit reached" }]));
    (polarUsageService.shouldBlockUsage as jest.Mock).mockResolvedValue({ blocked: true, reason: "Spending limit reached" });
    const values = jest.fn().mockResolvedValue(undefined);
    (db.insert as jest.Mock).mockReturnValue({ values });

    await expect(processScheduledJob(scheduledJob)).resolves.toEqual({ success: true });
    expect(values).not.toHaveBeenCalled();
  });

  it("records a blocked run when subscription validation blocks the tick", async () => {
    (db.select as jest.Mock).mockReturnValueOnce(
      selectRows([
        {
          id: "job-1",
          projectId: "project-1",
          organizationId: "org-1",
          jobType: "playwright",
          cronSchedule: "*/5 * * * *",
        },
      ]),
    )
      .mockReturnValueOnce(selectRows([{ status: "active" }]));
    (subscriptionService.blockUntilSubscribed as jest.Mock).mockRejectedValue(
      new SubscriptionAccessDeniedError("inactive", "subscription_required"),
    );

    (db.select as jest.Mock).mockReturnValueOnce(selectRows([])).mockReturnValueOnce(selectRows([]));
    const values = jest.fn().mockResolvedValue(undefined);
    (db.insert as jest.Mock).mockReturnValue({ values });

    await expect(processScheduledJob(scheduledJob)).resolves.toEqual({
      success: true,
    });
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({ status: "blocked", trigger: "schedule", errorDetails: "inactive" }),
    );
  });

  it("records a blocked run when the organization spending limit blocks the tick", async () => {
    (db.select as jest.Mock).mockReturnValueOnce(
      selectRows([
        {
          id: "job-1",
          projectId: "project-1",
          organizationId: "org-1",
          jobType: "playwright",
          cronSchedule: "*/5 * * * *",
        },
      ]),
    )
      .mockReturnValueOnce(selectRows([{ status: "active" }]));
    (polarUsageService.shouldBlockUsage as jest.Mock).mockResolvedValue({
      blocked: true,
      reason: "Spending limit reached",
    });

    (db.select as jest.Mock).mockReturnValueOnce(selectRows([])).mockReturnValueOnce(selectRows([]));
    const values = jest.fn().mockResolvedValue(undefined);
    (db.insert as jest.Mock).mockReturnValue({ values });

    await expect(processScheduledJob(scheduledJob)).resolves.toEqual({
      success: true,
    });
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({ status: "blocked", errorDetails: "Spending limit reached" }),
    );
  });

  it("deduplicates a prior queued run", async () => {
    (db.select as jest.Mock)
      .mockReturnValueOnce(
        selectRows([
          {
            id: "job-1",
            projectId: "project-1",
            organizationId: "org-1",
            jobType: "playwright",
            cronSchedule: "*/5 * * * *",
          },
        ]),
      )
      .mockReturnValueOnce(selectRows([{ status: "active" }]))
      .mockReturnValueOnce(selectRows([{ id: "run-queued" }]));

    await expect(processScheduledJob(scheduledJob)).resolves.toEqual({
      success: true,
    });
    expect(db.insert).not.toHaveBeenCalled();
    expect(subscriptionService.blockUntilSubscribed).not.toHaveBeenCalled();
  });

  describe("redelivered ticks", () => {
    const tick = { ...scheduledJob, id: "repeat:abc:1700000000000", attemptsMade: 0 } as Parameters<typeof processScheduledJob>[0];
    const jobRow = { id: "job-1", projectId: "project-1", organizationId: "org-1", jobType: "playwright", cronSchedule: "*/5 * * * *" };

    it("skips a tick that already created a run even after that run finished", async () => {
      (db.select as jest.Mock)
        .mockReturnValueOnce(selectRows([jobRow]))
        .mockReturnValueOnce(selectRows([{ status: "active" }]))
        .mockReturnValueOnce(selectRows([{ id: "run-of-this-tick" }]));

      await expect(processScheduledJob(tick)).resolves.toEqual({ success: true });
      expect(db.insert).not.toHaveBeenCalled();
      expect(polarUsageService.shouldBlockUsage).not.toHaveBeenCalled();
    });

    afterEach(() => (db.transaction as jest.Mock).mockReset());

    // Runs the callback against a transaction whose lookup sees `existing`.
    function mockTransaction(existing: unknown[], values = jest.fn().mockResolvedValue(undefined)) {
      const execute = jest.fn().mockResolvedValue(undefined);
      (db.transaction as jest.Mock).mockImplementation(async (callback: (tx: unknown) => unknown) =>
        callback({ execute, select: jest.fn().mockReturnValue(selectRows(existing)), insert: jest.fn().mockReturnValue({ values }) }),
      );
      return { execute, values };
    }

    it("stamps the tick key on the run it creates under a tick-scoped advisory lock", async () => {
      (db.select as jest.Mock)
        .mockReturnValueOnce(selectRows([jobRow]))
        .mockReturnValueOnce(selectRows([{ status: "active" }]))
        .mockReturnValueOnce(selectRows([]))
        .mockReturnValueOnce(selectRows([]))
        .mockReturnValueOnce(selectRows([]));
      (polarUsageService.shouldBlockUsage as jest.Mock).mockResolvedValue({ blocked: true, reason: "Spending limit reached" });
      const { execute, values } = mockTransaction([]);

      await processScheduledJob({ ...tick, attemptsMade: 1 } as typeof tick);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(values).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ scheduleTickKey: "repeat:abc:1700000000000:1" }) }),
      );
    });

    it("inserts nothing when an overlapping processor created the tick's run first", async () => {
      (db.select as jest.Mock)
        .mockReturnValueOnce(selectRows([jobRow]))
        .mockReturnValueOnce(selectRows([{ status: "active" }]))
        .mockReturnValueOnce(selectRows([]))
        .mockReturnValueOnce(selectRows([]));
      const { values } = mockTransaction([{ id: "run-of-the-other-processor" }]);

      await expect(processScheduledJob(tick)).resolves.toEqual({ success: true });
      expect(values).not.toHaveBeenCalled();
      expect(db.update).toHaveBeenCalledTimes(1); // only the nextRunAt bookkeeping; no job or run touched
    });
  });

  it("checks the queue is reachable before it creates the run, and retries the tick when it is not", async () => {
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([{ id: "job-1", projectId: "project-1", organizationId: "org-1", jobType: "playwright", cronSchedule: "*/5 * * * *" }]))
      .mockReturnValueOnce(selectRows([{ status: "active" }]))
      .mockReturnValueOnce(selectRows([]));
    (assertExecutionQueueReady as jest.Mock).mockRejectedValueOnce(new Error("queue unavailable"));

    await expect(processScheduledJob(scheduledJob)).rejects.toThrow("queue unavailable");
    expect(db.insert).not.toHaveBeenCalled();
  });

  it("records a failed run instead of skipping silently when no location supports the workload", async () => {
    const { LocationWorkloadUnavailableError } = jest.requireMock(
      "@/lib/location-registry",
    );
    (db.select as jest.Mock)
      .mockReturnValueOnce(
        selectRows([
          {
            id: "job-1",
            projectId: "project-1",
            organizationId: "org-1",
            jobType: "playwright",
            cronSchedule: "*/5 * * * *",
          },
        ]),
      )
      .mockReturnValueOnce(selectRows([{ status: "active" }]))
      .mockReturnValueOnce(selectRows([]));
    (assertProjectSupportsBrowser as jest.Mock).mockRejectedValueOnce(
      new LocationWorkloadUnavailableError(),
    );
    const values = jest.fn().mockResolvedValue(undefined);
    (db.insert as jest.Mock).mockReturnValue({ values });

    await expect(processScheduledJob(scheduledJob)).resolves.toEqual({
      success: true,
    });
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: "job-1",
        status: "failed",
        trigger: "schedule",
      }),
    );
  });

  it("records a failed k6 run when no k6-capable location exists for the project", async () => {
    const { LocationWorkloadUnavailableError } = jest.requireMock(
      "@/lib/location-registry",
    );
    (db.select as jest.Mock)
      .mockReturnValueOnce(
        selectRows([
          {
            id: "job-1",
            projectId: "project-1",
            organizationId: "org-1",
            jobType: "k6",
            cronSchedule: "*/5 * * * *",
          },
        ]),
      )
      .mockReturnValueOnce(selectRows([{ status: "active" }]))
      .mockReturnValueOnce(selectRows([]));
    (resolveProjectK6Location as jest.Mock).mockRejectedValueOnce(
      new LocationWorkloadUnavailableError(),
    );
    const values = jest.fn().mockResolvedValue(undefined);
    (db.insert as jest.Mock).mockReturnValue({ values });

    await expect(processScheduledJob(scheduledJob)).resolves.toEqual({
      success: true,
    });
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "failed",
        metadata: expect.objectContaining({ executionEngine: "k6", cronSchedule: "*/5 * * * *" }),
      }),
    );
  });

  it.each([
    ["multiple tests", [{ id: "t1", type: "performance", script: "x" }, { id: "t2", type: "performance", script: "x" }]],
    ["an over-limit script", [{ id: "t1", type: "performance", script: "import http from 'k6/http';\nexport const options = { vus: 100000, duration: '1m' };\nexport default function() { http.get('https://x.test'); }" }]],
  ])("fails the run without enqueueing a k6 job with %s", async (_n, testScripts) => {
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([{ id: "job-1", projectId: "project-1", organizationId: "org-1", jobType: "k6", status: "pending", cronSchedule: "*/5 * * * *" }]))
      .mockReturnValueOnce(selectRows([{ status: "active" }]))
      .mockReturnValueOnce(selectRows([]));
    (resolveProjectK6Location as jest.Mock).mockResolvedValueOnce("global");
    (db.insert as jest.Mock).mockReturnValue({ values: jest.fn().mockResolvedValue(undefined) });
    const set = jest.fn().mockReturnValue({ where: jest.fn().mockResolvedValue(undefined) });
    (db.update as jest.Mock).mockReturnValue({ set });
    (prepareJobTestScripts as jest.Mock).mockResolvedValueOnce({
      testScripts,
      variableResolution: { variables: {}, secrets: {}, files: [] },
    });

    await expect(processScheduledJob(scheduledJob)).resolves.toEqual({ success: false });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
    expect(addK6JobToQueue).not.toHaveBeenCalled();
  });

  it.each(["paid", "trial"] as const)("rethrows unexpected location resolution errors for %s access", async (tier) => {
    if (tier === "trial") jest.mocked(getExecutionPolicy).mockResolvedValueOnce({ tier, priority: 1, runningCapacity: 1, queuedCapacity: 10, expiresAt: new Date(Date.now() + 60_000), k6MaxVus: 5, k6RemainingVuMs: 9_000_000, playwrightRemainingMs: 1000 });
    (db.select as jest.Mock)
      .mockReturnValueOnce(
        selectRows([
          {
            id: "job-1",
            projectId: "project-1",
            organizationId: "org-1",
            jobType: "k6",
            cronSchedule: "*/5 * * * *",
          },
        ]),
      )
      .mockReturnValueOnce(selectRows([{ status: "active" }]))
      .mockReturnValueOnce(selectRows([]));
    (resolveProjectK6Location as jest.Mock).mockRejectedValueOnce(
      new Error("db down"),
    );
    await expect(processScheduledJob(scheduledJob)).rejects.toThrow("db down");
    if (tier === "trial") expect(polarUsageService.shouldBlockUsage).not.toHaveBeenCalled();
  });

  it("rethrows unexpected billing dependency errors for scheduler retry", async () => {
    (db.select as jest.Mock)
      .mockReturnValueOnce(
        selectRows([
          {
            id: "job-1",
            projectId: "project-1",
            organizationId: "org-1",
            jobType: "playwright",
            cronSchedule: "*/5 * * * *",
          },
        ]),
      )
      .mockReturnValueOnce(selectRows([{ status: "active" }]))
      .mockReturnValueOnce(selectRows([]));
    (subscriptionService.blockUntilSubscribed as jest.Mock).mockRejectedValue(
      new Error("billing database unavailable"),
    );
    (db.update as jest.Mock).mockReturnValue({
      set: jest.fn().mockReturnValue({
        where: jest.fn().mockResolvedValue(undefined),
      }),
    });

    await expect(processScheduledJob(scheduledJob)).rejects.toThrow(
      "billing database unavailable",
    );
    expect(db.insert).not.toHaveBeenCalled();
  });
});

describe("scheduled job bookkeeping", () => {
  const jobRow = {
    id: "job-1",
    projectId: "project-1",
    organizationId: "org-1",
    jobType: "playwright",
    cronSchedule: "*/5 * * * *",
    status: "idle",
  };
  const sets: Array<Record<string, unknown>> = [];

  beforeEach(() => {
    jest.clearAllMocks();
    sets.length = 0;
    (polarUsageService.shouldBlockUsage as jest.Mock).mockResolvedValue({ blocked: false });
    (subscriptionService.blockUntilSubscribed as jest.Mock).mockResolvedValue(undefined);
    (subscriptionService.requireValidPolarCustomer as jest.Mock).mockResolvedValue(undefined);
    (db.update as jest.Mock).mockReturnValue({
      set: jest.fn((values: Record<string, unknown>) => {
        sets.push(values);
        return { where: jest.fn().mockResolvedValue(undefined) };
      }),
    });
    (db.insert as jest.Mock).mockReturnValue({ values: jest.fn().mockResolvedValue(undefined) });
  });

  it("advances nextRunAt when the tick is skipped because a run is still active", async () => {
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([jobRow]))
      .mockReturnValueOnce(selectRows([{ status: "active" }]))
      .mockReturnValueOnce(selectRows([{ id: "run-active" }]));
    await processScheduledJob(scheduledJob);
    expect(sets).toContainEqual(expect.objectContaining({ nextRunAt: expect.any(Date) }));
  });

  it("does not leave the job running when enqueueing fails", async () => {
    const { prepareJobTestScripts } = jest.requireMock("@/lib/job-execution-utils");
    prepareJobTestScripts.mockResolvedValue({
      testScripts: [{ id: "t1", name: "T", script: "x", type: "browser" }],
      variableResolution: { variables: {}, secrets: {}, files: {} },
    });
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([jobRow]))
      .mockReturnValueOnce(selectRows([{ status: "active" }]))
      .mockReturnValueOnce(selectRows([]));
    const { addJobToQueue } = jest.requireMock("@/lib/queue");
    addJobToQueue.mockRejectedValue(new Error("queue down"));
    await expect(processScheduledJob(scheduledJob)).resolves.toEqual({ success: false });
    // Recomputed from the runs, after the run is failed.
    expect(sets.at(-1)).toEqual({ status: expect.anything() });
    expect(sets.at(-1)).not.toEqual({ status: "running" });
  });

  it("removes the repeatable and creates no run when the project is soft-deleted", async () => {
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([jobRow]))
      .mockReturnValueOnce(selectRows([{ status: "deleted" }]));
    await expect(processScheduledJob(scheduledJob)).resolves.toEqual({ success: true });
    expect(deleteScheduledJob).toHaveBeenCalledWith("job-1", { throwOnError: true });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it("rethrows a Redis failure while removing the repeatable so BullMQ retries", async () => {
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([{ ...jobRow, cronSchedule: null }]))
      .mockReturnValueOnce(selectRows([{ status: "active" }]));
    jest.mocked(deleteScheduledJob).mockRejectedValueOnce(new Error("redis down"));
    await expect(processScheduledJob(scheduledJob)).rejects.toThrow("redis down");
  });

  it("removes the repeatable when the job no longer has a cron schedule", async () => {
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([{ ...jobRow, cronSchedule: null }]))
      .mockReturnValueOnce(selectRows([{ status: "active" }]));
    await processScheduledJob(scheduledJob);
    expect(deleteScheduledJob).toHaveBeenCalledWith("job-1", { throwOnError: true });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it("leaves queued runs to the worker's stalled sweep instead of expiring them here", async () => {
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([jobRow]))
      .mockReturnValueOnce(selectRows([{ status: "active" }]))
      .mockReturnValueOnce(selectRows([{ id: "run-active" }]));
    await processScheduledJob(scheduledJob);
    expect(sets).not.toContainEqual(expect.objectContaining({ status: "error" }));
  });

  it("does not fail the job or other runs when no run was inserted", async () => {
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([jobRow]))
      .mockReturnValueOnce(selectRows([{ status: "active" }]))
      .mockReturnValueOnce(selectRows([]));
    (subscriptionService.blockUntilSubscribed as jest.Mock).mockRejectedValue(new Error("db down"));
    await expect(processScheduledJob(scheduledJob)).rejects.toThrow("db down");
    expect(sets).not.toContainEqual({ status: "error" });
  });

  it("only errors this tick's run and writes a safe message when post-insert work throws", async () => {
    const { prepareJobTestScripts } = jest.requireMock("@/lib/job-execution-utils");
    prepareJobTestScripts.mockRejectedValue(new Error("secret internal detail"));
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([jobRow]))
      .mockReturnValueOnce(selectRows([{ status: "active" }]))
      .mockReturnValueOnce(selectRows([]));
    await processScheduledJob(scheduledJob);
    expect(sets.map((values) => values.errorDetails)).toContain("Failed to prepare test scripts");
    expect(JSON.stringify(sets.map((values) => values.errorDetails))).not.toContain("secret internal detail");
  });
});

describe("legacy repeatables during the job scheduler rollout", () => {
  const schedulerQueue = { getJobScheduler: jest.fn(), removeJobScheduler: jest.fn() };
  const nextMinute = Math.ceil(Date.now() / 60_000) * 60_000 + 60_000;
  const coveringScheduler = { key: "scheduled-job-job-1", iterationCount: 4, pattern: "* * * * *", tz: "UTC", next: nextMinute };
  const makeLegacyTick = (pattern?: string) => ({ ...scheduledJob, id: "repeat:md5:1", repeatJobKey: "md5", attemptsMade: 0, timestamp: Date.now(), opts: { delay: 0, ...(pattern && { repeat: { pattern } }) } }) as unknown as Parameters<typeof processScheduledJob>[0];
  const legacyTick = makeLegacyTick();

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(jest.requireMock("@/lib/queue").getQueues).mockResolvedValue({ jobSchedulerQueue: schedulerQueue });
    schedulerQueue.removeJobScheduler.mockResolvedValue(true);
  });

  it("a legacy tick next to the job's scheduler removes itself and creates no run", async () => {
    // Fired every minute three times already: its first fire was before the tick's slot.
    schedulerQueue.getJobScheduler.mockResolvedValue(coveringScheduler);
    (db.select as jest.Mock).mockReturnValueOnce(selectRows([{ id: "job-1", projectId: "project-1", organizationId: "org-1", cronSchedule: "*/5 * * * *" }]));
    await expect(processScheduledJob(legacyTick)).resolves.toEqual({ success: true });
    expect(schedulerQueue.getJobScheduler).toHaveBeenCalledWith("scheduled-job-job-1");
    expect(schedulerQueue.removeJobScheduler).toHaveBeenCalledWith("md5");
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it("still skips a covered legacy tick when removing its repeatable fails", async () => {
    schedulerQueue.getJobScheduler.mockResolvedValue(coveringScheduler);
    schedulerQueue.removeJobScheduler.mockRejectedValue(new Error("redis down"));
    (db.select as jest.Mock).mockReturnValueOnce(selectRows([{ id: "job-1", projectId: "project-1", organizationId: "org-1", cronSchedule: "*/5 * * * *" }]));
    await expect(processScheduledJob(legacyTick)).resolves.toEqual({ success: true });
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it("a retry of an admitted legacy tick is not reclassified as a duplicate", async () => {
    schedulerQueue.getJobScheduler.mockResolvedValue(coveringScheduler);
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([{ id: "job-1", projectId: "project-1", organizationId: "org-1", cronSchedule: null }]))
      .mockReturnValueOnce(selectRows([{ status: "active" }]));
    await processScheduledJob({ ...legacyTick, attemptsMade: 1 } as typeof legacyTick);
    expect(deleteScheduledJob).toHaveBeenCalled(); // went on past the duplicate check (here: cron cleared)
  });

  it("a legacy tick from before the scheduler's first fire runs even after the scheduler fired", async () => {
    // Fired once (iterationCount 2): its first fire is one minute before next, after this tick's slot.
    schedulerQueue.getJobScheduler.mockResolvedValue({ ...coveringScheduler, iterationCount: 2 });
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([{ id: "job-1", projectId: "project-1", organizationId: "org-1", cronSchedule: null }]))
      .mockReturnValueOnce(selectRows([{ status: "active" }]));
    await processScheduledJob({ ...legacyTick, timestamp: Date.now() - 10 * 60_000 } as typeof legacyTick);
    expect(deleteScheduledJob).toHaveBeenCalled();
  });

  it("a legacy tick whose slot came before the new scheduler's first fire is not treated as a duplicate", async () => {
    schedulerQueue.getJobScheduler.mockResolvedValue({ key: "scheduled-job-job-1", iterationCount: 1, next: Date.now() + 3_600_000 });
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([{ id: "job-1", projectId: "project-1", organizationId: "org-1", cronSchedule: null }]))
      .mockReturnValueOnce(selectRows([{ status: "active" }]));
    await processScheduledJob(legacyTick);
    expect(schedulerQueue.removeJobScheduler).toHaveBeenCalledWith("md5");
    expect(deleteScheduledJob).toHaveBeenCalled(); // went on past the duplicate check (here: cron cleared)
  });

  it("drops a legacy tick left on the cron the job had before an edit, even when the scheduler does not cover its slot", async () => {
    schedulerQueue.getJobScheduler.mockResolvedValue({ key: "scheduled-job-job-1", iterationCount: 1, next: Date.now() + 3_600_000 });
    (db.select as jest.Mock).mockReturnValueOnce(selectRows([{ id: "job-1", projectId: "project-1", organizationId: "org-1", cronSchedule: "*/5 * * * *" }]));
    const stale = makeLegacyTick("0 * * * *");
    await expect(processScheduledJob(stale)).resolves.toEqual({ success: true });
    expect(schedulerQueue.removeJobScheduler).toHaveBeenCalledWith("md5");
    expect(db.select).toHaveBeenCalledTimes(1); // no run
  });

  it("a legacy tick of a job whose cron was cleared still reaches the schedule cleanup", async () => {
    schedulerQueue.getJobScheduler.mockResolvedValue({ key: "scheduled-job-job-1", iterationCount: 1, next: Date.now() + 3_600_000 });
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([{ id: "job-1", projectId: "project-1", organizationId: "org-1", cronSchedule: null }]))
      .mockReturnValueOnce(selectRows([{ status: "active" }]));
    // Cron cleared: not stale, so it reaches the schedule_cleared cleanup instead of returning early.
    await processScheduledJob(makeLegacyTick("*/5 * * * *"));
    expect(deleteScheduledJob).toHaveBeenCalled();
  });

  it("a scheduler tick never looks for a legacy duplicate", async () => {
    (db.select as jest.Mock).mockReturnValueOnce(selectRows([{ id: "job-1", projectId: "project-1", organizationId: "org-1", cronSchedule: "*/5 * * * *", deletingAt: new Date() }]));
    const tick = { ...scheduledJob, id: "repeat:scheduled-job-job-1:1", repeatJobKey: "scheduled-job-job-1" } as unknown as Parameters<typeof processScheduledJob>[0];
    await processScheduledJob(tick);
    expect(schedulerQueue.getJobScheduler).not.toHaveBeenCalled();
    expect(deleteScheduledJob).toHaveBeenCalledWith("job-1", { throwOnError: true });
    expect(schedulerQueue.removeJobScheduler).not.toHaveBeenCalled(); // deleteScheduledJob already covered it
  });

  it("drops its own legacy repeatable along with the scheduler when the job should no longer run", async () => {
    schedulerQueue.getJobScheduler.mockResolvedValue(undefined);
    (db.select as jest.Mock).mockReturnValueOnce(selectRows([{ id: "job-1", projectId: "project-1", organizationId: "org-1", cronSchedule: "*/5 * * * *", deletingAt: new Date() }]));
    await expect(processScheduledJob(legacyTick)).resolves.toEqual({ success: true });
    expect(deleteScheduledJob).toHaveBeenCalledWith("job-1", { throwOnError: true });
    expect(schedulerQueue.removeJobScheduler).toHaveBeenCalledWith("md5");
  });
});
