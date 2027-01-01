import { Argument, Command, Option } from 'commander'
import { z } from 'zod'
import { createAuthenticatedClient } from '../api/authenticated-client.js'
import { getOutputFormat, output, outputDetail } from '../output/formatter.js'
import { logger } from '../utils/logger.js'
import { redactText } from '../utils/redact.js'
import { confirmPrompt } from '../utils/prompt.js'
import { withSpinner } from '../utils/spinner.js'
import { CLIError, ExitCode, withRouteCheck } from '../utils/errors.js'
import { resolveIncidentId } from '../utils/incidents.js'
import { serviceResolver } from '../utils/services.js'
import { resolveOnCall } from './on-call.js'

type IncidentEnvelope = { incidents: Record<string, unknown>[]; truncated?: boolean }

/** An older server has no such route: Next answers 404 without the JSON `error` body a real "not found" carries. */
export const incidentCommand = new Command('incident').alias('incidents').description('Manage AI SRE incidents')

incidentCommand.command('list')
  .description('List incidents')
  .addOption(new Option('--status <status>', 'Filter by incident status (open = not resolved)').choices(['open', 'triggered', 'investigating', 'identified', 'recommendations_ready', 'user_applying_fix', 'verifying', 'resolved']))
  .addOption(new Option('--severity <severity>', 'Filter by severity').choices(['sev1', 'sev2', 'sev3', 'sev4']))
  .option('--assignee <assignee>', 'Filter by assignee: me, unassigned or a user UUID')
  .action(async (options: { status?: string; severity?: string; assignee?: string }) => {
    const { data } = await withSpinner('Fetching incidents', () => createAuthenticatedClient().get<IncidentEnvelope>('/api/sre/incidents', options))
    if (data.truncated) logger.warn('Showing only the most recent incidents; narrow the list with --status, --severity or --assignee.')
    // Older servers have no statusLabel; fall back to the stored status.
    const incidents = data.incidents.map((incident) => ({ ...incident, statusLabel: incident.statusLabel ?? incident.status }))
    output(incidents, { columns: [
      { key: 'incidentNumber', header: '#' }, { key: 'severity', header: 'Severity' },
      { key: 'statusLabel', header: 'Status' }, { key: 'title', header: 'Title' },
      { key: 'primaryServiceName', header: 'Service' }, { key: 'assigneeUserId', header: 'Assignee' },
      { key: 'acknowledgedAt', header: 'Acked' }, { key: 'updatedAt', header: 'Updated' },
    ] })
  })

incidentCommand.command('get <id>').description('Get incident details by number or UUID').action(async (id: string) => {
  id = await resolveIncidentId(id)
  const { data } = await withSpinner('Fetching incident', () => createAuthenticatedClient().get<{ incident: Record<string, unknown> }>(`/api/sre/incidents/${encodeURIComponent(id)}`))
  outputDetail(data.incident)
})

incidentCommand.command('timeline <id>').description('Show the incident timeline by number or UUID').action(async (id: string) => {
  id = await resolveIncidentId(id)
  const { data } = await withSpinner('Fetching incident timeline', () => createAuthenticatedClient().get<{ events: Record<string, unknown>[] }>(`/api/sre/incidents/${encodeURIComponent(id)}/timeline`))
  output(data.events, { columns: [
    { key: 'createdAt', header: 'Time' }, { key: 'eventType', header: 'Event' },
    { key: 'actorType', header: 'Actor' },
    { key: 'eventData', header: 'Details', format: (value, row) => row.eventType === 'notification' ? describeNotificationEvent(value) : value == null ? '-' : JSON.stringify(value) },
  ] })
})

