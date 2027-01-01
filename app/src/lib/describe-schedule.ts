import { CronExpressionParser } from "cron-parser";

import { zoneOffsetMinutes } from "@/lib/maintenance/occurrence";

const DAY = 86_400_000;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const list = (words: Array<string | number>) => new Intl.ListFormat("en-US").format(words.map(String));
const format = (at: Date, timeZone: string, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("en-US", { ...options, timeZone }).format(at);
const clock = (at: Date, timeZone: string) => format(at, timeZone, { hour: "numeric", minute: "2-digit" });
/** The calendar day in the zone, as a day number. */
const dayNumber = (at: Date, timeZone: string) => Math.floor((at.getTime() + zoneOffsetMinutes(at, timeZone) * 60_000) / DAY);

/** "India", "Germany" or "Eastern Time": what people call their own time zone. */
function zoneName(at: Date, timeZone: string) {
  const name = (timeZoneName: "shortGeneric" | "longGeneric") =>
    new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName }).formatToParts(at).find(({ type }) => type === "timeZoneName")?.value ?? timeZone;
  const short = name("shortGeneric");
  return short.endsWith(" Time") ? short.slice(0, -" Time".length) : name("longGeneric");
}

/** The longest list of times that still reads as a sentence. */
const MAX_TIMES = 4;

/**
 * A job schedule in plain words: when it runs in the viewer's time zone, what that is in UTC (the zone schedules are
 * stored in), and the next run. Shapes without a simple sentence give only the next run. Null when the cron never runs.
 */
export function describeSchedule(cron: string, timeZone: string, now = new Date()): string | null {
  let next: Date;
  let fields: ReturnType<typeof CronExpressionParser.parse>["fields"];
  try {
    const expression = CronExpressionParser.parse(cron, { currentDate: now, tz: "UTC" });
    fields = expression.fields;
    next = expression.next().toDate();
  } catch {
    return null;
  }

  const offsetIn = (month: number) => zoneOffsetMinutes(new Date(Date.UTC(now.getUTCFullYear(), month, 15)), timeZone);
  const clockChange = Math.abs(offsetIn(6) - offsetIn(0));
  const onUtc = !clockChange && offsetIn(0) === 0;
  const yours = onUtc ? "" : ` your time (${zoneName(next, timeZone)})`;

  const hours = fields.hour.values as number[];
  const minutes = fields.minute.values as number[];
  const everyDate = fields.dayOfMonth.isWildcard && fields.month.isWildcard;
  const everyDay = everyDate && fields.dayOfWeek.isWildcard;
  const midnight = Math.floor(next.getTime() / DAY) * DAY;
  const starts = hours.map((hour) => new Date(midnight + (hour * 60 + minutes[0]!) * 60_000));
  const utcTimes = list(starts.map((at) => clock(at, "UTC")));
  const localTimes = list(starts.map((at) => clock(at, timeZone)));
  const shifts = new Set(starts.map((at) => dayNumber(at, timeZone) - dayNumber(at, "UTC")));
  const shift = [...shifts][0]!;

  const sentence = () => {
    if (minutes.length > 1) return null;
    if (hours.length === 24) {
      const past = (minutes[0]! + offsetIn(0) + 1440) % 60;
      return everyDay ? (past ? `Every hour, at ${past} minutes past${yours}.` : "Every hour, on the hour.") : null;
    }
    // Times on both sides of midnight would need a day each.
    if (hours.length > MAX_TIMES || (!everyDay && shifts.size > 1)) return null;
    const moves = clockChange ? ` When your clocks change, your time moves by ${clockChange === 60 ? "an hour" : `${clockChange} minutes`}.` : "";
    if (everyDate) {
      const days = [...new Set((fields.dayOfWeek.values as number[]).map((day) => day % 7))].sort((a, b) => a - b);
      const daily = days.length === 7;
      if (onUtc) return `Every ${daily ? "day" : list(days.map((day) => WEEKDAYS[day]!))} at ${utcTimes} UTC.`;
      if (daily) return `Every day at ${localTimes}${yours}, which is ${utcTimes} UTC.${moves}`;
      const localDays = list(days.map((day) => WEEKDAYS[(day + shift + 7) % 7]!));
      return `Every ${localDays} at ${localTimes}${yours}, which is ${shift ? `${list(days.map((day) => WEEKDAYS[day]!))} at ` : ""}${utcTimes} UTC.${moves}`;
    }
    if (!fields.dayOfWeek.isWildcard) return null;
    // The days of a month are counted in UTC, so UTC comes first here.
    const dates = fields.dayOfMonth.isWildcard ? "Every day" : `On day ${list(fields.dayOfMonth.values as Array<string | number>)}`;
    const months = fields.month.isWildcard ? "every month" : list((fields.month.values as number[]).map((month) => MONTHS[month - 1]!));
    const local = onUtc ? "" : `, which is ${shift ? `${shift > 0 ? "the next day" : "the day before"} at ` : ""}${localTimes}${yours}`;
    return `${dates} of ${months} at ${utcTimes} UTC${local}.${moves}`;
  };

  const text = sentence();
  const ahead = dayNumber(next, timeZone) - dayNumber(now, timeZone);
  const day = ahead === 0 ? "today" : ahead === 1 ? "tomorrow" : format(next, timeZone, { weekday: "long", month: "short", day: "numeric", ...(ahead > 300 && { year: "numeric" }) });
  // The sentence already gives the time when there is only one.
  const time = text && starts.length === 1 ? "" : ` at ${clock(next, timeZone)}${text ? "" : onUtc ? " UTC" : yours}`;
  return `${text ? `${text} ` : ""}Next run: ${day}${time}.`;
}

/** Every day in the viewer's morning: the whole UTC hour, which is what the schedule picker offers, from 9:00 to 9:59 local time. */
export function everyMorning(timeZone: string, now = new Date()): string {
  const hour = Math.ceil((9 * 60 - zoneOffsetMinutes(now, timeZone)) / 60);
  return `0 ${(hour + 24) % 24} * * *`;
}

/** The time zone of the browser. */
export function viewerTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}
