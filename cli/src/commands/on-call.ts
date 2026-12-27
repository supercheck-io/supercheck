import { Command, Option } from 'commander'
import { z } from 'zod'
import { createAuthenticatedClient } from '../api/authenticated-client.js'
import { getOutputFormat, output, outputDetail } from '../output/formatter.js'
import { logger } from '../utils/logger.js'
import { confirmPrompt } from '../utils/prompt.js'
import { withSpinner } from '../utils/spinner.js'
import { CLIError, ExitCode, withRouteCheck } from '../utils/errors.js'
import { serviceResolver } from '../utils/services.js'
import { terminalText } from '../utils/script.js'
import { parseDuration, parseInstant } from './maintenance.js'

type Named = { id: string; name: string }
type Shift = { person: Named; startsAt: string; endsAt: string; cover: boolean }
type Person = Named & { inProject: boolean }
type ScheduleUse = Named & { skipped: Named[] }
type Schedule = Named & { timezone: string; onCallNow: Shift | null; next: Shift | null; usedBy: ScheduleUse[]; canCover: boolean } & Record<string, unknown>
type Policy = Named & { wholeProject: boolean; services: Named[]; steps: Array<{ targetName: string | null; waitMinutes: number; next?: true }> } & Record<string, unknown>
type Settings = { severities: string[]; defaultSeverities: string[]; usesDefault: boolean }
type Page = { joinedIncidentNumber?: number; reason?: string; note?: string; sentAt: string | null; at: string; person: Named | null; channel: Named | null; kind: string; method: string | null; status: string; incident: { number: number; title: string } | null }

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
const SEVERITIES = ['sev1', 'sev2', 'sev3', 'sev4']
const collect = (value: string, previous: string[] = []) => [...previous, value]
const isUuid = (value: string) => z.string().guid().safeParse(value).success
const api = () => createAuthenticatedClient()
const get = async <T>(message: string, path: string, query?: Record<string, string>) => (await withSpinner(message, () => withRouteCheck(() => api().get<T>(path, query)))).data
const send = async <T>(message: string, call: () => Promise<{ data: T }>) => (await withSpinner(message, () => withRouteCheck(call))).data

const scheduleUseLabel = ({ name, skipped }: ScheduleUse) =>
  skipped.length ? `${name} (skipped: ${skipped.map((person) => person.name).join(', ')})` : name

const lists = {
  schedule: async () => (await get<{ schedules: Schedule[] }>('Fetching schedules', '/api/on-call/schedules')).schedules as Named[],
  policy: async () => (await get<{ policies: Policy[] }>('Fetching escalation policies', '/api/on-call/policies')).policies as Named[],
  person: async () => (await get<{ people: Person[] }>('Fetching people', '/api/on-call/people')).people,
}

/** A UUID as it is, or the one item with that exact name. */
export async function resolveOnCall(kind: keyof typeof lists, value: string, { inProject = false } = {}): Promise<string> {
  if (isUuid(value)) return value
  const named = (item: Named) => item.name.toLowerCase() === value.trim().toLowerCase()
  const allMatches = (await lists[kind]()).filter(named)
  const matches = inProject ? allMatches.filter((item) => 'inProject' in item && item.inProject === true) : allMatches
  if (inProject && !matches.length && allMatches.length) {
    throw new CLIError(`"${value}" does not have access to work on incidents in this project.`, ExitCode.ConfigError)
  }
  if (matches.length === 1) return matches[0]!.id
  throw new CLIError(`${matches.length ? `More than one ${kind} is named` : `No ${kind} named`} "${value}". Pass the UUID.`, ExitCode.ConfigError)
}
/** One after the other, so a list is not fetched several times at once. */
async function resolveAll(kind: keyof typeof lists, values: string[]) {
  const ids: string[] = []
  for (const value of values) ids.push(await resolveOnCall(kind, value))
  return ids
}

const schedulePath = (id: string) => `/api/on-call/schedules/${id}`
const policyPath = (id: string) => `/api/on-call/policies/${id}`
const nothingToChange = () => new CLIError('Pass at least one field to change.', ExitCode.ConfigError)

export const onCallCommand = new Command('on-call').description('Who gets paged: schedules, cover and escalation policies')

