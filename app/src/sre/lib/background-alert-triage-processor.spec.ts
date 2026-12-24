const mockWorkerRun = jest.fn();
const mockWorkerClose = jest.fn();
const mockWorkerOn = jest.fn();

jest.mock("bullmq", () => ({
  DelayedError: class DelayedError extends Error {},
  Worker: jest.fn().mockImplementation(() => ({
    run: mockWorkerRun,
    close: mockWorkerClose,
    on: mockWorkerOn,
  })),
}));

jest.mock("@/lib/queue", () => ({
  getRedisConnection: jest.fn(() => ({ duplicate: jest.fn() })),
  queueLogger: { error: jest.fn(), info: jest.fn() },
}));

jest.mock("@/sre/lib/background-alert-triage", () => ({
  processSreBackgroundAlertTriageJob: jest.fn(),
}));
jest.mock("@/sre/lib/triage-skipped", () => ({ recordTriageSkipped: jest.fn(async () => true) }));

jest.mock("@/sre/lib/feature-gates", () => ({
  isSreBackgroundAlertTriageEnabled: jest.fn(),
}));

import { DelayedError, Worker } from "bullmq";
import { processSreBackgroundAlertTriageJob } from "@/sre/lib/background-alert-triage";
import { recordTriageSkipped } from "@/sre/lib/triage-skipped";
import { isSreBackgroundAlertTriageEnabled } from "@/sre/lib/feature-gates";
import {
  initializeSreAlertTriageProcessor,
  ORG_LIMIT_DEFER_DELAY_MS,
  ORG_LIMIT_DEFER_WINDOW_MS,
  shutdownSreAlertTriageProcessor,
} from "./background-alert-triage-processor";

const mockWorkerConstructor = Worker as unknown as jest.Mock;
const mockIsSreBackgroundAlertTriageEnabled = isSreBackgroundAlertTriageEnabled as jest.Mock;

