import { waitForRun } from '../utils/wait.js'
import { parseIdleTimeout, parseIntStrict } from '../utils/number.js'
import { Command, Option } from 'commander'
import { createAuthenticatedClient } from '../api/authenticated-client.js'
import { logger } from '../utils/logger.js'
import { redactText } from '../utils/redact.js'
import { getOutputFormat, output, outputDetail, outputMutation, outputPagination } from '../output/formatter.js'
import { ApiRequestError, CLIError, ExitCode } from '../utils/errors.js'
import type { PaginatedResponse } from '../api/client.js'
import { withSpinner } from '../utils/spinner.js'
import { getSse } from '../utils/sse.js'
import { publicReportUrl } from '../utils/report-url.js'

export { publicReportUrl }

const MAX_PENDING_CONSOLE = 64 * 1024
const CONSOLE_TAIL = 1024

export const runCommand = new Command('run')
  .description('Manage runs')

// The API stores a user cancellation as status 'error' and flags it with `cancelled`; show it as cancelled.
// Older servers flag a run that is still stopping too, so only a finished ('error') run is relabelled.
const cancelledStatus = (run: Record<string, unknown>) =>
  run.cancelled === true && run.status === 'error' ? { ...run, status: 'cancelled' } : run

runCommand
  .command('list')
  .description('List job runs (runs of a test executed directly are not listed; use `test execute --wait` or `run get <runId>`)')
  .option('--page <page>', 'Page number', '1')
  .option('--limit <limit>', 'Items per page', '50')
  .option('--job <jobId>', 'Filter by job ID')
  .addOption(new Option('--status <status>', 'Filter by status (cancelled = stopped by a user; error excludes those)').choices(['queued', 'running', 'passed', 'failed', 'error', 'blocked', 'cancelled']))
  .action(async (options: { page: string; limit: string; status?: string; job?: string }) => {
    const client = createAuthenticatedClient()

    const params: Record<string, string> = {
      page: options.page,
      limit: options.limit,
    }
    if (options.job) params.jobId = options.job
    if (options.status) params.status = options.status

    const { data } = await withSpinner(
      'Fetching runs',
      () => client.get<PaginatedResponse<Record<string, unknown>>>(
        '/api/runs',
        params,
      ),
    )

    output(data.data.map((run) => publicReportUrl(client, cancelledStatus(run))), {
      columns: [
        { key: 'id', header: 'ID' },
        { key: 'jobName', header: 'Job' },
        { key: 'status', header: 'Status' },
        { key: 'trigger', header: 'Trigger' },
        { key: 'startedAt', header: 'Started' },
      ],
    })

    outputPagination(data.pagination)
  })

runCommand
  .command('get <id>')
  .description('Get run details')
  .action(async (id: string) => {
    const client = createAuthenticatedClient()
    const { data } = await withSpinner(
      'Fetching run details',
      () => client.get<Record<string, unknown>>(`/api/runs/${encodeURIComponent(id)}`),
    )
    outputDetail(publicReportUrl(client, cancelledStatus(data)))
  })

runCommand
  .command('status <id>')
  .description('Get run status')
  .action(async (id: string) => {
    const client = createAuthenticatedClient()
    const { data } = await withSpinner(
      'Fetching run status',
      () => client.get<Record<string, unknown>>(`/api/runs/${encodeURIComponent(id)}/status`),
    )
    outputDetail(publicReportUrl(client, cancelledStatus(data)))
  })

runCommand
  .command('permissions <id>')
  .description('Get run access permissions')
  .action(async (id: string) => {
    const client = createAuthenticatedClient()
    const { data } = await withSpinner(
      'Fetching run permissions',
      () => client.get<Record<string, unknown>>(`/api/runs/${encodeURIComponent(id)}/permissions`),
    )
    const payload = (data as { data?: Record<string, unknown> }).data ?? data
    outputDetail(payload)
  })

