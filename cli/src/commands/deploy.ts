import { managedState, verifyContext, describeTarget, deploymentLock, rejectAmbiguousCreates } from '../utils/managed.js'
import { getOutputFormat } from '../output/formatter.js'
import { Command } from 'commander'
import { createAuthenticatedClient } from '../api/authenticated-client.js'
import { loadConfig } from '../config/loader.js'
import { logger } from '../utils/logger.js'
import { PING_URL_HIDDEN } from '../utils/redact.js'
import {
  reconcile,
  changeSummary,
  formatChangePlan, formatKeptRemote,
  keepsStoredSecret, reportSecretsNotCompared,
  type RemoteResource,
  type ResourceChange,
} from '../utils/reconcile.js'
import { changeProblems, failOnProblems, linksOf, missingValue, selectedLocations, type RefType } from '../utils/definition-problems.js'
import { fetchLocationCodes } from '../utils/locations.js'
import { ApiRequestError, CLIError, ExitCode } from '../utils/errors.js'
import { resolveTagIds, setAssignedTags } from '../utils/tag-assignment.js'
import { withStepTargets } from '../utils/escalation-steps.js'
import { compactLocationConfig } from '../utils/location-config.js'
import { buildLocalResources, fetchRemoteResources, getApiEndpoint } from '../utils/resources.js'
import { managedKinds, testPatterns, type SupercheckConfig } from '../config/schema.js'
import { testFilesById } from '../utils/discovery.js'
import { confirmPrompt } from '../utils/prompt.js'
import { finishWrite } from '../utils/interrupt.js'
import { withSpinner } from '../utils/spinner.js'
import { normalizeTestTypeForApi, rejectGlobTestRefs, validateScripts, validateScriptTypeMatch } from '../utils/validation.js'
import { encodeStoredTestScript } from '../utils/script.js'
import { normalizeTestRef } from '../utils/slug.js'
import pc from '../utils/colors.js'
import { waitForRun } from '../utils/wait.js'
import { parseIntStrict } from '../utils/number.js'
import { applyStatusPage, assertComponentsClear, OLD_SERVER_STATUS_PAGE_MESSAGE, validateStatusPageDefinition } from '../utils/status-pages.js'
import { findTag } from '../utils/tag-assignment.js'
import { monitorAlertDefaults, warningDefault } from '../utils/alert-config.js'
import { PAGERDUTY_URL, pagerDutyBodyTemplate, routingKeyFromEnv } from '../utils/pagerduty.js'

/**
 * Prepare the body for API request by transforming local config shape
 * back to the raw API shape (reversing pull/normalization logic).
 */
export function prepareBodyForApi(type: string, body: Record<string, unknown>, action?: string): Record<string, unknown> {
  const payload = { ...body }

  if (type === 'test') {
    // Map local testType to API "type"
    // Unspecified type: browser on create, omitted on update so the stored type is kept.
    const normalizedType = normalizeTestTypeForApi(payload.testType) ?? (action === 'create' ? 'browser' : undefined)
    if (normalizedType) payload.type = normalizedType
    delete payload.testType
    if (typeof payload.script === 'string') {
      payload.script = encodeStoredTestScript(payload.script)
    }
  }

  if (type === 'job') {
    delete payload.status

    // Resolve test paths back to UUIDs and wrap in {id} objects
    // API expects tests: Array<{ id: string }>, not string[]
    if (Array.isArray(payload.tests)) {
      payload.tests = (payload.tests as string[]).map((t) => {
        // Extract UUID from path: _supercheck_/homepage.019a1234-....pw.ts
        const match = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(t)
        const id = match ? match[1] : t
        return { id }
      })
    }
  }

  if (type === 'requirement') {
    // `tests` holds resolved test ids; the API calls them `testIds`.
    if (Array.isArray(payload.tests)) payload.testIds = payload.tests
    delete payload.tests
    // The API takes null, not "", to clear a priority.
    if (payload.priority === '') payload.priority = null
  }

  if (type === 'notificationProvider') {
    const config =
      payload.config && typeof payload.config === 'object'
        ? { ...(payload.config as Record<string, unknown>) }
        : {}

    if (typeof payload.name === 'string') {
      config.name = payload.name
    }

    // A PagerDuty channel pulled from the app has no bodyTemplate (it holds the key), and the server rejects the preset
    // stand-in on create. Only a create takes PAGERDUTY_ROUTING_KEY: on an update the server keeps the saved template, and
    // one variable must not overwrite the keys of several PagerDuty services. To change a key, use notification update.
    if (action === 'create' && config.preset === 'pagerduty' && !config.bodyTemplate) {
      const routingKey = routingKeyFromEnv()
      if (!routingKey) throw new CLIError(`PagerDuty provider "${String(payload.name)}" needs its routing key to be created: set PAGERDUTY_ROUTING_KEY for this deploy, or create it with notification create --type pagerduty.`, ExitCode.ConfigError)
      config.bodyTemplate = pagerDutyBodyTemplate(routingKey)
      // pull drops the URL too (webhook URLs are masked fields); the Events API v2 endpoint is fixed.
      if (!config.url) config.url = PAGERDUTY_URL
    }

    payload.config = config
  }

  return payload
}

/**
 * Check every reference a create/update will resolve before the first write, so a typo cannot leave a half-applied
 * deploy. A reference may point at a resource that this same deploy creates (it is recorded when created).
 */
