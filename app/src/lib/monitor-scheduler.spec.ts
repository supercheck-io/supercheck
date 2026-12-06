/** @jest-environment node */
const queue = { getRepeatableJobs: jest.fn(), removeRepeatableByKey: jest.fn(), add: jest.fn() };
const mockDeleting = jest.fn();
jest.mock("@/utils/db", () => ({ db: { select: () => ({ from: () => ({ where: () => ({ limit: () => mockDeleting() }) }) }) } }));
jest.mock("./queue", () => ({ getQueues: async () => ({ monitorSchedulerQueue: queue }) }));
import { createHash } from "crypto";
import { monitorOffsetMs, removeScheduledMonitor, scheduleMonitor } from "./monitor-scheduler";

const job = { id: "m", key: "k:m", name: "scheduled-monitor-m" };
const opts = { monitorId: "m", frequencyMinutes: 5, jobData: { type: "website" } as never };

beforeEach(() => {
  jest.resetAllMocks();
  mockDeleting.mockResolvedValue([]);
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

describe("aborted (timed-out) callers do not mutate the queue", () => {
  it("removeScheduledMonitor removes when not aborted", async () => {
    queue.getRepeatableJobs.mockResolvedValue([job]);
    expect(await removeScheduledMonitor("m", new AbortController().signal)).toBe(true);
    expect(queue.removeRepeatableByKey).toHaveBeenCalledWith("k:m");
  });

  it("removeScheduledMonitor skips the removal when aborted while the read was pending", async () => {
    const ctl = new AbortController();
    queue.getRepeatableJobs.mockImplementation(async () => {
      ctl.abort();
      return [job];
    });
    await expect(removeScheduledMonitor("m", ctl.signal)).rejects.toBeDefined();
    expect(queue.removeRepeatableByKey).not.toHaveBeenCalled();
  });

  it("scheduleMonitor neither removes nor adds when aborted while the read was pending", async () => {
    const ctl = new AbortController();
    queue.getRepeatableJobs.mockImplementation(async () => {
      ctl.abort();
      return [job];
    });
    await expect(scheduleMonitor(opts, ctl.signal)).rejects.toBeDefined();
    expect(queue.removeRepeatableByKey).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("scheduleMonitor does not add when aborted after the replace", async () => {
    const ctl = new AbortController();
    queue.getRepeatableJobs.mockResolvedValue([job]);
    queue.removeRepeatableByKey.mockImplementation(async () => {
      ctl.abort();
    });
    await expect(scheduleMonitor(opts, ctl.signal)).rejects.toBeDefined();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it("scheduleMonitor adds normally without a signal", async () => {
    queue.getRepeatableJobs.mockResolvedValue([]);
    expect(await scheduleMonitor(opts)).toBe("m");
    expect(queue.add).toHaveBeenCalled();
  });
});

it("refuses to schedule a monitor that is being deleted", async () => {
  mockDeleting.mockResolvedValue([{ id: "m" }]);
  await expect(scheduleMonitor(opts)).rejects.toThrow("being deleted");
});

describe("heartbeat backstop (B9)", () => {
  it("scheduleMonitor refuses a heartbeat without touching the queue", async () => {
    queue.getRepeatableJobs.mockResolvedValue([]);
    await expect(scheduleMonitor({ ...opts, jobData: { type: "heartbeat" } as never })).rejects.toThrow("heartbeat");
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describe("scheduleMonitor spreads monitors with a stable offset", () => {
  const offsetOf = async (monitorId: string) => {
    queue.getRepeatableJobs.mockResolvedValue([]);
    await scheduleMonitor({ ...opts, monitorId });
    return queue.add.mock.calls.at(-1)[2].repeat.offset as number;
  };
  it("is stable per monitor, inside the interval, and differs between monitors", async () => {
    const a = await offsetOf("11111111-1111-1111-1111-111111111111");
    expect(await offsetOf("11111111-1111-1111-1111-111111111111")).toBe(a);
    const offsets = new Set<number>();
    for (let n = 0; n < 20; n++) offsets.add(await offsetOf(`00000000-0000-0000-0000-${String(n).padStart(12, "0")}`));
    expect(offsets.size).toBeGreaterThan(15);
    for (const o of offsets) expect(Math.abs(o)).toBeLessThan(5 * 60_000);
  });
  afterEach(() => jest.restoreAllMocks());

  // BullMQ's first delay: next epoch boundary + offset - now. The first run must be the next k*every+offset slot.
  it("lands the first run on the next element of the k*every+offset series, never skipping a slot", () => {
    const every = 5 * 60_000;
    const id = "22222222-2222-2222-2222-222222222222";
    const base = createHash("sha1").update(id).digest().readUInt32BE(0) % every;
    for (let now = 1_700_000_000_000; now < 1_700_000_000_000 + every * 2; now += 7_919) {
      const firstRun = Math.floor(now / every) * every + every + monitorOffsetMs(id, every, now);
      const expected = (Math.floor((now - base) / every) + 1) * every + base;
      expect(firstRun).toBe(expected);
      expect(firstRun).toBeGreaterThan(now);
      expect(firstRun - now).toBeLessThanOrEqual(every);
    }
  });

  it("passes the now-normalised offset to the queue", async () => {
    const every = 5 * 60_000;
    const id = "22222222-2222-2222-2222-222222222222";
    jest.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    queue.getRepeatableJobs.mockResolvedValue([]);
    await scheduleMonitor({ ...opts, monitorId: id });
    expect(queue.add.mock.calls.at(-1)[2].repeat.offset).toBe(monitorOffsetMs(id, every, 1_700_000_000_000));
  });
});