runCommand
  .command('stream <id>')
  .description('Stream live console output from a run')
  .option('--idle-timeout <seconds>', 'Abort if no data arrives for this many seconds (min 10)', '60')
  .action(async (id: string, options: { idleTimeout: string }) => {
    const json = getOutputFormat() === 'json'
    let sawTerminal = false
    let answered = false
    // The worker forwards raw chunks, so a token can span events: redact only complete lines and hold the rest.
    let pending = ''
    // After an omitted chunk, the rest of that word may still arrive: drop it up to the next whitespace.
    let skippingWord = false
    const flushConsole = () => { if (pending) process.stdout.write(redactText(pending)); pending = '' }
    const writeConsole = (chunk: string) => {
      if (skippingWord) {
        const next = chunk.search(/\s/)
        if (next === -1) return
        skippingWord = false
        chunk = chunk.slice(next)
      }
      pending += chunk
      const end = pending.lastIndexOf('\n') + 1
      if (end > 0) { process.stdout.write(redactText(pending.slice(0, end))); pending = pending.slice(end) }
      // A stream that never sends a newline must not grow without bound. Cut only at whitespace (tokens contain none),
      // keeping a tail; with no whitespace to cut at, fail closed rather than emit a fragment that could be half a token.
      if (pending.length > MAX_PENDING_CONSOLE) {
        const cut = pending.slice(0, -CONSOLE_TAIL).search(/\s\S*$/)
        if (cut > 0) {
          process.stdout.write(redactText(pending.slice(0, cut + 1)))
          pending = pending.slice(cut + 1)
        } else {
          process.stdout.write('[console output omitted: line too long]\n')
          pending = ''
          skippingWord = true
        }
      }
    }
    try {
    await getSse(`/api/runs/${encodeURIComponent(id)}/stream`, ({ event, data }) => {
      answered = true
      const record = typeof data === 'object' && data !== null ? data as Record<string, unknown> : {}
      if (json) logger.output(JSON.stringify({ event, data }))
      else if (getOutputFormat() === 'table' && event === 'console' && typeof record.line === 'string') writeConsole(record.line)
      else if (event === 'status') logger.info(`Status: ${String(record.status ?? 'unknown')}`)
      if (event === 'complete') {
        flushConsole()
        const status = String(cancelledStatus(record).status)
        // Servers before the queued fix report `complete` for a run that has not started: keep waiting for its outcome.
        if (['queued', 'running'].includes(status)) return false
        sawTerminal = true
        if (!['passed', 'completed'].includes(status)) {
          throw new CLIError(`Run ended with status: ${status}`, ExitCode.GeneralError)
        }
        if (!json) logger.success(`Run complete: ${status}`)
        return false
      }
    }, { idleTimeoutMs: parseIdleTimeout(options.idleTimeout), isTerminal: ({ event }) => event === 'complete' })
    } catch (error) {
      // A dropped, truncated or timed-out stream says nothing about the run; resume by polling. Run failures (exit 1),
      // Ctrl-C and HTTP errors (auth, not found) are not stream drops.
      const dropped = error instanceof CLIError && !(error instanceof ApiRequestError) && [ExitCode.ApiError, ExitCode.Timeout].includes(error.exitCode)
      if (!dropped) throw error
    } finally {
      flushConsole()
    }
    if (!sawTerminal) {
      const client = createAuthenticatedClient()
      // Polling rides out a server that goes away during the run; one that was never there is an error now.
      if (!answered) await client.get(`/api/runs/${encodeURIComponent(id)}`)
      const run = await waitForRun(client, id, 30 * 60 * 1000)
      if (!json) logger.success(`Run complete: ${String(run.status)}`)
    }
  })

runCommand
  .command('cancel <id>')
  .description('Cancel a running execution')
  .action(async (id: string) => {
    const client = createAuthenticatedClient()
    let data: Record<string, unknown>
    try {
      ;({ data } = await withSpinner(
        'Cancelling run',
        () => client.post<Record<string, unknown>>(`/api/runs/${encodeURIComponent(id)}/cancel`),
      ))
    } catch (error) {
      // A finished run gets 400 "Run cannot be cancelled..."; name that state. Any other 400 (proxy, bad id) passes through.
      const body = error instanceof ApiRequestError ? error.responseBody as { error?: unknown } | undefined : undefined
      if (error instanceof ApiRequestError && error.statusCode === 400
        && typeof body?.error === 'string' && /cannot be cancelled/i.test(body.error)) {
        const statusResult = await client
          .get<{ status?: string }>(`/api/runs/${encodeURIComponent(id)}/status`)
          .catch(() => ({ data: {} as { status?: string } }))
        const status = typeof statusResult.data.status === 'string' ? ` (status: ${statusResult.data.status})` : ''
        throw new CLIError(`Run ${id} already finished${status}; nothing to cancel.`, ExitCode.ApiError, {
          status: 400,
          ...(error.responseBody && typeof error.responseBody === 'object' ? error.responseBody : {}),
        })
      }
      throw error
    }
    outputDetail(data)
    // Marked, but the stop signal could not be sent (Redis down): a run already executing keeps going, so scripts must retry.
    if (data.signalSent === false)
      throw new CLIError(String(data.message ?? 'Cancellation not confirmed; retry'), ExitCode.ApiError)
  })

runCommand.command('wait <id>')
  .description('Wait for a run with a bounded deadline; does not trigger a new run')
  .option('--timeout <seconds>', 'Maximum wait time', '300')
  .action(async (id: string, options: { timeout: string }) => {
    const timeout = parseIntStrict(options.timeout, '--timeout', { min: 1 }) * 1000
    outputDetail(await waitForRun(createAuthenticatedClient(), id, timeout))
  })

runCommand
  .command('delete <id>')
  .description('Delete a run and its stored artifacts')
  .option('--force', 'Skip confirmation')
  .action(async (id: string, options: { force?: boolean }) => {
    if (!options.force) {
      const { confirmPrompt } = await import('../utils/prompt.js')
      await confirmPrompt(`Delete run ${id}?`, { default: false })
    }
    await withSpinner('Deleting run', () => createAuthenticatedClient().delete(`/api/runs/${encodeURIComponent(id)}`))
    logger.success(`Run ${id} deleted`)
    outputMutation({ id, deleted: true })
  })

export const dashboardCommand = new Command('dashboard')
  .description('Show project dashboard metrics (monitors, jobs, runs, queue)')
  .action(async () => {
    const { data } = await withSpinner('Fetching dashboard metrics', () => createAuthenticatedClient().get<Record<string, unknown>>('/api/dashboard'))
    outputDetail(data)
  })