export function assertReferencesResolvable(
  actionable: ResourceChange[],
  state: Pick<ReturnType<typeof managedState>, 'resolve'>,
  remoteIds?: Partial<Record<RefType, Set<string>>>,
): void {
  const creates = (type: string) => actionable.filter((c) => c.type === type && c.action === 'create')
  const created = (type: string) => new Set(creates(type).map((c) => (type === 'test' ? normalizeTestRef(c.name) : c.name)))
  const pendingNames = { test: created('test'), monitor: created('monitor'), notificationProvider: created('notificationProvider'), onCallSchedule: created('onCallSchedule') }
  const createdIds = new Set(actionable.filter((c) => c.action === 'create' && c.id).map((c) => `${c.type}:${c.id}`))
  // deploy --delete runs deletes last; a link to a resource it deletes would vanish with it.
  const deletingIds = new Set(actionable.filter((c) => c.action === 'delete' && c.id).map((c) => `${c.type}:${c.id}`))
  const check = (owner: string, type: RefType, ref: string, stored?: Set<string>) => {
    const pending = () => pendingNames[type].has(type === 'test' ? normalizeTestRef(ref) : ref)
    let id: string
    try { id = state.resolve(type, ref) } catch (error) {
      if (pending()) return
      throw error instanceof CLIError ? new CLIError(`${owner}: ${error.message}`, error.exitCode) : error
    }
    // A well-formed id can still be a typo or a deleted resource; the server would reject it after earlier writes.
    // The server keeps a link that the stored resource already has.
    if (remoteIds?.[type] && !remoteIds[type].has(id) && !stored?.has(id) && !createdIds.has(`${type}:${id}`) && !pending()) {
      throw new CLIError(`${owner}: ${type} "${ref}" does not exist in this project.`, ExitCode.ConfigError)
    }
    if (deletingIds.has(`${type}:${id}`)) {
      throw new CLIError(`${owner}: ${type} "${ref}" is not in the config, so deploy --delete would delete it. Add it to the config or remove the reference.`, ExitCode.ConfigError)
    }
  }
  for (const change of actionable) {
    if (change.action === 'delete' || !change.local) continue
    const definition = change.local.definition
    if ((change.type === 'requirement' || change.type === 'job') && Array.isArray(definition.tests)) {
      for (const ref of definition.tests) check(`${change.type}/${change.name}`, 'test', String(ref))
    }
    const stored = new Set(linksOf(change.type, change.remote?.raw).map(([, id]) => id))
    for (const [type, ref] of linksOf(change.type, definition)) check(`${change.type}/${change.name}`, type, ref, stored)
    if (change.type === 'statusPage') {
      validateStatusPageDefinition(definition, change.name, change.remote?.raw ?? null)
      const current = change.remote?.raw.components
      // An unchanged page writes nothing, and after a deploy made a component again its old ID is normal.
      if (change.action !== 'no-change' && Array.isArray(definition.components) && Array.isArray(current)) assertComponentsClear(definition.components, current, change.name)
      if (Array.isArray(definition.components)) {
        for (const component of definition.components as Array<{ monitors?: unknown[] }>) {
          for (const ref of component.monitors ?? []) check(`statusPage/${change.name}`, 'monitor', String(ref))
        }
      }
    }
  }
}

const UPGRADE_REQUIREMENTS = 'This Supercheck server does not support managing requirements through the API; upgrade the server or remove `requirements` from the config.'
const UPGRADE_ON_CALL = 'This Supercheck server does not support on-call. Upgrade the server or remove `onCallSchedules` and `escalationPolicies` from the config.'
const MAX_TAGS_PER_RESOURCE = 10 // server limit for tests (api/tests/[id]/tags) and monitors (api/monitors/[id]/tags)
const STATUS_PAGE_PROBE_ID = '00000000-0000-4000-8000-000000000000'
const UPGRADE_MONITOR_TAGS = 'This Supercheck server does not support monitor tag assignment. Upgrade the server or remove `tags` from the monitors.'

/**
 * Resolve every test/monitor tag reference (against the project's tags plus tags this deploy creates) and check
 * the server supports the endpoints this deploy needs, all before the first write. Requirement tags are not
 * checked: the server creates those.
 */