/** Reminder, escalation and failed-page events as one line (ids and types only; the API never returns addresses). */
export function describeNotificationEvent(value: unknown): string {
  const data = (value ?? {}) as { kind?: string; n?: number; of?: number; channels?: { type?: string; ok?: boolean }[]; emailed?: number; reached?: number; preset?: string; status?: number | null; fallback?: string; failed?: boolean; attempts?: number }
  // Given up after repeated failed sends.
  if (data.failed === true && (data.kind === 'reminder' || data.kind === 'escalation')) {
    const what = data.kind === 'reminder' ? `Reminder ${data.n ?? '?'}` : 'Escalation'
    return `${what} could not be delivered${data.attempts ? ` after ${data.attempts} attempts` : ''}; given up`
  }
  const channels = data.channels ?? []
  const where = [`${channels.filter((c) => c.ok).length}/${channels.length} channel(s)`, data.emailed ? `${data.emailed} email(s)` : ''].filter(Boolean).join(', ')
  switch (data.kind) {
    case 'reminder': return `Reminder ${data.n ?? '?'} of ${data.of ?? '?'} sent to ${where}`
    case 'escalation': return data.reached === 0 ? 'Escalation target was removed; nobody was escalated to' : `Escalated to ${where}`
    case 'fallback': return `Sent to incident channels: ${where}`
    case 'page_failed': return `${data.preset ?? 'Paging'} page failed${data.status ? ` (HTTP ${data.status})` : ''}; fallback: ${data.fallback ?? 'none'}`
    default: return JSON.stringify(value)
  }
}

type IncidentPolicy = {
  channelIds: string[]; emailServiceOwnersOnSev12: boolean; autoInvestigateOnOpen: boolean
  renotifyUnackedMinutes: number | null; renotifyRepeatMinutes: number | null; renotifyMax: number
  escalateAfterMinutes: number | null; escalateChannelId: string | null; escalateUserId: string | null
  autoInvestigateEnabledAt?: string | null
}

/** "off" turns a timer off; otherwise whole minutes, 5-1440 (the server validates the schedule as a whole). */
function minutesOrOff(flag: string, value: string): number | null {
  if (value.trim().toLowerCase() === 'off') return null
  const minutes = Number(value)
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 1440) throw new CLIError(`${flag} must be off or whole minutes from 5 to 1440`, ExitCode.ConfigError)
  return minutes
}

const policyCommand = incidentCommand.command('policy').description("Read or change the project's incident reminder and escalation policy")

policyCommand.command('get').description("Show the current project's incident policy").action(async () => {
  const { data } = await withSpinner('Fetching incident policy', () => withRouteCheck(() => createAuthenticatedClient().get<{ policy: IncidentPolicy }>('/api/notification-policy')))
  outputDetail(data.policy)
})

