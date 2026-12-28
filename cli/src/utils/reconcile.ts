import { redact, templateHoldsCredential } from './redact.js'
import pc from './colors.js'
import { logger } from './logger.js'
import { diffComponents } from './status-pages.js'
import { compactLocationConfig } from './location-config.js'
import { normalizeAlertConfig, normalizeLocalAlertConfig } from './alert-config.js'
import { unsupportedField } from './unsupported.js'

/**
 * Represents a resource defined in the local config file.
 */
export interface LocalResource {
  /** Database UUID if this resource already exists on the server. Absent for new resources. */
  id?: string
  type: 'test' | 'monitor' | 'job' | 'variable' | 'tag' | 'statusPage' | 'notificationProvider' | 'requirement' | 'onCallSchedule' | 'escalationPolicy'
  name: string
  definition: Record<string, unknown>
}

/**
 * Represents a resource fetched from the remote Supercheck API.
 */
export interface RemoteResource {
  id: string
  type: 'test' | 'monitor' | 'job' | 'variable' | 'tag' | 'statusPage' | 'notificationProvider' | 'requirement' | 'onCallSchedule' | 'escalationPolicy'
  name: string
  raw: Record<string, unknown>
}

export type ChangeAction = 'create' | 'update' | 'delete' | 'no-change'

export interface ResourceChange {
  action: ChangeAction
  type: LocalResource['type']
  id?: string
  name: string
  local?: LocalResource
  remote?: RemoteResource
  details?: string[]
  /** Informational only: differences that are not changes (e.g. remote-only components kept without --delete). */
  notes?: string[]
}

/** The part of a change that JSON output shows. */
export const changeSummary = ({ action, type, id, name, details, notes }: ResourceChange) => ({ action, type, id, name, details, ...(notes ? { notes } : {}) })

/**
 * Compare local config resources against remote API resources
 * using id-based reconciliation.
 *
 * - Resources with an `id` in local config are matched against remote by `type:id`.
 * - Resources without an `id` in local config are treated as new (create).
 * - Remote resources whose `id` does not appear in any local resource are candidates for deletion, except organization schedules.
 */
export function reconcile(
  local: LocalResource[],
  remote: RemoteResource[],
  options: { deleteMissing?: boolean } = {},
): ResourceChange[] {
  const changes: ResourceChange[] = []

  // Build lookup maps by type + id
  const remoteByKey = new Map<string, RemoteResource>()
  for (const r of remote) {
    remoteByKey.set(`${r.type}:${r.id}`, r)
  }

  const localByKey = new Map<string, LocalResource>()
  for (const l of local) {
    if (l.id) {
      localByKey.set(`${l.type}:${l.id}`, l)
    }
  }

  // Detect creates and updates
  for (const l of local) {
    if (!l.id) {
      // No id = new resource to create
      changes.push({
        action: 'create',
        type: l.type,
        name: l.name,
        local: l,
      })
      continue
    }

    const key = `${l.type}:${l.id}`
    const r = remoteByKey.get(key)

    if (!r) {
      // Has id but not found on remote — treat as create (might have been deleted server-side)
      changes.push({
        action: 'create',
        type: l.type,
        id: l.id,
        name: l.name,
        local: l,
      })
    } else {
      const notes: string[] = []
      const diffs = diffFields(l.definition, r.raw, l.type, options.deleteMissing === true, notes)
      const noteField = notes.length > 0 ? { notes } : {}
      if (diffs.length > 0) {
        changes.push({
          action: 'update',
          type: l.type,
          id: l.id,
          name: l.name,
          local: l,
          remote: r,
          details: diffs,
          ...noteField,
        })
      } else {
        changes.push({
          action: 'no-change',
          type: l.type,
          id: l.id,
          name: l.name,
          local: l,
          remote: r,
          ...noteField,
        })
      }
    }
  }

  // Detect deletes — remote resources NOT in local config
  const absent = remote.filter((r) => !localByKey.has(`${r.type}:${r.id}`))
  if (options.deleteMissing && absent.some((r) => r.type === 'onCallSchedule')) {
    logger.warn('Keeping on-call schedules because they are shared across the organization.')
  }
  const candidates = absent.filter((r) => r.type !== 'onCallSchedule')
  // pull leaves an unsupported resource out of the config (it would not load), so its absence is not a request to delete it.
  const kept = new Map<RemoteResource, string>()
  for (const r of candidates) {
    const unsupported = unsupportedField(r.type, r.raw)
    if (unsupported) kept.set(r, unsupported.reason ?? `${unsupported.field} "${unsupported.value}" is not supported by this CLI version, so it cannot be in the config. Upgrade @supercheck/cli to manage it.`)
  }
  // A kept resource may still use others (a job its tests); the server refuses to delete those mid-deploy, so keep them too.
  // Only a value that is exactly the id counts as a link, so an id quoted inside a URL or description does not.
  const linkedIds = (value: unknown, out: Set<string>): Set<string> => {
    if (typeof value === 'string') out.add(value)
    else if (Array.isArray(value)) for (const item of value) linkedIds(item, out)
    else if (value && typeof value === 'object') for (const item of Object.values(value)) linkedIds(item, out)
    return out
  }
  for (let grew = kept.size > 0; grew;) {
    grew = false
    for (const user of [...kept.keys()]) {
      const ids = linkedIds(user.raw, new Set())
      for (const r of candidates) {
        // Monitors and tests carry tags by name, not id.
        if (kept.has(r) || !(ids.has(r.id) || (r.type === 'tag' && ids.has(r.name)))) continue
        kept.set(r, `it is used by kept ${user.type} "${user.name}".`)
        grew = true
      }
    }
  }
  for (const r of candidates) {
    const reason = kept.get(r)
    if (reason !== undefined) {
      const line = `Keeping ${r.type} "${r.name}" (${r.id}): ${reason}`
      if (options.deleteMissing) logger.warn(line)
      else logger.info(pc.gray(line))
      continue
    }
    changes.push({ action: 'delete', type: r.type, id: r.id, name: r.name, remote: r })
  }

  return changes
}

