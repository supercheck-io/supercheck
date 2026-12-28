import type { Moment, Words } from "./top-line";

const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"}`;

function span(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return plural(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? plural(hours, "hour") : plural(Math.floor(hours / 24), "day");
}

/** "4:00 PM" today, "Monday 9:00 AM" within a week, else with the date: a bare weekday further away would be ambiguous. In the reader's time zone. */
export function clock(at: string, now: number): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (date.toDateString() === new Date(now).toDateString()) return time;
  const day = Math.abs(date.getTime() - now) < 6 * 86_400_000 ? date.toLocaleDateString(undefined, { weekday: "long" }) : date.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  return `${day} ${time}`;
}

export function moment({ at, as }: Moment, now: number): string {
  const ms = Date.parse(at) - now;
  if (as === "clock") return clock(at, now);
  if (as === "for") return span(-ms);
  if (as === "ago") return -ms < 60_000 ? "just now" : `${span(-ms)} ago`;
  // Rounded to the nearest: the answer on screen can be some seconds old.
  return ms <= 0 ? "now" : `in ${span(Math.max(60_000, ms + 30_000))}`;
}

export const sentence = (words: Words, now: number) => words.map((word) => (typeof word === "string" ? word : moment(word, now))).join("");