policyCommand.command('set')
  .description('Change reminders and escalation; fields you do not pass are kept')
  .option('--first-reminder <minutes|off>', 'Minutes unacknowledged before the first reminder (off disables reminders)')
  .option('--repeat <minutes|off>', 'Minutes between later reminders (off reminds once)')
  .option('--max <count>', 'Total reminders, counting the first (1-10)')
  .option('--escalate-after <minutes|off>', 'Minutes unacknowledged before the one escalation step (off disables it)')
  .option('--escalate-channel <id>', 'Escalate to this channel (not a paging service)')
  .option('--escalate-member <userId>', 'Escalate by email to this project member')
  .action(async (options: { firstReminder?: string; repeat?: string; max?: string; escalateAfter?: string; escalateChannel?: string; escalateMember?: string }) => {
    if (Object.values(options).every((value) => value === undefined)) {
      throw new CLIError('No fields to update. Use --first-reminder, --repeat, --max, --escalate-after, --escalate-channel or --escalate-member.', ExitCode.ConfigError)
    }
    if (options.escalateChannel && options.escalateMember) throw new CLIError('Use --escalate-channel or --escalate-member, not both', ExitCode.ConfigError)
    const max = options.max === undefined ? undefined : Number(options.max)
    if (max !== undefined && (!Number.isInteger(max) || max < 1 || max > 10)) throw new CLIError('--max must be a whole number from 1 to 10', ExitCode.ConfigError)
    const ids = [options.escalateChannel, options.escalateMember].filter((id): id is string => id !== undefined)
    if (ids.some((id) => !z.string().guid().safeParse(id).success)) throw new CLIError('Escalation targets must be UUIDs', ExitCode.ConfigError)

    const client = createAuthenticatedClient()
    const { data: current } = await withSpinner('Fetching incident policy', () => withRouteCheck(() => client.get<{ policy: IncidentPolicy; updatedAt?: string | null }>('/api/notification-policy')))
    // The server stamps autoInvestigateEnabledAt itself and rejects it as input.
    const next: IncidentPolicy = { ...current.policy }
    delete next.autoInvestigateEnabledAt
    if (options.firstReminder !== undefined) next.renotifyUnackedMinutes = minutesOrOff('--first-reminder', options.firstReminder)
    if (options.repeat !== undefined) next.renotifyRepeatMinutes = minutesOrOff('--repeat', options.repeat)
    if (max !== undefined) next.renotifyMax = max
    // Turning repeat on over a stored "at most 1" would still remind once.
    if (max === undefined && next.renotifyRepeatMinutes !== null && next.renotifyMax < 2) next.renotifyMax = 3
    if (options.escalateAfter !== undefined) next.escalateAfterMinutes = minutesOrOff('--escalate-after', options.escalateAfter)
    if (options.escalateChannel) Object.assign(next, { escalateChannelId: options.escalateChannel, escalateUserId: null })
    if (options.escalateMember) Object.assign(next, { escalateUserId: options.escalateMember, escalateChannelId: null })
    // Turning reminders off also clears the repeat, which the server rejects without a first reminder.
    if (next.renotifyUnackedMinutes === null) {
      if (options.repeat !== undefined && options.repeat.toLowerCase() !== 'off') {
        throw new CLIError('Set --first-reminder as well: reminders are off, so a repeat would be dropped', ExitCode.ConfigError)
      }
      next.renotifyRepeatMinutes = null
    }
    if (next.escalateAfterMinutes === null) {
      // A target without a delay would be dropped silently; say so instead.
      if (options.escalateChannel || options.escalateMember) {
        throw new CLIError('Set --escalate-after as well: escalation has no delay configured', ExitCode.ConfigError)
      }
      Object.assign(next, { escalateChannelId: null, escalateUserId: null })
    }

    // The server refuses the save when someone else changed the policy since. An older one returns no updatedAt and refuses the field.
    const expected = current.updatedAt === undefined ? {} : { expectedUpdatedAt: current.updatedAt }
    const { data } = await withSpinner('Saving incident policy', () => // Not sent again after a lost answer: the first try may have been saved, and the second would then be refused.
      client.put<{ policy: IncidentPolicy }>('/api/notification-policy', { ...next, ...expected }, { retries: 0 }))
    logger.success('Incident policy saved')
    outputDetail(data.policy)
  })

const collect = (value: string, previous: string[] = []) => [...previous, value]
// Shape only: a well-formed id the project does not have should reach the server and come back as not found.
const isUuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)

