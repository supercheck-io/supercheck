import { Command, Option } from 'commander'
import { z } from 'zod'
import { createAuthenticatedClient } from '../api/authenticated-client.js'
import { outputDetail } from '../output/formatter.js'
import { logger } from '../utils/logger.js'
import { withSpinner } from '../utils/spinner.js'
import { CLIError, ExitCode, withRouteCheck } from '../utils/errors.js'
import { parseInstant } from './maintenance.js'

const collect = (value: string, previous: string[] = []) => [...previous, value]
const isUuid = (value: string) => z.string().guid().safeParse(value).success
const STATUSES = ['investigating', 'identified', 'monitoring', 'resolved']

type IncidentResponse = { incident: Record<string, unknown> }

function requireUuids(values: Array<[string, string]>) {
  const bad = values.find(([, value]) => !isUuid(value))
  if (bad) throw new CLIError(`${bad[0]} must be a UUID, got "${bad[1]}".`, ExitCode.ConfigError)
}

export const statusIncidentCommand = new Command('status-incident')
  .alias('status-incidents')
  .description('Post and update public status page incidents (the incidents your subscribers see)')

statusIncidentCommand.command('create')
  .description('Post a public incident. With --started-at and --resolved-at it is posted already resolved, never notifying subscribers.')
  .requiredOption('--status-page <id>', 'Status page UUID')
  .requiredOption('--title <title>', 'Incident title (max 255 characters)')
  .option('--component <id>', 'Affected component UUID (repeatable)', collect, [])
  .addOption(new Option('--component-status <status>', 'Component status to show (required with --impact none)').choices(['operational', 'degraded_performance', 'partial_outage', 'major_outage']))
  .addOption(new Option('--impact <impact>', 'Public impact').choices(['none', 'minor', 'major', 'critical']).default('minor'))
  .addOption(new Option('--status <status>', 'Initial status (default: investigating)').choices(STATUSES))
  .option('--message <message>', 'Public message')
  .option('--notify', 'Notify status page subscribers (off by default)')
  .option('--started-at <time>', 'Retrospective: when it started, ISO 8601, at most 90 days ago (needs --resolved-at)')
  .option('--resolved-at <time>', 'Retrospective: when it ended, ISO 8601, not in the future (needs --started-at)')
  .action(async (options: {
    statusPage: string; title: string; component: string[]; impact: string; status?: string; message?: string
    notify?: boolean; startedAt?: string; resolvedAt?: string; componentStatus?: string
  }) => {
    requireUuids([['--status-page', options.statusPage], ...options.component.map((id): [string, string] => ['--component', id])])
    if (!options.component.length) throw new CLIError('Pass at least one --component.', ExitCode.ConfigError)
    if (options.startedAt && options.notify) throw new CLIError('A retrospective incident never notifies subscribers; drop --notify.', ExitCode.ConfigError)
    for (const [flag, value] of [['--started-at', options.startedAt], ['--resolved-at', options.resolvedAt]] as const) {
      if (value && !/(Z|[+-]\d{2}:\d{2})$/i.test(value.trim())) throw new CLIError(`${flag} needs an explicit offset, for example 2026-12-01T10:00:00Z or 2026-12-01T10:00:00+02:00.`, ExitCode.ConfigError)
    }
    if (Boolean(options.startedAt) !== Boolean(options.resolvedAt)) throw new CLIError('--started-at and --resolved-at go together.', ExitCode.ConfigError)
    const body = {
      name: options.title,
      componentIds: options.component,
      impact: options.impact,
      ...(options.status ? { status: options.status } : {}),
      ...(options.componentStatus ? { componentStatus: options.componentStatus } : {}),
      ...(options.message ? { message: options.message } : {}),
      notifySubscribers: options.notify === true,
      ...(options.startedAt ? { startedAt: parseInstant(options.startedAt), resolvedAt: parseInstant(options.resolvedAt!) } : {}),
    }
    // No retries: a retried POST could post the incident twice.
    const { data } = await withSpinner('Posting incident', () => withRouteCheck(() => createAuthenticatedClient().post<IncidentResponse>(`/api/status-pages/${options.statusPage}/incidents`, body, { retries: 0 })))
    logger.success('Incident posted')
    outputDetail(data.incident)
  })

async function postUpdate(id: string, options: { statusPage: string; message: string; notify?: boolean }, status: string, done: string) {
  requireUuids([['--status-page', options.statusPage], ['incident id', id]])
  const body = { status, message: options.message, notifySubscribers: options.notify === true }
  const { data } = await withSpinner('Posting update', () => withRouteCheck(() => createAuthenticatedClient().post<IncidentResponse & { reopened?: boolean }>(`/api/status-pages/${options.statusPage}/incidents/${id}/updates`, body, { retries: 0 })))
  logger.success(data.reopened ? 'Incident reopened' : done)
  outputDetail(data.incident)
}

statusIncidentCommand.command('update <id>')
  .description('Post a status update to a public incident')
  .requiredOption('--status-page <id>', 'Status page UUID')
  .addOption(new Option('--status <status>', 'New status').choices(STATUSES).makeOptionMandatory())
  .requiredOption('--message <message>', 'Public message')
  .option('--notify', 'Notify status page subscribers (off by default)')
  .action((id: string, options: { statusPage: string; status: string; message: string; notify?: boolean }) =>
    postUpdate(id, options, options.status, 'Update posted'))

statusIncidentCommand.command('resolve <id>')
  .description('Resolve a public incident; its components return to operational unless another open incident or a monitor controls them')
  .requiredOption('--status-page <id>', 'Status page UUID')
  .requiredOption('--message <message>', 'Public message')
  .option('--notify', 'Notify status page subscribers (off by default)')
  .action((id: string, options: { statusPage: string; message: string; notify?: boolean }) =>
    postUpdate(id, options, 'resolved', 'Incident resolved'))
