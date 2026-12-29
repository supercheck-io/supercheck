/** Times and lengths as the app writes them, in the phone's own time zone. */
type When = string | number | Date | null | undefined;

const toDate = (value: When) => (value === null || value === undefined ? null : new Date(value));

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} sec`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  return `${Math.floor(hours / 24)} days`;
}

export const since = (from: When, now = Date.now()) => {
  const date = toDate(from);
  return date ? duration(now - date.getTime()) : "";
};

export const clock = (value: When) => toDate(value)?.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }) ?? "";

export function day(value: When, now = new Date()): string {
  const date = toDate(value);
  if (!date) return "";
  const start = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
  const days = Math.round((start(now) - start(date)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return date.toLocaleDateString("en-US", { day: "numeric", month: "short", ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}

/** "14:05" today, "Yesterday, 14:05" or "21 Dec, 14:05" before that. */
export const moment = (value: When, now = new Date()) => (day(value, now) === "Today" ? clock(value) : value ? `${day(value, now)}, ${clock(value)}` : "");

/** "Mon, 09:00" in the next six days, else with the date: a bare weekday further away would be ambiguous. */
export function shiftTime(value: When, now = new Date()): string {
  const date = toDate(value);
  if (!date) return "";
  const near = Math.abs(date.getTime() - now.getTime()) < 6 * 86_400_000;
  const name = day(date, now) === "Today" ? "" : `${date.toLocaleDateString("en-US", near ? { weekday: "short" } : { weekday: "short", day: "numeric", month: "short" })} `;
  return `${name}${clock(date)}`;
}
export const shiftRange = ({ startsAt, endsAt }: { startsAt: string; endsAt: string }) => {
  const at = (value: string) => `${new Date(value).toLocaleDateString("en-US", { weekday: "short", day: "numeric", month: "short" })}, ${clock(value)}`;
  const sameDay = new Date(startsAt).toDateString() === new Date(endsAt).toDateString();
  return `${at(startsAt)} to ${sameDay ? clock(endsAt) : at(endsAt)}`;
};

/** "Mon 29 Dec". */
export const shiftDay = (value: string) => new Date(value).toLocaleDateString("en-US", { weekday: "short", day: "numeric", month: "short" });

/** Only what falls on this day: "All day", "Until 09:00", "From 09:00" or both times. */
export function dayPart({ startsAt, endsAt }: { startsAt: string; endsAt: string }, { start, end }: { start: Date; end: Date }): string {
  const starts = Date.parse(startsAt) > start.getTime();
  const ends = Date.parse(endsAt) < end.getTime();
  return starts && ends ? `${clock(startsAt)} to ${clock(endsAt)}` : starts ? `From ${clock(startsAt)}` : ends ? `Until ${clock(endsAt)}` : "All day";
}

/** "6 days left", "5 h left", "20 min left": one unit, rounded down, so it never promises more. */
export function timeLeft(endsAt: string, now: number): string {
  const minutes = Math.max(1, Math.floor((Date.parse(endsAt) - now) / 60_000));
  const days = Math.floor(minutes / 1440);
  if (days > 1) return `${days} days left`;
  return `${minutes >= 60 ? `${Math.floor(minutes / 60)} h` : `${minutes} min`} left`;
}

export const milliseconds = (value: number) => (value >= 10_000 ? `${(value / 1000).toFixed(1)} s` : `${Math.round(value).toLocaleString()} ms`);

/** As `milliseconds`, but in seconds from one second on: for tests and charts, where most values are that long. */
export const shortTime = (value: number) => (value >= 1000 ? `${(value / 1000).toFixed(1)} s` : milliseconds(value));

export const percent = (value: number) => `${value === 100 ? "100" : (Math.floor(value * 100) / 100).toFixed(2)}%`;

/** Minutes after midnight as "22:00". */
export const minuteOfDay = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

/** Places come as codes such as "eu-central". */
export const place = (location: string) => location.split(/[-_]/).map((word) => (word.length <= 2 ? word.toUpperCase() : word[0]!.toUpperCase() + word.slice(1))).join(" ");

export const severity = (value: string | null) => (value ? value.toUpperCase() : "");

export const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
