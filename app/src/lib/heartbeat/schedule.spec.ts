/** @jest-environment node */
import { cronFallbackMinutes, cronShortestMinutes, trialIntervalMinutes, isValidTimeZone, nextCronOccurrence, nextDueAfterPing, validateHeartbeatSchedule } from "./schedule";

const ms = (iso: string) => new Date(iso).getTime();
const iso = (value: number | null) => (value === null ? null : new Date(value).toISOString());

describe("validateHeartbeatSchedule", () => {
  it("accepts no schedule, and a 5-field cron with or without a zone", () => {
    expect(validateHeartbeatSchedule(undefined, undefined)).toBeNull();
    expect(validateHeartbeatSchedule("", "")).toBeNull();
    expect(validateHeartbeatSchedule("0 2 * * *", undefined)).toBeNull();
    expect(validateHeartbeatSchedule("*/5 * * * 1-5", "America/New_York")).toBeNull();
  });

  it.each([
    ["0 0 2 * * *", "UTC"], // 6 fields (seconds) are refused
    ["61 * * * *", "UTC"],
    ["nope", "UTC"],
    ["0 2 * * *", "Not/AZone"],
    ["0 2 * * *", 5],
    [42, "UTC"],
    ["0 0 30 2 *", "UTC"], // 30 February never fires
    ["0 0 1 1 *", "UTC"], // yearly: longer than the 31 day limit
    ["0 0 31 4,6,9,11 *", "UTC"], // never fires
    ["0 0 1-2 1 *", "UTC"], // dense in January, then yearly
    ["x".repeat(101), "UTC"],
  ])("rejects cron %j with zone %j", (cron, zone) => {
    expect(validateHeartbeatSchedule(cron, zone)).toEqual(expect.any(String));
  });

  it("accepts a monthly cron in a daylight-saving zone: Oct 1 to Nov 1 is 31 days plus the clock change", () => {
    const now = ms("2026-12-05T00:00:00Z");
    expect(validateHeartbeatSchedule("0 0 1 * *", "Europe/Berlin", now)).toBeNull();
    expect(validateHeartbeatSchedule("0 3 1 * *", "Europe/Berlin", now)).toBeNull();
    expect(validateHeartbeatSchedule("0 0 31 * *", "Europe/Berlin", now)).not.toBeNull();
  });

  it("rejects a time zone without a cron", () => {
    expect(validateHeartbeatSchedule(undefined, "Europe/Berlin")).toMatch(/needs config.heartbeat.cron/);
  });

  it("checks IANA zone names", () => {
    expect(isValidTimeZone("Asia/Kolkata")).toBe(true);
    expect(isValidTimeZone("UTC")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus")).toBe(false);
  });
});

describe("nextCronOccurrence (time zones and DST)", () => {
  it("evaluates in the schedule's zone, including half-hour offsets", () => {
    expect(iso(nextCronOccurrence({ cron: "0 9 * * *", timezone: "Asia/Kolkata" }, ms("2026-06-01T00:00:00Z")))).toBe("2026-06-01T03:30:00.000Z");
    expect(iso(nextCronOccurrence({ cron: "0 9 * * *", timezone: "UTC" }, ms("2026-06-01T00:00:00Z")))).toBe("2026-06-01T09:00:00.000Z");
  });

  it("follows daylight saving: the same local hour is a different UTC hour in winter and summer", () => {
    const berlin = { cron: "0 2 * * *", timezone: "Europe/Berlin" };
    expect(iso(nextCronOccurrence(berlin, ms("2026-01-10T00:00:00Z")))).toBe("2026-01-10T01:00:00.000Z");
    expect(iso(nextCronOccurrence(berlin, ms("2026-07-09T22:00:00Z")))).toBe("2026-07-10T00:00:00.000Z");
  });

  it("spring forward: a local time that does not exist fires once, after the gap", () => {
    const ny = { cron: "30 2 * * *", timezone: "America/New_York" };
    // 2026-03-08 02:30 does not exist in New York (clocks jump 02:00 -> 03:00).
    const next = nextCronOccurrence(ny, ms("2026-03-08T05:00:00Z"));
    expect(next).toBe(ms("2026-03-08T07:30:00Z"));
    expect(nextCronOccurrence(ny, next!)).toBe(ms("2026-03-09T06:30:00Z"));
  });

  it("fall back: a repeated local time fires once, and the next day is on schedule", () => {
    const ny = { cron: "30 1 * * *", timezone: "America/New_York" };
    const first = nextCronOccurrence(ny, ms("2026-11-01T04:00:00Z"));
    expect(first).toBe(ms("2026-11-01T05:30:00Z"));
    expect(nextCronOccurrence(ny, first!)).toBe(ms("2026-11-02T06:30:00Z"));
  });

  it("returns quickly and null for a schedule that never fires", () => {
    const started = Date.now();
    expect(nextCronOccurrence({ cron: "0 0 31 4,6,9,11 *", timezone: "UTC" }, ms("2026-01-01T00:00:00Z"))).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("is null for an unusable schedule instead of throwing", () => {
    expect(nextCronOccurrence({ cron: "bad", timezone: "UTC" }, 0)).toBeNull();
    expect(nextCronOccurrence({ cron: "0 2 * * *", timezone: "Not/AZone" }, 0)).toBeNull();
  });
});

describe("nextDueAfterPing", () => {
  const daily = { cron: "0 2 * * *", timezone: "Europe/Berlin" }; // 01:00Z in winter

  it("on time: due at the next slot, with the gap after it", () => {
    const due = nextDueAfterPing(daily, ms("2026-01-10T01:00:20Z"), 10);
    expect(iso(due!.nextDueAt)).toBe("2026-01-11T01:00:00.000Z");
    expect(due!.dueGapMs).toBe(24 * 3_600_000);
  });

  it("a job that finishes up to the grace period early is not held to the slot it just served", () => {
    expect(iso(nextDueAfterPing(daily, ms("2026-01-10T00:56:00Z"), 10)!.nextDueAt)).toBe("2026-01-11T01:00:00.000Z");
    // Further than the grace period before the slot: that slot is still due.
    expect(iso(nextDueAfterPing(daily, ms("2026-01-10T00:30:00Z"), 10)!.nextDueAt)).toBe("2026-01-10T01:00:00.000Z");
  });

  it("the look-ahead is at most half the gap, so a frequent schedule still expects its next slot", () => {
    const everyTen = { cron: "*/10 * * * *", timezone: "UTC" };
    const due = nextDueAfterPing(everyTen, ms("2026-01-10T10:02:00Z"), 1440);
    expect(iso(due!.nextDueAt)).toBe("2026-01-10T10:10:00.000Z");
    expect(due!.dueGapMs).toBe(600_000);
  });

  it("weekday schedules: the gap spans the weekend", () => {
    const weekdays = { cron: "0 9 * * 1-5", timezone: "UTC" };
    const due = nextDueAfterPing(weekdays, ms("2026-01-09T09:00:30Z"), 10); // Friday
    expect(iso(due!.nextDueAt)).toBe("2026-01-12T09:00:00.000Z"); // Monday
    expect(due!.dueGapMs).toBe(24 * 3_600_000);
  });

  it("is null when the schedule cannot be evaluated", () => {
    expect(nextDueAfterPing({ cron: "bad", timezone: "UTC" }, 0, 5)).toBeNull();
  });
});

describe("nextDueAfterPing early-run window", () => {
  it("a late finish in a long gap keeps the next slot due (hourly, grace 45, ping at :40)", () => {
    const hourly = { cron: "0 * * * *", timezone: "UTC" };
    expect(iso(nextDueAfterPing(hourly, ms("2026-01-10T00:40:00Z"), 45)!.nextDueAt)).toBe("2026-01-10T01:00:00.000Z");
    // Within the 15 minute cap: treated as the early run of the 01:00 slot.
    expect(iso(nextDueAfterPing(hourly, ms("2026-01-10T00:50:00Z"), 45)!.nextDueAt)).toBe("2026-01-10T02:00:00.000Z");
  });
});

describe("cronFallbackMinutes", () => {
  it("is the longest gap, so the fallback deadline is never shorter than the real one", () => {
    const now = ms("2026-01-05T12:00:00Z"); // Monday
    expect(cronFallbackMinutes({ cron: "*/10 * * * *", timezone: "UTC" }, now)).toBe(10);
    expect(cronFallbackMinutes({ cron: "0 2 * * *", timezone: "UTC" }, now)).toBe(1440);
    expect(cronFallbackMinutes({ cron: "0 9 * * 1-5", timezone: "UTC" }, now)).toBe(3 * 1440); // Friday to Monday
  });

  it("is null for an interval monitor or a schedule that cannot be evaluated", () => {
    expect(cronFallbackMinutes(null)).toBeNull();
    expect(cronFallbackMinutes({ cron: "bad", timezone: "UTC" })).toBeNull();
  });
});

describe("trial interval for a cron heartbeat", () => {
  const now = ms("2026-01-05T12:00:00Z");
  it("is the shortest gap, rounded down to whole minutes", () => {
    expect(cronShortestMinutes({ cron: "* * * * *", timezone: "UTC" }, now)).toBe(1);
    expect(cronShortestMinutes({ cron: "0 9 * * 1-5", timezone: "UTC" }, now)).toBe(1440);
    expect(cronShortestMinutes({ cron: "0,5 * * * *", timezone: "UTC" }, now)).toBe(5);
    expect(cronShortestMinutes(null)).toBeNull();
  });

  it("replaces the sent interval for a cron heartbeat only, and skips writes that touch neither", () => {
    const cron = { heartbeat: { cron: "* * * * *" } };
    expect(trialIntervalMinutes("heartbeat", cron, undefined, 1440)).toBe(1);
    expect(trialIntervalMinutes("heartbeat", undefined, cron, 1440)).toBe(1);
    expect(trialIntervalMinutes("heartbeat", undefined, cron, undefined)).toBeUndefined();
    expect(trialIntervalMinutes("heartbeat", { heartbeat: { graceMinutes: 5 } }, cron, undefined)).toBeUndefined();
    expect(trialIntervalMinutes("heartbeat", { heartbeat: { graceMinutes: 5 } }, cron, 60)).toBe(60);
    expect(trialIntervalMinutes("http_request", cron, undefined, 5)).toBe(5);
  });
});