incidentCommand.command('create')
  .alias('declare')
  .description('Declare an incident by hand, for example after a user report. Sends the project\'s incident notifications.')
  .requiredOption('--title <title>', 'Incident title (max 500 characters)')
  .addOption(new Option('--severity <severity>', 'Severity').choices(['sev1', 'sev2', 'sev3', 'sev4']).default('sev3'))
  .option('--summary <summary>', 'What is known so far')
  .option('--service <service>', 'Primary service, by UUID or exact name; its owner becomes the assignee')
  .option('--affected-service <service>', 'Another affected service, by UUID or exact name (repeatable)', collect, [])
  .option('--monitor <id>', 'Affected monitor UUID; its next alerts join this incident (repeatable)', collect, [])
  .option('--commander <user>', 'Incident commander: a user UUID, or "me"')
  .option('--status-page <id>', 'Also post a public incident to this status page')
  .option('--component <id>', 'Affected status page component UUID (repeatable, needs --status-page)', collect, [])
  .addOption(new Option('--impact <impact>', 'Public impact (default: minor, needs --status-page)').choices(['none', 'minor', 'major', 'critical']))
  .option('--message <message>', 'First public status page message (needs --status-page)')
  .option('--notify', 'Notify status page subscribers (off by default, needs --status-page)')
  .action(async (options: {
    title: string; severity: string; summary?: string; service?: string; affectedService: string[]; monitor: string[]
    commander?: string; statusPage?: string; component: string[]; impact?: string; message?: string; notify?: boolean
  }) => {
    const bad = [...options.monitor, ...options.component, ...(options.statusPage ? [options.statusPage] : [])].find((value) => !isUuid(value))
    if (bad) throw new CLIError(`"${bad}" is not a UUID. --monitor, --status-page and --component take UUIDs.`, ExitCode.ConfigError)
    if (options.component.length && !options.statusPage) throw new CLIError('--component needs --status-page.', ExitCode.ConfigError)
    if (options.statusPage && !options.component.length) throw new CLIError('--status-page needs at least one --component.', ExitCode.ConfigError)
    if (!options.statusPage && (options.message || options.notify || options.impact)) throw new CLIError('--message, --notify and --impact need --status-page.', ExitCode.ConfigError)
    let commanderUserId: string | undefined
    if (options.commander === 'me') {
      const { data } = await createAuthenticatedClient().get<{ user?: { id?: string } }>('/api/context')
      if (!data.user?.id) throw new CLIError('Could not resolve the current user. Pass a user UUID instead.', ExitCode.ApiError)
      commanderUserId = data.user.id
    } else if (options.commander) {
      if (!isUuid(options.commander)) throw new CLIError('--commander must be "me" or a user UUID.', ExitCode.ConfigError)
      commanderUserId = options.commander
    }
    const resolveServiceId = serviceResolver()
    const body = {
      title: options.title,
      severity: options.severity,
      ...(options.summary ? { summary: options.summary } : {}),
      ...(options.service ? { primaryServiceId: await resolveServiceId(options.service) } : {}),
      affected: { serviceIds: await Promise.all(options.affectedService.map(resolveServiceId)), monitorIds: options.monitor },
      ...(commanderUserId ? { commanderUserId } : {}),
      ...(options.statusPage ? {
        statusPage: { statusPageId: options.statusPage, componentIds: options.component, impact: options.impact ?? 'minor', ...(options.message ? { message: options.message } : {}), notifySubscribers: options.notify === true },
      } : {}),
    }
    // No retries: a retried POST could declare the incident twice.
    const { data } = await withSpinner('Declaring incident', () => withRouteCheck(() => createAuthenticatedClient().post<{ incident: Record<string, unknown>; warning?: string; statusPageIncidentId?: string }>('/api/sre/incidents', body, { retries: 0 })))
    logger.success(`Incident #${String(data.incident.incidentNumber)} declared`)
    if (data.warning === 'status_page_failed') logger.warn('The incident was created, but posting it to the status page failed. Post it from the status page in the app.')
    outputDetail({ ...data.incident, ...(data.statusPageIncidentId ? { statusPageIncidentId: data.statusPageIncidentId } : {}), ...(data.warning ? { warning: data.warning } : {}) })
  })