describe("initializeSreAlertTriageProcessor", () => {
  beforeEach(async () => {
    await shutdownSreAlertTriageProcessor();
    jest.clearAllMocks();
    mockWorkerClose.mockResolvedValue(undefined);
    mockIsSreBackgroundAlertTriageEnabled.mockReturnValue(false);
  });

  afterEach(async () => {
    await shutdownSreAlertTriageProcessor();
  });

  it("does not create a worker when background triage is disabled", async () => {
    await expect(initializeSreAlertTriageProcessor()).resolves.toBe(false);

    expect(mockWorkerConstructor).not.toHaveBeenCalled();
    expect(mockWorkerRun).not.toHaveBeenCalled();
  });

  it("resolves after starting the long-lived worker run loop", async () => {
    mockIsSreBackgroundAlertTriageEnabled.mockReturnValue(true);
    mockWorkerRun.mockReturnValue(new Promise(() => undefined));

    const result = await Promise.race([
      initializeSreAlertTriageProcessor(),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 50)),
    ]);

    expect(result).toBe(true);
    expect(mockWorkerConstructor).toHaveBeenCalledTimes(1);
    expect(mockWorkerRun).toHaveBeenCalledTimes(1);
  });

  describe("job handler", () => {
    async function getHandler() {
      mockIsSreBackgroundAlertTriageEnabled.mockReturnValue(true);
      mockWorkerRun.mockReturnValue(new Promise(() => undefined));
      await initializeSreAlertTriageProcessor();
      return mockWorkerConstructor.mock.calls[0][1] as (
        job: { data: Record<string, unknown>; moveToDelayed?: jest.Mock; updateData?: jest.Mock },
        token?: string,
      ) => Promise<unknown>;
    }

    it("throws on failed triage so BullMQ retries the job", async () => {
      (processSreBackgroundAlertTriageJob as jest.Mock).mockResolvedValue({ success: false, error: "SRE triage failed" });
      const handler = await getHandler();

      await expect(handler({ data: {} })).rejects.toThrow("SRE triage failed");
    });

    it("delays a job blocked by the organization run cap without using an attempt", async () => {
      const limited = { success: true, skipped: true, reason: "org_concurrency_limit" };
      (processSreBackgroundAlertTriageJob as jest.Mock).mockResolvedValue(limited);
      const handler = await getHandler();
      const moveToDelayed = jest.fn().mockResolvedValue(undefined);
      const updateData = jest.fn().mockResolvedValue(undefined);
      const before = Date.now();

      await expect(handler({ data: { alertHistoryId: "a1" }, moveToDelayed, updateData }, "tok")).rejects.toBeInstanceOf(
        DelayedError,
      );
      expect(moveToDelayed).toHaveBeenCalledWith(expect.any(Number), "tok");
      expect(moveToDelayed.mock.calls[0][0]).toBeGreaterThanOrEqual(before + ORG_LIMIT_DEFER_DELAY_MS);
      // The first block is recorded so the window is measured from it, not from when the job was queued.
      expect(updateData).toHaveBeenCalledWith({ alertHistoryId: "a1", orgLimitFirstBlockedAt: expect.any(Number) });
      expect(updateData.mock.calls[0][0].orgLimitFirstBlockedAt).toBeGreaterThanOrEqual(before);
    });

    it("also delays a job whose daily token limiter was unavailable, so triage is not dropped", async () => {
      (processSreBackgroundAlertTriageJob as jest.Mock).mockResolvedValue({ success: true, skipped: true, reason: "daily_limit_unavailable" });
      const handler = await getHandler();
      const moveToDelayed = jest.fn().mockResolvedValue(undefined);
      await expect(handler({ data: { alertHistoryId: "a1" }, moveToDelayed, updateData: jest.fn() }, "tok")).rejects.toBeInstanceOf(DelayedError);
    });

    it("keeps the first block time on later deferrals", async () => {
      const limited = { success: true, skipped: true, reason: "org_concurrency_limit" };
      (processSreBackgroundAlertTriageJob as jest.Mock).mockResolvedValue(limited);
      const handler = await getHandler();
      const moveToDelayed = jest.fn().mockResolvedValue(undefined);
      const updateData = jest.fn();
      const data = { orgLimitFirstBlockedAt: Date.now() - 60_000 };

      await expect(handler({ data, moveToDelayed, updateData }, "tok")).rejects.toBeInstanceOf(DelayedError);
      expect(updateData).not.toHaveBeenCalled();
      // The alert was counted before the job was first deferred.
      expect(processSreBackgroundAlertTriageJob).toHaveBeenCalledWith(data, { deferredReplay: true });
    });

    it("gives up deferring once the window since the first block has passed", async () => {
      const limited = { success: true, skipped: true, reason: "org_concurrency_limit", incidentId: "inc-1" };
      (processSreBackgroundAlertTriageJob as jest.Mock).mockResolvedValue(limited);
      const handler = await getHandler();
      const moveToDelayed = jest.fn();
      const firstBlockedAt = Date.now() - ORG_LIMIT_DEFER_WINDOW_MS - 1;

      await expect(handler({ data: { orgLimitFirstBlockedAt: firstBlockedAt }, moveToDelayed }, "tok")).resolves.toEqual(limited);
      expect(moveToDelayed).not.toHaveBeenCalled();
      // The incident is left without AI triage: its timeline says why.
      expect(recordTriageSkipped).toHaveBeenCalledWith("inc-1", "org_concurrency_limit", { blockedSince: new Date(firstBlockedAt) });
    });

    it("fails the job when the give-up note could not be saved, so BullMQ tries again", async () => {
      (processSreBackgroundAlertTriageJob as jest.Mock).mockResolvedValue({
        success: true,
        skipped: true,
        reason: "org_concurrency_limit",
        incidentId: "inc-1",
      });
      (recordTriageSkipped as jest.Mock).mockResolvedValueOnce(false);
      const handler = await getHandler();

      await expect(
        handler({ data: { orgLimitFirstBlockedAt: Date.now() - ORG_LIMIT_DEFER_WINDOW_MS - 1 }, moveToDelayed: jest.fn() }, "tok"),
      ).rejects.toThrow("Could not record the skipped triage");
    });

    it("does not throw for skipped jobs", async () => {
      const skipped = { success: true, skipped: true, reason: "already_triaged" };
      (processSreBackgroundAlertTriageJob as jest.Mock).mockResolvedValue(skipped);
      const handler = await getHandler();

      await expect(handler({ data: {} })).resolves.toEqual(skipped);
    });
  });
});
