import { isMissingChecks } from "./missing-checks";

const now = Date.parse("2027-01-01T12:00:00Z");
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const monitor = { type: "http_request", enabled: true, status: "up", frequencyMinutes: 1, createdAt: ago(10_000), updatedAt: ago(10_000) };

it("waits three intervals, and at least 15 minutes", () => {
  expect(isMissingChecks(monitor, ago(14), now)).toBe(false);
  expect(isMissingChecks(monitor, ago(16), now)).toBe(true);
  expect(isMissingChecks({ ...monitor, frequencyMinutes: 10 }, ago(29), now)).toBe(false);
  expect(isMissingChecks({ ...monitor, frequencyMinutes: 10 }, ago(31), now)).toBe(true);
});

it.each(["up", "down", "error", "maintenance"])("covers a monitor whose last status is %s", (status) => {
  expect(isMissingChecks({ ...monitor, status }, ago(60), now)).toBe(true);
});

it("counts from the creation when no check came in yet", () => {
  const pending = { type: "http_request", status: "pending" };
  expect(isMissingChecks({ ...pending, createdAt: ago(5), updatedAt: ago(5) }, null, now)).toBe(false);
  expect(isMissingChecks({ ...pending, createdAt: ago(60), updatedAt: ago(60) }, undefined, now)).toBe(true);
  expect(isMissingChecks(pending, null, now)).toBe(false);
});

it("waits again for a monitor that was resumed after a long pause", () => {
  const resumed = { ...monitor, status: "pending" };
  expect(isMissingChecks({ ...resumed, updatedAt: ago(5) }, ago(600), now)).toBe(false);
  expect(isMissingChecks({ ...resumed, updatedAt: ago(20) }, ago(600), now)).toBe(true);
});

it("leaves out paused, disabled and heartbeat monitors", () => {
  expect(isMissingChecks({ ...monitor, status: "paused" }, ago(600), now)).toBe(false);
  expect(isMissingChecks({ ...monitor, enabled: false }, ago(600), now)).toBe(false);
  expect(isMissingChecks({ ...monitor, type: "heartbeat" }, ago(600), now)).toBe(false);
});
