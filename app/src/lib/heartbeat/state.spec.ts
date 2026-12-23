/** @jest-environment node */
import {
  defaultHeartbeatGraceMinutes,
  heartbeatDisplayState,
  heartbeatGraceMinutes,
  heartbeatLastAt,
  heartbeatNextExpectedAt,
  heartbeatSchedule,
  heartbeatSummary,
  HEARTBEAT_MAX_GRACE_MINUTES,
  monitorStatusForRead,
} from "./state";

const CREATED = "2026-01-01T00:00:00.000Z";
const at = (iso: string) => new Date(iso);
const monitor = (overrides: Record<string, unknown> = {}) => ({
  type: "heartbeat",
  status: "up",
  enabled: true,
  frequencyMinutes: 60,
  config: null,
  heartbeatState: { lastPingAt: "2026-01-01T10:00:00.000Z", lastPingKind: "ping" as const },
  createdAt: CREATED,
  ...overrides,
});

describe("heartbeat grace", () => {
  it("defaults to 20% of the interval, at least 5 minutes and at most a day", () => {
    expect(defaultHeartbeatGraceMinutes(1)).toBe(5);
    expect(defaultHeartbeatGraceMinutes(60)).toBe(12);
    expect(defaultHeartbeatGraceMinutes(44640)).toBe(HEARTBEAT_MAX_GRACE_MINUTES);
  });

  it("uses the configured grace when set", () => {
    expect(heartbeatGraceMinutes({ frequencyMinutes: 60, config: { heartbeat: { graceMinutes: 3 } } })).toBe(3);
    expect(heartbeatGraceMinutes({ frequencyMinutes: 60, config: {} })).toBe(12);
  });
});

describe("heartbeat last and next (B20)", () => {
  it("counts from the newer of the last ping and the anchor (create or resume)", () => {
    expect(heartbeatLastAt(monitor())).toBe(at("2026-01-01T10:00:00.000Z").getTime());
    expect(heartbeatLastAt(monitor({ heartbeatState: { lastPingAt: "2026-01-01T10:00:00.000Z", anchorAt: "2026-01-01T11:00:00.000Z" } })))
      .toBe(at("2026-01-01T11:00:00.000Z").getTime());
    expect(heartbeatLastAt(monitor({ heartbeatState: null }))).toBe(at(CREATED).getTime());
    expect(heartbeatLastAt(monitor({ heartbeatState: { lastPingAt: "2026-01-01T10:00:00.000Z" }, createdAt: null }))).toBe(at("2026-01-01T10:00:00.000Z").getTime());
    expect(heartbeatLastAt(monitor({ heartbeatState: {}, createdAt: "not a date" }))).toBeNull();
  });

  it("expects the next ping one interval after last", () => {
    expect(heartbeatNextExpectedAt(monitor())?.toISOString()).toBe("2026-01-01T11:00:00.000Z");
    expect(heartbeatNextExpectedAt(monitor({ heartbeatState: {}, createdAt: null }))).toBeNull();
  });
});