export async function preflightDeploy(
  client: import('../api/client.js').ApiClient,
  actionable: ResourceChange[],
  remoteMonitorIds: string[],
  { dryRun = false }: { dryRun?: boolean } = {},
): Promise<void> {
  const writes = actionable.filter((c) => (c.action === 'create' || c.action === 'update') && c.local)
  const tagged = writes.filter((c) => (c.type === 'test' || c.type === 'monitor') && Array.isArray(c.local!.definition.tags) && (c.local!.definition.tags as unknown[]).length > 0)
  for (const change of tagged) {
    const distinct = new Set((change.local!.definition.tags as unknown[]).map((t) => String(t).trim().toLowerCase()))
    if (distinct.size > MAX_TAGS_PER_RESOURCE) {
      throw new CLIError(`${change.type}/${change.name}: at most ${MAX_TAGS_PER_RESOURCE} tags are allowed (got ${distinct.size}).`, ExitCode.ConfigError)
    }
  }
  if (tagged.length > 0) {
    const declared = actionable.filter((c) => c.type === 'tag' && c.action === 'create').map((c) => c.name.toLowerCase())
    const { data } = await client.get<Array<{ id: string; name: string }>>('/api/tags')
    const existing = Array.isArray(data) ? data : []
    for (const change of tagged) {
      for (const ref of change.local!.definition.tags as unknown[]) {
        const text = String(ref)
        if (!findTag(existing, text) && !declared.includes(text.trim().toLowerCase())) {
          throw new CLIError(`${change.type}/${change.name}: tag "${text}" does not exist in this project. Create it with \`supercheck tag create\` or declare it under \`tags\` in the config.`, ExitCode.ConfigError)
        }
      }
    }
  }

  const probe = async (path: string, message: string) => {
    try {
      await client.get(path)
    } catch (error) {
      if (error instanceof ApiRequestError && (error.statusCode === 404 || error.statusCode === 405)) throw new CLIError(message, ExitCode.ApiError)
      throw error
    }
  }
  // A dry run writes nothing, so it skips the probes that send writes (requirement POST, status page PUT).
  if (!dryRun && writes.some((c) => c.type === 'requirement')) {
    // GET /api/requirements exists on older servers too, so probe the create route: a current one rejects `{}` (400) before writing; older ones have no POST (405).
    try {
      await client.post('/api/requirements', {})
    } catch (error) {
      if (error instanceof ApiRequestError && (error.statusCode === 404 || error.statusCode === 405)) throw new CLIError(UPGRADE_REQUIREMENTS, ExitCode.ApiError)
      if (!(error instanceof ApiRequestError && error.statusCode === 400)) throw error
    }
  }
  if (!dryRun && writes.some((c) => c.type === 'statusPage')) {
    // Older servers have no PUT on this route (405). A current one rejects an empty body (400) before touching any row.
    try {
      await client.put(`/api/status-pages/${encodeURIComponent(STATUS_PAGE_PROBE_ID)}`, {})
    } catch (error) {
      // A 404 with a JSON error body is the route's own "not found" (the route exists); Next's missing-route 404 has no JSON body.
      const routeMissing = error instanceof ApiRequestError && (error.statusCode === 405 || (error.statusCode === 404 && !(error.responseBody as { error?: unknown } | undefined)?.error))
      if (routeMissing) throw new CLIError(OLD_SERVER_STATUS_PAGE_MESSAGE, ExitCode.ApiError)
      // A 400 or the route's own JSON 404 proves support; a denied, failed or rate-limited probe would fail the write too, so stop now.
      if (!(error instanceof ApiRequestError && (error.statusCode === 400 || error.statusCode === 404))) throw error
    }
  }
  if (writes.some((c) => c.type === 'onCallSchedule' || c.type === 'escalationPolicy')) await probe('/api/on-call/schedules', UPGRADE_ON_CALL)
  // Needs an existing monitor to probe; without one, the monitor tag step maps the same error right after the create.
  if (tagged.some((c) => c.type === 'monitor') && remoteMonitorIds[0]) await probe(`/api/monitors/${encodeURIComponent(remoteMonitorIds[0])}/tags`, UPGRADE_MONITOR_TAGS)
}

/** Why tests must not be deleted: a test is deleted only when its file is gone, and a file that was not used is not gone. */
function keptTestProblems(changes: ResourceChange[], state: Pick<ReturnType<typeof managedState>, 'resolve' | 'testFile'>, config: SupercheckConfig, cwd: string): string[] {
  const deleted = changes.filter((change) => change.action === 'delete' && change.type === 'test')
  if (deleted.length === 0) return []
  const { files, unreadable } = testFilesById(cwd, testPatterns(config))
  // A file can still have the ID of a test that a deploy created again.
  const fileOf = new Map([...files].map(([id, file]) => [state.resolve('test', id).toLowerCase(), file]))
  const problems = deleted.flatMap(({ id, name }) => {
    const file = fileOf.get(id!.toLowerCase()) ?? state.testFile(id!, cwd)
    return file ? [`test/${name}: would be deleted, but its file ${file} is still there. The file is empty, unreadable, in a folder that is not searched (such as build or vendor), or not matched by tests.*.testMatch. Fix that to keep the test, or delete the file to delete the test.`] : []
  })
  if (problems.length < deleted.length) problems.push(...unreadable.map((folder) => `${deleted.length - problems.length} test(s) would be deleted, but the folder ${folder} cannot be read, so their files may still be there. Fix its permissions and try again.`))
  return problems
}

/**
 * Everything about a deploy that can be checked before its first write, so a mistake in the config never leaves it half
 * applied. `diff` and `deploy --dry-run` (`preview`) run it too; only a real deploy needs every secret value to be set.
 */
export async function checkPlan(
  client: import('../api/client.js').ApiClient,
  changes: ResourceChange[],
  remote: RemoteResource[],
  state: Pick<ReturnType<typeof managedState>, 'resolve' | 'testFile'>,
  { preview, config, cwd }: { preview: boolean; config: SupercheckConfig; cwd: string },
): Promise<void> {
  const actionable = changes.filter((change) => change.action !== 'no-change')
  if (actionable.length === 0) return
  const picksLocations = actionable.some((change) => change.type === 'monitor' && change.local && selectedLocations(change.local.definition))
  const problems = changeProblems(changes, remote, picksLocations ? await fetchLocationCodes(client, '/api/locations/available') : undefined)
  problems.push(...keptTestProblems(actionable, state, config, cwd))
  for (const change of actionable) {
    const missing = change.action !== 'delete' && change.local ? missingValue(change.local, change.action === 'update') : null
    if (missing && preview) change.notes = [...(change.notes ?? []), missing]
    else if (missing) problems.push(`${change.type}/${change.name}: ${missing}`)
  }
  failOnProblems(problems)
  const idsOf = (type: string) => new Set(remote.filter((item) => item.type === type).map((item) => item.id))
  // Unchanged definitions are checked too: their links can point at a resource this deploy deletes.
  // Schedules are read only when the config manages them; without any, the server checks a policy's schedule.
  const schedules = idsOf('onCallSchedule')
  assertReferencesResolvable(changes, state, { test: idsOf('test'), monitor: idsOf('monitor'), notificationProvider: idsOf('notificationProvider'), ...(schedules.size > 0 ? { onCallSchedule: schedules } : {}) })
  await preflightDeploy(client, actionable, [...idsOf('monitor')], { dryRun: preview })
}