/**
 * Produce a stable JSON string with sorted keys to avoid false diffs
 * caused by different key insertion order in objects.
 */
function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.keys(v).sort().reduce<Record<string, unknown>>((sorted, k) => {
        sorted[k] = (v as Record<string, unknown>)[k]
        return sorted
      }, {})
    }
    return v
  })
}

/**
 * Shallow diff between local definition fields and remote raw fields.
 * Returns a list of human-readable change descriptions.
 */
function diffFields(local: Record<string, unknown>, remote: Record<string, unknown>, resourceType?: string, deleteMissing = false, notes: string[] = []): string[] {
  const diffs: string[] = []
  const maskedFields = Array.isArray(remote.__maskedFields)
    ? (remote.__maskedFields as unknown[]).filter((field): field is string => typeof field === 'string')
    : []
  // Only compare fields present in the local definition
  for (const [key, localVal] of Object.entries(local)) {
    if (localVal === undefined) continue
    // Skip internal/metadata fields
    if (['id', 'createdAt', 'updatedAt', 'projectId', 'organizationId', 'createdByUserId', 'createdByName', 'createdByImage', '__maskedFields'].includes(key)) continue
    // Read-only, server-generated: pulled but never compared.
    if (resourceType === 'statusPage' && key === 'subdomain') continue
    if (resourceType === 'statusPage' && key === 'components') {
      const { changes, extras } = diffComponents(localVal, remote[key])
      diffs.push(...changes)
      if (deleteMissing) diffs.push(...extras.map((name) => `components: - "${name}"`))
      else if (extras.length > 0) notes.push(`status page keeps ${extras.length} remote-only component(s) (${extras.join(', ')}); deploy --delete removes them`)
      continue
    }

    // For secret variables, the remote API returns an empty/masked value for security.
    // Skip comparing secret values to prevent phantom diffs and secret leakage in stdout.
    if (key === 'value' && (local.isSecret || remote.isSecret)) continue

    let remoteVal = remote[key]
    // Partially specified nested settings only compare the keys the config sets.
    if (resourceType === 'statusPage' && (key === 'branding' || key === 'notifications') && localVal && typeof localVal === 'object' && remoteVal && typeof remoteVal === 'object') {
      remoteVal = Object.fromEntries(Object.keys(localVal as object).filter((k) => k in (remoteVal as object)).map((k) => [k, (remoteVal as Record<string, unknown>)[k]]))
    }
    // These resources omit empty remote strings, so a local "" already matches an unset field.
    if ((resourceType === 'statusPage' || resourceType === 'requirement' || resourceType === 'job') && localVal === '' && (remoteVal === undefined || remoteVal === null)) continue
    let [comparableLocal, comparableRemote] = key === 'tags' && Array.isArray(localVal) && Array.isArray(remoteVal)
      ? [foldTags(localVal), foldTags(remoteVal)]
      : key === 'config'
      ? stripMaskedConfigFields(localVal, remoteVal, maskedFields)
      : key === 'alertConfig' && (resourceType === 'job' || resourceType === 'monitor') && localVal && typeof localVal === 'object'
      ? [normalizeLocalAlertConfig(localVal as Record<string, unknown>, remoteVal, resourceType, local.type ?? remote.type), remoteVal && typeof remoteVal === 'object' ? normalizeAlertConfig(remoteVal as Record<string, unknown>, resourceType === 'monitor' ? local.type ?? remote.type : undefined) : remoteVal]
      : [localVal, remoteVal]
    // The server caches the test's title in a synthetic monitor's config; it is not something the config declares.
    if (resourceType === 'monitor' && key === 'config' && (local.type ?? remote.type) === 'synthetic_test' && comparableLocal && typeof comparableLocal === 'object' && comparableRemote && typeof comparableRemote === 'object' && !('testTitle' in comparableLocal)) {
      comparableRemote = Object.fromEntries(Object.entries(comparableRemote as Record<string, unknown>).filter(([k]) => k !== 'testTitle'))
    }
    // A paging preset saved without a template gets the vendor default on the server; absent locally means "use the default", not drift.
    if (resourceType === 'notificationProvider' && key === 'config' && comparableLocal && typeof comparableLocal === 'object' && comparableRemote && typeof comparableRemote === 'object') {
      const l = comparableLocal as Record<string, unknown>
      const r = comparableRemote as Record<string, unknown>
      // pull leaves out a template that holds a credential, whatever the preset, so its absence locally is not drift either.
      if (!l.bodyTemplate && ((typeof l.preset === 'string' && l.preset !== 'custom') || (typeof r.bodyTemplate === 'string' && templateHoldsCredential(r.bodyTemplate)))) {
        comparableRemote = Object.fromEntries(Object.entries(comparableRemote as Record<string, unknown>).filter(([k]) => k !== 'bodyTemplate'))
      }
    }
    // The remote side is already compact, so spelled-out defaults (`enabled: true`, `strategy: 'majority'`) are not drift.
    if (resourceType === 'monitor' && key === 'config' && comparableLocal && typeof comparableLocal === 'object' && 'locationConfig' in comparableLocal) {
      const { locationConfig, ...rest } = comparableLocal as Record<string, unknown>
      const compact = locationConfig && typeof locationConfig === 'object' ? compactLocationConfig(locationConfig as Record<string, unknown>) : undefined
      comparableLocal = compact ? { ...rest, locationConfig: compact } : rest
    }
    // Remote monitor configs that normalize to nothing are omitted, so a local `{}` matches.
    if (key === 'config' && (remoteVal === undefined || remoteVal === null) && comparableLocal && typeof comparableLocal === 'object' && Object.keys(comparableLocal).length === 0) continue
    // `emails` is a comma-separated string or an array: both mean the same list.
    if (resourceType === 'notificationProvider' && key === 'config') {
      comparableLocal = foldEmails(comparableLocal)
      comparableRemote = foldEmails(comparableRemote)
    }
    if (resourceType === 'monitor' && key === 'target') {
      comparableLocal = normalizeUrlTarget(comparableLocal)
      comparableRemote = normalizeUrlTarget(comparableRemote)
    }
    if (stableStringify(comparableLocal) !== stableStringify(comparableRemote)) {
      diffs.push(`${key}: ${JSON.stringify(redact({ type: local.type ?? remote.type, [key]: comparableRemote })[key])} -> ${JSON.stringify(redact({ type: local.type ?? remote.type, [key]: comparableLocal })[key])}`)
    }
  }
  return diffs
}

