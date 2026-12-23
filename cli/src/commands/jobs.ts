import { canRevealSecrets, redactText } from "../utils/redact.js"
import { waitForRun } from '../utils/wait.js'
import { Command } from 'commander'
import { CronExpressionParser } from 'cron-parser'
import { isUuid } from '../utils/paths.js'
import { readFileSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { createAuthenticatedClient } from '../api/authenticated-client.js'
import { ApiClient } from '../api/client.js'
import { loadConfig } from '../config/loader.js'
import { discoverFiles } from '../utils/discovery.js'
import { logger } from '../utils/logger.js'
import { getOutputFormat, output, outputDetail, outputMutation, outputPagination } from '../output/formatter.js'
import { ApiRequestError, CLIError, ExitCode } from '../utils/errors.js'
import { parseIntStrict } from '../utils/number.js'
import type { PaginatedResponse } from '../api/client.js'
import { getStoredBaseUrl, requireTriggerKey } from '../auth/store.js'
import { withSpinner } from '../utils/spinner.js'
import { extractUuidFromFilename, remoteOnlyTestType } from '../utils/slug.js'
import { normalizeTestTypeForApi, validateScripts, validateScriptTypeMatch } from '../utils/validation.js'
import { decodeStoredTestScript, terminalText } from '../utils/script.js'
import { runCommand } from '../utils/exec.js'
import { createTempPlaywrightConfig } from '../utils/playwright.js'
import { ensureDependenciesForTestType, DependencyError } from '../utils/deps.js'
import { getResolvedConfigBaseUrl } from '../api/authenticated-client.js'

const VALID_JOB_TYPES = ['playwright', 'k6'] as const

function jobTestIds(values: string[]): string[] {
  const ids = values.flatMap((value) => value.split(',')).map((value) => value.trim()).filter(Boolean)
  if (ids.length === 0 || ids.some((id) => !isUuid(id.toLowerCase()))) {
    throw new CLIError('--tests requires valid test UUIDs.', ExitCode.ConfigError)
  }
  return ids
}

function validateSchedule(schedule: string): void {
  if (!schedule.trim()) return // An empty schedule disables scheduling on update.
  try { CronExpressionParser.parse(schedule) } catch {
    throw new CLIError('--schedule must be a valid cron expression.', ExitCode.ConfigError)
  }
}

export const jobCommand = new Command('job')
  .description('Manage jobs')

type LocalJobTest = {
  path: string
  type: 'playwright' | 'k6'
  name: string
  script: string
}

function inferLocalTestType(filePath: string): 'playwright' | 'k6' {
  return filePath.endsWith('.k6.ts') || filePath.endsWith('.k6.js') ? 'k6' : 'playwright'
}

function toDisplayName(cwd: string, filePath: string): string {
  const local = relative(cwd, filePath)
  const normalized = local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local) ? filePath : local
  return normalized.startsWith('_supercheck_/') ? normalized.replace(/^_supercheck_\//, '') : normalized
}

export function resolveJobLocalTests(
  cwd: string,
  tests: string[],
  patterns: { playwright?: string; k6?: string },
): LocalJobTest[] {
  const files = discoverFiles(cwd, patterns)
  const uuidMap = new Map<string, string>()
  for (const file of files) {
    const uuid = extractUuidFromFilename(file.absolutePath)
    if (uuid) uuidMap.set(uuid, file.absolutePath)
  }

  const resolvedTests = tests.flatMap((ref) => {
    let resolved: string | undefined

    if (ref.endsWith('.pw.ts') || ref.endsWith('.k6.ts') || ref.endsWith('.pw.js') || ref.endsWith('.k6.js')) {
      resolved = resolve(cwd, ref)
    } else if (ref.startsWith('_supercheck_/')) {
      resolved = resolve(cwd, ref)
    } else if (uuidMap.has(ref)) {
      resolved = uuidMap.get(ref)
    }

    if (!resolved) {
      throw new CLIError(`Cannot resolve local test for job entry: ${ref}`, ExitCode.ConfigError)
    }

    let script: string
    try { script = readFileSync(resolved, 'utf-8') } catch { throw new CLIError(`Cannot read local test: ${resolved}`, ExitCode.ConfigError) }
    const remoteOnly = remoteOnlyTestType(script)
    if (remoteOnly) {
      logger.warn(`skipped ${toDisplayName(cwd, resolved)}: ${remoteOnly} tests run remotely`)
      return []
    }
    const type = inferLocalTestType(resolved)
    return [{ path: resolved, type, name: toDisplayName(cwd, resolved), script }]
  })
  if (tests.length > 0 && resolvedTests.length === 0) {
    throw new CLIError('No job tests can run locally: api, database, custom and agent tests run remotely. Run the job without --local.', ExitCode.ConfigError)
  }
  return resolvedTests
}

async function validateJobTests(
  client: ReturnType<typeof createAuthenticatedClient> | null,
  tests: LocalJobTest[],
): Promise<void> {
  // Fast client-side script-type mismatch detection
  for (const test of tests) {
    const declaredType = normalizeTestTypeForApi(test.type)
    const mismatch = validateScriptTypeMatch(test.script, declaredType)
    if (mismatch) {
      throw new CLIError(`${test.name}: ${mismatch}`, ExitCode.ConfigError)
    }
  }

  if (!client) return
  const inputs = tests.map((test) => ({
    name: test.name,
    script: test.script,
    testType: normalizeTestTypeForApi(test.type),
  }))

  const results = await validateScripts(client, inputs)
  const failures = results.filter((r) => !r.valid)
  if (failures.length > 0) {
    const details = failures.map((f) => `  - ${f.name}: ${f.error ?? 'Validation failed'}`).join('\n')
    throw new CLIError(`Validation failed:\n${details}`, ExitCode.ConfigError)
  }
}

async function runLocalJobTests(
  tests: LocalJobTest[],
  cwd: string,
  browser?: string,
  configPath?: string,
): Promise<void> {
  const playwrightTests = tests.filter((t) => t.type === 'playwright').map((t) => t.path)
  const k6Tests = tests.filter((t) => t.type === 'k6').map((t) => t.path)

  // Pre-flight dependency checks
  try {
    if (playwrightTests.length > 0) {
      ensureDependenciesForTestType(cwd, 'playwright', configPath ? null : browser)
    }
    if (k6Tests.length > 0) {
      ensureDependenciesForTestType(cwd, 'k6')
    }
  } catch (err) {
    if (err instanceof DependencyError) {
      throw new CLIError(err.message, ExitCode.ConfigError)
    }
    throw err
  }

  if (playwrightTests.length > 0) {
    logger.header('Running Playwright tests')
    const tempConfig = createTempPlaywrightConfig(cwd, playwrightTests.map((path) => path.replace(/\\/g, '/')), browser, configPath)
    try {
      const code = await runCommand('npx', ['playwright', 'test', '--config', tempConfig.path, ...(getOutputFormat() === 'json' ? ['--reporter=json'] : []), ...playwrightTests], cwd)
      if (code !== 0) {
        throw new CLIError(`Playwright tests failed with exit code ${code}`, ExitCode.GeneralError)
      }
    } finally {
      tempConfig.cleanup()
    }
  }

  for (const path of k6Tests) {
    logger.header(`Running k6 test: ${toDisplayName(cwd, path)}`)
    const code = await runCommand('k6', ['run', path], cwd)
    if (code !== 0) {
      throw new CLIError(`k6 test failed with exit code ${code}`, ExitCode.GeneralError)
    }
  }
}

jobCommand
  .command('list')
  .description('List all jobs')
  .option('--page <page>', 'Page number', '1')
  .option('--limit <limit>', 'Items per page', '50')
  .action(async (options: { page: string; limit: string }) => {
    const client = createAuthenticatedClient()

    const { data } = await withSpinner(
      'Fetching jobs',
      () => client.get<PaginatedResponse<Record<string, unknown>>>(
        '/api/jobs',
        { page: options.page, limit: options.limit },
      ),
    )

    output(data.data, {
      columns: [
        { key: 'id', header: 'ID' },
        { key: 'name', header: 'Name' },
        { key: 'status', header: 'Status' },
        { key: 'cronSchedule', header: 'Schedule' },
        { key: 'createdAt', header: 'Created' },
      ],
    })

    outputPagination(data.pagination)
  })

const keysCommand = jobCommand
  .command('keys')
  .description('Manage job trigger keys')

keysCommand
  .argument('<jobId>', 'Job ID')
  .action(async (jobId: string) => {
    const client = createAuthenticatedClient()
    const { data } = await withSpinner(
      'Fetching trigger keys',
      () => client.get<{ success: boolean; apiKeys: Array<Record<string, unknown>> }>(
        `/api/jobs/${encodeURIComponent(jobId)}/api-keys`,
      ),
    )

    output(data.apiKeys ?? [], {
      columns: [
        { key: 'id', header: 'ID' },
        { key: 'name', header: 'Name' },
        { key: 'start', header: 'Prefix' },
        { key: 'enabled', header: 'Enabled' },
        { key: 'expiresAt', header: 'Expires' },
        { key: 'lastRequest', header: 'Last used' },
      ],
    })
  })

keysCommand
  .command('create')
  .description('Create a new trigger key for a job')
  .argument('<jobId>', 'Job ID')
  .requiredOption('--name <name>', 'Key name')
  .option('--expires-in <seconds>', 'Expiry in seconds (min 60)')
  .action(async (jobId: string, options: { name: string; expiresIn?: string }) => {
    if (!canRevealSecrets()) {
      throw new CLIError('Use --show-secrets when creating a trigger key so you can save its one-time value.', ExitCode.ConfigError)
    }
    const client = createAuthenticatedClient()

    const body: Record<string, unknown> = { name: options.name }
    if (options.expiresIn !== undefined) {
      body.expiresIn = parseIntStrict(options.expiresIn, '--expires-in', { min: 60 })
    }

    const { data } = await withSpinner(
      'Creating trigger key',
      () => client.post<{ success: boolean; apiKey: Record<string, unknown> }>(
        `/api/jobs/${encodeURIComponent(jobId)}/api-keys`,
        body,
      ),
    )

    logger.success('Trigger key created')
    logger.warn('Save the `key` value now. It will only be shown once.')
    outputDetail(data.apiKey)
  })

keysCommand
  .command('delete')
  .description('Revoke a trigger key')
  .argument('<jobId>', 'Job ID')
  .argument('<keyId>', 'Key ID')
  .option('--force', 'Skip confirmation')
  .action(async (jobId: string, keyId: string, options: { force?: boolean }) => {
    if (!options.force) {
      const { confirmPrompt } = await import('../utils/prompt.js')
      await confirmPrompt(`Revoke trigger key ${keyId}? Anything that triggers the job with it will stop working.`, { default: false })
    }
    const client = createAuthenticatedClient()
    await withSpinner(
      'Revoking trigger key',
      () => client.delete(`/api/jobs/${encodeURIComponent(jobId)}/api-keys/${encodeURIComponent(keyId)}`),
    )
    logger.success(`Trigger key ${keyId} revoked`)
  })

jobCommand
  .command('get <id>')
  .description('Get job details')
  .option('--include-script', "Include the script of each of the job's tests")
  .action(async (id: string, options: { includeScript?: boolean }) => {
    const client = createAuthenticatedClient()
    const { data } = await withSpinner(
      'Fetching job details',
      () => client.get<Record<string, unknown>>(`/api/jobs/${encodeURIComponent(id)}`),
    )
    // The API returns each script Base64-encoded, which redaction cannot read: leave it out, or decode it first.
    const tests = Array.isArray(data.tests) ? data.tests as Record<string, unknown>[] : []
    const scripts = options.includeScript ? tests.map((test) => (typeof test.script === 'string' ? decodeStoredTestScript(test.script) : undefined) ?? '') : []
    const json = getOutputFormat() === 'json'
    const withoutScripts = tests.map((test, index) => {
      const shown = { ...test }
      delete shown.script
      return json && options.includeScript ? { ...shown, script: redactText(scripts[index]) } : shown
    })
    outputDetail(data.tests === undefined ? data : { ...data, tests: withoutScripts })
    if (!options.includeScript || getOutputFormat() !== 'table') return
    const exact = canRevealSecrets()
    if (!exact && scripts.some((script) => redactText(script) !== script)) logger.warn('Script output is redacted. Use --show-secrets to print the exact scripts.')
    tests.forEach((test, index) => logger.output(terminalText(`// ${String(test.name ?? test.title ?? test.id)}\n${scripts[index]}`), { redact: !exact }))
  })

jobCommand
  .command('create')
  .description('Create a new job')
  .requiredOption('--name <name>', 'Job name')
  .requiredOption('--tests <tests...>', 'Test IDs (space or comma separated)')
  .option('--description <description>', 'Job description', '')
  .option('--type <type>', 'Job runner type (playwright, k6)')
  .option('--schedule <cron>', 'Cron schedule expression')
  .option('--dry-run', 'Show what would be sent without creating')
  .action(async (options: { name: string; tests: string[]; description: string; type?: string; schedule?: string; dryRun?: boolean }) => {
    const client = createAuthenticatedClient()

    const tests = jobTestIds(options.tests ?? [])

    if (tests.length === 0) {
      throw new CLIError('At least one test ID is required to create a job.', ExitCode.ConfigError)
    }

    const body: Record<string, unknown> = {
      name: options.name,
      description: options.description,
      tests: tests.map((id) => ({ id })),
    }
    if (options.type) {
      const type = options.type.trim().toLowerCase()
      if (!VALID_JOB_TYPES.includes(type as typeof VALID_JOB_TYPES[number])) {
        throw new CLIError(
          `Invalid value for --type: "${options.type}". Expected one of: ${VALID_JOB_TYPES.join(', ')}.`,
          ExitCode.ConfigError,
        )
      }
      body.jobType = type
    }
    if (options.schedule !== undefined) {
      validateSchedule(options.schedule)
      body.cronSchedule = options.schedule
    }

    if (options.dryRun) {
      logger.header('Dry run \u2014 job create payload:')
      outputDetail({ dryRun: true, payload: body })
      return
    }

    const { data } = await withSpinner(
      'Creating job',
      () => client.post<Record<string, unknown>>('/api/jobs', body),
    )
    const job = (data as Record<string, unknown> & { job?: Record<string, unknown> }).job ?? data
    const jobId = (job as Record<string, unknown>)?.id
    logger.success(`Job "${options.name}" created (${jobId ?? 'unknown'})`)
    outputDetail(job as Record<string, unknown>)
  })

jobCommand
  .command('update <id>')
  .description('Update job configuration')
  .option('--name <name>', 'Job name')
  .option('--tests <ids...>', 'Replace tests with these test IDs')
  .option('--description <description>', 'Job description')
  .option('--schedule <cron>', 'Cron schedule expression')
  .option('--status <status>', '[deprecated] Job status is runtime state and cannot be updated via the CLI')
  .option('--dry-run', 'Show what would be sent without updating')
  .action(async (id: string, options: { tests?: string[]; name?: string; description?: string; schedule?: string; status?: string; dryRun?: boolean }) => {
    const client = createAuthenticatedClient()

    const body: Record<string, unknown> = {}
    if (options.tests !== undefined) body.tests = jobTestIds(options.tests).map((id) => ({ id }))
    if (options.name !== undefined) body.name = options.name
    if (options.description !== undefined) body.description = options.description
    if (options.schedule !== undefined) {
      validateSchedule(options.schedule)
      body.cronSchedule = options.schedule
    }
    if (options.status !== undefined) {
      logger.warn('Ignoring --status: job status is runtime state and is not editable via the current API.')
    }

    if (Object.keys(body).length === 0) {
      throw new CLIError('No fields to update. Use --name, --description, --schedule, or --tests.', ExitCode.ConfigError)
    }

    if (options.dryRun) {
      logger.header('Dry run \u2014 job update payload:')
      outputDetail({ dryRun: true, payload: body })
      return
    }

    const { data } = await withSpinner(
      'Updating job',
      () => client.patch<Record<string, unknown>>(`/api/jobs/${encodeURIComponent(id)}`, body),
    )
    logger.success(`Job ${id} updated`)
    outputDetail(data)
  })

jobCommand
  .command('delete <id>')
  .description('Delete a job')
  .option('--force', 'Skip confirmation')
  .action(async (id: string, options: { force?: boolean }) => {
    if (!options.force) {
      const { confirmPrompt } = await import('../utils/prompt.js')
      await confirmPrompt(`Delete job ${id}?`, { default: false })
    }

    const client = createAuthenticatedClient()
    await withSpinner(
      'Deleting job',
      () => client.delete(`/api/jobs/${encodeURIComponent(id)}`),
    )
    logger.success(`Job ${id} deleted`)
    outputMutation({ id, deleted: true })
  })

jobCommand
  .command('run')
  .description('Run a job immediately')
  .requiredOption('--id <id>', 'Job ID to run')
  .option('--offline', 'Run locally without credentials or server validation (requires --local)')
  .option('--playwright-config <path>', 'Use an existing Playwright config')
  .option('--local', 'Run locally')
  .option('--cloud', 'Run on cloud')
  .option('--wait', 'Wait for the cloud run to finish (exit 1 if it fails, 5 on timeout)')
  .option('--timeout <seconds>', 'Maximum wait time in seconds (with --wait)', '300')
  .action(async (options: { id: string; local?: boolean; cloud?: boolean; offline?: boolean; playwrightConfig?: string; wait?: boolean; timeout: string }) => {
    if (!options.id.trim()) throw new CLIError('Job ID must not be empty.', ExitCode.ConfigError)
    if (options.local && options.cloud) {
      throw new CLIError('--local and --cloud are mutually exclusive.', ExitCode.ConfigError)
    }
    if (options.wait && options.local) throw new CLIError('--wait applies to cloud runs only; a local run already waits.', ExitCode.ConfigError)
    const timeoutMs = options.wait ? parseIntStrict(options.timeout, '--timeout', { min: 1 }) * 1000 : 0

    if (options.offline && !options.local) throw new CLIError('--offline requires --local.', ExitCode.ConfigError)
    const useLocal = options.local === true
    if (!useLocal && !isUuid(options.id.toLowerCase())) {
      throw new CLIError('--id must be a valid job UUID for cloud execution.', ExitCode.ConfigError)
    }

    if (useLocal) {
      const cwd = process.cwd()
      const { config } = await loadConfig({ cwd, offline: options.offline })
      const job = config.jobs?.find((j) => j.id === options.id || j.name === options.id)

      if (!job) {
        throw new CLIError(`Job ${options.id} not found in local config.`, ExitCode.ConfigError)
      }

      const tests = Array.isArray(job.tests) ? job.tests : []
      if (tests.length === 0) {
        throw new CLIError(`Job ${options.id} has no tests.`, ExitCode.GeneralError)
      }

      const patterns = {
        playwright: config.tests?.playwright?.testMatch,
        k6: config.tests?.k6?.testMatch,
      }

      const localTests = resolveJobLocalTests(cwd, tests, patterns)

      const client = options.offline ? null : createAuthenticatedClient()
      await withSpinner('Validating test scripts...', async () => {
        await validateJobTests(client, localTests)
      }, { successText: 'Test scripts validated' })

      await runLocalJobTests(localTests, cwd, config.tests?.playwright?.browser, options.playwrightConfig)
      return
    }

    const client = createAuthenticatedClient()

    const { data: jobData } = await withSpinner(
      'Fetching job details',
      () => client.get<{ tests?: Array<{ id: string; name?: string; title?: string }> }>(
        `/api/jobs/${encodeURIComponent(options.id)}`,
      ),
    )

    const tests = Array.isArray(jobData.tests) ? jobData.tests : []
    if (tests.length === 0) {
      throw new CLIError(
        `Job ${options.id} has no tests. Add tests to the job before running it.`,
        ExitCode.GeneralError,
      )
    }

    const payloadTests = tests.map((test) => ({
      id: test.id,
      name: test.name ?? test.title ?? '',
    }))

    const { data } = await withSpinner(
      'Running job',
      () => client.post<{ runId: string; message: string }>(
        '/api/jobs/run',
        { jobId: options.id, tests: payloadTests, trigger: 'remote' },
      ),
    )

    logger.success(`Job started. Run ID: ${data.runId}`)
    if (!options.wait) {
      outputDetail(data as Record<string, unknown>)
      return
    }
    try { outputDetail({ runId: data.runId, ...await waitForRun(client, data.runId, timeoutMs) }) }
    catch (error) {
      // waitForRun's own errors already carry { runId, status }; keep them for the JSON output.
      if (error instanceof CLIError && (error.details as { runId?: unknown } | undefined)?.runId) throw error
      throw new CLIError(error instanceof Error ? error.message : 'Waiting failed', error instanceof CLIError ? error.exitCode : ExitCode.ApiError, { runId: data.runId })
    }
  })

jobCommand
  .command('trigger <id>')
  .description('Trigger a job run')
  .option('--wait', 'Wait for the run to complete')
  .option('--timeout <seconds>', 'Maximum wait time in seconds', '300')
  .action(async (id: string, options: { wait?: boolean; timeout: string }) => {
    const timeoutMs = parseIntStrict(options.timeout, '--timeout', { min: 1 }) * 1000
    const statusClient = options.wait ? createAuthenticatedClient() : null
    if (statusClient) await statusClient.get(`/api/jobs/${encodeURIComponent(id)}`)
    const triggerClient = new ApiClient({
      token: requireTriggerKey(),
      baseUrl: getStoredBaseUrl() ?? getResolvedConfigBaseUrl() ?? undefined,
    })

    const { data } = await withSpinner(
      'Triggering job',
      () => triggerClient.post<{ runId: string; message: string }>(
        `/api/jobs/${encodeURIComponent(id)}/trigger`,
      ),
    ).catch((error: unknown) => {
      if (error instanceof ApiRequestError) error.triggerKey = true
      throw error
    })

    const runId = (data as { runId?: string; data?: { runId?: string } }).runId
      ?? (data as { data?: { runId?: string } }).data?.runId
    if (!runId) {
      throw new CLIError('Job trigger response did not include a run ID.', ExitCode.ApiError)
    }

    logger.success(`Job triggered. Run ID: ${runId}`)

    if (statusClient) {
      try { outputDetail(await waitForRun(statusClient, runId, timeoutMs)) }
      catch (error) { throw new CLIError(error instanceof Error ? error.message : 'Waiting failed', error instanceof CLIError ? error.exitCode : ExitCode.ApiError, { runId }) }
    } else outputDetail({ runId, status: 'accepted' })
  })
