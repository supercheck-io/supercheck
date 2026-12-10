/** @jest-environment node */
const queue = { upsertJobScheduler: jest.fn(), removeJobScheduler: jest.fn(), removeRepeatable: jest.fn() };
const mockDeleting = jest.fn();
jest.mock("@/utils/db", () => ({ db: { select: () => ({ from: () => ({ where: () => ({ limit: () => mockDeleting() }) }) }) } }));
jest.mock("./queue", () => ({ getQueues: async () => ({ monitorSchedulerQueue: queue }) }));

import { createHash } from "crypto";
import { monitorOffsetMs, removeScheduledMonitor, scheduleMonitor } from "./monitor-scheduler";

const opts = { monitorId: "m", frequencyMinutes: 5, jobData: { type: "website" } as never };

beforeEach(() => {
  jest.resetAllMocks();
  mockDeleting.mockResolvedValue([]);
  queue.removeJobScheduler.mockResolvedValue(true);
  queue.removeRepeatable.mockResolvedValue(false);
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

describe("aborted (timed-out) callers do not mutate the queue", () => {
  it("removeScheduledMonitor removes the monitor's scheduler by id when not aborted", async () => {
    expect(await removeScheduledMonitor("m", new AbortController().signal)).toBe(true);
    expect(queue.removeJobScheduler).toHaveBeenCalledWith("scheduled-monitor-m");
  });

  it("removeScheduledMonitor reports an absent scheduler as false, and throws on a queue failure", async () => {
    queue.removeJobScheduler.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("redis down"));
    await expect(removeScheduledMonitor("m")).resolves.toBe(false);
    await expect(removeScheduledMonitor("m")).rejects.toThrow("redis down");
  });

  it("removeScheduledMonitor does nothing once aborted", async () => {
    const ctl = new AbortController();
    ctl.abort();
    await expect(removeScheduledMonitor("m", ctl.signal)).rejects.toBeDefined();
    expect(queue.removeJobScheduler).not.toHaveBeenCalled();
  });

  it("scheduleMonitor does not upsert when aborted while the deleting lookup was pending", async () => {
    const ctl = new AbortController();
    mockDeleting.mockImplementation(async () => {
      ctl.abort();
      return [];
    });
    await expect(scheduleMonitor(opts, ctl.signal)).rejects.toBeDefined();
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });

  it("scheduleMonitor starts no legacy cleanup when aborted while the upsert was pending", async () => {
    const ctl = new AbortController();
    queue.upsertJobScheduler.mockImplementation(async () => ctl.abort());
    await expect(scheduleMonitor(opts, ctl.signal)).resolves.toBe("m");
    expect(queue.removeRepeatable).not.toHaveBeenCalled();
  });

  it("scheduleMonitor upserts the scheduler, then removes a legacy repeatable at the same cadence", async () => {
    await expect(scheduleMonitor(opts)).resolves.toBe("m");
    expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
      "scheduled-monitor-m",
      { every: 300_000, offset: monitorOffsetMs("m", 300_000) },
      expect.objectContaining({ name: "scheduled-monitor-m", data: expect.objectContaining({ monitorId: "m", frequencyMinutes: 5, retryLimit: 3 }) }),
    );
    expect(queue.removeRepeatable).toHaveBeenCalledWith("scheduled-monitor-m", { every: 300_000 }, "scheduled-monitor-m");
    expect(queue.upsertJobScheduler.mock.invocationCallOrder[0]).toBeLessThan(queue.removeRepeatable.mock.invocationCallOrder[0]);
  });

  it("keeps the live scheduler when removing a legacy repeatable fails afterwards", async () => {
    queue.removeRepeatable.mockRejectedValue(new Error("blip"));
    await expect(scheduleMonitor(opts)).resolves.toBe("m");
  });

  it("applies the synthetic frequency floor", async () => {
    await scheduleMonitor({ ...opts, frequencyMinutes: 1, jobData: { type: "synthetic_test" } as never });
    expect(queue.upsertJobScheduler.mock.calls[0][1].every).toBe(5 * 60_000);
  });

  it("refuses a monitor being deleted", async () => {
    mockDeleting.mockResolvedValue([{ id: "m" }]);
    await expect(scheduleMonitor(opts)).rejects.toThrow("being deleted");
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });

  it("never schedules a heartbeat", async () => {
    await expect(scheduleMonitor({ ...opts, jobData: { type: "heartbeat" } as never })).rejects.toThrow("heartbeat");
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
  });
});

describe("scheduleMonitor spreads monitors with a stable offset", () => {
  it("is stable per monitor, inside (0, every), and differs between monitors", () => {
    const every = 5 * 60_000;
    const a = monitorOffsetMs("11111111-1111-1111-1111-111111111111", every);
    expect(monitorOffsetMs("11111111-1111-1111-1111-111111111111", every)).toBe(a);
    const offsets = new Set<number>();
    for (let n = 0; n < 20; n++) offsets.add(monitorOffsetMs(`00000000-0000-0000-0000-${String(n).padStart(12, "0")}`, every));
    expect(offsets.size).toBeGreaterThan(15);
    for (const o of offsets) {
      expect(o).toBeGreaterThan(0);
      expect(o).toBeLessThan(every);
    }
  });

  it("keeps the series of the legacy repeatables (hash mod every), mapping 0 to 1 ms", () => {
    const every = 5 * 60_000;
    const id = "22222222-2222-2222-2222-222222222222";
    expect(monitorOffsetMs(id, every)).toBe(createHash("sha1").update(id).digest().readUInt32BE(0) % every);
    expect(monitorOffsetMs(id, 1)).toBe(1); // anything mod 1 is 0
  });
});