async function applyTags(client: import('../api/client.js').ApiClient, resourcePath: string, refs: string[], id: string): Promise<void> {
  try {
    await setAssignedTags(client, resourcePath, await resolveTagIds(client, refs))
  } catch (err) {
    if (err instanceof ApiRequestError && (err.statusCode === 404 || err.statusCode === 405) && resourcePath.startsWith('/api/monitors/')) {
      throw new CLIError('This Supercheck server does not support monitor tag assignment. Upgrade the server or remove `tags` from the monitor.', ExitCode.ApiError, { id })
    }
    if (err instanceof CLIError && !(err instanceof ApiRequestError)) throw new CLIError(err.message, err.exitCode, { id })
    throw new CLIError(`Saved, but tags were not applied: ${err instanceof Error ? err.message : String(err)}`, ExitCode.ApiError, { id })
  }
}

/**
 * Apply a single resource change via the API.
 */
const MAX_DETAIL = 500
/** Terminal-safe single line: control characters and runs of whitespace collapse to one space. */
const oneLine = (text: string): string => text.replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim()
const text = (value: unknown): string | undefined => (typeof value === 'string' || typeof value === 'number' ? oneLine(String(value)) || undefined : undefined)

/** Flattens structured details (zod `flatten()` output, arrays, objects) into readable `field: message` items. */
function detailItems(details: unknown): string[] {
  const direct = text(details)
  if (direct) return [direct]
  if (Array.isArray(details)) return details.flatMap(detailItems)
  if (!details || typeof details !== 'object') return []
  const record = details as Record<string, unknown>
  const items: string[] = []
  for (const [key, value] of Object.entries(record)) {
    // zod flatten(): { formErrors: string[], fieldErrors: { field: string[] } }
    if (key === 'formErrors') items.push(...detailItems(value))
    else if (key === 'fieldErrors' && value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [field, messages] of Object.entries(value)) {
        const list = detailItems(messages)
        if (list.length > 0) items.push(`${field}: ${list.join(', ')}`)
      }
    } else {
      const inner = detailItems(value)
      if (inner.length > 0) items.push(`${key}: ${inner.join(', ')}`)
    }
  }
  return items
}

/** An API rejection with the server's message appended (`error` and `details`, or a JSON string body), so a 400 says what to fix. */
export function deployErrorMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  const body = err instanceof ApiRequestError ? err.responseBody : undefined
  let items: string[]
  let lead: string | undefined
  if (typeof body === 'string') {
    // The client keeps only JSON bodies, so this is a JSON string literal; capped before any processing.
    const plain = oneLine(body.slice(0, 2000))
    items = plain ? [plain] : []
  } else if (body && typeof body === 'object') {
    const { error, details } = body as { error?: unknown; details?: unknown }
    lead = detailItems(error).join('; ') || undefined
    items = detailItems(details)
  } else items = []
  // Cut at item boundaries so a field is never shown half.
  let shown = lead && lead.length > MAX_DETAIL ? `${lead.slice(0, MAX_DETAIL - 1)}…` : (lead ?? '')
  let used = 0
  for (const item of items) {
    const next = shown ? `${shown}${used === 0 && lead ? ': ' : '; '}${item}` : item
    if (next.length > MAX_DETAIL && shown) break
    shown = next.length > MAX_DETAIL ? `${next.slice(0, MAX_DETAIL - 1)}…` : next
    used++
  }
  const more = items.length - used
  const detail = shown ? `${shown}${more > 0 ? ` (+${more} more)` : ''}` : ''
  return detail ? `${err.message}: ${detail}` : err.message
}

