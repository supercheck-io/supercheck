import { CronExpressionParser } from 'cron-parser'

/** Why the API refuses a cron expression, else null (same rule as app/src/lib/job-cron-validation.ts). Empty means no schedule. */
export function cronProblem(cron: unknown): string | null {
  const expression = typeof cron === 'string' ? cron.trim() : ''
  if (!expression) return null
  if (expression.split(/\s+/).length !== 5) return `"${expression}" is not a 5-field cron expression`
  // The scheduler does not know the `H` hash syntax that this parser accepts.
  if (/(^|[\s,/-])H/i.test(expression)) return `"${expression}" is not a valid cron expression`
  try {
    return cronHasNoSuchDay(expression) ? `"${expression}" never runs, because none of its months has such a day` : null
  } catch { return `"${expression}" is not a valid cron expression` }
}

/** Days of the month that exist in none of the months, such as 31 April: the server's scheduler never runs these. */
function cronHasNoSuchDay(expression: string): boolean {
  const { month, dayOfWeek } = CronExpressionParser.parse(expression).fields
  const months = month.values
  // Read without the months: next to `L` the parser drops a date that its month lacks.
  const { dayOfMonth } = CronExpressionParser.parse(`0 0 ${expression.trim().split(/\s+/)[2]} * *`).fields
  const dates = dayOfMonth.values.filter((day) => day !== 'L').map(Number)
  const daysIn = (value: number) => (value === 2 ? 29 : [4, 6, 9, 11].includes(value) ? 30 : 31)
  if (!dates.length || !months.every((value) => Math.min(...dates) > daysIn(value))) return false
  // With a single month it is refused even next to `L` or a weekday. With several, 0-7 is every weekday but 0-6 is not.
  return months.length === 1 || (dates.length === dayOfMonth.values.length && (dayOfWeek.isWildcard || dayOfWeek.values.length === 8))
}

/** Warning for a deployed job whose stored cron the server would reject on the next update, else null. */
export function jobCronWarning(name: string, cron: string | null | undefined): string | null {
  const problem = cronProblem(cron)
  return problem && `Job "${name}": cronSchedule ${problem}; the server rejects it on update. Change it before deploying.`
}

const DAY_MS = 24 * 60 * 60_000
// The API allows 31 days between pings, plus a clock change.
const MAX_HEARTBEAT_GAP_MS = 31 * DAY_MS + 2 * 60 * 60_000
const GAPS_CHECKED = 13

/** Why the API refuses a heartbeat's cron and time zone, else null (same rule as app/src/lib/heartbeat/schedule.ts). */
export function heartbeatScheduleProblem(cron: unknown, timezone: unknown): string | null {
  const hasZone = timezone !== undefined && timezone !== null && timezone !== ''
  if (cron === undefined || cron === null || cron === '') return hasZone ? 'config.heartbeat.timezone needs config.heartbeat.cron' : null
  if (typeof cron !== 'string' || !cron.trim() || cron.length > 100 || cronProblem(cron)) return 'config.heartbeat.cron must be a standard 5-field cron expression'
  if (hasZone) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: String(timezone) }) } catch { return 'config.heartbeat.timezone must be an IANA time zone such as Europe/Berlin' }
  }
  const tooSparse = 'config.heartbeat.cron must fire at least every 31 days'
  try {
    const start = Date.now()
    // The end date bounds the search, so an expression that never fires cannot hang the command.
    const schedule = CronExpressionParser.parse(cron.trim(), { currentDate: new Date(start), endDate: new Date(start + (GAPS_CHECKED + 1) * 62 * DAY_MS), tz: hasZone ? String(timezone) : 'UTC' })
    let previous = schedule.next().toDate().getTime()
    if (previous - start > 62 * DAY_MS) return tooSparse
    for (let gap = 0; gap < GAPS_CHECKED; gap++) {
      const next = schedule.next().toDate().getTime()
      if (next - previous > MAX_HEARTBEAT_GAP_MS) return tooSparse
      previous = next
    }
  } catch { return tooSparse }
  return null
}
