import { getApiClient } from '../api/client.js'
import { discoverFiles, hasUnsupportedGlob, readFileContent } from './discovery.js'
import { logger } from './logger.js'
import { ApiRequestError, CLIError, ExitCode } from './errors.js'
import { extractUuidFromFilename, headerKind, readScriptMetadata, singleLine, stripTitleMetadata } from './slug.js'
import { decodeStoredTestScript, sanitizeTestScript } from './script.js'
import type { LocalResource, RemoteResource } from './reconcile.js'
import { testPatterns, type SupercheckConfig } from '../config/schema.js'
import type { PaginatedResponse } from '../api/client.js'
import { compactLocationConfig } from './location-config.js'
import { normalizeLocalStatusPage, statusPageToDefinition } from './status-pages.js'
import { normalizeTestTypeForApi } from './validation.js'
import { PRIORITIES } from './priority.js'
import { MONITOR_CONFIG_KEYS, UNEVALUATED_MONITOR_CONFIG_KEYS } from './monitor-config-keys.js'
import { normalizeAlertConfig } from './alert-config.js'

/** Trim, drop empties and de-duplicate case-insensitively (first spelling wins), keeping the user's spelling. */
export function dedupeTagNames(names: unknown[]): string[] {
  const seen = new Map<string, string>()
  for (const raw of names) {
    const name = String(raw).trim()
    if (name && !seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name)
  }
  return [...seen.values()].sort()
}

/** Tag assignments compare by name, order-insensitively. */
export function normalizeTagNames(names: unknown[]): string[] {
  return [...new Set(names.map((name) => String(name).trim()).filter(Boolean))].sort()
}

/**
 * Build local resource list from the loaded config + discovered files.
 */
