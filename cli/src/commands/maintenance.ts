import { Command, Option } from 'commander'
import { z } from 'zod'
import { createAuthenticatedClient } from '../api/authenticated-client.js'
import { output, outputDetail } from '../output/formatter.js'
import { logger } from '../utils/logger.js'
import { confirmPrompt } from '../utils/prompt.js'
import { withSpinner } from '../utils/spinner.js'
import { CLIError, ExitCode, withRouteCheck } from '../utils/errors.js'
import { serviceResolver } from '../utils/services.js'

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const collect = (value: string, previous: string[] = []) => [...previous, value]
const isUuid = (value: string) => z.string().guid().safeParse(value).success
const path = (id: string) => `/api/maintenance-windows/${encodeURIComponent(id)}`
const api = () => createAuthenticatedClient()

/** "90m", "2h", "1h30m", "7d" or a bare number of minutes. */
export function parseDuration(value: string): number {
  const match = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m?)?$/.exec(value.trim())
  if (!match || (!match[1] && !match[2] && !match[3])) throw new CLIError(`"${value}" is not a duration. Use minutes or forms like 90m, 2h, 1h30m, 7d.`, ExitCode.ConfigError)
  return Number(match[1] ?? 0) * 1440 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0)
}

/** The server's limits for a window: 5 minutes to 7 days. */
function parseWindowLength(value: string): number {
  const minutes = parseDuration(value)
  if (minutes < 5 || minutes > 10080) throw new CLIError('--duration must be between 5 minutes and 7 days.', ExitCode.ConfigError)
  return minutes
}

/** Empty, for example from an unset variable, would mean no end date: a series that mutes alerts for good. */
function parseUntil(value: string): string | null {
  if (!value.trim()) throw new CLIError('--until needs a date, YYYY-MM-DD, or "none".', ExitCode.ConfigError)
  return value === 'none' ? null : value
}

/** Schedule flags the chosen --repeat does not use are refused, because the server would drop them. */
function assertRepeatFlags(options: { repeat?: string; days?: string; day?: string; until?: string }) {
  if (options.days !== undefined && options.repeat !== 'weekly') throw new CLIError('--days needs --repeat weekly.', ExitCode.ConfigError)
  if (options.day !== undefined && options.repeat !== 'monthly') throw new CLIError('--day needs --repeat monthly.', ExitCode.ConfigError)
  if (options.until !== undefined && options.until !== 'none' && (options.repeat ?? 'once') === 'once') throw new CLIError('--until needs --repeat daily, weekly or monthly.', ExitCode.ConfigError)
}

function requireId(id: string) {
  if (!isUuid(id)) throw new CLIError('Pass the maintenance window UUID (supercheck maintenance list --json).', ExitCode.ConfigError)
  return id
}

/** An update without --timezone keeps the window's stored zone, which "now" cannot be read in. */
function rejectNow(value: string): undefined {
  if (value.trim().toLowerCase() === 'now') throw new CLIError('Pass --timezone with --start now.', ExitCode.ConfigError)
  return undefined
}

function parseStart(value: string, timezone?: string) {
  // "now" is the current minute in the window's zone; the server accepts a start up to 5 minutes ago.
  if (value.trim().toLowerCase() === 'now') {
    let stamp: string
    try { stamp = new Date().toLocaleString('sv-SE', { timeZone: timezone }) } catch { throw new CLIError(`Unknown --timezone "${timezone}".`, ExitCode.ConfigError) }
    // Local clock times repeat when clocks fall back; the server reads the first one, which has already passed.
    const earlier = [30, 60].map((minutes) => new Date(Date.now() - minutes * 60_000).toLocaleString('sv-SE', { timeZone: timezone }))
    if (earlier.some((past) => past.slice(0, 16) === stamp.slice(0, 16))) throw new CLIError('Clocks repeat this hour in that time zone, so "now" is ambiguous. Pass --start with a time after the repeated hour.', ExitCode.ConfigError)
    const [startsOn, time] = stamp.split(' ')
    return { startsOn: startsOn!, localStartTime: time!.slice(0, 5) }
  }
  const start = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})$/.exec(value.trim())
  if (!start) throw new CLIError('--start must look like "2026-11-20 02:00", or be "now".', ExitCode.ConfigError)
  return { startsOn: start[1]!, localStartTime: start[2]! }
}

function parseWeekdays(days?: string) {
  const weekdays = (days ?? '').split(',').map((day) => DAYS.indexOf(day.trim().toLowerCase().slice(0, 3)))
  if (!days || weekdays.some((day) => day < 0)) throw new CLIError('--repeat weekly needs --days, for example mon,thu.', ExitCode.ConfigError)
  return weekdays
}