async function applyChange(
  client: import('../api/client.js').ApiClient,
  change: ResourceChange,
  opts: {
    state: ReturnType<typeof managedState>
    deleteMissing?: boolean
  },
): Promise<{ success: boolean; id?: string; error?: string; pingUrl?: string; schedulePermissionDenied?: boolean }> {
  try {
    const endpoint = getApiEndpoint(change.type)

    if (change.type === 'statusPage' && (change.action === 'create' || change.action === 'update')) {
      const { id } = await applyStatusPage(client, {
        action: change.action,
        id: change.action === 'update' ? change.id ?? change.remote!.id : undefined,
        name: change.name,
        definition: change.local!.definition,
        remote: change.remote?.raw,
        deleteMissing: opts.deleteMissing === true,
        resolveMonitor: (ref) => opts.state.resolve('monitor', ref),
        onCreated: (createdId) => {
          try { opts.state.record(change.type, change.name, createdId, change.id ?? change.local?.id) } catch {
            throw new CLIError('Remote create succeeded but identity could not be saved. Inspect the returned ID and state file before retrying.', ExitCode.ConfigError, { id: createdId })
          }
        },
      })
      if (change.action === 'update') opts.state.record(change.type, change.name, id)
      return { success: true, id }
    }

    let body: Record<string, unknown> = {}
    // Tag assignments go through the entity's tags endpoint after the write, not in the create/update body.
    let tagRefs: string[] | undefined
    if (change.action === 'create' || change.action === 'update') {
      const rawBody = { ...change.local!.definition }
      delete rawBody.id
      if ((change.type === 'test' || change.type === 'monitor') && Array.isArray(rawBody.tags)) {
        tagRefs = rawBody.tags.map(String)
        delete rawBody.tags
      }
      if (rawBody.alertConfig && typeof rawBody.alertConfig === 'object' && 'notificationProviders' in rawBody.alertConfig && Array.isArray(rawBody.alertConfig.notificationProviders)) {
        rawBody.alertConfig = { ...rawBody.alertConfig, notificationProviders: rawBody.alertConfig.notificationProviders.map((ref) => opts.state.resolve('notificationProvider', String(ref))) }
      }
      if ((change.type === 'job' || change.type === 'requirement') && Array.isArray(rawBody.tests)) {
        rawBody.tests = rawBody.tests.map((ref) => opts.state.resolve('test', String(ref)))
      }
      // The file holds the title on one line. Sending it unchanged would remove the line breaks of a title saved through the API.
      if (change.type === 'test' && change.action === 'update' && rawBody.title === change.remote?.raw.title) delete rawBody.title
      if (change.type === 'escalationPolicy') rawBody.steps = withStepTargets(rawBody, (type, ref) => opts.state.resolve(type, ref))
      if (change.type === 'monitor' && rawBody.type === 'synthetic_test' && rawBody.config && typeof rawBody.config === 'object') {
        const config = { ...rawBody.config as Record<string, unknown> }
        if (typeof config.testId === 'string') config.testId = opts.state.resolve('test', config.testId)
        rawBody.config = config
      }
      // A config file may list locations without `enabled` (pull leaves it out), but the server reads a missing one as off.
      if (change.type === 'monitor' && rawBody.config && typeof rawBody.config === 'object') {
        const { locationConfig } = rawBody.config as Record<string, unknown>
        if (locationConfig && typeof locationConfig === 'object' && compactLocationConfig(locationConfig as Record<string, unknown>)) {
          rawBody.config = { ...rawBody.config, locationConfig: { strategy: 'majority', ...locationConfig, enabled: true } }
        }
      }
      // Diff treats an omitted alert field as its default, but the server keeps a stored value it is not sent; send the default.
      if (change.type === 'monitor' && change.action === 'update' && rawBody.alertConfig && typeof rawBody.alertConfig === 'object') {
        // An undefined field counts as omitted (it is dropped when sent), so it gets the default too.
        const set = Object.entries(rawBody.alertConfig as Record<string, unknown>).filter(([, value]) => value !== undefined)
        rawBody.alertConfig = { ...monitorAlertDefaults(rawBody.type ?? change.remote?.raw.type), ...Object.fromEntries(set) }
      }
      // Diff treats an omitted warning as its default, but the server keeps a stored toggle it is not sent; send the default for each one.
      const remoteWarnings = (change.remote?.raw.alertConfig as Record<string, unknown> | undefined)?.warnings
      if (change.type === 'monitor' && change.action === 'update' && rawBody.alertConfig && typeof rawBody.alertConfig === 'object' && remoteWarnings && typeof remoteWarnings === 'object') {
        const alertConfig = rawBody.alertConfig as Record<string, unknown>
        const local = (alertConfig.warnings ?? {}) as Record<string, unknown>
        const reset = Object.keys(remoteWarnings).filter((kind) => {
          const stored = (remoteWarnings as Record<string, unknown>)[kind]
          return typeof stored === 'boolean' && stored !== warningDefault(kind) && !(kind in local)
        })
        if (reset.length > 0) rawBody.alertConfig = { ...alertConfig, warnings: { ...local, ...Object.fromEntries(reset.map((kind) => [kind, warningDefault(kind)])) } }
      }
      // pull leaves out alertOnFailure when it is on, the default, but the server has no default for a new job.
      if (change.type === 'job' && change.action === 'create' && rawBody.alertConfig && typeof rawBody.alertConfig === 'object') {
        rawBody.alertConfig = { ...rawBody.alertConfig, alertOnFailure: (rawBody.alertConfig as Record<string, unknown>).alertOnFailure ?? true }
      }
      // Never overwrite a stored secret: the config's value may be older. An unset environment variable evaluates to ''
      // in a pulled config; without a value a plain variable that becomes a secret keeps its own.
      if (change.type === 'variable' && (keepsStoredSecret(change) || (rawBody.isSecret === true && !String(rawBody.value ?? '').trim()))) {
        if (change.action === 'create') throw new CLIError(`Secret variable "${change.name}" has no value. Set its environment variable before deploying.`, ExitCode.ConfigError)
        delete rawBody.value
      }
      body = prepareBodyForApi(change.type, rawBody, change.action)
    }
    switch (change.action) {
      case 'create': {
        let response
        try { response = await client.post(endpoint, body) } catch (error) {
          if (change.type === 'requirement' && error instanceof ApiRequestError && (error.statusCode === 404 || error.statusCode === 405)) throw new CLIError(UPGRADE_REQUIREMENTS, ExitCode.ApiError)
          throw error
        }

        const data = response.data as Record<string, unknown>
        const entity = (data[change.type] ?? data.provider ?? data.variable ?? data.job ?? data.test ?? data.schedule ?? data.policy ?? data) as Record<string, unknown>
        const id = entity.id
        if (typeof id !== 'string') throw new CLIError('Create succeeded but returned no ID. Inspect remote state before retrying.', ExitCode.ApiError)
        try { opts.state.record(change.type, change.name, id, change.id ?? change.local?.id) } catch {
        throw new CLIError('Remote create succeeded but identity could not be saved. Inspect the returned ID and state file before retrying.', ExitCode.ConfigError, { id })
        }
        if (tagRefs) await applyTags(client, `${endpoint}/${encodeURIComponent(id)}`, tagRefs, id)
        // A new heartbeat monitor's ping URL is returned once, on create; deploy shows it once and never stores it.
        const pingUrl = (entity.heartbeat as Record<string, unknown> | undefined)?.pingUrl
        return { success: true, id, ...(typeof pingUrl === 'string' ? { pingUrl } : {}) }
      }
      case 'update': {
        const id = change.id ?? change.remote!.id
        // Skip the PUT only when the definition carries nothing but tags.
        if (endpoint.startsWith('/api/on-call/')) await client.patch(`${endpoint}/${encodeURIComponent(id)}`, body)
        else if (Object.keys(body).length > 0 || !tagRefs) await client.put(`${endpoint}/${encodeURIComponent(id)}`, body)
        opts.state.record(change.type, change.name, id)
        if (tagRefs) await applyTags(client, `${endpoint}/${encodeURIComponent(id)}`, tagRefs, id)
        return { success: true }
      }
      case 'delete': {
        const id = change.id ?? change.remote!.id
        await client.delete(`${endpoint}/${encodeURIComponent(id)}`)
        return { success: true }
      }
      default:
        return { success: true }
    }
  } catch (err) {
    if (change.type === 'onCallSchedule' && err instanceof ApiRequestError && err.statusCode === 403) {
      const action = change.action === 'create' ? 'create' : 'update'
      return { success: false, schedulePermissionDenied: true, error: `An organization owner or admin must ${action} schedule "${change.name}".` }
    }
    const message = deployErrorMessage(err)
    const id = err instanceof CLIError && err.details && typeof err.details === 'object' && 'id' in err.details ? String(err.details.id) : undefined
    return { success: false, id, error: message }
  }
}

