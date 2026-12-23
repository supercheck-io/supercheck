const mockAdd = jest.fn().mockResolvedValue({ id: "queued-job" });
jest.mock("bullmq", () => ({
  Queue: jest.fn().mockImplementation(() => ({
    add: mockAdd,
    on: jest.fn(),
  })),
}));

jest.mock("@/lib/queue", () => ({
  getRedisConnection: jest.fn(() => ({ duplicate: jest.fn() })),
  queueLogger: { error: jest.fn(), info: jest.fn() },
}));

jest.mock("@/sre/lib/feature-gates", () => ({
  isSreBackgroundAlertTriageEnabled: jest.fn(),
}));

jest.mock("@/utils/db", () => ({
  db: {
    select: jest.fn(),
  },
}));

import { Queue } from "bullmq";
import { isSreBackgroundAlertTriageEnabled } from "@/sre/lib/feature-gates";
import { db } from "@/utils/db";
import { enqueueSreAlertTriageJob, enqueueSreSourceFailure, enqueueSreSourceRecovery } from "./background-alert-triage-queue";

const mockQueueConstructor = Queue as unknown as jest.Mock;
const mockIsSreBackgroundAlertTriageEnabled = isSreBackgroundAlertTriageEnabled as jest.Mock;
const mockDb = db as jest.Mocked<typeof db>;
const { queueLogger: mockQueueLogger } = jest.requireMock("@/lib/queue") as {
  queueLogger: { error: jest.Mock; info: jest.Mock };
};

function selectRows(rows: unknown[]) {
  const builder = {
    from: jest.fn(),
    leftJoin: jest.fn(),
    where: jest.fn(),
    orderBy: jest.fn(),
    limit: jest.fn(),
  };
  builder.from.mockReturnValue(builder);
  builder.leftJoin.mockReturnValue(builder);
  builder.where.mockReturnValue(builder);
  builder.orderBy.mockReturnValue(builder);
  builder.limit.mockResolvedValue(rows);
  return builder;
}

function mockAlertRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "018f0000-0000-7000-8000-000000000001",
    status: "sent",
    type: "monitor_failure",
    monitorId: "018f0000-0000-7000-8000-000000000011",
    jobId: null,
    deliveryMetadata: null,
    monitorOrganizationId: "018f0000-0000-7000-8000-000000000002",
    monitorProjectId: "018f0000-0000-7000-8000-000000000003",
    jobOrganizationId: null,
    jobProjectId: null,
    ...overrides,
  };
}

