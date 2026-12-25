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
const mockUpdated = jest.fn();
jest.mock("@/utils/db", () => ({
  db: {
    execute: (...a: unknown[]) => mockExecute(...a),
    transaction: (run: (tx: unknown) => unknown) =>
      run({ update: () => ({ set: (values: unknown) => ({ where: () => ({ returning: async () => (mockUpdated(values), [{ id: "e" }]) }) }) }) }),
  },
}));
const mockNotify = jest.fn();
jest.mock("@/lib/sre/incident-notifier", () => ({ notifyIncidentEvent: (...a: unknown[]) => mockNotify(...a) }));
jest.mock("@/lib/sre/incident-maintenance", () => ({ incidentHeldForMaintenance: async () => false }));
jest.mock("./incident-lifecycle", () => ({ isAssignableUser: async () => true, incidentChecksSwitchedOff: async () => false }));
const mockReportProblem = jest.fn();
jest.mock("@/lib/sentry-lazy", () => ({
  checkedTick: (_slug: string, _schedule: unknown, run: () => unknown) => run(),
  reportProblem: (...a: unknown[]) => mockReportProblem(...a),
}));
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
    mockNotify.mockReset().mockResolvedValue(true);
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

    const escalation = (id: string) => [{ id, organization_id: "o", project_id: "p", escalate_channel_id: null, escalate_user_id: "u", attempt: 1, period: null }];

    it("on shutdown also waits for a stuck tick that a later one took over from", async () => {
      let release: (rows: unknown[]) => void = () => undefined;
      mockExecute.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
      startIncidentReminders();
      await jest.advanceTimersByTimeAsync(6 * 60_000);
      expect(mockExecute).toHaveBeenCalledTimes(3);
      let closed = false;
      const closing = shutdownIncidentRenotifyScheduler().then(() => { closed = true; });
      await jest.advanceTimersByTimeAsync(1_000);
      expect(closed).toBe(false);
      release([]);
      await closing;
    });

    it("on shutdown finishes and records the page being sent, and starts no other", async () => {
      mockExecute.mockResolvedValueOnce(escalation("e1")).mockResolvedValue(escalation("e2"));
      let finish: (sent: boolean) => void = () => undefined;
      mockNotify.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
      startIncidentReminders();
      await jest.advanceTimersByTimeAsync(60_000);
      const closing = shutdownIncidentRenotifyScheduler();
      finish(true);
      await closing;
      expect(mockNotify).toHaveBeenCalledTimes(1);
      expect(mockUpdated).toHaveBeenCalledWith(expect.objectContaining({ escalatedAt: expect.any(Date) }));
      expect(mockExecute).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["reports a tick in which every page failed", [false, false], 1],
      ["does not report a tick in which some page went out", [false, true], 0],
    ])("%s", async (_name, outcomes, reports) => {
      mockExecute.mockResolvedValueOnce(escalation("e1")).mockResolvedValueOnce(escalation("e2"));
      for (const sent of outcomes) mockNotify.mockResolvedValueOnce(sent);
      startIncidentReminders();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(mockNotify).toHaveBeenCalledTimes(2);
      expect(mockReportProblem).toHaveBeenCalledTimes(reports);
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
