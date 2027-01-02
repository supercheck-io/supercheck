import { CronExpressionParser } from "cron-parser";

import { describeCron } from "./describe-cron";

const DAY_MS = 86_400_000;
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const list = new Intl.ListFormat("en-US", { type: "conjunction" });

/** The wall clock of a time zone, as a Date whose UTC fields hold it. */
function wallClock(at: Date, timeZone: string): Date {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value);
  return new Date(Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute")));
}

const offsetMinutes = (at: Date, timeZone: string) => Math.round((wallClock(at, timeZone).getTime() - at.getTime()) / 60_000);
const dayNumber = (wall: Date) => Math.floor(wall.getTime() / DAY_MS);
// Newer browsers put a narrow no-break space before AM and PM.
const clock = (wall: Date) => wall.toLocaleTimeString("en-US", { timeZone: "UTC", hour: "numeric", minute: "2-digit" }).replace(/\u202f/g, " ");

/** "India", "Germany" or "ET". */
function zoneName(at: Date, timeZone: string): string {
  const name = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "shortGeneric" }).formatToParts(at).find((p) => p.type === "timeZoneName")?.value;
  return (name ?? timeZone).replace(/ Time$/, "");
}

/**
 * A UTC cron in the words and the time zone of the reader: "Every day at 9:30 AM your time (India), which is 4:00 AM UTC.
 * Next run: tomorrow." A schedule that is no plain daily or weekly time gets only its next run in local time, because a day
 * of the month in UTC can be another one locally. Null when the cron never runs or does not parse.
 */
export function describeSchedule(cron: string, timeZone: string, now = new Date()): string | null {
  let expression;
  let next: Date;
  try {
    expression = CronExpressionParser.parse(cron, { currentDate: now, tz: "UTC" });
    next = expression.next().toDate();
  } catch {
    return null;
  }
  const { minute, hour, dayOfMonth, month, dayOfWeek } = expression.fields;
  const local = wallClock(next, timeZone);
  const daysAhead = dayNumber(local) - dayNumber(wallClock(now, timeZone));
  const sameYear = local.getUTCFullYear() === wallClock(now, timeZone).getUTCFullYear();
  const when = daysAhead === 0 ? "today" : daysAhead === 1 ? "tomorrow" : local.toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long", month: "short", day: "numeric", ...(!sameYear && { year: "numeric" }) });

  const shiftAt = (at: Date) => dayNumber(wallClock(at, timeZone)) - dayNumber(at);
  // Each week of the coming year, since some zones change their clocks for a few weeks only.
  const year = Array.from({ length: 53 }, (_, week) => new Date(next.getTime() + week * 7 * DAY_MS));
  const offsets = year.map((at) => offsetMinutes(at, timeZone));
  const shift = shiftAt(next);
  const moves = Math.max(...offsets) - Math.min(...offsets);
  const inUtc = !moves && offsets[0] === 0;
  const clocks = moves && !hour.isWildcard ? ` When the clocks change, your local time moves by ${moves === 60 ? "an hour" : `${moves} minutes`}.` : "";

  // In the order of the local days, from Monday.
  const localDay = (day: number) => (day + shift + 7) % 7;
  const weekdays = [...new Set(dayOfWeek.values.map((day) => parseInt(String(day), 10) % 7))].sort((a, b) => ((localDay(a) + 6) % 7) - ((localDay(b) + 6) % 7));
  // "1#2" and "5L" are one week of the month, not every week.
  const weekly = !/[#L]/i.test(cron.trim().split(/\s+/).at(-1)!);
  const everyDay = weekdays.length === 7;
  const names = (days: number[]) => list.format(days.map((day) => DAYS[day]!));
  // Clock changes can move a weekly run to another local weekday: then only the next run is certain.
  const sameDay = everyDay || year.every((at) => shiftAt(at) === shift);
  const plain = weekly && sameDay && minute.values.length === 1 && hour.values.length === 1 && dayOfMonth.isWildcard && month.isWildcard;

  const otherDay = !shift ? "" : plain && !everyDay ? ` on ${names(weekdays)}` : shift > 0 ? " the day before" : " the day after";
  const time = inUtc ? `${clock(next)} UTC` : `${clock(local)} your time (${zoneName(next, timeZone)}), which is ${clock(next)} UTC${otherDay}`;
  if (plain) return `Every ${everyDay ? "day" : names(weekdays.map(localDay))} at ${time}. Next run: ${when}.${clocks}`;
  const words = sameDay ? describeCron(cron) : cron;
  return `${words === cron ? "" : `${words}. `}Next run: ${when} at ${time}.${clocks}`;
}