incidentCommand.command('resolve <id>')
  .description('Resolve an incident by number or UUID with a resolution summary')
  .option('--summary <summary>', 'Resolution summary')
  .option('--comment <comment>', 'Alias for --summary')
  .option('--publish', 'Also publish the resolution to status pages with an open incident (off by default)')
  .option('--force', 'Skip confirmation')
  .action(async (id: string, options: { summary?: string; comment?: string; publish?: boolean; force?: boolean }) => {
    const summary = options.summary?.trim() || options.comment?.trim()
    if (!summary) throw new CLIError('A resolution summary is required: pass --summary "<text>".', ExitCode.ConfigError)
    const label = /^\d+$/.test(id) ? `#${id}` : id
    id = await resolveIncidentId(id)
    if (!options.force) await confirmPrompt(`Resolve incident ${label}?`, { default: false })
    const body = { resolutionSummary: summary, comment: summary, ...(options.publish ? { publishToStatusPages: true } : {}) }
    const { data } = await withSpinner('Resolving incident', () => createAuthenticatedClient().post<Record<string, unknown>>(`/api/sre/incidents/${encodeURIComponent(id)}/resolve`, body, { retries: 0 }))
    if (data.alreadyResolved === true) logger.info(typeof data.message === 'string' ? data.message : 'Incident was already resolved')
    else logger.success('Incident resolved')
    // The status-page result carries published/failed page names; JSON already includes it on the object.
    // The server posts only when this call changed state, and an older server ignores the flag, so absence of a result is not success.
    const pages = (data.statusPages as { published?: unknown[] } | undefined)?.published
    const published = Array.isArray(pages) && pages.length > 0
    if (options.publish && !published) {
      // A result with no pages and no failures means no linked status page had an open incident: nothing to post.
      const noLinkedIncident = data.alreadyResolved !== true && data.statusPages !== undefined
      const why = data.alreadyResolved === true ? 'The incident was already resolved, so nothing was posted to status pages.' : 'The server did not report a status page post.'
      if (getOutputFormat() !== 'json' && !data.statusPageMessage && !data.warning) {
        if (noLinkedIncident) logger.info('No linked status page has an open incident, so nothing was posted.')
        else logger.warn(`${why} Post the resolution from the status page in the app.`)
      }
    }
    if (options.publish && getOutputFormat() !== 'json') {
      if (typeof data.statusPageMessage === 'string' && data.statusPageMessage) logger.success(data.statusPageMessage)
      if (typeof data.warning === 'string' && data.warning) logger.warn(data.warning)
    }
    // A false "Already Resolved" row in the table reads like a failure; JSON keeps the flag.
    const { alreadyResolved, ...rest } = data
    const out = getOutputFormat() === 'json' || alreadyResolved === true ? data : rest
    outputDetail(options.publish && getOutputFormat() === 'json' ? { ...out, published } : out)
  })

async function setAssignee(id: string, assigneeUserId: string | null, commander: boolean | undefined): Promise<void> {
  id = await resolveIncidentId(id)
  const role = commander ? 'commander' : 'assignee'
  const { data } = await withSpinner('Updating incident', () => withRouteCheck(() => createAuthenticatedClient().post<Record<string, unknown>>(`/api/sre/incidents/${encodeURIComponent(id)}/assign`, { assigneeUserId, role }, { retries: 0 })))
  logger.success(typeof data.message === 'string' ? data.message : 'Incident updated')
  outputDetail(data)
}

incidentCommand.command('assign <id>')
  .description('Assign an incident (or its commander) to a project editor or admin')
  .requiredOption('--user <user>', 'User UUID, or "me" for the token owner')
  .option('--commander', 'Set the incident commander instead of the assignee')
  .action(async (id: string, options: { user: string; commander?: boolean }) => {
    let userId = options.user
    if (userId === 'me') {
      const { data } = await createAuthenticatedClient().get<{ user?: { id?: string } }>('/api/context')
      if (!data.user?.id) throw new CLIError('Could not resolve the current user. Pass a user UUID instead.', ExitCode.ApiError)
      userId = data.user.id
    } else if (!z.string().guid().safeParse(userId).success) {
      throw new CLIError('--user must be "me" or a user UUID.', ExitCode.ConfigError)
    }
    await setAssignee(id, userId, options.commander)
  })

incidentCommand.command('unassign <id>')
  .description('Clear the incident assignee (or commander)')
  .option('--commander', 'Clear the incident commander instead of the assignee')
  .action((id: string, options: { commander?: boolean }) => setAssignee(id, null, options.commander))

incidentCommand.command('ack <id>')
  .alias('acknowledge')
  .description('Acknowledge an incident by number or UUID')
  .action(async (id: string) => {
    id = await resolveIncidentId(id)
    const { data } = await withSpinner('Acknowledging incident', () => withRouteCheck(() => createAuthenticatedClient().post<Record<string, unknown>>(`/api/sre/incidents/${encodeURIComponent(id)}/acknowledge`, {}, { retries: 0 })))
    if (data.alreadyAcknowledged === true) logger.info(typeof data.message === 'string' ? data.message : 'Incident was already acknowledged')
    else logger.success('Incident acknowledged')
    outputDetail(data)
  })

type PagingState = { status: string; position: number } & Record<string, unknown>
const pagingPath = (id: string) => `/api/sre/incidents/${encodeURIComponent(id)}/paging`
const fetchPaging = async (id: string) => (await withSpinner('Fetching paging', () => withRouteCheck(() => createAuthenticatedClient().get<{ paging: PagingState | null; notPaged?: Record<string, unknown> | null }>(pagingPath(id))))).data

