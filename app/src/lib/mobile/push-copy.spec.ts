/** @jest-environment node */
import { alertLine, buildHandledMessage, buildOnCallNotice, buildPushMessage, deviceWants, inQuietHours, type AlertContent, type AlertDevice } from "./push-copy";

const device = {
  id: "d", pushToken: "ExponentPushToken[abcdefghij]", platform: "ios", breakThrough: true, criticalAllowed: false, jobFailures: true, hideDetails: false,
  quietHours: false, quietStart: 1320, quietEnd: 420, timezone: "Asia/Kolkata", projectLevels: {},
} as AlertDevice & { pushToken: string };
const incident: AlertContent = { kind: "incident", event: "created", projectId: "p", targetId: "i", title: "Checkout is down", body: "New incident", severity: "sev1" };
const minor = { ...incident, severity: "sev3" };
// 23:30 and 12:30 in Kolkata.
const night = new Date("2026-12-23T18:00:00Z");
const noon = new Date("2026-12-23T07:00:00Z");

it("keeps quiet hours in the phone's own time zone, across midnight and all day", () => {
  const quiet = { ...device, quietHours: true };
  expect(inQuietHours(quiet, night)).toBe(true);
  expect(inQuietHours(quiet, noon)).toBe(false);
  expect(inQuietHours({ ...quiet, timezone: "UTC" }, night)).toBe(false);
  expect(inQuietHours({ ...quiet, quietStart: 0, quietEnd: 0 }, noon)).toBe(true);
  expect(inQuietHours({ ...quiet, quietStart: 720, quietEnd: 780 }, noon)).toBe(true);
  expect(inQuietHours(device, night)).toBe(false);
});

it("delivers a minor incident silently at night but always rings for SEV1", () => {
  const quiet = { ...device, quietHours: true };
  const silent = buildPushMessage(quiet, minor, night);
  expect(silent).toMatchObject({ interruptionLevel: "passive", channelId: "quiet", priority: "normal" });
  expect(silent.sound).toBeUndefined();
  expect(buildPushMessage(quiet, incident, night)).toMatchObject({ interruptionLevel: "time-sensitive", channelId: "urgent", priority: "high", sound: "default" });
});

it("uses a critical alert only when the phone allows it and the person wants it", () => {
  expect(buildPushMessage({ ...device, criticalAllowed: true }, incident, noon).interruptionLevel).toBe("critical");
  expect(buildPushMessage({ ...device, criticalAllowed: true, breakThrough: false }, incident, noon)).toMatchObject({ interruptionLevel: "active", channelId: "alerts" });
  expect(buildPushMessage({ ...device, criticalAllowed: true }, minor, noon).interruptionLevel).toBe("active");
});

it("rings the alarm only on the phone an urgent incident was escalated to", () => {
  const page = { ...incident, event: "escalated" };
  const quiet = { ...device, quietHours: true };
  expect(buildPushMessage(quiet, page, night)).toMatchObject({ channelId: "page", sound: "page_alarm.wav", interruptionLevel: "time-sensitive", priority: "high" });
  expect(buildPushMessage({ ...device, criticalAllowed: true, platform: "ios" }, page, noon)).toMatchObject({ sound: { critical: true, name: "page_alarm.wav", volume: 1 }, interruptionLevel: "critical" });
  expect(buildPushMessage({ ...device, criticalAllowed: true, platform: "android" }, page, noon)).toMatchObject({ sound: "page_alarm.wav" });
  for (const event of ["created", "reopened", "unacknowledged", "assigned"]) expect(buildPushMessage(device, { ...incident, event }, noon)).toMatchObject({ channelId: "urgent", sound: "default" });
});

it("marks the sound critical only on an iPhone with critical alerts allowed, and keeps normal alerts plain", () => {
  const page = { ...incident, event: "escalated" };
  const critical = { ...device, criticalAllowed: true, platform: "ios" as const };
  expect(buildPushMessage(critical, page, noon).sound).toEqual({ critical: true, name: "page_alarm.wav", volume: 1 });
  expect(buildPushMessage({ ...critical, criticalAllowed: false }, page, noon).sound).toBe("page_alarm.wav");
  expect(buildPushMessage({ ...critical, platform: "android" }, page, noon).sound).toBe("page_alarm.wav");
  expect(buildPushMessage({ ...critical, breakThrough: false }, incident, noon)).toMatchObject({ interruptionLevel: "active", sound: "default" });
  expect(buildPushMessage(critical, minor, noon).sound).toBe("default");
});

it("keeps to the person's own settings when an incident is escalated to them", () => {
  expect(buildPushMessage({ ...device, breakThrough: false }, { ...incident, event: "escalated" }, noon)).toMatchObject({ channelId: "alerts", sound: "default" });
  expect(buildPushMessage(device, { ...minor, event: "escalated" }, noon)).toMatchObject({ channelId: "alerts", sound: "default" });
  expect(buildPushMessage({ ...device, quietHours: true }, { ...minor, event: "escalated" }, night)).toMatchObject({ channelId: "quiet" });
});