describe("heartbeatDisplayState (B20)", () => {
  it.each([
    ["paused status", { status: "paused" }, "2026-01-01T10:30:00Z", "paused"],
    ["disabled", { enabled: false }, "2026-01-01T10:30:00Z", "paused"],
    ["down", { status: "down" }, "2026-01-01T10:30:00Z", "down"],
    // Recovery ping the sweep has not judged yet (pingSeq ahead of evaluatedSeq): the sweep writes up
    ["up, /fail not yet swept", { status: "up", heartbeatState: { lastPingAt: "2026-01-01T10:00:00.000Z", lastPingKind: "fail", pingSeq: 5, evaluatedSeq: 4 } }, "2026-01-01T10:01:00Z", "down"],
    ["up, /fail already swept (status lags nothing)", { status: "up", heartbeatState: { lastPingAt: "2026-01-01T10:00:00.000Z", lastPingKind: "fail", pingSeq: 5, evaluatedSeq: 5 } }, "2026-01-01T10:01:00Z", "up"],
    ["down, recovery ping not yet swept", { status: "down", heartbeatState: { lastPingAt: "2026-01-01T10:00:00.000Z", lastPingKind: "ping", pingSeq: 5, evaluatedSeq: 4 } }, "2026-01-01T10:01:00Z", "up"],
    ["down, recovery ping not yet swept but already overdue", { status: "down", heartbeatState: { lastPingAt: "2026-01-01T10:00:00.000Z", lastPingKind: "ping", pingSeq: 5, evaluatedSeq: 4 } }, "2026-01-01T11:00:01Z", "late"],
    ["down, fail ping not yet swept", { status: "down", heartbeatState: { lastPingAt: "2026-01-01T10:00:00.000Z", lastPingKind: "fail", pingSeq: 5, evaluatedSeq: 4 } }, "2026-01-01T10:01:00Z", "down"],
    ["down, ping already swept", { status: "down", heartbeatState: { lastPingAt: "2026-01-01T10:00:00.000Z", lastPingKind: "ping", pingSeq: 5, evaluatedSeq: 5 } }, "2026-01-01T10:01:00Z", "down"],
    ["pending with no ping, anchor or creation time", { status: "pending", heartbeatState: null, createdAt: null }, "2026-01-05T00:00:00Z", "pending"],
  ["never pinged", { status: "pending", heartbeatState: null }, "2026-01-05T00:00:00Z", "pending"],
    // The sweep has not moved the status yet, but the ping row is already there
    ["pinged, status not yet swept", { status: "pending" }, "2026-01-01T10:01:00Z", "up"],
    ["failed ping, status not yet swept", { status: "pending", heartbeatState: { lastPingAt: "2026-01-01T10:00:00.000Z", lastPingKind: "fail" } }, "2026-01-01T10:01:00Z", "down"],
    ["resumed after an older ping", { status: "pending", heartbeatState: { lastPingAt: "2026-01-01T10:00:00.000Z", lastPingKind: "ping", anchorAt: "2026-01-02T00:00:00.000Z" } }, "2026-01-02T00:01:00Z", "pending"],
    ["up, inside the interval", {}, "2026-01-01T10:59:59Z", "up"],
    ["up, exactly at the deadline", {}, "2026-01-01T11:00:00Z", "up"],
    ["up, overdue", {}, "2026-01-01T11:00:01Z", "late"],
    ["up, overdue but deadline shifted after an app outage", { heartbeatState: { lastPingAt: "2026-01-01T10:00:00.000Z", deadlineShiftMs: 1_800_000 } }, "2026-01-01T11:20:00Z", "up"],
    ["up, past the shifted time", { heartbeatState: { lastPingAt: "2026-01-01T10:00:00.000Z", deadlineShiftMs: 1_800_000 } }, "2026-01-01T11:30:01Z", "late"],
  ])("%s", (_label, overrides, now, expected) => {
    expect(heartbeatDisplayState(monitor(overrides), at(now))).toBe(expected);
  });
});

describe("monitorStatusForRead", () => {
  const ping = (lastPingKind: "ping" | "fail", evaluatedSeq: number) => ({ heartbeatState: { lastPingAt: "2026-01-01T10:00:00.000Z", lastPingKind, pingSeq: 5, evaluatedSeq } });
  it.each([
    ["up, /fail not yet swept", { status: "up", ...ping("fail", 4) }, "2026-01-01T10:01:00Z", "down"],
    ["down, recovery ping not yet swept", { status: "down", ...ping("ping", 4) }, "2026-01-01T10:01:00Z", "up"],
    ["pending, first ping not yet swept", { status: "pending" }, "2026-01-01T10:01:00Z", "up"],
    ["late is still up", { status: "up" }, "2026-01-01T11:05:00Z", "up"],
    ["never pinged", { status: "pending", heartbeatState: null }, "2026-01-01T10:01:00Z", "pending"],
    ["paused", { status: "paused", ...ping("fail", 4) }, "2026-01-01T10:01:00Z", "paused"],
    ["disabled keeps its stored status", { status: "up", enabled: false, ...ping("fail", 4) }, "2026-01-01T10:01:00Z", "up"],
    ["another monitor type", { type: "http_request", status: "error", ...ping("fail", 4) }, "2026-01-01T10:01:00Z", "error"],
  ])("%s", (_label, overrides, now, expected) => {
    expect(monitorStatusForRead(monitor(overrides), at(now))).toBe(expected);
  });
});

