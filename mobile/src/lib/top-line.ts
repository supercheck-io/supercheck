/**
 * The home sentence the server makes, shared with the web. The types come from the server's own file. The few words
 * the screen has to make itself are a copy of app/src/lib/command-center; top-line.test.ts holds both to the same text.
 */
import type { Moment, TopLine, Words } from "../../../app/src/lib/command-center/top-line";

export type { Moment, TopLine, TopLineAction, TopLineKind, TopLineTone, Words } from "../../../app/src/lib/command-center/top-line";

const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"}`;

function span(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return plural(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? plural(hours, "hour") : plural(Math.floor(hours / 24), "day");
}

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
  return ms <= 0 ? "now" : `in ${span(Math.max(60_000, ms + 30_000))}`;
}

export const sentence = (words: Words, now: number) => words.map((word) => (typeof word === "string" ? word : moment(word, now))).join("");

/** After this long without an answer the screen may be wrong, so it must not look right. */
export const NOT_LIVE_AFTER_MS = 2 * 60_000;

export const notLiveLine = (lastAt: string): TopLine => ({
  key: "not_live", kind: "not_live", tone: "neutral", state: ["Not live"], actions: [],
  title: ["This page stopped updating ", { at: lastAt, as: "ago" }],
  text: ["What you see below is from ", { at: lastAt, as: "clock" }, ". We keep trying, and it comes back by itself."],
});

export const updatingLine = (lastAt: string): TopLine => ({
  key: "updating", kind: "not_live", tone: "neutral", state: ["Updating"], title: ["Getting the latest"], text: ["What you see below is from ", { at: lastAt, as: "clock" }, "."], actions: [],
});

/** The phone asks for on-call on its own. When only that fails, all is not clear: the words the web uses then. */
export const noOnCallLine: TopLine = {
  key: "clear:lost:on-call", kind: "clear", tone: "neutral", state: ["No problem found so far"], title: ["Everything we watch is working"],
  text: ["On-call could not be loaded. We keep trying."], actions: [],
};
