const mockQueueClose = jest.fn();
const mockWorkerClose = jest.fn();
const mockSet = jest.fn(async () => "OK");

jest.mock("bullmq", () => ({
  Queue: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    close: mockQueueClose,
    upsertJobScheduler: jest.fn().mockResolvedValue(undefined),
  })),
  Worker: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    close: mockWorkerClose,
  })),
}));
jest.mock("@/lib/queue", () => ({
  getRedisConnection: jest.fn(async () => ({ duplicate: jest.fn(), set: mockSet })),
  queueLogger: { error: jest.fn(), info: jest.fn(), warn: jest.fn() },
}));
const mockExecute = jest.fn();
jest.mock("@/utils/db", () => ({ db: { execute: (...a: unknown[]) => mockExecute(...a) } }));
const mockSweep = jest.fn();
jest.mock("@/sre/lib/incident-sweep", () => ({ sweepSreIncidents: () => mockSweep() }));

import { Worker } from "bullmq";
import { getIncidentRenotifyQueue, initializeIncidentRenotifyScheduler, shutdownIncidentRenotifyScheduler, startIncidentReminders } from "./incident-renotify";

describe("incident-renotify lifecycle", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockQueueClose.mockResolvedValue(undefined);
    mockWorkerClose.mockResolvedValue(undefined);
    mockExecute.mockReset().mockResolvedValue([]);
    mockSweep.mockReset().mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await shutdownIncidentRenotifyScheduler();
  });

  it("closes the worker and queue on shutdown, and a second shutdown is a no-op", async () => {
    await initializeIncidentRenotifyScheduler();
    expect(getIncidentRenotifyQueue()).toBeDefined();

    await shutdownIncidentRenotifyScheduler();
    expect(mockWorkerClose).toHaveBeenCalledTimes(1);
    expect(mockQueueClose).toHaveBeenCalledTimes(1);
    expect(getIncidentRenotifyQueue()).toBeUndefined();

    await shutdownIncidentRenotifyScheduler();
    expect(mockWorkerClose).toHaveBeenCalledTimes(1);
  });

  it("stamps the heartbeat ingest key on its own timer, independent of the reminder job, and stops on shutdown", async () => {
    jest.useFakeTimers();
    try {
      await initializeIncidentRenotifyScheduler();
      expect(mockSet).toHaveBeenCalledWith("supercheck:heartbeat:ingest", expect.any(String), "EX", 150);
      mockSet.mockClear();
      jest.advanceTimersByTime(30_000);
      expect(mockSet).toHaveBeenCalledTimes(1);
      await shutdownIncidentRenotifyScheduler();
      mockSet.mockClear();
      jest.advanceTimersByTime(60_000);
      expect(mockSet).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it("still closes the queue when closing the worker fails, and can start again", async () => {
    await initializeIncidentRenotifyScheduler();
    mockWorkerClose.mockRejectedValueOnce(new Error("redis down"));

    await expect(shutdownIncidentRenotifyScheduler()).resolves.toBeUndefined();
    expect(mockQueueClose).toHaveBeenCalledTimes(1);

    await initializeIncidentRenotifyScheduler();
    expect(Worker).toHaveBeenCalledTimes(2);
  });

  describe("reminder timer", () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it("ticks every minute without Redis or the queue, once per replica, until shutdown", async () => {
      startIncidentReminders();
      startIncidentReminders();
      await jest.advanceTimersByTimeAsync(60_000);
      // One look for escalations and one for reminders.
      expect(mockExecute).toHaveBeenCalledTimes(2);
      expect(Worker).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(mockExecute).toHaveBeenCalledTimes(4);
      await shutdownIncidentRenotifyScheduler();
      await jest.advanceTimersByTimeAsync(120_000);
      expect(mockExecute).toHaveBeenCalledTimes(4);
    });

    it("goes on after a tick that failed", async () => {
      mockExecute.mockRejectedValueOnce(new Error("db down"));
      startIncidentReminders();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(mockExecute).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(mockExecute).toHaveBeenCalledTimes(3);
    });

    it("does not overlap a slow tick, but a stuck one stops blocking after five minutes", async () => {
      let release: (rows: unknown[]) => void = () => undefined;
      mockExecute.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
      startIncidentReminders();
      await jest.advanceTimersByTimeAsync(5 * 60_000);
      expect(mockExecute).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(mockExecute).toHaveBeenCalledTimes(3);
      release([]);
    });

    it("waits for the running tick on shutdown, so a page being sent is not sent twice", async () => {
      let release: (rows: unknown[]) => void = () => undefined;
      mockExecute.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
      startIncidentReminders();
      await jest.advanceTimersByTimeAsync(60_000);
      let closed = false;
      const closing = shutdownIncidentRenotifyScheduler().then(() => { closed = true; });
      await jest.advanceTimersByTimeAsync(1_000);
      expect(closed).toBe(false);
      release([]);
      await closing;
      expect(closed).toBe(true);
    });
  });

  it("the queue job only sweeps, and a failed sweep does not fail the job", async () => {
    mockSweep.mockRejectedValueOnce(new Error("db down"));
    await initializeIncidentRenotifyScheduler();
    const process = (Worker as unknown as jest.Mock).mock.calls[0][1] as () => Promise<unknown>;
    await expect(process()).resolves.toBeUndefined();
    expect(mockSweep).toHaveBeenCalledTimes(1);
    expect(mockExecute).not.toHaveBeenCalled();
  });
});