incidentCommand.command('paging <id>')
  .description('Show who is being paged for an incident, who is next, and every page so far, or why nobody was paged')
  .action(async (id: string) => {
    const { paging, notPaged } = await fetchPaging(await resolveIncidentId(id))
    outputDetail({ ...(paging ?? { status: 'not_paged', pages: [] }), ...(notPaged ? { notPaged } : {}) })
  })

incidentCommand.command('escalate <id>')
  .description('Page the next step now instead of waiting. Sends a real page')
  .action(async (id: string) => {
    id = await resolveIncidentId(id)
    const { paging } = await fetchPaging(id)
    if (paging?.status !== 'paging') throw new CLIError('Nobody is being paged for this incident.', ExitCode.ConfigError)
    // The step read above goes along, so a step that ran in between is not skipped.
    await withSpinner('Escalating incident', () => withRouteCheck(() => createAuthenticatedClient().post(pagingPath(id), { action: 'escalate', position: paging.position }, { retries: 0 })))
    logger.success('Moving to the next step')
    outputDetail({ id, escalated: true })
  })

incidentCommand.command('pass <id>')
  .description('Page someone else for this incident now. Sends a real page')
  .requiredOption('--to <person>', 'Who to page, by name or UUID (supercheck on-call people)')
  .action(async (id: string, options: { to: string }) => {
    id = await resolveIncidentId(id)
    const userId = await resolveOnCall('person', options.to, { inProject: true })
    await withSpinner('Passing the page', () => withRouteCheck(() => createAuthenticatedClient().post(pagingPath(id), { action: 'pass', userId }, { retries: 0 })))
    logger.success(`Page passed to ${options.to}`)
    outputDetail({ id, passedTo: userId })
  })

incidentCommand.command('resources <id>')
  .description('Show or change the services and monitors an incident affects')
  .option('--add-service <service>', 'Add an affected service, by UUID or exact name (repeatable)', collect, [])
  .option('--remove-service <service>', 'Remove an affected service, by UUID or exact name (repeatable)', collect, [])
  .option('--add-monitor <id>', 'Add an affected monitor UUID (repeatable)', collect, [])
  .option('--remove-monitor <id>', 'Remove an affected monitor UUID (repeatable)', collect, [])
  .action(async (id: string, options: { addService: string[]; removeService: string[]; addMonitor: string[]; removeMonitor: string[] }) => {
    const bad = [...options.addMonitor, ...options.removeMonitor].find((value) => !isUuid(value))
    if (bad) throw new CLIError(`"${bad}" is not a UUID.`, ExitCode.ConfigError)
    id = await resolveIncidentId(id)
    const url = `/api/sre/incidents/${encodeURIComponent(id)}/resources`
    const changing = options.addService.length + options.removeService.length + options.addMonitor.length + options.removeMonitor.length > 0
    if (!changing) {
      const { data } = await withSpinner('Fetching incident resources', () => withRouteCheck(() => createAuthenticatedClient().get<{ resources: Record<string, unknown>[] }>(url)))
      output(data.resources, { columns: [{ key: 'type', header: 'Type' }, { key: 'name', header: 'Name' }, { key: 'id', header: 'ID' }] })
      return
    }
    const resolveServiceId = serviceResolver()
    const body = {
      add: { serviceIds: await Promise.all(options.addService.map(resolveServiceId)), monitorIds: options.addMonitor },
      remove: { serviceIds: await Promise.all(options.removeService.map(resolveServiceId)), monitorIds: options.removeMonitor },
    }
    const { data } = await withSpinner('Updating incident resources', () => withRouteCheck(() => createAuthenticatedClient().patch<{ added: number; removed: number }>(url, body)))
    logger.success(`Incident resources updated (${data.added} added, ${data.removed} removed)`)
    outputDetail({ added: data.added, removed: data.removed })
  })