function foldEmails(config: unknown): unknown {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return config
  const { emails } = config as Record<string, unknown>
  const list = typeof emails === 'string' ? emails.split(',') : Array.isArray(emails) ? emails : undefined
  return list ? { ...config, emails: list.map((email) => String(email).trim()).filter(Boolean) } : config
}

/** The server stores http(s) targets as URL.toString() ("https://example.com" -> "https://example.com/"); fold both sides the same way. */
function normalizeUrlTarget(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    const url = new URL(value.trim())
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : value
  } catch {
    return value
  }
}

/** Tag names compare case-insensitively (the server matches them that way and keeps the stored spelling). */
function foldTags(tags: unknown[]): string[] {
  return [...new Set(tags.map((tag) => String(tag).trim().toLowerCase()))].sort()
}

function stripMaskedConfigFields(
  local: unknown,
  remote: unknown,
  maskedFields: string[],
): [unknown, unknown] {
  if (maskedFields.length === 0) return [local, remote]
  if (!local || typeof local !== 'object' || Array.isArray(local)) return [local, remote]
  if (!remote || typeof remote !== 'object' || Array.isArray(remote)) return [local, remote]

  const localConfig = { ...(local as Record<string, unknown>) }
  const remoteConfig = { ...(remote as Record<string, unknown>) }
  for (const field of maskedFields) {
    if (Object.prototype.hasOwnProperty.call(localConfig, field)) {
      localConfig[field] = '[local secret provided]'
      remoteConfig[field] = '[remote secret masked]'
    } else {
      delete localConfig[field]
      delete remoteConfig[field]
    }
  }

  return [localConfig, remoteConfig]
}

