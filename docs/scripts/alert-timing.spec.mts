import assert from "node:assert/strict";
import { test } from "node:test";
import { checkAlertTiming, defaultGraceMinutes, formatMinutes, heartbeatTiming } from "../src/lib/alert-timing.ts";

test("the first alert waits for the failure threshold", () => {
  assert.deepEqual(checkAlertTiming(5, 1).first, { earliest: 0, latest: 5 });
  assert.deepEqual(checkAlertTiming(5, 3).first, { earliest: 10, latest: 15 });
});

test("reminders follow after N and then 2N more failures, with N = max(5, 2 x threshold)", () => {
  assert.deepEqual(checkAlertTiming(1, 1).reminders, [5, 15]);
  assert.deepEqual(checkAlertTiming(5, 3).reminders, [30, 90]);
});

test("a heartbeat is late after its interval and down after the grace period", () => {
  assert.deepEqual([5, 60, 1440, 44640].map(defaultGraceMinutes), [5, 12, 288, 1440]);
  assert.deepEqual(heartbeatTiming(60), { late: 60, down: 72 });
  assert.deepEqual(heartbeatTiming(60, 30), { late: 60, down: 90 });
});

test("durations read naturally", () => {
  assert.deepEqual([1, 72, 1440, 1728, 0].map(formatMinutes), ["1 minute", "1 hour 12 minutes", "1 day", "1 day 4 hours 48 minutes", "0 minutes"]);
});