incidentCommand.command('postmortem <id>')
  .description('Show the incident post-mortem as markdown')
  .action(async (id: string) => {
    id = await resolveIncidentId(id)
    const { data } = await withSpinner('Fetching post-mortem', () => withRouteCheck(() => createAuthenticatedClient().get<{ postmortem: unknown; markdown: string | null }>(`/api/sre/incidents/${encodeURIComponent(id)}/postmortem`)))
    if (getOutputFormat() === 'json') outputDetail(data)
    else if (data.markdown) process.stdout.write(`${redactText([...data.markdown].filter((c) => c === '\n' || c === '\t' || (c >= ' ' && (c < '\u007f' || c > '\u009f'))).join(''))}\n`)
    else logger.info('No post-mortem yet')
  })

incidentCommand.command('note <id> <text>')
  .description('Add a note to the incident timeline by number or UUID (never posts to a status page)')
  .action(async (id: string, text: string) => {
    if (!text.trim()) throw new CLIError('A note cannot be empty.', ExitCode.ConfigError)
    id = await resolveIncidentId(id)
    const { data } = await withSpinner('Adding note', () => withRouteCheck(() => createAuthenticatedClient().post<Record<string, unknown>>(`/api/sre/incidents/${encodeURIComponent(id)}/notes`, { text }, { retries: 0 })))
    logger.success(typeof data.message === 'string' ? data.message : 'Note added')
    outputDetail(data)
  })

incidentCommand.command('status <id>')
  .description('Change the incident status by number or UUID (use "incident resolve" to resolve)')
  .addArgument(new Argument('<status>', 'New status').choices(['triggered', 'investigating', 'identified', 'recommendations_ready', 'user_applying_fix', 'verifying']))
  .action(async (id: string, status: string) => {
    id = await resolveIncidentId(id)
    const { data } = await withSpinner('Updating incident status', () => withRouteCheck(() => createAuthenticatedClient().patch<Record<string, unknown>>(`/api/sre/incidents/${encodeURIComponent(id)}`, { status })))
    if (data.changed === false) logger.info('Incident already had that status')
    else logger.success(typeof data.message === 'string' ? data.message : 'Incident updated')
    outputDetail(data)
  })

const POSTMORTEM_FLAGS = [
  ['summary', 'summary'], ['impact', 'impact'], ['timeline', 'timeline'],
  ['rootCause', 'root_cause'], ['contributingFactors', 'contributing_factors'], ['followUps', 'follow_ups'],
] as const

incidentCommand.command('postmortem-save <id>')
  .description('Save post-mortem sections of a resolved incident; sections you do not pass are kept')
  .option('--summary <text>', 'Summary section')
  .option('--impact <text>', 'Impact section')
  .option('--timeline <text>', 'Timeline section')
  .option('--root-cause <text>', 'Root cause section')
  .option('--contributing-factors <text>', 'Contributing factors section')
  .option('--follow-ups <text>', 'Follow-ups section')
  .action(async (id: string, options: Record<string, string | undefined>) => {
    const changes = POSTMORTEM_FLAGS.filter(([flag]) => options[flag] !== undefined)
    if (!changes.length) throw new CLIError('No sections to save. Use --summary, --impact, --timeline, --root-cause, --contributing-factors or --follow-ups.', ExitCode.ConfigError)
    id = await resolveIncidentId(id)
    const url = `/api/sre/incidents/${encodeURIComponent(id)}/postmortem`
    const client = createAuthenticatedClient()
    // The server replaces every section, so start from what is stored; expectedUpdatedAt makes it reject the save (409) if someone changed it meanwhile.
    const { data: current } = await withSpinner('Fetching post-mortem', () => withRouteCheck(() => client.get<{ postmortem: { sections?: Record<string, string>; updatedAt?: string | null } | null }>(url)))
    const sections = { ...current.postmortem?.sections }
    for (const [flag, key] of changes) sections[key] = options[flag] as string
    // No retries: a save that landed before its response was lost would come back as a false "someone else changed it" (409).
    const { data } = await withSpinner('Saving post-mortem', () => withRouteCheck(() => client.put<{ postmortem: unknown }>(url, { sections, expectedUpdatedAt: current.postmortem ? current.postmortem.updatedAt ?? undefined : null }, { retries: 0 })))
    logger.success('Post-mortem saved')
    outputDetail(data)
  })
