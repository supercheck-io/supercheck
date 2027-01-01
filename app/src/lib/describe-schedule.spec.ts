import { describeSchedule, everyMorning } from "./describe-schedule";

const NOW = new Date("2027-01-01T09:00:00Z"); // a Friday
const INDIA = "Asia/Kolkata";
const NEW_YORK = "America/New_York";

it.each([
  // A half-hour zone.
  ["0 4 * * *", INDIA, "Every day at 9:30 AM your time (India), which is 4:00 AM UTC. Next run: tomorrow."],
  ["0 12 * * *", INDIA, "Every day at 5:30 PM your time (India), which is 12:00 PM UTC. Next run: today."],
  ["0 * * * *", INDIA, "Every hour, at 30 minutes past your time (India). Next run: today at 3:30 PM."],
  ["30 * * * *", INDIA, "Every hour, on the hour. Next run: today at 3:00 PM."],
  // A weekly run, also where the local day is the one before or after.
  ["0 8 * * 1", INDIA, "Every Monday at 1:30 PM your time (India), which is 8:00 AM UTC. Next run: Monday, Jan 4."],
  ["0 20 * * 6", INDIA, "Every Sunday at 1:30 AM your time (India), which is Saturday at 8:00 PM UTC. Next run: Sunday, Jan 3."],
  ["0 0 * * 0", NEW_YORK, "Every Saturday at 7:00 PM your time (Eastern Time), which is Sunday at 12:00 AM UTC. When your clocks change, your time moves by an hour. Next run: tomorrow."],
  ["0 0 * * 7", INDIA, "Every Sunday at 5:30 AM your time (India), which is 12:00 AM UTC. Next run: Sunday, Jan 3."],
  ["0 9 * * 1,3", INDIA, "Every Monday and Wednesday at 2:30 PM your time (India), which is 9:00 AM UTC. Next run: Monday, Jan 4."],
  ["0 0,12 * * *", INDIA, "Every day at 5:30 AM and 5:30 PM your time (India), which is 12:00 AM and 12:00 PM UTC. Next run: today at 5:30 PM."],
  // The clocks of Lord Howe Island move by half an hour.
  ["0 4 * * *", "Australia/Lord_Howe", "Every day at 3:00 PM your time (Lord Howe Island), which is 4:00 AM UTC. When your clocks change, your time moves by 30 minutes. Next run: tomorrow."],
  // The days of a month are UTC days.
  ["0 0 1 * *", INDIA, "On day 1 of every month at 12:00 AM UTC, which is 5:30 AM your time (India). Next run: Monday, Feb 1."],
  ["0 0 1 * *", NEW_YORK, "On day 1 of every month at 12:00 AM UTC, which is the day before at 7:00 PM your time (Eastern Time). When your clocks change, your time moves by an hour. Next run: Sunday, Jan 31."],
  ["0 20 1,15 1,6 *", INDIA, "On day 1 and 15 of January and June at 8:00 PM UTC, which is the next day at 1:30 AM your time (India). Next run: tomorrow."],
  ["0 3 * 2 *", INDIA, "Every day of February at 3:00 AM UTC, which is 8:30 AM your time (India). Next run: Monday, Feb 1."],
  ["0 0 1 1 *", INDIA, "On day 1 of January at 12:00 AM UTC, which is 5:30 AM your time (India). Next run: Saturday, Jan 1, 2028."],
  // Someone on UTC all year reads one time.
  ["0 4 * * *", "UTC", "Every day at 4:00 AM UTC. Next run: tomorrow."],
  ["0 4 * * 2", "UTC", "Every Tuesday at 4:00 AM UTC. Next run: Tuesday, Jan 5."],
  ["0 4 1 * *", "UTC", "On day 1 of every month at 4:00 AM UTC. Next run: Monday, Feb 1."],
  ["0 * * * *", "UTC", "Every hour, on the hour. Next run: today at 10:00 AM."],
  // Without a simple sentence, only the next run.
  ["0 0,12 * * 1", NEW_YORK, "Next run: Sunday, Jan 3 at 7:00 PM your time (Eastern Time)."],
  ["0 */2 * * *", INDIA, "Next run: today at 3:30 PM your time (India)."],
  ["0 * * * 1", INDIA, "Next run: Monday, Jan 4 at 5:30 AM your time (India)."],
  ["*/5 * * * *", "UTC", "Next run: today at 9:05 AM UTC."],
  ["0 0 1 * 1", INDIA, "Next run: Monday, Jan 4 at 5:30 AM your time (India)."],
])("says %s in %s in plain words", (cron, zone, text) => expect(describeSchedule(cron, zone, NOW)).toBe(text));

it.each(["bad", "0 0 30 2 *"])("says nothing for %s, which never runs", (cron) => expect(describeSchedule(cron, INDIA, NOW)).toBeNull());

it.each([
  [INDIA, "0 4 * * *"], // 9:30
  [NEW_YORK, "0 14 * * *"], // 9:00
  ["UTC", "0 9 * * *"],
  ["Pacific/Auckland", "0 20 * * *"], // 9:00 the next day
  ["Pacific/Pago_Pago", "0 20 * * *"], // 9:00
])("starts a new schedule between 9 and 10 in the morning in %s", (zone, cron) => expect(everyMorning(zone, NOW)).toBe(cron));