/** A deployed variable that is and stays a secret. The API never returns its value, so the config's one may be older and is never sent. */
export const keepsStoredSecret = ({ type, local, remote }: Pick<ResourceChange, 'type' | 'local' | 'remote'>): boolean =>
  type === 'variable' && remote?.raw.isSecret === true && local?.definition.isSecret === true

/** Says which stored secrets have a value in the config that was not compared or sent, and returns their names for `--json`. */
export function reportSecretsNotCompared(changes: ResourceChange[]): { secretsNotCompared?: string[] } {
  const names = changes.filter((change) => keepsStoredSecret(change) && String(change.local?.definition.value ?? '').trim()).map((change) => change.name)
  if (names.length === 0) return {}
  logger.info(`Secret values not compared or sent: ${names.join(', ')}. To change one, run \`supercheck var set <key> --secret --value-stdin\`.`)
  return { secretsNotCompared: names }
}

const MAX_KEPT_SHOWN = 10

/** Lists what exists only in the project and is left alone. */
export function formatKeptRemote(keptRemote: ResourceChange[]): void {
  if (keptRemote.length === 0) return
  logger.info(pc.gray(`  ? ${keptRemote.length} only in the project, not in your config (kept)`))
  for (const c of keptRemote.slice(0, MAX_KEPT_SHOWN)) logger.info(pc.gray(`    ? ${c.type}/${c.name} (${c.id})`))
  if (keptRemote.length > MAX_KEPT_SHOWN) logger.info(pc.gray(`    … and ${keptRemote.length - MAX_KEPT_SHOWN} more`))
  logger.info(pc.gray('    To manage them here, run `supercheck pull` (replaces local config edits). `--delete` removes them from the project.'))
}

/**
 * Format a change plan for display in the terminal. `keptRemote` lists what exists only in the project and is left alone.
 */
export function formatChangePlan(changes: ResourceChange[], keptRemote: ResourceChange[] = []): void {
  const creates = changes.filter((c) => c.action === 'create')
  const updates = changes.filter((c) => c.action === 'update')
  const deletes = changes.filter((c) => c.action === 'delete')
  const unchanged = changes.filter((c) => c.action === 'no-change')

  logger.newline()
  logger.header('Change Plan')
  logger.newline()

  if (creates.length > 0) {
    logger.info(pc.green(`  + ${creates.length} to create`))
    for (const c of creates) {
      logger.info(pc.green(`    + ${c.type}/${c.name}`))
    }
  }

  if (updates.length > 0) {
    logger.info(pc.yellow(`  ~ ${updates.length} to update`))
    for (const c of updates) {
      logger.info(pc.yellow(`    ~ ${c.type}/${c.name} (${c.id})`))
      if (c.details) {
        for (const d of c.details) {
          logger.info(pc.gray(`        ${d}`))
        }
      }
    }
  }

  if (deletes.length > 0) {
    logger.info(pc.red(`  - ${deletes.length} to delete`))
    for (const c of deletes) {
      logger.info(pc.red(`    - ${c.type}/${c.name} (${c.id})`))
    }
  }

  if (unchanged.length > 0) {
    logger.info(pc.gray(`  = ${unchanged.length} unchanged`))
  }

  formatKeptRemote(keptRemote)

  const notes = changes.flatMap((c) => (c.notes ?? []).map((n) => `${c.type}/${c.name}: ${n}`))
  if (notes.length > 0) {
    for (const n of notes) logger.info(pc.gray(`  note: ${n}`))
  }

  logger.newline()

  const totalChanges = creates.length + updates.length + deletes.length
  if (totalChanges === 0) {
    logger.success('No changes to deploy.')
  } else {
    logger.info(`${pc.bold(String(totalChanges))} change(s) detected.`)
  }
  logger.newline()
}