const VERIFY_LIMIT = 5
/** Skipped tests (k6, over the cap) were deliberately not run, so they never fail a deploy; errors and failed runs do. */
export function failedVerifications(verification: Record<string, unknown>[] | undefined): Record<string, unknown>[] {
  return (verification ?? []).filter((v) => v.status !== 'passed' && v.status !== 'skipped')
}
export function verificationFailureMessage(unverified: Record<string, unknown>[]): string {
  const runs = unverified.map((v) => `${String(v.name ?? v.id)} (${v.runId ? String(v.runId) : 'no run'})`).join(', ')
  return `Deploy succeeded but ${unverified.length} cloud verification run(s) did not pass: ${runs}. Inspect these runs; do not re-trigger blindly.`
}

/** One human-readable line per verification result (table mode; JSON carries the raw results). */
export function verificationLine(v: Record<string, unknown>): string {
  const name = String(v.name ?? v.id)
  const run = v.runId ? ` (run ${String(v.runId)})` : ''
  const reason = typeof v.reason === 'string' ? `: ${v.reason}` : ''
  if (v.status === 'passed') return `  ✓ verified ${name}${run}`
  if (v.status === 'skipped') return `  – ${name} skipped${reason}`
  return `  ✗ ${name} ${v.status === 'error' ? 'could not be verified' : 'failed'}${run}${reason}`
}

export async function verifyDeployedTests(
  client: ReturnType<typeof createAuthenticatedClient>,
  changes: { action: string; type: string; name: string; id?: string; local?: { definition: Record<string, unknown> }; remote?: { raw?: Record<string, unknown> } }[],
  results: Record<string, unknown>[],
  timeoutMs: number,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = []
  const targets = changes.flatMap((change, index) => {
    if (change.type !== 'test' || !['create', 'update'].includes(change.action)) return []
    const id = typeof results[index]?.id === 'string' ? String(results[index].id) : change.id
    return id ? [{ id, name: change.name, testType: normalizeTestTypeForApi(change.local?.definition?.testType ?? change.remote?.raw?.testType ?? (change.action === 'create' ? 'browser' : undefined)) }] : []
  })
  for (const target of targets) {
    // Only a positively identified browser test is ever run. Performance (any spelling) and unknown types are skipped.
    if (target.testType !== 'browser') { out.push({ id: target.id, name: target.name, status: 'skipped', reason: target.testType === 'performance' ? 'Performance tests are not run implicitly; use `supercheck test execute` with explicit authorization.' : target.testType ? `Only browser tests are verified automatically; ${target.testType} tests are not run implicitly.` : 'Test type could not be determined; not run implicitly.' }); continue }
    if (out.filter((o) => o.status !== 'skipped').length >= VERIFY_LIMIT) { out.push({ id: target.id, name: target.name, status: 'skipped', reason: `Verification is limited to ${VERIFY_LIMIT} tests per deploy.` }); continue }
    let runId: string | undefined
    try {
      const { data } = await client.post<Record<string, unknown>>(`/api/tests/${encodeURIComponent(target.id)}/execute`, {}, { retries: 0 })
      runId = typeof data.runId === 'string' ? data.runId : undefined
      if (!runId) { out.push({ id: target.id, name: target.name, status: 'error', reason: 'Execution returned no run ID.' }); continue }
      const run = await waitForRun(client, runId, timeoutMs)
      out.push({ id: target.id, name: target.name, runId, status: String((run as Record<string, unknown>).derivedStatus ?? (run as Record<string, unknown>).status ?? 'unknown') })
    } catch (error) {
      // Keep the accepted run ID so the caller can resume observation instead of triggering again.
      out.push({ id: target.id, name: target.name, ...(runId ? { runId } : {}), status: 'error', reason: error instanceof Error ? error.message : 'Verification failed' })
    }
  }
  return out
}