describe("enqueueSreAlertTriageJob", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsSreBackgroundAlertTriageEnabled.mockReturnValue(false);
  });

  it("does not create a queue when background triage is disabled", async () => {
    const result = await enqueueSreAlertTriageJob({ alertHistoryId: "018f0000-0000-7000-8000-000000000001" });

    expect(result).toBeNull();
    expect(mockQueueConstructor).not.toHaveBeenCalled();
  });

  it("does not enqueue invalid alert IDs", async () => {
    mockIsSreBackgroundAlertTriageEnabled.mockReturnValue(true);

    const result = await enqueueSreAlertTriageJob({ alertHistoryId: "not-a-uuid" });

    expect(result).toBeNull();
    expect(mockQueueConstructor).not.toHaveBeenCalled();
  });

  it("enqueues a deterministic triage job when enabled", async () => {
    mockIsSreBackgroundAlertTriageEnabled.mockReturnValue(true);
    const alertHistoryId = "018f0000-0000-7000-8000-000000000001";
    mockDb.select.mockReturnValueOnce(selectRows([mockAlertRow()]) as never);

    await enqueueSreAlertTriageJob({ alertHistoryId });

    const queue = mockQueueConstructor.mock.results[0].value;
    expect(queue.add).toHaveBeenCalledWith("triage-alert-history", { alertHistoryId }, {
        jobId: `sre-alert-triage-${alertHistoryId}`,
    });
  });

  it.each(["failed", "sent"])("enqueues %s firing and recovery alerts", async (status) => {
    mockIsSreBackgroundAlertTriageEnabled.mockReturnValue(true);
    mockDb.select
      .mockReturnValueOnce(selectRows([mockAlertRow({ status })]) as never)
      .mockReturnValueOnce(selectRows([mockAlertRow({ status, type: "monitor_recovery" })]) as never);

    // The queue is a module singleton, so assert on the returned job instead of the constructor.
    expect(await enqueueSreAlertTriageJob({ alertHistoryId: "018f0000-0000-7000-8000-000000000001" })).toEqual({ id: "queued-job" });
    expect(await enqueueSreAlertTriageJob({ alertHistoryId: "018f0000-0000-7000-8000-000000000002" })).toEqual({ id: "queued-job" });
  });

  it("gives up on an add that never settles (Redis offline queue), so callers do not hang", async () => {
    mockIsSreBackgroundAlertTriageEnabled.mockReturnValue(true);
    mockDb.select.mockReturnValueOnce(selectRows([mockAlertRow()]) as never);
    mockAdd.mockReturnValueOnce(new Promise(() => {}));
    jest.useFakeTimers();
    try {
      const settled = expect(enqueueSreAlertTriageJob({ alertHistoryId: "018f0000-0000-7000-8000-000000000001" })).rejects.toThrow(
        "timed out",
      );
      await jest.advanceTimersByTimeAsync(5_000);
      await settled;
    } finally {
      jest.useRealTimers();
    }
  });

  it("queues a recovery under the worker's own job id, and nothing while incidents are off", async () => {
    const recovery = { sourceType: "monitor" as const, sourceId: "018f0000-0000-7000-8000-000000000011", recoveredAt: "2026-01-01T00:00:00.000Z" };
    mockIsSreBackgroundAlertTriageEnabled.mockReturnValue(false);
    expect(await enqueueSreSourceRecovery(recovery)).toBeNull();
    expect(mockAdd).not.toHaveBeenCalled();
    mockIsSreBackgroundAlertTriageEnabled.mockReturnValue(true);
    await enqueueSreSourceRecovery(recovery);
    expect(mockAdd).toHaveBeenCalledWith(
      "source-recovery",
      { sourceRecovery: recovery },
      { jobId: `sre-recovery-monitor-${recovery.sourceId}-${Date.parse(recovery.recoveredAt)}` },
    );
  });

  it("bounds the source-failure add the same way", async () => {
    mockIsSreBackgroundAlertTriageEnabled.mockReturnValue(true);
    mockAdd.mockReturnValueOnce(new Promise(() => {}));
    jest.useFakeTimers();
    try {
      const settled = expect(
        enqueueSreSourceFailure({ sourceType: "monitor", sourceId: "018f0000-0000-7000-8000-000000000011", firedAt: new Date().toISOString() } as never),
      ).rejects.toThrow("timed out");
      await jest.advanceTimersByTimeAsync(5_000);
      await settled;
    } finally {
      jest.useRealTimers();
    }
  });

  it("keys a source failure by its check, also when it carries an earlier alert's time", async () => {
    mockIsSreBackgroundAlertTriageEnabled.mockReturnValue(true);
    const failure = { sourceType: "monitor", sourceId: "018f0000-0000-7000-8000-000000000011", type: "monitor_failure", message: "down", firedAt: "2026-01-01T00:00:00.000Z" } as const;
    await enqueueSreSourceFailure(failure);
    expect(mockAdd).toHaveBeenLastCalledWith("source-failure", { sourceFailure: failure }, { jobId: `sre-failure-monitor-${failure.sourceId}-${Date.parse(failure.firedAt)}` });
    const checkedAt = new Date("2026-01-01T00:05:00.000Z");
    await enqueueSreSourceFailure(failure, checkedAt);
    expect(mockAdd).toHaveBeenLastCalledWith("source-failure", { sourceFailure: failure }, { jobId: `sre-failure-monitor-${failure.sourceId}-${checkedAt.getTime()}` });
  });

  it("skips non-sent alerts before they reach the background queue", async () => {
    mockIsSreBackgroundAlertTriageEnabled.mockReturnValue(true);
    const alertHistoryId = "018f0000-0000-7000-8000-000000000001";
    mockDb.select.mockReturnValueOnce(selectRows([mockAlertRow({ status: "pending" })]) as never);

    const result = await enqueueSreAlertTriageJob({ alertHistoryId });

    expect(result).toBeNull();
    expect(mockQueueConstructor).not.toHaveBeenCalled();
    expect(mockQueueLogger.info).toHaveBeenCalledWith(
      {
        event: "sre_alert_triage_enqueue_skipped",
        alertHistoryId,
        reason: "non_sent_alert",
      },
      "SRE alert triage enqueue skipped"
    );
  });
});