onCallCommand.command('now').description('Show who is on call now and who is next').action(async () => {
  const { schedules } = await get<{ schedules: Schedule[] }>('Fetching schedules', '/api/on-call/schedules')
  output(schedules.map(({ id, name, onCallNow, next }) => ({ id, schedule: name, onCallNow: onCallNow?.person.name ?? null, until: onCallNow?.endsAt ?? null, next: next?.person.name ?? null })), {
    columns: [{ key: 'schedule', header: 'Schedule' }, { key: 'onCallNow', header: 'On call now' }, { key: 'until', header: 'Until' }, { key: 'next', header: 'Next' }],
  })
})

onCallCommand.command('people').description('List organization responders and show who can work on this project').action(async () => {
  output(await lists.person(), { columns: [{ key: 'name', header: 'Name' }, { key: 'inProject', header: 'In project' }, { key: 'id', header: 'ID' }] })
})

onCallCommand.command('log')
  .description('List recent pages, tests and shift notices')
  .option('--limit <n>', 'How many, 1 to 200', '50')
  .action(async (options: { limit: string }) => {
    const limit = Number(options.limit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new CLIError('--limit must be a whole number from 1 to 200.', ExitCode.ConfigError)
    const { pages } = await get<{ pages: Page[] }>('Fetching page log', '/api/on-call/pages', { limit: String(limit) })
    output(pages.map((page) => {
      const about = `${page.incident ? `#${page.incident.number} ${page.incident.title}` : page.kind}${page.note ? `. ${page.note}` : ''}`
      return {
        ...page, time: page.sentAt ?? page.at, who: page.person?.name ?? page.channel?.name ?? null,
        about: page.reason ? `${about}. Paging stopped. ${page.reason}` : page.joinedIncidentNumber ? `${about}. Sent together with #${page.joinedIncidentNumber}` : about,
        method: page.reason ? null : page.method,
      }
    }), {
      columns: [{ key: 'time', header: 'Time' }, { key: 'who', header: 'Who' }, { key: 'about', header: 'About' }, { key: 'method', header: 'Sent by' }, { key: 'status', header: 'Status' }],
    })
  })

const scheduleCommand = onCallCommand.command('schedule').description('Organization schedules: who is on call and when the next person takes over')

type ScheduleOptions = { name?: string; person: string[]; rotation?: 'daily' | 'weekly'; day?: string; time?: string; timezone?: string }
async function scheduleBody(options: ScheduleOptions) {
  if (options.day !== undefined && options.rotation === 'daily') throw new CLIError('--day is only for a weekly schedule.', ExitCode.ConfigError)
  const weekday = options.day === undefined ? undefined : DAYS.findIndex((day) => day.startsWith(options.day!.trim().toLowerCase()) && options.day!.trim().length >= 3)
  if (weekday === -1) throw new CLIError(`"${options.day}" is not a weekday. Use for example monday.`, ExitCode.ConfigError)
  if (options.time !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(options.time)) throw new CLIError('--time must look like 09:00.', ExitCode.ConfigError)
  return {
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.rotation ? { rotation: options.rotation } : {}),
    ...(options.rotation === 'daily' ? { handoffWeekday: null } : weekday !== undefined ? { handoffWeekday: weekday } : {}),
    ...(options.time ? { handoffTime: options.time } : {}),
    ...(options.timezone ? { timezone: options.timezone } : {}),
    // Names are looked up last, so a wrong flag fails without a request.
    ...(options.person.length ? { memberIds: await resolveAll('person', options.person) } : {}),
  }
}

