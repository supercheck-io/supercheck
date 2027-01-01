import { describeSchedule } from "./describe-schedule";

// Friday, 1 January 2027, 3:30 PM in India.
const NOW = new Date("2027-01-01T10:00:00Z");
const say = (cron: string, zone: string, now = NOW) => describeSchedule(cron, zone, now);

it.each([
  ["a half-hour zone", "0 4 * * *", "Asia/Kolkata", "Every day at 9:30 AM your time (India), which is 4:00 AM UTC. Next run: tomorrow."],
  ["a 45-minute zone", "0 4 * * *", "Asia/Kathmandu", "Every day at 9:45 AM your time (Nepal), which is 4:00 AM UTC. Next run: tomorrow."],
  ["a later day than UTC", "0 20 * * *", "Asia/Kolkata", "Every day at 1:30 AM your time (India), which is 8:00 PM UTC the day before. Next run: tomorrow."],
  ["an earlier day than UTC", "0 4 * * *", "America/Phoenix", "Every day at 9:00 PM your time (MST), which is 4:00 AM UTC the day after. Next run: today."],
  ["UTC itself", "0 4 * * *", "UTC", "Every day at 4:00 AM UTC. Next run: tomorrow."],
  ["a weekly run", "0 4 * * 1", "Asia/Kolkata", "Every Monday at 9:30 AM your time (India), which is 4:00 AM UTC. Next run: Monday, Jan 4."],
  ["a weekly run on the next local day", "0 20 * * 0", "Asia/Kolkata", "Every Monday at 1:30 AM your time (India), which is 8:00 PM UTC on Sunday. Next run: Monday, Jan 4."],
  ["a weekly run on the local day before", "0 4 * * 0", "America/Phoenix", "Every Saturday at 9:00 PM your time (MST), which is 4:00 AM UTC on Sunday. Next run: tomorrow."],
  ["several weekdays", "0 20 * * 1,7", "Asia/Kolkata", "Every Monday and Tuesday at 1:30 AM your time (India), which is 8:00 PM UTC on Sunday and Monday. Next run: Monday, Jan 4."],
  ["hours that start at half past", "0 * * * *", "Asia/Kolkata", "Hourly. Next run: today at 4:30 PM your time (India), which is 11:00 AM UTC."],
  ["one weekday of the month", "0 4 * * 1#2", "Asia/Kolkata", "Next run: Monday, Jan 11 at 9:30 AM your time (India), which is 4:00 AM UTC."],
  ["the last weekday of the month", "0 4 * * 5L", "Asia/Kolkata", "Next run: Friday, Jan 29 at 9:30 AM your time (India), which is 4:00 AM UTC."],
  ["a last weekday in a list", "0 4 * * 1,5L", "Asia/Kolkata", "Next run: Monday, Jan 4 at 9:30 AM your time (India), which is 4:00 AM UTC."],
  // The first in UTC is the last of the month before in Phoenix, so no local day of the month is claimed.
  ["a monthly run", "0 4 1 * *", "America/Phoenix", "Next run: Sunday, Jan 31 at 9:00 PM your time (MST), which is 4:00 AM UTC the day after."],
  ["a yearly run", "0 4 1 1 *", "Asia/Kolkata", "Next run: Saturday, Jan 1, 2028 at 9:30 AM your time (India), which is 4:00 AM UTC."],
])("says %s", (_, cron, zone, text) => expect(say(cron, zone)).toBe(text));

it("uses the offset of the next run, and says that the local time moves with the clocks", () => {
  const moves = " When the clocks change, your local time moves by an hour.";
  expect(say("0 4 * * *", "Europe/Berlin")).toBe(`Every day at 5:00 AM your time (Germany), which is 4:00 AM UTC. Next run: tomorrow.${moves}`);
  expect(say("0 4 * * *", "Europe/Berlin", new Date("2027-07-01T10:00:00Z"))).toContain("Every day at 6:00 AM your time");
  // The clocks go forward in the night before this run.
  expect(say("0 4 * * *", "Europe/Berlin", new Date("2027-03-27T10:00:00Z"))).toContain("Every day at 6:00 AM your time");
  // Winter in London equals UTC, but not all year.
  expect(say("0 4 * * *", "Europe/London")).toBe(`Every day at 4:00 AM your time (United Kingdom), which is 4:00 AM UTC. Next run: tomorrow.${moves}`);
  expect(say("0 4 * * *", "Australia/Lord_Howe")).toContain("moves by 30 minutes");
  expect(say("0 * * * *", "Europe/Berlin")).not.toContain("clocks");
});

it("names no weekday for a weekly run whose local weekday changes with the clocks", () => {
  // Sunday 11 PM in winter, Monday midnight in summer.
  expect(say("0 4 * * 1", "America/New_York")).toBe("Next run: Sunday, Jan 3 at 11:00 PM your time (ET), which is 4:00 AM UTC the day after. When the clocks change, your local time moves by an hour.");
  expect(say("0 4 * * 1", "America/New_York", new Date("2027-07-01T10:00:00Z"))).toMatch(/^Next run: Monday, Jul 5 at 12:00 AM/);
  expect(say("0 12 * * 1", "America/New_York")).toMatch(/^Every Monday at 7:00 AM/);
  expect(say("0 4 * * *", "America/New_York")).toMatch(/^Every day at 11:00 PM/);
});

it("says nothing about a cron that does not run", () => {
  expect(say("bad", "UTC")).toBeNull();
  expect(say("0 0 31 2 *", "UTC")).toBeNull();
});