export const deployCommand = new Command('deploy')
  .description('Push local config resources to the Supercheck project')
  .option('--config <path>', 'Path to config file')
  .option('--delete', 'Prune remote resources absent from config, including ones created elsewhere. Keeps organization schedules and unsupported resources.', false)
  .option('--dry-run', 'Show what would change without applying')
  .option('--force', 'Skip confirmation prompt')
  .option('--no-delete', 'Do not delete remote resources missing from config')
  .option('--verify', 'After a successful deploy, execute the created or updated browser tests once in the cloud and wait for the result')
  .option('--verify-timeout <seconds>', 'With --verify: maximum wait per test', '300')
  .action(async (options: { config?: string; dryRun?: boolean; force?: boolean; delete?: boolean; verify?: boolean; verifyTimeout?: string }) => {
    // Validate before any write so a typo cannot leave a half-reported deploy.
    const verifyTimeoutMs = options.verify ? parseIntStrict(options.verifyTimeout ?? '300', '--verify-timeout', { min: 1 }) * 1000 : 0
    const cwd = process.cwd()
    const { config, configPath, declaredBaseUrl } = await loadConfig({ cwd, configPath: options.config })
    const client = createAuthenticatedClient(config.api?.baseUrl)
    const context = await verifyContext(client, config, false, declaredBaseUrl)
    logger.info(`Target: ${describeTarget(context)}`)
    const release = options.dryRun ? () => undefined : deploymentLock(configPath)
    try {
      const state = managedState(client, context, configPath)
      const emit = (data: Record<string, unknown>) => { if (getOutputFormat() === 'json') logger.output(JSON.stringify({ context, ...data })) }

      logger.newline()
      logger.header('Deploying from config...')
      logger.newline()

      const { localResources, remoteResources } = await withSpinner(
        'Comparing local and remote resources...',
        async () => {
          const built = buildLocalResources(config, cwd)
          // Before resolveTests: it would pull the UUID out of a glob and bind it to one test.
          rejectGlobTestRefs(built)
          const remote = await fetchRemoteResources(client, managedKinds(config))
          const local = state.resolveTests(state.apply(built, remote, cwd))
          return { localResources: local, remoteResources: remote }
        },
        { successText: 'Resources compared' },
      )

      rejectAmbiguousCreates(localResources, remoteResources)
      let changes = reconcile(localResources, remoteResources, { deleteMissing: options.delete === true })

      // Filter out deletes if --no-delete
      const keptRemote = options.delete === true ? [] : changes.filter((c) => c.action === 'delete')
      if (options.delete !== true) {
        changes = changes.filter((c) => c.action !== 'delete')
      }

      const actionable = changes.filter((c) => c.action !== 'no-change')

      if (actionable.length === 0) {
        if (getOutputFormat() !== 'json') formatKeptRemote(keptRemote)
        if (!options.dryRun) for (const change of changes) if (change.id) state.record(change.type, change.name, change.id)
        emit({ status: 'no_change', changes: [], ...reportSecretsNotCompared(changes) })
        logger.success('No config changes to deploy. Remote resources absent from config are preserved.')
        return
      }

      await checkPlan(client, changes, remoteResources, state, { preview: options.dryRun === true, config, cwd })
      if (getOutputFormat() !== 'json') formatChangePlan(changes, keptRemote)
      const secrets = reportSecretsNotCompared(changes)
      const deletions = actionable.filter((change) => change.action === 'delete')
      if (deletions.length > 0) logger.warn(`${deletions.length} remote resource(s) will be deleted, including any created outside this config.`)

      if (options.dryRun) {
        emit({ status: 'preview', changes: changes.map(changeSummary), ...secrets })
        logger.info(pc.yellow('Dry run — no changes applied.'))
        return
      }

      // Validate test scripts before applying changes
      const testsToValidate = actionable.filter((c) => c.type === 'test' && (c.action === 'create' || c.action === 'update'))
      if (testsToValidate.length > 0) {
        await withSpinner('Validating test scripts...', async () => {
          // Fast client-side script-type mismatch detection
          for (const change of testsToValidate) {
            const script = String(change.local?.definition?.script ?? '')
            const declaredType = normalizeTestTypeForApi(change.local?.definition?.testType) ?? (change.action === 'create' ? 'browser' : undefined)
            const mismatch = validateScriptTypeMatch(script, declaredType)
            if (mismatch) {
              throw new CLIError(`${change.name}: ${mismatch}`, ExitCode.ConfigError)
            }
          }

          const inputs = testsToValidate.map((change) => ({
            name: change.name,
            script: String(change.local?.definition?.script ?? ''),
            testType: normalizeTestTypeForApi(change.local?.definition?.testType) ?? (change.action === 'create' ? 'browser' : undefined),
          }))

          const results = await validateScripts(client, inputs)
          const failures = results.filter((r) => !r.valid)
          if (failures.length > 0) {
            const details = failures.map((f) => `  - ${f.name}: ${f.error ?? 'Validation failed'}`).join('\n')
            throw new CLIError(`Validation failed:\n${details}`, ExitCode.ConfigError)
          }

          const warnings = results.filter((r) => r.warnings && r.warnings.length > 0)
          for (const warn of warnings) {
            logger.warn(`Validation warnings for ${warn.name}: ${(warn.warnings ?? []).join(', ')}`)
          }
        }, { successText: 'Test scripts validated' })
      }

      if (!options.force) {
        await confirmPrompt('Apply these changes?', { default: false, context, changes: actionable.map(changeSummary) })
      }

      // Apply changes
      for (const change of changes) if (change.action === 'no-change' && change.id) state.record(change.type, change.name, change.id)
      logger.info('Applying changes...')
      logger.newline()

      let succeeded = 0
      let failed = 0

      // Apply creates first, then updates, then deletes
      const ordered = [
        ...actionable.filter((c) => c.action === 'create'),
        ...actionable.filter((c) => c.action === 'update'),
        ...actionable.filter((c) => c.action === 'delete'),
      ]

      const rank = ['notificationProvider', 'tag', 'variable', 'test', 'monitor', 'job', 'requirement', 'statusPage', 'onCallSchedule', 'escalationPolicy']
      ordered.sort((a, b) => {
        if (a.action === 'delete' || b.action === 'delete') {
          return a.action === b.action ? rank.indexOf(b.type) - rank.indexOf(a.type) : a.action === 'delete' ? 1 : -1
        }
        return rank.indexOf(a.type) - rank.indexOf(b.type)
      })
      const firstDelete = ordered.find((change) => change.action === 'delete')
      const results: Record<string, unknown>[] = []
      const deniedSchedules = new Map<unknown, string>()
      for (const change of ordered) {
        const actionLabel = change.action === 'create' ? '+' : change.action === 'update' ? '~' : '-'
        const color = change.action === 'create' ? pc.green : change.action === 'update' ? pc.yellow : pc.red

        // Up to its result line: a stopped deploy that lost an ID or a one-time ping URL could not be repeated.
        const stop = await finishWrite(async () => {
          // Checked again before anything is deleted, and before each test: files can come back while the prompt waits or the other changes are applied.
          const kept = change === firstDelete ? keptTestProblems(ordered, state, config, cwd) : keptTestProblems([change], state, config, cwd)
          // Saved anyway, the policy would page the people that the config has just replaced.
          const pagesDenied = change.type === 'escalationPolicy' && change.action !== 'delete' && (change.local!.definition.steps as { targetId?: unknown }[]).map((step) => deniedSchedules.get(step.targetId)).find(Boolean)
          const { schedulePermissionDenied, ...result }: Awaited<ReturnType<typeof applyChange>> = kept.length > 0
            ? { success: false, error: `${change === firstDelete ? 'Nothing was deleted. ' : ''}${kept.join(' ')}` }
            : pagesDenied
              ? { success: false, error: `Not changed: it pages schedule "${pagesDenied}", which could not be updated.` }
              : await applyChange(client, change, { state, deleteMissing: options.delete === true })
          if (schedulePermissionDenied && change.action === 'update') deniedSchedules.set(change.id ?? change.remote!.id, change.name)
          // The one-time ping URL never goes into machine output (CI logs); table mode prints it once below.
          const recorded: Record<string, unknown> = { action: change.action, type: change.type, name: change.name, id: result.id ?? change.id, ...result }
          delete recorded.pingUrl
          if (result.pingUrl) recorded.pingUrlHidden = true
          results.push(recorded)

          if (result.success) {
            logger.info(color(`  ${actionLabel} ${change.type}/${change.name} ✓`))
            if (result.pingUrl && getOutputFormat() === 'table') logger.output(`    Ping URL (shown only now): ${result.pingUrl}`, { redact: false })
            else if (result.pingUrl) process.stderr.write(`${change.type}/${change.name}: ${PING_URL_HIDDEN(String(result.id))}\n`)
            succeeded++
          } else {
            logger.error(`  ${actionLabel} ${change.type}/${change.name} ✗ ${result.error}`)
            failed++
          }
          return !result.success && !schedulePermissionDenied
        })
        if (stop) break
      }

      logger.newline()

      // Optional cloud proof: run each created/updated browser or API test once. Performance (k6) tests are never
      // run implicitly because they consume load budget and need explicit authorization of target, load and spend.
      let verification: Record<string, unknown>[] | undefined
      if (options.verify && !options.dryRun && failed === 0) {
        verification = await verifyDeployedTests(client, ordered, results, verifyTimeoutMs)
        for (const v of verification) logger.info(verificationLine(v))
      }
      emit({ status: failed ? 'partial' : 'success', results, succeeded, failed, skipped: ordered.length - results.length, statePath: state.path, ...secrets, ...(verification ? { verification } : {}) })
      const unverified = failedVerifications(verification)
      if (unverified.length > 0 && failed === 0) {
        throw new CLIError(verificationFailureMessage(unverified), ExitCode.GeneralError, { verification })
      }
      if (failed > 0) {
        throw new CLIError(
          `Deploy completed with errors: ${succeeded} succeeded, ${failed} failed`,
          ExitCode.GeneralError,
        )
      } else {
        logger.success(`Deploy complete: ${succeeded} change(s) applied successfully`)
      }
    } finally { release() }
  })