it("keeps names off the lock screen when asked", () => {
  const text = JSON.stringify(buildPushMessage({ ...device, hideDetails: true }, incident, noon));
  expect(text).toContain("An incident needs a look");
  expect(text).not.toContain("Checkout");
});

it("follows the project's alert level and the job switch", () => {
  const level = (value: "all" | "high" | "off") => ({ ...device, projectLevels: { p: value } });
  const job = { kind: "job" as const, projectId: "p", severity: null };
  expect(deviceWants(device, minor)).toBe(true);
  expect(deviceWants(level("high"), minor)).toBe(false);
  expect(deviceWants(level("high"), incident)).toBe(true);
  expect(deviceWants(level("off"), incident)).toBe(false);
  expect(deviceWants(level("high"), job)).toBe(true);
  expect(deviceWants({ ...device, jobFailures: false }, job)).toBe(false);
  expect(deviceWants({ ...device, pushToken: null }, incident)).toBe(false);
});

it("rings a page on severity 4 in quiet hours even with breakThrough off", () => {
  const quiet = { ...device, quietHours: true, breakThrough: false, criticalAllowed: false };
  expect(buildPushMessage(quiet, { ...minor, event: "paged" }, night)).toMatchObject({
    channelId: "page", sound: "page_alarm.wav", interruptionLevel: "time-sensitive", priority: "high", ttl: 3600,
  });
});

it("hides names on a handled message and keeps on-call notices out of the incident category", () => {
  const handled = buildHandledMessage(
    { ...device, hideDetails: true },
    { id: "i", projectId: "p", title: "Checkout is down" },
    { text: "Sam has it", hidden: "Someone has it" },
    "run-1",
  );
  expect(handled).toMatchObject({ title: "Incident update", body: "Someone has it", channelId: "quiet", priority: "high", interruptionLevel: "passive" });
  expect(JSON.stringify(handled)).not.toContain("Checkout");
  expect(JSON.stringify(handled)).not.toContain("Sam");
  const notice = buildOnCallNotice({ ...device, hideDetails: true }, { id: "s", projectId: "p", title: "You are on call now", body: "Until Monday", sound: "normal" }, noon);
  expect(notice.categoryId).toBeUndefined();
  expect(notice.data).toEqual({ kind: "on_call" });
  expect(notice).toMatchObject({ channelId: "alerts", title: "You are on call now", body: "Open Supercheck to see when." });
});

it("puts text on one line, masks secrets and shortens it", () => {
  expect(alertLine("API\u0000 is\n\tdown", 50)).toBe("API is down");
  expect(alertLine("a".repeat(60), 20)).toHaveLength(20);
  expect(alertLine("Authorization: Bearer example-token-value-for-this-test", 100)).not.toContain("example-token-value");
  expect(alertLine(null, 10)).toBe("");
});

it("keeps the schedule name of a shift off the lock screen when details are hidden", () => {
  const notice = { id: "n", projectId: "p", title: "You are on call now", body: "You are on call for Acme payments until Monday.", sound: "loud" as const };
  expect(buildOnCallNotice(device, notice, noon).body).toContain("Acme payments");
  const hidden = buildOnCallNotice({ ...device, hideDetails: true }, notice, noon);
  expect(JSON.stringify(hidden)).not.toContain("Acme");
  expect(hidden.title).toBe("You are on call now");
});

it("shows a group as one notification that opens the list and answers for nobody", () => {
  const page = { ...incident, event: "paged" };
  const several = buildPushMessage(device, page, noon, { count: 10, tag: "first", quiet: false });
  expect(several).toMatchObject({ data: { kind: "on_call" }, tag: "incident-first", collapseId: "incident-first", channelId: "page" });
  expect(several.title).toMatch(/, and 9 more$/);
  expect(several.categoryId).toBeUndefined();
  expect(buildPushMessage(device, page, noon, { count: 1, tag: "first", quiet: false })).toMatchObject({ categoryId: "incident", data: { targetId: page.targetId } });
  for (const question of [false, true]) expect(buildPushMessage({ ...device, canAcknowledge: false }, page, noon, { count: 1, tag: "first", quiet: false, question }).categoryId).toBeUndefined();
  const joined = buildPushMessage(device, page, noon, { count: 2, tag: "first", quiet: true });
  expect(joined).toMatchObject({ channelId: "quiet", interruptionLevel: "passive" });
  expect(joined.sound).toBeUndefined();
  expect(buildPushMessage({ ...device, hideDetails: true }, page, noon, { count: 10, tag: "first", quiet: false }).title).toBe("10 incidents need a look");
});

it("never ends a cut line with half an emoji", () => {
  for (const start of ["", "x"]) expect(alertLine(start + "\u{1F525}".repeat(600), 200).isWellFormed()).toBe(true);
});