scheduleCommand.command('list').description('List schedules').action(async () => {
  const { schedules } = await get<{ schedules: Schedule[] }>('Fetching schedules', '/api/on-call/schedules')
  const rows = getOutputFormat() === 'table' ? schedules.map((schedule) => ({ ...schedule, usedBy: schedule.usedBy.map(scheduleUseLabel) })) : schedules
  output<Record<string, unknown>>(rows, { columns: [{ key: 'name', header: 'Name' }, { key: 'rotation', header: 'Changes' }, { key: 'timezone', header: 'Time zone' }, { key: 'usedBy', header: 'Used by' }, { key: 'id', header: 'ID' }] })
})
scheduleCommand.command('get <schedule>').description('Show a schedule with its cover and the next 30 days of shifts').action(async (value: string) => {
  const { schedule } = await get<{ schedule: Schedule }>('Fetching schedule', schedulePath(await resolveOnCall('schedule', value)))
  outputDetail(getOutputFormat() === 'table' ? { ...schedule, usedBy: schedule.usedBy.map(scheduleUseLabel) } : schedule)
})
scheduleCommand.command('create')
  .description('Create a schedule')
  .requiredOption('--name <name>', 'Name (max 100 characters)')
  .requiredOption('--person <person>', 'Who takes turns, by name or UUID, in order (repeatable)', collect)
  .addOption(new Option('--rotation <rotation>', 'How often the person changes').choices(['daily', 'weekly']).default('weekly'))
  .option('--day <weekday>', 'Weekly: the day the person changes (default: monday)')
  .option('--time <time>', 'The time the person changes, HH:MM', '09:00')
  .option('--timezone <zone>', 'IANA time zone, for example Europe/Berlin', Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
  .action(async (options: ScheduleOptions) => {
    const body = await scheduleBody({ ...options, day: options.day ?? (options.rotation === 'weekly' ? 'monday' : undefined) })
    const { schedule } = await send('Creating schedule', () => api().post<{ schedule: Schedule }>('/api/on-call/schedules', body, { retries: 0 }))
    logger.success('Schedule created')
    outputDetail(schedule)
  })
scheduleCommand.command('update <schedule>')
  .description('Change a schedule; only the flags you pass change')
  .option('--name <name>', 'Name (max 100 characters)')
  .option('--person <person>', 'Replaces everyone: by name or UUID, in order (repeatable)', collect, [])
  .addOption(new Option('--rotation <rotation>', 'How often the person changes; weekly needs --day').choices(['daily', 'weekly']))
  .option('--day <weekday>', 'Weekly: the day the person changes')
  .option('--time <time>', 'The time the person changes, HH:MM')
  .option('--timezone <zone>', 'IANA time zone')
  .action(async (value: string, options: ScheduleOptions) => {
    const body = await scheduleBody(options)
    if (Object.keys(body).length === 0) throw nothingToChange()
    const id = await resolveOnCall('schedule', value)
    const { schedule } = await send('Saving schedule', () => api().patch<{ schedule: Schedule }>(schedulePath(id), body))
    logger.success('Schedule saved')
    outputDetail(schedule)
  })
scheduleCommand.command('delete <schedule>')
  .description('Delete a schedule that no escalation policy uses')
  .option('--force', 'Skip confirmation')
  .action(async (value: string, options: { force?: boolean }) => {
    const id = await resolveOnCall('schedule', value)
    if (!options.force) await confirmPrompt(`Delete schedule ${value}?`, { default: false })
    await send('Deleting schedule', () => api().delete(schedulePath(id)))
    logger.success('Schedule deleted')
    outputDetail({ id, deleted: true })
  })

const coverCommand = onCallCommand.command('cover').description('Cover: someone else is on call for a while')
coverCommand.command('add <schedule>')
  .description('Put someone on call instead of the rotation')
  .requiredOption('--person <person>', 'Who covers, by name or UUID')
  .option('--from <time>', 'Start: an ISO 8601 date-time such as 2026-11-20T09:00 (local time), default now')
  .requiredOption('--until <time>', 'End: an ISO 8601 date-time such as 2026-11-21T09:00 (local time)')
  .action(async (value: string, options: { person: string; from?: string; until: string }) => {
    const startsAt = options.from ? parseInstant(options.from) : new Date().toISOString()
    const endsAt = parseInstant(options.until)
    if (endsAt <= startsAt) throw new CLIError('--until must be after --from.', ExitCode.ConfigError)
    const id = await resolveOnCall('schedule', value)
    const userId = await resolveOnCall('person', options.person)
    const { schedule } = await send('Adding cover', () => api().post<{ schedule: Schedule }>(`${schedulePath(id)}/covers`, { userId, startsAt, endsAt }, { retries: 0 }))
    logger.success('Cover added')
    outputDetail(schedule)
  })
coverCommand.command('remove <schedule> <coverId>').description('Remove cover; the rotation applies again').action(async (value: string, coverId: string) => {
  if (!isUuid(coverId)) throw new CLIError('Pass the cover UUID (supercheck on-call schedule get <schedule> --json).', ExitCode.ConfigError)
  const id = await resolveOnCall('schedule', value)
  await send('Removing cover', () => api().delete(`${schedulePath(id)}/covers/${coverId}`))
  logger.success('Cover removed')
  outputDetail({ id: coverId, deleted: true })
})

const policyCommand = onCallCommand.command('policy').description('Escalation policies: who is paged first, and who is next when nobody acknowledges')

/** "schedule:Primary:5m": who a step pages, then how long to wait before the next one. "next" is the next person in turn of a schedule. A name may contain colons. */
export function parseStep(value: string): { type: 'schedule' | 'next' | 'person' | 'channel'; target: string; waitMinutes: number } {
  const match = /^(schedule|next|person|channel):(.+):([^:]+)$/.exec(value.trim())
  if (!match) throw new CLIError(`"${value}" is not a step. Use schedule:<name>:<wait>, next:<schedule>:<wait>, person:<name>:<wait> or channel:<id>:<wait>, for example schedule:Primary:5m.`, ExitCode.ConfigError)
  const waitMinutes = parseDuration(match[3]!)
  if (waitMinutes < 1 || waitMinutes > 1440) throw new CLIError('A step waits between 1 minute and 24 hours.', ExitCode.ConfigError)
  return { type: match[1] as 'schedule' | 'next' | 'person' | 'channel', target: match[2]!, waitMinutes }
}

const ASK_AGAIN = ['off', '30', '60', '120', '240']
type PolicyOptions = { name?: string; step: string[]; repeat?: string; askAgain?: string; project?: boolean; service: string[]; services?: boolean }
async function policyBody(options: PolicyOptions) {
  const steps = options.step.map(parseStep)
  if (steps.length > 5) throw new CLIError('A policy has at most 5 steps.', ExitCode.ConfigError)
  const badChannel = steps.find((step) => step.type === 'channel' && !isUuid(step.target))
  if (badChannel) throw new CLIError('A channel step takes the channel UUID (supercheck notification list --json).', ExitCode.ConfigError)
  const repeatCount = options.repeat === undefined ? undefined : Number(options.repeat)
  if (repeatCount !== undefined && !(Number.isInteger(repeatCount) && repeatCount >= 0 && repeatCount <= 5)) throw new CLIError('--repeat must be a whole number from 0 to 5.', ExitCode.ConfigError)
  if (options.askAgain !== undefined && !ASK_AGAIN.includes(options.askAgain)) throw new CLIError(`--ask-again takes ${ASK_AGAIN.join(', ')} (minutes, or off).`, ExitCode.ConfigError)
  const resolved = []
  for (const { type, target, waitMinutes } of steps) {
    const kind = type === 'next' ? 'schedule' : type
    resolved.push({ targetType: kind === 'person' ? 'user' : kind, targetId: kind === 'channel' ? target : await resolveOnCall(kind, target, { inProject: kind === 'person' }), waitMinutes, ...(type === 'next' ? { next: true } : {}) })
  }
  return {
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(resolved.length ? { steps: resolved } : {}),
    ...(repeatCount !== undefined ? { repeatCount } : {}),
    ...(options.askAgain !== undefined ? { askAgainMinutes: options.askAgain === 'off' ? null : Number(options.askAgain) } : {}),
    ...(options.project !== undefined ? { wholeProject: options.project } : {}),
    ...(options.service.length ? { serviceIds: await Promise.all(options.service.map(serviceResolver())) } : options.services === false ? { serviceIds: [] } : {}),
  }
}
const stepHelp = 'Who to page and how long to wait after it: schedule:<name>:<wait>, next:<schedule>:<wait> for the next person in turn, person:<name>:<wait> or channel:<id>:<wait> (repeatable, in order, max 5)'

policyCommand.command('list').description('List escalation policies').action(async () => {
  const { policies } = await get<{ policies: Policy[] }>('Fetching escalation policies', '/api/on-call/policies')
  output(policies.map((policy) => ({ ...policy, pages: policy.steps.map((step) => `${step.next ? 'next person in ' : ''}${step.targetName ?? 'removed'}`).join(', then '), usedFor: [...(policy.wholeProject ? ['whole project'] : []), ...policy.services.map((service) => service.name)].join(', ') })), {
    columns: [{ key: 'name', header: 'Name' }, { key: 'pages', header: 'Pages' }, { key: 'usedFor', header: 'Used for' }, { key: 'id', header: 'ID' }],
  })
})
policyCommand.command('get <policy>').description('Show an escalation policy').action(async (value: string) => {
  outputDetail((await get<{ policy: Policy }>('Fetching escalation policy', policyPath(await resolveOnCall('policy', value)))).policy)
})
policyCommand.command('create')
  .description('Create an escalation policy. Incidents that open after this page people through it')
  .requiredOption('--name <name>', 'Name (max 100 characters)')
  .requiredOption('--step <step>', stepHelp, collect)
  .option('--repeat <n>', 'Go through all steps this many more times, 0 to 5 (default: 1)', '1')
  .option('--ask-again <minutes>', "Ask whoever acknowledged if they are still on it, and page again without an answer: off, 30, 60, 120 or 240", '60')
  .option('--project', 'Use it for the whole project, instead of the policy used now')
  .option('--service <service>', 'Use it for this service, by name or UUID (repeatable)', collect, [])
  .action(async (options: PolicyOptions) => {
    const body = { wholeProject: false, serviceIds: [], ...(await policyBody(options)) }
    const { policy } = await send('Creating escalation policy', () => api().post<{ policy: Policy }>('/api/on-call/policies', body, { retries: 0 }))
    logger.success('Escalation policy created')
    if (!options.project && options.service.length === 0) logger.warn('It is not used yet. Pass --project or --service to page people through it.')
    outputDetail(policy)
  })
policyCommand.command('update <policy>')
  .description('Change an escalation policy; only the flags you pass change')
  .option('--name <name>', 'Name (max 100 characters)')
  .option('--step <step>', `Replaces all steps. ${stepHelp}`, collect, [])
  .option('--repeat <n>', 'Go through all steps this many more times, 0 to 5')
  .option('--ask-again <minutes>', "Ask whoever acknowledged if they are still on it, and page again without an answer: off, 30, 60, 120 or 240")
  .option('--project', 'Use it for the whole project, instead of the policy used now')
  .option('--no-project', 'Stop using it for the whole project')
  .option('--service <service>', 'Replaces the services it is used for, by name or UUID (repeatable)', collect, [])
  .option('--no-services', 'Stop using it for any service')
  .action(async (value: string, options: PolicyOptions) => {
    if (options.services === false && options.service.length) throw new CLIError('Use --service or --no-services, not both.', ExitCode.ConfigError)
    const body = await policyBody(options)
    if (Object.keys(body).length === 0) throw nothingToChange()
    const id = await resolveOnCall('policy', value)
    const { policy } = await send('Saving escalation policy', () => api().patch<{ policy: Policy }>(policyPath(id), body))
    logger.success('Escalation policy saved')
    outputDetail(policy)
  })
policyCommand.command('delete <policy>')
  .description('Delete an escalation policy; pages already in progress finish')
  .option('--force', 'Skip confirmation')
  .action(async (value: string, options: { force?: boolean }) => {
    const id = await resolveOnCall('policy', value)
    if (!options.force) await confirmPrompt(`Delete escalation policy ${value}?`, { default: false })
    await send('Deleting escalation policy', () => api().delete(policyPath(id)))
    logger.success('Escalation policy deleted')
    outputDetail({ id, deleted: true })
  })
policyCommand.command('test <policy>').description('Send a real test page to everyone the policy would page right now').action(async (value: string) => {
  const id = await resolveOnCall('policy', value)
  const { people } = await send('Sending test page', () => api().post<{ people: Named[] }>(`${policyPath(id)}/test`, {}, { retries: 0 }))
  logger.success(`Test page on its way to ${people.map((person) => terminalText(person.name)).join(', ')}`)
  outputDetail({ people })
})

onCallCommand.command('severities [severities]')
  .description('Show which severities page people, or set them, for example sev1,sev2')
  .option('--default', 'Use the organization default for this project')
  .action(async (value: string | undefined, options: { default?: boolean }) => {
    if (options.default && value !== undefined) throw new CLIError('Use --default on its own, without a severity list.', ExitCode.ConfigError)
    const path = '/api/on-call/settings'
    if (value === undefined && !options.default) return outputDetail(await get<Settings>('Fetching severities', path))
    const severities = value === undefined ? null : [...new Set(value.split(',').map((severity) => severity.trim().toLowerCase()))]
    if (severities?.some((severity) => !SEVERITIES.includes(severity))) throw new CLIError('Use sev1, sev2, sev3 or sev4, separated by commas.', ExitCode.ConfigError)
    const data = await send('Saving severities', () => api().put<Settings>(path, { severities }))
    logger.success('Saved')
    outputDetail(data)
  })
