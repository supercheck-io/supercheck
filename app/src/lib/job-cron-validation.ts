import { CronExpressionParser } from "cron-parser";

/** The app, CLI and BullMQ use the same calendar rules, including weekday alternatives. */
export function cronHasNoSuchDay(expression: string): boolean {
  try {
    CronExpressionParser.parse(expression);
    return false;
  } catch (error) {
    if (error instanceof Error && error.message === "Invalid explicit day of month definition") return true;
    throw error;
  }
}

/**
 * Error message for a job cron that is not exactly five fields or does not parse, else null. An empty value
 * means "no schedule" and is allowed. Five fields guarantee a one-minute minimum gap: cron-parser also accepts
 * a leading seconds field, which would fire a job every second. The plan catalogue has no trial minimum for
 * jobs (only monitors), so none is enforced here.
 */
export function validateJobCron(cron: unknown): string | null {
  if (cron === null || cron === undefined) return null;
  if (typeof cron !== "string") return "cronSchedule must be a string";
  const expression = cron.trim();
  if (!expression) return null;
  if (expression.split(/\s+/).length !== 5) {
    return "cronSchedule must be a standard 5-field cron expression (minute is the finest interval)";
  }
  // Keep job schedules deterministic. The parser randomizes H without a seed.
  if (/(^|[\s,/-])H/i.test(expression)) return "cronSchedule is not a valid cron expression";
  try {
    return cronHasNoSuchDay(expression) ? "cronSchedule never runs: none of its months has such a day" : null;
  } catch {
    return "cronSchedule is not a valid cron expression";
  }
}
