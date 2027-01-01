import type { ApiClient } from '../api/client.js'
import { ApiRequestError, CLIError, ExitCode } from './errors.js'
import { logger } from './logger.js'

type Rec = Record<string, unknown>

/** CLI `branding` key -> API column. */
export const BRANDING_KEYS = {
  bodyBackgroundColor: 'cssBodyBackgroundColor',
  fontColor: 'cssFontColor',
  lightFontColor: 'cssLightFontColor',
  greens: 'cssGreens',
  yellows: 'cssYellows',
  oranges: 'cssOranges',
  blues: 'cssBlues',
  reds: 'cssReds',
  borderColor: 'cssBorderColor',
  graphColor: 'cssGraphColor',
  linkColor: 'cssLinkColor',
  noData: 'cssNoData',
} as const

/** CLI `notifications` keys are the API column names. */
export const NOTIFICATION_KEYS = [
  'allowPageSubscribers',
  'allowEmailSubscribers',
  'allowWebhookSubscribers',
  'allowSlackSubscribers',
  'allowIncidentSubscribers',
  'allowRssFeed',
] as const

export const OLD_SERVER_STATUS_PAGE_MESSAGE =
  'This Supercheck server does not support status page create/update; upgrade the server or apply the change in the dashboard.'

export interface StatusPageComponent {
  id?: string
  name: string
  description?: string
  /** Omitted = leave the component's monitor links unchanged; `[]` unlinks all. */
  monitors?: string[]
  position: number
}

const asString = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined)
const uniqueSorted = (values: unknown[]): string[] => [...new Set(values.map(String))].sort()

/** Components as the API returns them (`monitorIds`) or the detail route (`monitors[]`), in the CLI config shape. */
export function normalizeRemoteComponents(components: Rec[]): StatusPageComponent[] {
  return components
    .map((component, index): StatusPageComponent => {
      const ids = Array.isArray(component.monitorIds)
        ? component.monitorIds
        : Array.isArray(component.monitors)
          ? (component.monitors as unknown[]).map((m) => (m && typeof m === 'object' ? (m as Rec).id : m))
          : []
      const description = asString(component.description)
      return {
        id: String(component.id),
        name: String(component.name ?? ''),
        ...(description !== undefined ? { description } : {}),
        monitors: uniqueSorted(ids),
        position: typeof component.position === 'number' ? component.position : index,
      }
    })
    .sort((a, b) => a.position - b.position || a.name.localeCompare(b.name))
}

/**
 * The single place that turns an API status page (+ components) into the CLI config shape.
 * Used by `pull` and by remote normalization so pull -> diff is stable.
 */
export function statusPageToDefinition(page: Rec, components?: Rec[]): Rec {
  const def: Rec = { id: page.id, name: page.name }
  const description = asString(page.pageDescription) ?? asString(page.description)
  const simple: Array<[string, unknown]> = [
    ['subdomain', page.subdomain],
    ['address', page.address],
    ['status', page.status],
    ['description', description],
    ['headline', page.headline],
    ['supportUrl', page.supportUrl],
    ['language', page.language],
    ['timezone', page.timezone],
    ['customDomain', page.customDomain],
  ]
  for (const [key, value] of simple) {
    // Trimmed like a local definition: the server keeps spaces around the texts of a page created in the dashboard.
    const text = asString(value)?.trim()
    if (text) def[key] = text
  }

  const branding: Rec = {}
  for (const [key, column] of Object.entries(BRANDING_KEYS)) {
    const value = asString(page[column])
    if (value) branding[key] = value.toLowerCase()
  }
  if (Object.keys(branding).length > 0) def.branding = branding

  const notifications: Rec = {}
  for (const key of NOTIFICATION_KEYS) if (typeof page[key] === 'boolean') notifications[key] = page[key]
  if (Object.keys(notifications).length > 0) def.notifications = notifications

  if (components) def.components = normalizeRemoteComponents(components)
  return def
}