function parseMonthDay(day?: string) {
  const monthDay = day === 'last' ? -1 : Number(day)
  if (!(monthDay === -1 || (Number.isInteger(monthDay) && monthDay >= 1 && monthDay <= 28))) throw new CLIError('--repeat monthly needs --day 1-28 or --day last.', ExitCode.ConfigError)
  return monthDay
}

/** A strict ISO 8601 date-time; without an offset it is local time. Rejects dates that would roll over (2026-02-30). */
export function parseInstant(value: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/.exec(value.trim())
  const [y, mo, d, h, mi, s] = (m ?? []).slice(1, 7).map((part) => Number(part ?? 0))
  const realDay = m && new Date(Date.UTC(y!, mo! - 1, d!)).getUTCDate() === d && mo! >= 1 && mo! <= 12
  if (!m || !realDay || h! > 23 || mi! > 59 || s! > 59) {
    throw new CLIError(`"${value}" is not an ISO 8601 date-time. Use 2026-11-20T04:00 (local time) or 2026-11-20T04:00:00Z.`, ExitCode.ConfigError)
  }
  return new Date(value.trim()).toISOString()
}

const columns = [
  { key: 'title', header: 'Title' }, { key: 'state', header: 'State' }, { key: 'scope', header: 'Scope' },
  { key: 'recurrence', header: 'Repeats' }, { key: 'occurrenceStartsAt', header: 'Starts' }, { key: 'occurrenceEndsAt', header: 'Ends' },
  { key: 'id', header: 'ID' },
]

type WindowResponse = { window: Record<string, unknown>; warning?: string; overlapsWith?: Array<{ id: string; title: string }> }

/** Overlapping windows are allowed (alerts stay muted longer), so name them beside the saved window. */
function printWindow(data: WindowResponse) {
  if (data.overlapsWith?.length) logger.warn(`Overlaps existing maintenance: ${data.overlapsWith.map((window) => window.title).join(', ')}`)
  outputDetail(data.overlapsWith?.length ? { ...data.window, overlapsWith: data.overlapsWith } : data.window)
}

export const maintenanceCommand = new Command('maintenance').description('Schedule maintenance windows: monitors keep running, alerts, incidents and paging are muted, and uptime leaves the window out')

maintenanceCommand.command('list')
  .description('List maintenance windows')
  .addOption(new Option('--state <state>', 'Filter by state').choices(['active', 'scheduled', 'past']))
  .option('--monitor <id>', 'Only windows that cover this monitor')
  .option('--service <service>', 'Only windows that cover this service (name or UUID)')
  .action(async (options: { state?: string; monitor?: string; service?: string }) => {
    if (options.monitor && !isUuid(options.monitor)) throw new CLIError('--monitor takes a monitor UUID.', ExitCode.ConfigError)
    const serviceId = options.service ? await serviceResolver()(options.service) : undefined
    const { data } = await withSpinner('Fetching maintenance windows', () => withRouteCheck(() => api().get<{ windows: Record<string, unknown>[] }>('/api/maintenance-windows', { ...(options.state ? { state: options.state } : {}), ...(options.monitor ? { monitorId: options.monitor } : {}), ...(serviceId ? { serviceId } : {}) })))
    output(data.windows, { columns })
  })

maintenanceCommand.command('get <id>').description('Show one maintenance window').action(async (id: string) => {
  const { data } = await withSpinner('Fetching maintenance window', () => withRouteCheck(() => api().get<{ window: Record<string, unknown> }>(path(requireId(id)))))
  outputDetail(data.window)
})

