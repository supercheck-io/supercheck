import { CronExpressionParser } from "cron-parser";

/**
 * Whether the days of the month exist in none of the months, such as 31 April. The same rule as BullMQ's cron-parser
 * 4.x, which never runs these; the 5.x parser here accepts them. Throws when the expression does not parse.
 */
export function cronHasNoSuchDay(expression: string): boolean {
  const { month, dayOfWeek } = CronExpressionParser.parse(expression).fields;
  const months = month.values;
  // Read without the months: next to `L` the parser drops a date that its month lacks.
  const { dayOfMonth } = CronExpressionParser.parse(`0 0 ${expression.trim().split(/\s+/)[2]} * *`).fields;
  const dates = dayOfMonth.values.filter((day) => day !== "L").map(Number);
  const daysIn = (value: number) => (value === 2 ? 29 : [4, 6, 9, 11].includes(value) ? 30 : 31);
  if (!dates.length || !months.every((value) => Math.min(...dates) > daysIn(value))) return false;
  // With a single month it is refused even next to `L` or a weekday. With several, 0-7 is every weekday but 0-6 is not.
  return months.length === 1 || (dates.length === dayOfMonth.values.length && (dayOfWeek.isWildcard || dayOfWeek.values.length === 8));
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
  // BullMQ runs cron-parser 4.x, which rejects the `H` hash syntax that the 5.x parser here accepts.
  if (/(^|[\s,/-])H/i.test(expression)) return "cronSchedule is not a valid cron expression";
  try {
    return cronHasNoSuchDay(expression) ? "cronSchedule never runs: none of its months has such a day" : null;
  } catch {
    return "cronSchedule is not a valid cron expression";
  }
}