export function buildLocalResources(config: SupercheckConfig, cwd: string): LocalResource[] {
  const resources: LocalResource[] = []

  if (config.jobs) {
    for (const job of config.jobs) {
      resources.push({
        id: job.id,
        type: 'job',
        name: job.name,
        definition: {
          ...job,
          tests: normalizeJobTestsToIds(job.tests),
        },
      })
    }
  }

  if (config.requirements) {
    for (const requirement of config.requirements) {
      const { tests, tags, ...rest } = requirement
      resources.push({
        id: requirement.id,
        type: 'requirement',
        name: requirement.title,
        definition: {
          ...rest,
          ...(tags ? { tags: dedupeTagNames(tags) } : {}),
          ...(tests ? { tests: [...new Set(normalizeJobTestsToIds(tests)!)].sort() } : {}),
        },
      })
    }
  }

  if (config.variables) {
    for (const v of config.variables) {
      resources.push({
        id: v.id,
        type: 'variable',
        name: v.key,
        definition: { key: v.key, value: v.value, isSecret: v.isSecret, description: v.description },
      })
    }
  }

  if (config.tags) {
    for (const t of config.tags) {
      resources.push({
        id: t.id,
        type: 'tag',
        name: t.name,
        definition: { name: t.name, color: t.color },
      })
    }
  }

  if (config.notificationProviders) {
    for (const provider of config.notificationProviders) {
      resources.push({
        id: provider.id,
        type: 'notificationProvider',
        name: provider.name,
        definition: {
          id: provider.id,
          name: provider.name,
          type: provider.type,
          config: { ...provider.config, name: provider.name },
        },
      })
    }
  }

  if (Array.isArray(config.monitors)) {
    for (const m of config.monitors) {
      if ((m.target && /\/\/REDACTED@|[?&][^=&]*=REDACTED(?:&|#|$)/i.test(m.target)) || JSON.stringify(m.config ?? {}).includes('"[REDACTED]"')) {
        throw new CLIError(`Monitor "${m.name}" has redacted credentials. Restore its target and request configuration securely before deploying.`, ExitCode.ConfigError)
      }
      resources.push({
        id: m.id,
        type: 'monitor',
        name: m.name,
        definition: { ...m, ...(m.tags ? { tags: normalizeTagNames(m.tags) } : {}) },
      })
    }
  }

  if (Array.isArray(config.statusPages)) {
    for (const sp of config.statusPages) {
      resources.push({
        id: sp.id,
        type: 'statusPage',
        name: sp.name,
        definition: normalizeLocalStatusPage({ ...sp }),
      })
    }
  }

  for (const schedule of config.onCallSchedules ?? []) {
    resources.push({ id: schedule.id, type: 'onCallSchedule', name: schedule.name, definition: { ...schedule } })
  }

  for (const policy of config.escalationPolicies ?? []) {
    resources.push({
      id: policy.id,
      type: 'escalationPolicy',
      name: policy.name,
      definition: { ...policy, ...(policy.serviceIds ? { serviceIds: [...policy.serviceIds].sort() } : {}) },
    })
  }

  const patterns = testPatterns(config)
  const files = discoverFiles(cwd, patterns)
  for (const [type, pattern] of Object.entries(patterns)) {
    if (hasUnsupportedGlob(pattern) && !files.some((file) => file.type === type)) {
      logger.warn(`tests.${type}.testMatch "${pattern}" matches no files. It must be a path relative to the project, and only *, **, ? and {a,b} are special.`)
    }
  }
  for (const file of files) {
    const script = readFileContent(file.absolutePath)
    if (script === '') logger.warn(`Skipped empty test file: ${file.relativePath}`)
    if (script) {
      // Parse UUID from filename — supports both formats:
      //   slug.uuid.pw.ts (new)  and  uuid.pw.ts (legacy)
      const testId = extractUuidFromFilename(file.filename)

      if (!testId) {
        logger.debug(`Test file "${file.filename}" does not have a UUID-based filename — will be treated as a new resource`)
      }

      // Parse metadata from script content (e.g. // @title My Test Title or * @title My Test Title)
      // An empty title in the header counts as no title, so the search ends there.
      const titleAnnotation = readScriptMetadata(script, 'title') ?? script.match(/@title[ \t]+(\S.*)$/m)?.[1].trim()
      const stem = file.filename.replace(/\.(pw|k6)\.ts$/, '')
      const title = titleAnnotation || (testId ? stem.replace(new RegExp(`(?:^|\\.)${testId}$`, 'i'), '') || 'Test' : stem)

      // Strip @title metadata from script for comparison/deploy.
      // The @title annotation is local-only developer convenience;
      // the `title` field is the canonical source for the test name.
      const cleanScript = sanitizeTestScript(stripTitleMetadata(script))

      const displayName = file.relativePath.replace(/^_supercheck_\//, '')

      // Optional @priority / @tags annotations: absent means "leave the remote value alone".
      const priorityAnnotation = readScriptMetadata(script, 'priority')
      const priority = priorityAnnotation === undefined ? undefined : PRIORITIES.find((p) => p === priorityAnnotation.toLowerCase())
      if (priorityAnnotation !== undefined && priority === undefined) {
        throw new CLIError(`${displayName}: @priority must be low, medium or high (got "${priorityAnnotation}").`, ExitCode.ConfigError)
      }
      const tagsAnnotation = readScriptMetadata(script, 'tags')
      const tags = tagsAnnotation === undefined ? undefined : normalizeTagNames(tagsAnnotation.split(','))

      // Optional @type annotation: pull writes it for agent, api, database and custom tests (browser has none).
      const typeAnnotation = readScriptMetadata(script, 'type')
      const parsedType = typeAnnotation === undefined ? undefined : normalizeTestTypeForApi(typeAnnotation)
      const annotatedType = parsedType === 'performance' ? undefined : parsedType
      // Only a `// @type` line is ours to reject; an unknown word in a JSDoc block is someone else's tag.
      const badType = typeAnnotation !== undefined && annotatedType === undefined
      if (badType && headerKind(script) === 'line') {
        throw new CLIError(`${displayName}: @type must be browser, api, database, custom or agent (got "${typeAnnotation}").`, ExitCode.ConfigError)
      }

      resources.push({
        id: testId,
        type: 'test',
        name: displayName,
        definition: {
          id: testId,
          title,
          // An unannotated .pw.ts leaves the type unspecified (older pulls wrote no @type), so it never diffs or overwrites a remote api/database/custom/agent type.
          ...(file.type !== 'playwright' ? { testType: 'k6' } : annotatedType ? { testType: annotatedType === 'browser' ? 'playwright' : annotatedType } : {}),
          script: cleanScript,
          ...(priority !== undefined ? { priority } : {}),
          ...(tags !== undefined ? { tags } : {}),
        },
      })
    }
  }

  return resources
}

/** Maximum items per page when fetching paginated resources. */
const PAGE_LIMIT = 200

/**
 * Fetch all pages of a paginated API endpoint.
 *
 * Iterates through every page so that reconciliation and destroy commands
 * see the complete set of remote resources, regardless of how many exist.
 */
export async function fetchAllPages<T = Record<string, unknown>>(
  client: ReturnType<typeof getApiClient>,
  endpoint: string,
  label: string,
): Promise<T[]> {
  const items: T[] = []
  let page = 1
  let totalPages = 1

  do {
    const { data } = await client.get<PaginatedResponse<T>>(endpoint, {
      limit: String(PAGE_LIMIT),
      page: String(page),
    })

    const pageData = data as unknown
    let pageItems: T[] = []
    if (Array.isArray(pageData)) {
      pageItems = pageData as T[]
    } else if (pageData && typeof pageData === 'object' && Array.isArray((pageData as Record<string, unknown>).data)) {
      pageItems = (pageData as Record<string, unknown>).data as T[]
    }

    items.push(...pageItems)

    if (pageData && typeof pageData === 'object' && (pageData as Record<string, unknown>).pagination) {
      const pagination = (pageData as Record<string, unknown>).pagination as { totalPages?: number }
      if (typeof pagination.totalPages === 'number') {
        totalPages = pagination.totalPages
      }
    }

    page++
  } while (page <= totalPages)

  if (totalPages > 1) {
    logger.debug(`Fetched ${totalPages} pages of ${label} (${items.length} total)`)
  }

  return items
}

/**
 * Safely extract a string `id` from a raw resource record.
 * Returns `undefined` if the value is missing or not a usable identifier.
 */
function safeId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  const str = String(value)
  if (str === 'undefined' || str === 'null' || str === '') return undefined
  return str
}

/**
 * Normalize monitor config by removing runtime-only and default fields.
 * Mirrors pull.ts buildMonitorDefinitions stripping logic.
 */
function normalizeMonitorConfig(config: Record<string, unknown>): Record<string, unknown> | undefined {
  const normalized = { ...config }

  // Remove runtime-only fields
  delete normalized.sslLastCheckedAt
  delete normalized.sslCertificate
  delete normalized.sslProbeFailure
  delete normalized.sslAlertState
  delete normalized.aggregatedAlertState
  delete normalized.aiEndpointState
  delete normalized.mcpState
  delete normalized.staleLocations
  for (const key of UNEVALUATED_MONITOR_CONFIG_KEYS) delete normalized[key]
  // Same as pull: unknown keys never reach a local config, so they must not show up as a diff either.
  for (const key of Object.keys(normalized)) if (!MONITOR_CONFIG_KEYS.has(key)) delete normalized[key]

  // Clean up default playwrightOptions
  if (normalized.playwrightOptions && typeof normalized.playwrightOptions === 'object') {
    const opts = { ...(normalized.playwrightOptions as Record<string, unknown>) }
    if (opts.retries === 0) delete opts.retries
    if (opts.timeout === 300000) delete opts.timeout
    if (opts.headless === true) delete opts.headless
    normalized.playwrightOptions = Object.keys(opts).length > 0 ? opts : undefined
    if (!normalized.playwrightOptions) delete normalized.playwrightOptions
  }

  // The server treats a missing `enabled` as off, unlike a config file (see compactLocationConfig).
  if (normalized.locationConfig && typeof normalized.locationConfig === 'object') {
    const loc = normalized.locationConfig as Record<string, unknown>
    const compact = loc.enabled ? compactLocationConfig(loc) : undefined
    if (compact) normalized.locationConfig = compact
    else delete normalized.locationConfig
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined
}

/**
 * Normalize remote resource raw data to match the shape that pull generates in config.
 * This ensures round-trip fidelity: pull → diff produces no phantom changes.
 */
function normalizeRemoteRaw(type: string, raw: Record<string, unknown>): Record<string, unknown> {
  const normalized = { ...raw }

  // Remove metadata fields that are never written to config
  delete normalized.createdAt
  delete normalized.updatedAt
  delete normalized.projectId
  delete normalized.organizationId
  delete normalized.createdByUserId
  delete normalized.createdByName
  delete normalized.createdByImage

  if ((type === 'test' || type === 'monitor') && Array.isArray(normalized.tags)) {
    normalized.tags = normalizeTagNames((normalized.tags as unknown[]).map((tag) => tag && typeof tag === 'object' ? (tag as { name?: unknown }).name : tag))
  }

  if (type === 'monitor') {
    // Heartbeat runtime summary (state, last ping): never part of config.
    delete normalized.heartbeat
    if (normalized.config && typeof normalized.config === 'object') {
      normalized.config = normalizeMonitorConfig(normalized.config as Record<string, unknown>)
      if (!normalized.config) delete normalized.config
    }
    if (normalized.alertConfig && typeof normalized.alertConfig === 'object') {
      normalized.alertConfig = normalizeAlertConfig(normalized.alertConfig as Record<string, unknown>, normalized.type)
      if (!normalized.alertConfig) delete normalized.alertConfig
    }
  }

  if (type === 'test') {
    // Map API 'type' to 'testType' matching local resource structure
    // k6/performance tests map to 'k6'; agent, api, database and custom keep their type (matching the `// @type` line);
    // browser maps to 'playwright'
    if (normalized.type === 'performance') normalized.testType = 'k6'
    else if (normalized.type === 'agent' || normalized.type === 'api' || normalized.type === 'database' || normalized.type === 'custom') normalized.testType = normalized.type
    else normalized.testType = 'playwright'

    // A title saved through the API can have line breaks, which the `@title` line cannot hold.
    if (typeof normalized.title === 'string') normalized.title = singleLine(normalized.title)

    // Remove original 'type' field to avoid field mismatch in diff
    delete normalized.type

    // Strip @title metadata from script for clean comparison.
    // The @title is a local-only annotation injected during pull;
    // title is already tracked as a separate field.
    if (typeof normalized.script === 'string') {
      normalized.script = stripTitleMetadata(
        decodeStoredTestScript(normalized.script) ?? normalized.script,
      )
    }
  }

  if (type === 'job') {
    // Normalize tests array to UUIDs for stable diff/deploy comparisons
    if (Array.isArray(normalized.tests)) {
      normalized.tests = (normalized.tests as Array<Record<string, unknown> | string>).map((t) => {
        if (typeof t === 'string') return extractUuidFromFilename(t) ?? t
        if (t && typeof t === 'object' && t.id) {
          return String(t.id)
        }
        return t
      })
    }

    if (normalized.alertConfig && typeof normalized.alertConfig === 'object') {
      normalized.alertConfig = normalizeAlertConfig(normalized.alertConfig as Record<string, unknown>)
      if (!normalized.alertConfig) delete normalized.alertConfig
    }

    // Remove runtime state
    delete normalized.status
  }

  if (type === 'variable') {
    // Normalize: pull writes value as empty string for secrets, normalise undefined → ''
    if (normalized.value === undefined || normalized.value === null) {
      normalized.value = ''
    }
  }

  if (type === 'statusPage') {
    // Same code path as `pull`, so pull -> diff is stable.
    return statusPageToDefinition(normalized, Array.isArray(normalized.components) ? normalized.components as Record<string, unknown>[] : undefined)
  }

  if (type === 'requirement') return normalizeRemoteRequirement(normalized)

  if (type === 'notificationProvider') {
    const maskedFields = Array.isArray(normalized.maskedFields)
      ? (normalized.maskedFields as unknown[]).filter((field): field is string => typeof field === 'string')
      : []
    if (maskedFields.length > 0) {
      normalized.__maskedFields = maskedFields
    }
    delete normalized.maskedFields
    delete normalized.lastUsed
    delete normalized.isEnabled

    // Normalize config.name to the top-level name so pull -> diff is stable
    // even when the stored config omits the redundant inner name.
    if (normalized.config && typeof normalized.config === 'object') {
      const config = normalized.config as Record<string, unknown>
      config.name = normalized.name ?? config.name
    }
  }

  return normalized
}

/**
 * Normalize job test references to UUIDs.
 * Accepts IDs, filenames, or paths and returns UUIDs when possible.
 */
function normalizeJobTestsToIds(tests: string[] | undefined): string[] | undefined {
  if (!tests) return tests

  return tests.map((t) => {
    // Keep a glob as written so validate/diff/deploy reject it instead of binding it to one UUID.
    if (t.includes('*')) return t
    const id = extractUuidFromFilename(t)
    return id ?? t
  })
}

type Named = { id: string; name: string }
/** The parts of the on-call API answers that a config holds. */
export interface RemoteOnCallSchedule extends Named { timezone: string; rotation: string; handoffTime: string; handoffWeekday: number | null; members: Named[] }
export interface RemoteEscalationPolicy extends Named { steps: Array<{ targetType: string; targetId: string; waitMinutes: number; next?: true }>; repeatCount: number; /** Missing from a server that cannot ask yet. */ askAgainMinutes?: number | null; /** Missing from a server without phone calls. */ callUnanswered?: boolean; wholeProject: boolean; services: Named[] }

/** Also what `pull` writes, so pull -> diff is stable. */
export const onCallScheduleToDefinition = ({ id, name, timezone, rotation, handoffTime, handoffWeekday, members }: RemoteOnCallSchedule): Record<string, unknown> => ({
  id, name, timezone, rotation, handoffTime,
  ...(rotation === 'weekly' && handoffWeekday !== null ? { handoffWeekday } : {}),
  memberIds: members.map((member) => member.id),
})
export const escalationPolicyToDefinition = ({ id, name, steps, repeatCount, askAgainMinutes, callUnanswered, wholeProject, services }: RemoteEscalationPolicy): Record<string, unknown> => ({
  id, name,
  steps: steps.map(({ targetType, targetId, waitMinutes, next }) => ({ targetType, targetId, waitMinutes, ...(next ? { next } : {}) })),
  repeatCount,
  ...(askAgainMinutes !== undefined ? { askAgainMinutes } : {}),
  ...(callUnanswered !== undefined ? { callUnanswered } : {}),
  wholeProject,
  serviceIds: services.map((service) => service.id).sort(),
})
export const fetchOnCallSchedules = async (client: ReturnType<typeof getApiClient>) => (await client.get<{ schedules: RemoteOnCallSchedule[] }>('/api/on-call/schedules')).data.schedules ?? []
export const fetchEscalationPolicies = async (client: ReturnType<typeof getApiClient>) => (await client.get<{ policies: RemoteEscalationPolicy[] }>('/api/on-call/policies')).data.policies ?? []

/** Requirement as the single-item API returns it (tags are names, `testIds` is the linked set). */
export interface RemoteRequirement {
  id: string
  title: string
  description?: string | null
  priority?: string | null
  tags?: Array<string | { name?: string }>
  externalId?: string | null
  externalUrl?: string | null
  testIds?: string[]
  coverage?: { status?: string; linkedTestCount?: number; passedTestCount?: number; failedTestCount?: number; lastEvaluatedAt?: string | null } | null
  [key: string]: unknown
}

/** Requirement in the shape of the CLI config (`tests` = linked test ids), empty values omitted. */
function normalizeRemoteRequirement(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { id: raw.id, title: raw.title }
  if (typeof raw.description === 'string' && raw.description !== '') out.description = raw.description
  if (typeof raw.priority === 'string' && raw.priority !== '') out.priority = raw.priority
  if (typeof raw.externalId === 'string' && raw.externalId !== '') out.externalId = raw.externalId
  if (typeof raw.externalUrl === 'string' && raw.externalUrl !== '') out.externalUrl = raw.externalUrl
  const tagNames = Array.isArray(raw.tags)
    ? dedupeTagNames((raw.tags as unknown[]).map((tag) => (tag && typeof tag === 'object' ? (tag as { name?: unknown }).name : tag)))
    : []
  out.tags = tagNames
  out.tests = Array.isArray(raw.testIds) ? [...new Set((raw.testIds as unknown[]).map(String))].sort() : []
  return out
}

const REQUIREMENT_PAGE_SIZE = 200
const REQUIREMENT_DETAIL_CONCURRENCY = 8

/**
 * Fetch every requirement with its tags and linked tests. The list endpoint pages with `page`/`pageSize` and
 * does not return linked test ids, so each requirement is read once more (bounded concurrency).
 */
export async function fetchRequirementListItems(client: ReturnType<typeof getApiClient>): Promise<Array<Record<string, unknown>>> {
  const all: Array<Record<string, unknown>> = []
  for (let page = 1; ; page++) {
    const { data } = await client.get<unknown>('/api/requirements', { page: String(page), pageSize: String(REQUIREMENT_PAGE_SIZE) })
    const body = (data ?? {}) as Record<string, unknown>
    const items = (Array.isArray(data) ? data : Array.isArray(body.data) ? body.data : Array.isArray(body.requirements) ? body.requirements : []) as Array<Record<string, unknown>>
    all.push(...items)
    const total = typeof body.total === 'number' ? body.total : undefined
    if (items.length < REQUIREMENT_PAGE_SIZE || (total !== undefined && all.length >= total)) break
  }
  return all
}

export async function fetchRemoteRequirements(client: ReturnType<typeof getApiClient>): Promise<RemoteRequirement[]> {
  const requirements: RemoteRequirement[] = []
  const needDetail: Array<{ id: string; item: Record<string, unknown> }> = []
  for (const item of await fetchRequirementListItems(client)) {
    const id = safeId(item.id)
    if (!id) continue
    // Newer servers return `testIds` (and tags) on list items; older ones need a per-requirement read.
    if (Array.isArray(item.testIds) && Array.isArray(item.tags)) requirements.push(item as unknown as RemoteRequirement)
    else needDetail.push({ id, item })
  }

  let notFound = 0
  for (let i = 0; i < needDetail.length; i += REQUIREMENT_DETAIL_CONCURRENCY) {
    const batch = await Promise.all(needDetail.slice(i, i + REQUIREMENT_DETAIL_CONCURRENCY).map(async ({ id, item }) => {
      try {
        const { data } = await client.get<{ requirement?: RemoteRequirement }>(`/api/requirements/${encodeURIComponent(id)}`)
        return data?.requirement
      } catch (err) {
        if (err instanceof ApiRequestError && err.statusCode === 404) { notFound++; return { missing: item } }
        throw err
      }
    }))
    for (const requirement of batch) if (requirement && !('missing' in requirement)) requirements.push(requirement)
    for (const requirement of batch) if (requirement && 'missing' in requirement) requirements.push(requirement.missing as unknown as RemoteRequirement)
  }
  if (notFound > 0 && notFound === needDetail.length) {
    // Every detail read failed although the list is non-empty: this is a server without the requirement detail API,
    // not a set of concurrent deletions. Keep the listed requirements (so none is planned for re-creation) and say so.
    logger.warn('This server does not provide requirement details; linked tests are unknown. Upgrade the server to manage requirements as code.')
  }
  return requirements
}

/**
 * Fetch status pages with their components. The list endpoint has the settings but no components, so each page is
 * read once more. A server without the detail route yields pages without `components` (`onNoComponents` is told).
 */
export async function fetchStatusPagesWithComponents(
  client: ReturnType<typeof getApiClient>,
  onNoComponents?: (page: Record<string, unknown>) => void,
): Promise<Array<Record<string, unknown>>> {
  const pages = await fetchAllPages<Record<string, unknown>>(client, '/api/status-pages', 'status-pages')
  const out: Array<Record<string, unknown>> = []
  for (const page of pages) {
    const id = safeId(page.id)
    if (!id) { out.push(page); continue }
    try {
      const { data } = await client.get<{ statusPage?: Record<string, unknown>; components?: Array<Record<string, unknown>> }>(`/api/status-pages/${encodeURIComponent(id)}`)
      if (data && Array.isArray(data.components)) {
        out.push({ ...page, ...(data.statusPage ?? {}), components: data.components })
        continue
      }
    } catch (err) {
      if (!(err instanceof ApiRequestError && (err.statusCode === 404 || err.statusCode === 405))) throw err
    }
    onNoComponents?.(page)
    out.push(page)
  }
  return out
}

/**
 * Fetch remote resources from the Supercheck API.
 *
 * `requirements: false` leaves remote requirements out entirely, so a config without `requirements[]` (written before
 * requirements were managed as code) never plans to prune requirements created in the dashboard. The on-call kinds are
 * left out unless asked for, for the same reason.
 */

export async function fetchRemoteResources(
  client: ReturnType<typeof getApiClient>,
  { requirements = true, onCallSchedules = false, escalationPolicies = false }: { requirements?: boolean; onCallSchedules?: boolean; escalationPolicies?: boolean } = {},
): Promise<RemoteResource[]> {
  const resources: RemoteResource[] = []

  try {
    const jobs = await fetchAllPages<Record<string, unknown>>(client, '/api/jobs', 'jobs')
    for (const job of jobs) {
      const id = safeId(job.id)
      if (!id) { logger.debug('Skipping job with missing id'); continue }
      resources.push({ id, type: 'job', name: String(job.name ?? ''), raw: normalizeRemoteRaw('job', job) })
    }
  } catch (err) { logFetchError('jobs', err) }

  try {
    const tests = await fetchAllPages<Record<string, unknown>>(client, '/api/tests?includeScript=true', 'tests')
    for (const test of tests) {
      const id = safeId(test.id)
      if (!id) { logger.debug('Skipping test with missing id'); continue }
      resources.push({ id, type: 'test', name: String(test.title ?? ''), raw: normalizeRemoteRaw('test', test) })
    }
  } catch (err) { logFetchError('tests', err) }

  try {
    const monitors = await fetchAllPages<Record<string, unknown>>(client, '/api/monitors', 'monitors')
    for (const monitor of monitors) {
      const id = safeId(monitor.id)
      if (!id) { logger.debug('Skipping monitor with missing id'); continue }
      resources.push({ id, type: 'monitor', name: String(monitor.name ?? ''), raw: normalizeRemoteRaw('monitor', monitor) })
    }
  } catch (err) { logFetchError('monitors', err) }

  try {
    const { data } = await client.get<Array<Record<string, unknown>>>('/api/variables')
    for (const v of data) {
      const id = safeId(v.id)
      if (!id) { logger.debug('Skipping variable with missing id'); continue }
      // File variables are uploaded with `supercheck var upload` (multipart), not through config, so skip them
      // during reconciliation. `pull` skips them as well.
      if (v.type === 'file') { continue }
      resources.push({ id, type: 'variable', name: String(v.key ?? ''), raw: normalizeRemoteRaw('variable', v) })
    }
  } catch (err) { logFetchError('variables', err) }

  try {
    const { data } = await client.get<Array<Record<string, unknown>>>('/api/tags')
    for (const t of data) {
      const id = safeId(t.id)
      if (!id) { logger.debug('Skipping tag with missing id'); continue }
      resources.push({ id, type: 'tag', name: String(t.name ?? ''), raw: normalizeRemoteRaw('tag', t) })
    }
  } catch (err) { logFetchError('tags', err) }

  try {
    const { data } = await client.get<Array<Record<string, unknown>>>('/api/notification-providers')
    for (const provider of data) {
      const id = safeId(provider.id)
      if (!id) { logger.debug('Skipping notification provider with missing id'); continue }
      resources.push({
        id,
        type: 'notificationProvider',
        name: String(provider.name ?? ''),
        raw: normalizeRemoteRaw('notificationProvider', provider),
      })
    }
  } catch (err) { logFetchError('notification providers', err) }

  if (requirements) try {
    for (const requirement of await fetchRemoteRequirements(client)) {
      const id = safeId(requirement.id)
      if (!id) { logger.debug('Skipping requirement with missing id'); continue }
      resources.push({ id, type: 'requirement', name: String(requirement.title ?? ''), raw: normalizeRemoteRaw('requirement', requirement) })
    }
  } catch (err) { logFetchError('requirements', err) }

  try {
    for (const sp of await fetchStatusPagesWithComponents(client)) {
      const id = safeId(sp.id)
      if (!id) { logger.debug('Skipping status page with missing id'); continue }
      resources.push({ id, type: 'statusPage', name: String(sp.name ?? ''), raw: normalizeRemoteRaw('statusPage', sp) })
    }
  } catch (err) { logFetchError('status-pages', err) }

  if (onCallSchedules) try {
    for (const schedule of await fetchOnCallSchedules(client)) resources.push({ id: schedule.id, type: 'onCallSchedule', name: schedule.name, raw: onCallScheduleToDefinition(schedule) })
  } catch (err) { logFetchError('on-call schedules', err) }

  if (escalationPolicies) try {
    for (const policy of await fetchEscalationPolicies(client)) resources.push({ id: policy.id, type: 'escalationPolicy', name: policy.name, raw: escalationPolicyToDefinition(policy) })
  } catch (err) { logFetchError('escalation policies', err) }

  return resources
}

/**
 * Log fetch errors with appropriate severity.
 * 404s are debug-level (resource type may not be enabled), other errors are warnings.
 */
function logFetchError(resourceType: string, err: unknown): void {
  if (err instanceof ApiRequestError && err.statusCode === 404) {
    logger.debug(`Could not fetch ${resourceType} (not found / disabled)`)
  } else {
    throw err
  }
}

/**
 * Map resource type to the correct API endpoint.
 */
export function getApiEndpoint(type: string): string {
  switch (type) {
    case 'job': return '/api/jobs'
    case 'test': return '/api/tests'
    case 'monitor': return '/api/monitors'
    case 'variable': return '/api/variables'
    case 'tag': return '/api/tags'
    case 'notificationProvider': return '/api/notification-providers'
    case 'statusPage': return '/api/status-pages'
    case 'requirement': return '/api/requirements'
    case 'onCallSchedule': return '/api/on-call/schedules'
    case 'escalationPolicy': return '/api/on-call/policies'
    default: throw new Error(`Unknown resource type: ${type}`)
  }
}

/**
 * Safe token preview that handles short tokens gracefully.
 * Returns a masked version suitable for user-facing log output.
 */
export function safeTokenPreview(token: string): string {
  if (!token || token.length === 0) return '(empty)'
  if (token.length <= 4) return `${token.substring(0, 1)}***`
  if (token.length <= 8) {
    return `${token.substring(0, 4)}...`
  }
  if (token.length <= 20) {
    // Show only the prefix (e.g. sck_live_) + a few chars
    return `${token.substring(0, Math.min(token.length - 4, 12))}...`
  }
  return `${token.substring(0, 12)}...${token.substring(token.length - 4)}`
}
