import { CronExpressionParser } from 'cron-parser'

/** Why the API refuses a cron expression, else null (same rule as app/src/lib/job-cron-validation.ts). Empty means no schedule. */
export function cronProblem(cron: unknown): string | null {
  const expression = typeof cron === 'string' ? cron.trim() : ''
  if (!expression) return null
  if (expression.split(/\s+/).length !== 5) return `"${expression}" is not a 5-field cron expression`
  // Keep job schedules deterministic. The parser randomizes H without a seed.
  if (/(^|[\s,/-])H/i.test(expression)) return `"${expression}" is not a valid cron expression`
  try {
    CronExpressionParser.parse(expression)
    return null
  } catch (error) {
    if (error instanceof Error && error.message === 'Invalid explicit day of month definition') {
      return `"${expression}" never runs, because none of its months has such a day`
    }
    return `"${expression}" is not a valid cron expression`
  }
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