describe("heartbeatSummary", () => {
  it("is undefined for other monitor types", () => {
    expect(heartbeatSummary(monitor({ type: "http_request" }))).toBeUndefined();
  });

  it("returns the read-only state and never anything token-like", () => {
    const summary = heartbeatSummary(monitor({ heartbeatState: { lastPingAt: "2026-01-01T10:00:00.000Z", lastPingKind: "fail", lastStartAt: "2026-01-01T09:59:00.000Z", pingSeq: 4, evaluatedSeq: 4, lastUserAgent: "curl" } }), at("2026-01-01T10:30:00Z"));
    expect(summary).toEqual({
      state: "up",
      lastPingAt: "2026-01-01T10:00:00.000Z",
      lastPingKind: "fail",
      lastStartAt: "2026-01-01T09:59:00.000Z",
      nextExpectedAt: "2026-01-01T11:00:00.000Z",
      graceMinutes: 12,
      cron: null,
      timezone: null,
      lastExitCode: null,
    });
    expect(heartbeatSummary(monitor({ heartbeatState: null, createdAt: null }))).toMatchObject({ lastPingAt: null, lastPingKind: null, lastStartAt: null, nextExpectedAt: null });
    // Never pinged but created earlier: anchor + interval would read as overdue, yet it stays pending
    expect(heartbeatSummary(monitor({ status: "pending", heartbeatState: null, createdAt: "2026-01-01T08:00:00.000Z" }))).toMatchObject({ state: "pending", nextExpectedAt: null });
  });

  it("normalizes Postgres text timestamps to ISO-8601 Z", () => {
    // heartbeat_state comes back from jsonb as Postgres text, microseconds and +00:00 included
    const summary = heartbeatSummary(monitor({
      heartbeatState: {
        lastPingAt: "2026-11-29T07:01:02.123456+00:00",
        lastPingKind: "ping",
        lastStartAt: "2026-11-29T06:58:16.987654+00:00",
      },
    }), at("2026-11-29T07:30:00Z"));
    expect(summary).toMatchObject({
      lastPingAt: "2026-11-29T07:01:02.123Z",
      lastStartAt: "2026-11-29T06:58:16.987Z",
      nextExpectedAt: "2026-11-29T08:01:02.123Z",
    });
  });

  it("passes an ISO-Z timestamp through unchanged", () => {
    expect(heartbeatSummary(monitor(), at("2026-01-01T10:30:00Z"))).toMatchObject({ lastPingAt: "2026-01-01T10:00:00.000Z" });
  });

  it("returns null for a missing or unparseable timestamp instead of throwing", () => {
    expect(heartbeatSummary(monitor({ heartbeatState: { lastPingAt: null, lastStartAt: null } })))
      .toMatchObject({ lastPingAt: null, lastStartAt: null, nextExpectedAt: null });
    expect(heartbeatSummary(monitor({ heartbeatState: { lastPingAt: "garbage", lastStartAt: "garbage" } })))
      .toMatchObject({ lastPingAt: null, lastStartAt: null, nextExpectedAt: null });
  });
});

describe("heartbeat cron schedule", () => {
  const cronConfig = { heartbeat: { cron: "0 2 * * *", timezone: "Europe/Berlin", graceMinutes: 10 } };
  const cronState = (overrides: Record<string, unknown> = {}) => ({
    lastPingAt: "2026-01-02T01:00:20.000Z",
    lastPingKind: "ping" as const,
    nextDueAt: "2026-01-03T01:00:00.000Z",
    dueFor: "0 2 * * *|Europe/Berlin",
    lastExitCode: 3,
    ...overrides,
  });

  it("expects the next ping at the stored cron due time, not last + interval", () => {
    const m = monitor({ config: cronConfig, heartbeatState: cronState() });
    expect(heartbeatNextExpectedAt(m)?.toISOString()).toBe("2026-01-03T01:00:00.000Z");
    expect(heartbeatSummary(m, at("2026-01-02T12:00:00Z"))).toMatchObject({
      state: "up",
      cron: "0 2 * * *",
      timezone: "Europe/Berlin",
      lastExitCode: 3,
      nextExpectedAt: "2026-01-03T01:00:00.000Z",
    });
    expect(heartbeatDisplayState(m, at("2026-01-03T01:00:01Z"))).toBe("late");
  });

  it("falls back to the interval when the due time belongs to another schedule or is older than the anchor", () => {
    const interval = new Date("2026-01-02T01:00:20.000Z").getTime() + 60 * 60_000;
    const other = monitor({ config: cronConfig, heartbeatState: cronState({ dueFor: "0 3 * * *|Europe/Berlin" }) });
    expect(heartbeatNextExpectedAt(other)?.getTime()).toBe(interval);
    const resumed = monitor({ config: cronConfig, heartbeatState: cronState({ anchorAt: "2026-01-04T00:00:00.000Z" }) });
    expect(heartbeatNextExpectedAt(resumed)?.getTime()).toBe(new Date("2026-01-04T01:00:00.000Z").getTime());
    const interval2 = monitor({ config: null, heartbeatState: cronState() });
    expect(heartbeatNextExpectedAt(interval2)?.getTime()).toBe(interval);
  });
});

describe("heartbeatSchedule with legacy config", () => {
  it("ignores a non-string cron or time zone instead of throwing", () => {
    expect(heartbeatSchedule({ heartbeat: { cron: 5 as unknown as string } })).toBeNull();
    expect(heartbeatSchedule({ heartbeat: { cron: "0 2 * * *", timezone: {} as unknown as string } })).toEqual({ cron: "0 2 * * *", timezone: "UTC" });
    expect(() => heartbeatSummary(monitor({ config: { heartbeat: { cron: {} as unknown as string } } }))).not.toThrow();
  });
});