/** The normalization the server applies to a support contact: an email becomes `mailto:`, a URL its canonical href. */
export function normalizeSupportContact(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (/^[^\s@:]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return `mailto:${trimmed}`
  try {
    const url = new URL(trimmed)
    if (url.protocol === 'mailto:' || url.protocol === 'http:' || url.protocol === 'https:') return url.toString()
  } catch { /* the server will reject it */ }
  return trimmed
}

/** The server stores #rgb as #rrggbb; expand locally so a short colour never shows as a diff. */
const expandShortHex = (v: string): string => (/^#[0-9a-f]{3}$/.test(v) ? `#${[...v.slice(1)].map((c) => c + c).join('')}` : v)

/**
 * Normalize a locally authored definition so it compares equal to `statusPageToDefinition` output, applying the
 * same trimming/lowercasing the server does to avoid permanent diffs.
 */
export function normalizeLocalStatusPage(definition: Rec): Rec {
  const def: Rec = { ...definition }
  for (const key of ['name', 'headline', 'description', 'timezone']) if (typeof def[key] === 'string') def[key] = (def[key] as string).trim()
  if (typeof def.customDomain === 'string') def.customDomain = def.customDomain.trim().toLowerCase()
  if (typeof def.supportUrl === 'string') def.supportUrl = normalizeSupportContact(def.supportUrl)
  if (def.branding && typeof def.branding === 'object') {
    def.branding = Object.fromEntries(
      Object.entries(def.branding as Rec).map(([key, value]) => [key, typeof value === 'string' ? expandShortHex(value.toLowerCase()) : value]),
    )
  }
  if (Array.isArray(def.components)) {
    def.components = (def.components as Rec[]).map((component, index) => ({
      ...component,
      ...(typeof component.name === 'string' ? { name: component.name.trim() } : {}),
      ...(Array.isArray(component.monitors) ? { monitors: uniqueSorted(component.monitors) } : {}),
      position: typeof component.position === 'number' ? component.position : index,
    }))
  }
  return def
}

/** Config shape -> API settings body (everything PUT /api/status-pages/:id accepts except `status`). Never includes `subdomain`. */
export function toApiSettings(def: Rec): Rec {
  const body: Rec = {}
  const copy = (from: string, to = from) => { if (def[from] !== undefined) body[to] = def[from] }
  copy('name')
  copy('address')
  copy('headline')
  copy('description', 'pageDescription')
  copy('supportUrl')
  copy('timezone')
  copy('language')
  copy('customDomain')
  const notifications = (def.notifications ?? {}) as Rec
  for (const key of NOTIFICATION_KEYS) if (notifications[key] !== undefined) body[key] = notifications[key]
  const branding = (def.branding ?? {}) as Rec
  for (const [key, column] of Object.entries(BRANDING_KEYS)) {
    if (typeof branding[key] === 'string') body[column] = (branding[key] as string).toLowerCase()
  }
  return body
}

export interface ComponentPair {
  local: StatusPageComponent
  remote?: StatusPageComponent
}

/** Match local components to remote ones by id first, then by exact name. Deploy stops first when that would be a guess. */
export function matchComponents(
  local: StatusPageComponent[],
  remote: StatusPageComponent[],
): { pairs: ComponentPair[]; unmatchedRemote: StatusPageComponent[] } {
  const used = new Set<StatusPageComponent>()
  const matched = new Map<StatusPageComponent, StatusPageComponent>()
  for (const item of local) {
    const byId = item.id ? remote.find((r) => r.id === item.id && !used.has(r)) : undefined
    if (byId) { used.add(byId); matched.set(item, byId) }
  }
  for (const item of local) {
    if (matched.has(item)) continue
    const byName = remote.find((r) => r.name === item.name && !used.has(r))
    if (byName) { used.add(byName); matched.set(item, byName) }
  }
  return {
    pairs: local.map((item) => ({ local: item, remote: matched.get(item) })),
    unmatchedRemote: remote.filter((r) => !used.has(r)),
  }
}

function componentChanges(local: StatusPageComponent, remote: StatusPageComponent): string[] {
  const changes: string[] = []
  if (local.name !== remote.name) changes.push('name')
  // An omitted description leaves the remote one alone; an explicit "" clears it.
  if (local.description !== undefined && local.description !== (remote.description ?? '')) changes.push('description')
  if (local.monitors !== undefined && JSON.stringify(uniqueSorted(local.monitors)) !== JSON.stringify(uniqueSorted(remote.monitors ?? []))) changes.push('monitors')
  if (local.position !== remote.position) changes.push('position')
  return changes
}

/**
 * Diff `components`. `changes` are creates/updates; `extras` are remote components absent from config, which are
 * only removed by `deploy --delete` and so are reported separately.
 */
export function diffComponents(local: unknown, remote: unknown): { changes: string[]; extras: string[] } {
  const localComponents = (Array.isArray(local) ? local : []) as StatusPageComponent[]
  const remoteComponents = (Array.isArray(remote) ? remote : []) as StatusPageComponent[]
  const { pairs, unmatchedRemote } = matchComponents(localComponents, remoteComponents)
  const changes: string[] = []
  for (const { local: l, remote: r } of pairs) {
    if (!r) changes.push(`components: + "${l.name}"`)
    else {
      const changed = componentChanges(l, r)
      if (changed.length > 0) changes.push(`components: ~ "${l.name}" (${changed.join(', ')})`)
    }
  }
  return { changes, extras: unmatchedRemote.map((r) => r.name) }
}

/** Human-readable diff lines for `components` including remote-only ones; empty when equivalent. */
export function compareComponents(local: unknown, remote: unknown): string[] {
  const { changes, extras } = diffComponents(local, remote)
  return [...changes, ...extras.map((name) => `components: - "${name}"`)]
}

/**
 * Stops before a write when a component was deleted on the page and its name does not say which one replaced it: matching
 * by name would then overwrite a component that may belong to something else.
 */
export function assertComponentsClear(components: Rec[], remoteComponents: Rec[], page: string): void {
  const remoteIds = new Set(remoteComponents.map((component) => component.id))
  const localIds = new Set(components.map((component) => component.id))
  for (const component of components) {
    if (component.id === undefined || remoteIds.has(component.id)) continue
    const sameName = (item: Rec) => String(item.name).trim() === String(component.name).trim()
    const here = components.filter(sameName)
    const unclaimed = remoteComponents.filter((item) => sameName(item) && !localIds.has(item.id))
    if (unclaimed.length > 0 && (here.length > 1 || unclaimed.length > 1)) {
      throw new CLIError(`Status page "${page}" has a component "${String(component.name).trim()}" with ID ${String(component.id)}, which is no longer on the page, and it is unclear which component of that name replaced it. Run \`supercheck pull\` to get the current ones.`, ExitCode.ConfigError)
    }
  }
}

/**
 * Validate status page definitions before any write. Throws a ConfigError describing the first problem.
 * `remote` is the page's stored API record on deploy (null for a new page), so publishing may keep existing remote
 * components. Offline validation passes none: a page with an id may already have components, a page without one is new.
 */
export function validateStatusPageDefinition(definition: Rec, name: string, remote?: Rec | null): void {
  const components = definition.components
  if (Array.isArray(components)) {
    const names = new Map<string, boolean>()
    components.forEach((component: Rec, index) => {
      // Deploy trims names, so " API " and "API" are the same component.
      const componentName = String(component.name).trim()
      // The dashboard allows equal names, and a pulled config tells them apart by ID.
      const hasId = component.id !== undefined
      if (names.has(componentName) && !(hasId && names.get(componentName))) {
        throw new CLIError(`Status page "${name}" has two components named "${componentName}". Component names must be unique.`, ExitCode.ConfigError)
      }
      names.set(componentName, hasId)
      const position = typeof component.position === 'number' ? component.position : index
      if (position > 1000) {
        throw new CLIError(`Status page "${name}" component "${componentName}" has position ${position}; the maximum is 1000.`, ExitCode.ConfigError)
      }
    })
  }
  const remoteComponents = remote?.components
  const hasRemoteComponents = Array.isArray(remoteComponents) && remoteComponents.length > 0
  const missingComponents =
    components === undefined && (remote === undefined ? !definition.id : remote?.status !== 'published' && !hasRemoteComponents)
  if (definition.status === 'published' && (missingComponents || (Array.isArray(components) && components.length === 0))) {
    throw new CLIError(`Status page "${name}" is published but defines no components. Add at least one component before publishing.`, ExitCode.ConfigError)
  }
}

export interface ApplyStatusPageOptions {
  action: 'create' | 'update'
  /** Existing page id (update). */
  id?: string
  name: string
  /** Local definition (after normalization); monitor refs not yet resolved. */
  definition: Rec
  /** Remote definition in CLI shape (update only), used to send only changed settings. */
  remote?: Rec
  deleteMissing: boolean
  resolveMonitor: (ref: string) => string
  /** Called right after the page exists so its identity can be recorded before later steps run. */
  onCreated?: (id: string) => void
}

/**
 * Apply one status page: settings, then components, then status (publishing needs a public component).
 * The first write maps a 404/405 to an upgrade hint so an old server fails before anything is applied.
 */
export async function applyStatusPage(client: ApiClient, opts: ApplyStatusPageOptions): Promise<{ id: string }> {
  const { definition } = opts
  if (opts.action === 'create' && definition.subdomain !== undefined) {
    logger.debug(`Ignoring subdomain on status page "${opts.name}": the server generates it.`)
  }

  // Resolve every reference before the first write.
  const components: StatusPageComponent[] | undefined = Array.isArray(definition.components)
    ? (definition.components as StatusPageComponent[]).map((component) => ({
        ...component,
        ...(component.monitors !== undefined ? { monitors: uniqueSorted(component.monitors.map((ref) => opts.resolveMonitor(ref))) } : {}),
      }))
    : undefined
  const settings = toApiSettings(definition)

  // The first write must fail with an upgrade hint on a server without these routes, before anything is applied.
  // 405 always means a missing route. 404 is ambiguous (missing route or deleted page): the collection POST has no
  // page to be missing, and otherwise a probe of the page itself tells the two apart.
  let first = true
  const call = async <T>(fn: () => Promise<T>, collection = false): Promise<T> => {
    if (!first) return fn()
    first = false
    try {
      return await fn()
    } catch (error) {
      if (error instanceof ApiRequestError && error.statusCode === 405) throw new CLIError(OLD_SERVER_STATUS_PAGE_MESSAGE, ExitCode.ApiError)
      if (error instanceof ApiRequestError && error.statusCode === 404) {
        if (collection) throw new CLIError(OLD_SERVER_STATUS_PAGE_MESSAGE, ExitCode.ApiError)
        const exists = await client.get(`/api/status-pages/${encodeURIComponent(String(opts.id))}`).then(() => true, () => false)
        if (exists) throw new CLIError(OLD_SERVER_STATUS_PAGE_MESSAGE, ExitCode.ApiError)
        throw new CLIError(`Status page "${opts.name}" (${opts.id}) no longer exists on the server. Remove its id from the config to create it again.`, ExitCode.ApiError)
      }
      throw error
    }
  }

  let id = opts.id
  const step = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (opts.action === 'create' && id) {
        // Only a page this run created is removed, so a failed follow-up step leaves no orphan draft.
        let cleanupError: unknown
        const removed = await client.delete(`/api/status-pages/${encodeURIComponent(id)}`).then(() => true, (e: unknown) => { cleanupError = e; return false })
        if (removed) throw error
        logger.warn(`Could not remove the draft status page ${id} after the failure: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
        throw new CLIError(`Status page "${opts.name}" was created (${id}) but ${label} failed: ${message}`, error instanceof CLIError ? error.exitCode : ExitCode.ApiError, { id })
      }
      throw error
    }
  }

  if (opts.action === 'create') {
    const createBody: Rec = { name: settings.name }
    for (const key of ['address', 'headline', 'pageDescription']) if (settings[key] !== undefined) createBody[key] = settings[key]
    const { data } = await call(() => client.post<Rec>('/api/status-pages', createBody), true)
    const created = ((data as Rec).statusPage ?? data) as Rec
    if (typeof created.id !== 'string') {
      throw new CLIError('Create succeeded but returned no ID. Inspect remote state before retrying.', ExitCode.ApiError)
    }
    id = created.id
    opts.onCreated?.(id)
    delete settings.name
    delete settings.address
    delete settings.headline
    delete settings.pageDescription
  } else {
    const remoteSettings = toApiSettings(opts.remote ?? {})
    for (const key of Object.keys(settings)) {
      if (JSON.stringify(settings[key]) === JSON.stringify(remoteSettings[key])) delete settings[key]
    }
  }
  const pageId = id!

  let remoteComponents: StatusPageComponent[] = []
  if (components && opts.action === 'update') {
    await step('reading components', async () => {
      const { data } = await call(() => client.get<Rec>(`/api/status-pages/${encodeURIComponent(pageId)}/components`))
      remoteComponents = normalizeRemoteComponents(((data as Rec).components ?? []) as Rec[])
    })
    // Again on the fresh list, before the first write: the page may have changed while the deploy waited for a yes.
    assertComponentsClear(components as unknown as Rec[], remoteComponents as unknown as Rec[], opts.name)
    first = true // an old server can answer this read and still refuse the first write
  }

  if (Object.keys(settings).length > 0) {
    await step('applying settings', () => call(() => client.put(`/api/status-pages/${encodeURIComponent(pageId)}`, settings)))
  }

  if (components) {
    await step('syncing components', async () => {
      const { pairs, unmatchedRemote } = matchComponents(components, remoteComponents)
      for (const { local, remote } of pairs) {
        if (!remote) {
          await call(() => client.post(`/api/status-pages/${encodeURIComponent(pageId)}/components`, {
            name: local.name,
            ...(local.description !== undefined ? { description: local.description } : {}),
            ...(local.monitors !== undefined ? { monitorIds: local.monitors } : {}),
            position: local.position,
          }))
          continue
        }
        const changed = componentChanges(local, remote)
        if (changed.length === 0) continue
        const body: Rec = {}
        if (changed.includes('name')) body.name = local.name
        if (changed.includes('description')) body.description = local.description
        if (changed.includes('monitors')) body.monitorIds = local.monitors
        if (changed.includes('position')) body.position = local.position
        await call(() => client.put(`/api/status-pages/${encodeURIComponent(pageId)}/components/${encodeURIComponent(String(remote.id))}`, body))
      }
      for (const orphan of unmatchedRemote) {
        if (opts.deleteMissing) await call(() => client.delete(`/api/status-pages/${encodeURIComponent(pageId)}/components/${encodeURIComponent(String(orphan.id))}`))
        else logger.warn(`Status page "${opts.name}": component "${orphan.name}" is not in config; kept (use --delete to remove it).`)
      }
    })
  }

  const desired = asString(definition.status)
  const current = opts.action === 'create' ? 'draft' : asString(opts.remote?.status)
  if (desired && desired !== current) {
    await step('changing status', () => call(() => client.put(`/api/status-pages/${encodeURIComponent(pageId)}`, { status: desired })))
  }
  return { id: pageId }
}
