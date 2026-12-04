import { CronExpressionParser } from "cron-parser";
import { validateJobCron } from "@/lib/job-cron-validation";
import { HEARTBEAT_MAX_INTERVAL_MINUTES, type HeartbeatSchedule } from "./state";

const MINUTE_MS = 60_000;
// Twice the 31-day maximum gap: a later occurrence counts as "never".
const SEARCH_WINDOW_MS = 62 * 24 * 60 * MINUTE_MS;
const GAPS_CHECKED = 13;
const MAX_EARLY_MS = 15 * MINUTE_MS;
export const HEARTBEAT_MAX_CRON_LENGTH = 100;

export function isValidTimeZone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/** The first cron occurrence strictly after `afterMs` in the schedule's time zone (DST gaps skip, never repeat). */
export function nextCronOccurrence(schedule: HeartbeatSchedule, afterMs: number): number | null {
  try {
    // endDate bounds cron-parser's search, so an expression that never fires cannot spin the event loop.
    const next = CronExpressionParser.parse(schedule.cron, {
      currentDate: new Date(afterMs),
      endDate: new Date(afterMs + SEARCH_WINDOW_MS),
      tz: schedule.timezone,
    }).next();
    return next.toDate().getTime();
  } catch {
    return null;
  }
}

/** Error text for a heartbeat cron and time zone, else null. A schedule that skips more than 31 days is refused. */
export function validateHeartbeatSchedule(cron: unknown, timezone: unknown, now: number = Date.now()): string | null {
  if (cron === undefined || cron === null || cron === "") {
    return timezone === undefined || timezone === null || timezone === "" ? null : "config.heartbeat.timezone needs config.heartbeat.cron";
  }
  if (typeof cron !== "string" || cron.length > HEARTBEAT_MAX_CRON_LENGTH || validateJobCron(cron) !== null || !cron.trim()) {
    return "config.heartbeat.cron must be a standard 5-field cron expression";
  }
  if (timezone !== undefined && timezone !== null && (typeof timezone !== "string" || !isValidTimeZone(timezone))) {
    return "config.heartbeat.timezone must be an IANA time zone such as Europe/Berlin";
  }
  const schedule = { cron: cron.trim(), timezone: (timezone as string | undefined) || "UTC" };
  // Several consecutive gaps, so a schedule that is dense today but sparse later in the year is refused too.
  const tooSparse = "config.heartbeat.cron must fire at least every 31 days";
  let previous = nextCronOccurrence(schedule, now);
  if (previous === null) return tooSparse;
  for (let i = 0; i < GAPS_CHECKED; i++) {
    const next = nextCronOccurrence(schedule, previous);
    if (next === null || next - previous > HEARTBEAT_MAX_INTERVAL_MINUTES * MINUTE_MS) return tooSparse;
    previous = next;
  }
  return null;
}

/**
 * The next ping due after a ping at `pingMs`, plus the gap to the occurrence after it. The search starts
 * `min(grace, gap / 2)` after the ping, so a job that finishes a little before its slot is not held to that slot.
 */
export function nextDueAfterPing(
  schedule: HeartbeatSchedule,
  pingMs: number,
  graceMinutes: number,
): { nextDueAt: number; dueGapMs: number } | null {
  const first = nextCronOccurrence(schedule, pingMs);
  const following = first === null ? null : nextCronOccurrence(schedule, first);
  if (first === null || following === null) return null;
  // Capped, so a job that finishes late in its gap is not mistaken for an early run of the next slot.
  const skip = Math.min(graceMinutes * MINUTE_MS, (following - first) / 2, MAX_EARLY_MS);
  const nextDueAt = first - pingMs <= skip ? following : first;
  const after = nextDueAt === first ? following : nextCronOccurrence(schedule, following);
  return after === null ? null : { nextDueAt, dueGapMs: after - nextDueAt };
}

/**
 * `frequencyMinutes` for a cron heartbeat: the longest of the next 13 gaps in whole minutes, clamped to 1..31 days.
 * It is the fallback deadline (after a resume or a schedule edit, before the next ping) and the status-page
 * staleness unit, so it must never be shorter than the real gap. Null for an interval monitor or a bad schedule.
 */
export function cronFallbackMinutes(schedule: HeartbeatSchedule | null, now: number = Date.now()): number | null {
  if (!schedule) return null;
  let previous = nextCronOccurrence(schedule, now);
  let longest = 0;
  for (let i = 0; previous !== null && i < GAPS_CHECKED; i++) {
    const next = nextCronOccurrence(schedule, previous);
    if (next === null) return null;
    longest = Math.max(longest, next - previous);
    previous = next;
  }
  return longest ? Math.min(HEARTBEAT_MAX_INTERVAL_MINUTES, Math.max(1, Math.ceil(longest / MINUTE_MS))) : null;
}