maintenanceCommand.command('create')
  .description('Schedule a maintenance window, for example before a planned deploy')
  .requiredOption('--title <title>', 'Title (max 200 characters)')
  .option('--description <text>', 'What is happening')
  .option('--project', 'Cover every monitor in the project')
  .option('--service <service>', 'Cover the monitors mapped to this service, by name or UUID (repeatable)', collect, [])
  .option('--monitor <id>', 'Cover this monitor UUID (repeatable)', collect, [])
  .requiredOption('--start <when>', 'Local start, "YYYY-MM-DD HH:MM" in --timezone, or "now"')
  .requiredOption('--duration <duration>', 'Length: minutes, or 90m, 2h, 1h30m, 7d (5 minutes to 7 days)')
  .option('--timezone <zone>', 'IANA time zone, for example Europe/Berlin', Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
  .addOption(new Option('--repeat <recurrence>', 'Repeat the window').choices(['daily', 'weekly', 'monthly']))
  .option('--days <days>', 'Weekly: comma-separated days, for example mon,thu')
  .option('--day <day>', 'Monthly: a day from 1 to 28, or "last"')
  .option('--until <date>', 'Last local date an occurrence may start, YYYY-MM-DD, or "none"')
  .option('--status-page <id>', 'Also post a scheduled maintenance to this status page (once for a one-off window, per occurrence for a series)')
  .option('--component <id>', 'Status page component UUID (repeatable, needs --status-page)', collect, [])
  .option('--notify', 'Notify status page subscribers at creation, start and end, with reminders before each start')
  .action(async (options: {
    title: string; description?: string; project?: boolean; service: string[]; monitor: string[]; start: string; duration: string; timezone: string
    repeat?: 'daily' | 'weekly' | 'monthly'; days?: string; day?: string; until?: string; statusPage?: string; component: string[]; notify?: boolean
  }) => {
    const scopes = [options.project ? 'project' : null, options.service.length ? 'services' : null, options.monitor.length ? 'monitors' : null].filter(Boolean)
    if (scopes.length !== 1) throw new CLIError('Pick exactly one scope: --project, --service or --monitor.', ExitCode.ConfigError)
    const bad = [...options.monitor, ...options.component, ...(options.statusPage ? [options.statusPage] : [])].find((value) => !isUuid(value))
    if (bad) throw new CLIError(`"${bad}" is not a UUID.`, ExitCode.ConfigError)
    const start = parseStart(options.start, options.timezone)
    if (options.component.length && !options.statusPage) throw new CLIError('--component needs --status-page.', ExitCode.ConfigError)
    if (options.statusPage && !options.component.length) throw new CLIError('--status-page needs at least one --component.', ExitCode.ConfigError)
    assertRepeatFlags(options)
    let weekdays: number[] | undefined
    if (options.repeat === 'weekly') {
      weekdays = parseWeekdays(options.days)
    }
    let monthDay: number | undefined
    if (options.repeat === 'monthly') {
      monthDay = parseMonthDay(options.day)
    }
    const endsOn = options.until === undefined ? null : parseUntil(options.until)
    const body = {
      title: options.title,
      ...(options.description ? { description: options.description } : {}),
      scope: scopes[0],
      targets: { serviceIds: [] as string[], monitorIds: options.monitor },
      recurrence: options.repeat ?? 'once',
      timezone: options.timezone,
      ...start,
      durationMinutes: parseWindowLength(options.duration),
      ...(endsOn ? { endsOn } : {}),
      ...(weekdays ? { weekdays } : {}),
      ...(monthDay !== undefined ? { monthDay } : {}),
      ...(options.statusPage ? { statusPages: [{ statusPageId: options.statusPage, componentIds: options.component }] } : {}),
      notifySubscribers: options.notify === true,
    }
    // Names are looked up last, so a wrong flag fails without a request.
    body.targets.serviceIds = await Promise.all(options.service.map(serviceResolver()))
    const { data } = await withSpinner('Scheduling maintenance', () => withRouteCheck(() => api().post<WindowResponse>('/api/maintenance-windows', body, { retries: 0 })))
    logger.success('Maintenance window scheduled')
    if (data.warning === 'status_page_failed') logger.warn('The window was created, but posting it to the status page failed.')
    printWindow(data)
  })

maintenanceCommand.command('update <id>')
  .description('Change a maintenance window; only the flags you pass change')
  .option('--title <title>', 'Title (max 200 characters)')
  .option('--description <text>', 'What is happening')
  .option('--project', 'Cover every monitor in the project')
  .option('--service <service>', 'Cover the monitors mapped to this service, by name or UUID (repeatable)', collect, [])
  .option('--monitor <id>', 'Cover this monitor UUID (repeatable)', collect, [])
  .option('--start <when>', 'Local start, "YYYY-MM-DD HH:MM" in --timezone')
  .option('--duration <duration>', 'Length: minutes, or 90m, 2h, 1h30m, 7d (5 minutes to 7 days)')
  .option('--timezone <zone>', 'IANA time zone, for example Europe/Berlin')
  .addOption(new Option('--repeat <recurrence>', 'Repeat the window').choices(['once', 'daily', 'weekly', 'monthly']))
  .option('--days <days>', 'Weekly: comma-separated days, for example mon,thu')
  .option('--day <day>', 'Monthly: a day from 1 to 28, or "last"')
  .option('--until <date>', 'Last local date an occurrence may start, YYYY-MM-DD, or "none" to remove the end date')
  .action(async (id: string, options: {
    title?: string; description?: string; project?: boolean; service: string[]; monitor: string[]; start?: string; duration?: string; timezone?: string
    repeat?: 'once' | 'daily' | 'weekly' | 'monthly'; days?: string; day?: string; until?: string
  }) => {
    requireId(id)
    const scopes = [options.project ? 'project' : null, options.service.length ? 'services' : null, options.monitor.length ? 'monitors' : null].filter(Boolean)
    if (scopes.length > 1) throw new CLIError('Pick one scope: --project, --service or --monitor.', ExitCode.ConfigError)
    const bad = options.monitor.find((value) => !isUuid(value))
    if (bad) throw new CLIError(`"${bad}" is not a UUID.`, ExitCode.ConfigError)
    // Without --repeat the stored recurrence decides, and the server checks the rest.
    if (options.repeat) assertRepeatFlags(options)
    const body = {
      ...(options.title !== undefined ? { title: options.title } : {}),
      ...(options.description !== undefined ? { description: options.description } : {}),
      ...(scopes[0] ? { scope: scopes[0], targets: { serviceIds: await Promise.all(options.service.map(serviceResolver())), monitorIds: options.monitor } } : {}),
      ...(options.start ? parseStart(options.start, options.timezone ?? rejectNow(options.start)) : {}),
      ...(options.duration ? { durationMinutes: parseWindowLength(options.duration) } : {}),
      ...(options.timezone ? { timezone: options.timezone } : {}),
      ...(options.repeat ? { recurrence: options.repeat } : {}),
      ...(options.until !== undefined ? { endsOn: parseUntil(options.until) } : {}),
      ...(options.days ? { weekdays: parseWeekdays(options.days) } : {}),
      ...(options.day ? { monthDay: parseMonthDay(options.day) } : {}),
    }
    if (Object.keys(body).length === 0) throw new CLIError('Pass at least one field to change, for example --title or --duration.', ExitCode.ConfigError)
    const { data } = await withSpinner('Updating maintenance window', () => withRouteCheck(() => api().patch<WindowResponse>(path(id), body)))
    logger.success('Maintenance window updated')
    printWindow(data)
  })

async function lifecycle(id: string, action: 'end' | 'extend' | 'cancel', body: unknown, done: string) {
  const { data } = await withSpinner(`Updating maintenance window`, () => withRouteCheck(() => api().post<WindowResponse>(`${path(requireId(id))}/${action}`, body, { retries: 0 })))
  logger.success(done)
  printWindow(data)
}

maintenanceCommand.command('end <id>').description('End an active window now; alerts resume at once').action((id: string) => lifecycle(id, 'end', {}, 'Maintenance window ended'))

maintenanceCommand.command('extend <id>')
  .description('Extend an active window')
  .option('--by <duration>', 'How much longer: minutes, or 30m, 1h (1 minute to 7 days)')
  .option('--to <time>', 'New end, later than the current one: an ISO 8601 date-time such as 2026-11-20T04:00 (local time) or 2026-11-20T04:00:00Z')
  .action((id: string, options: { by?: string; to?: string }) => {
    if (Boolean(options.by) === Boolean(options.to)) throw new CLIError('Pass exactly one of --by or --to.', ExitCode.ConfigError)
    const byMinutes = options.by ? parseDuration(options.by) : undefined
    if (byMinutes !== undefined && (byMinutes < 1 || byMinutes > 10080)) throw new CLIError('--by must be between 1 minute and 7 days.', ExitCode.ConfigError)
    return lifecycle(id, 'extend', byMinutes !== undefined ? { byMinutes } : { until: parseInstant(options.to!) }, 'Maintenance window extended')
  })

maintenanceCommand.command('cancel <id>').description('Cancel a scheduled window, or the rest of a recurring one').action((id: string) => lifecycle(id, 'cancel', {}, 'Maintenance window cancelled'))

maintenanceCommand.command('delete <id>')
  .description('Delete a window that is not active')
  .option('--force', 'Skip confirmation')
  .action(async (id: string, options: { force?: boolean }) => {
    requireId(id)
    if (!options.force) await confirmPrompt(`Delete maintenance window ${id}?`, { default: false })
    await withSpinner('Deleting maintenance window', () => withRouteCheck(() => api().delete(path(id))))
    logger.success('Maintenance window deleted')
    outputDetail({ id, deleted: true })
  })
