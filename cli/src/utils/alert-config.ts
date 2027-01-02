/** Warning kinds that are on when unset (app/src/lib/alerts/warning-kinds.ts `defaultOn`); every other kind is off. */
const WARNINGS_ON_BY_DEFAULT = new Set(['mcp_tools_changed', 'mcp_slow', 'ai_slow_first_token', 'ai_model_changed', 'ai_tokens_high', 'agent_run_failed', 'location_stale'])

export function warningDefault(kind: string): boolean {
  return WARNINGS_ON_BY_DEFAULT.has(kind)
}

/**
 * Normalize an alertConfig object by removing server defaults.
 * Mirrors the stripping logic in pull.ts buildMonitorDefinitions/buildJobDefinitions.
 */
export function normalizeAlertConfig(alert: Record<string, unknown>, monitorType?: unknown): Record<string, unknown> | undefined {
  const normalized = { ...alert }

  // Remove empty/default values. The server trims a monitor's message before it stores it.
  if (typeof normalized.customMessage === 'string') normalized.customMessage = normalized.customMessage.trim()
  if (normalized.customMessage === '' || normalized.customMessage === null) delete normalized.customMessage
  // The server trims the link before it stores it.
  if (typeof normalized.runbookUrl === 'string') normalized.runbookUrl = normalized.runbookUrl.trim()
  if (normalized.runbookUrl === '' || normalized.runbookUrl === null) delete normalized.runbookUrl
  if (normalized.failureThreshold === monitorAlertDefaults(monitorType).failureThreshold) delete normalized.failureThreshold
  if (normalized.recoveryThreshold === 1) delete normalized.recoveryThreshold

  // Remove flags at their server default: failure and recovery alerts are on unless turned off, the rest are off.
  for (const key of ['alertOnFailure', 'alertOnRecovery']) {
    if (normalized[key] === true) delete normalized[key]
  }
  for (const key of ['alertOnSslExpiration', 'alertOnSuccess', 'alertOnTimeout']) {
    if (normalized[key] === false) delete normalized[key]
  }

  // Remove empty notificationProviders array
  if (Array.isArray(normalized.notificationProviders) && (normalized.notificationProviders as string[]).length === 0) {
    delete normalized.notificationProviders
  }

  // An unset warning takes its kind's default, so only toggles that differ from it round-trip.
  if (normalized.warnings && typeof normalized.warnings === 'object') {
    const on = Object.entries(normalized.warnings as Record<string, unknown>).filter(([kind, value]) => typeof value === 'boolean' && value !== warningDefault(kind))
    if (on.length > 0) normalized.warnings = Object.fromEntries(on)
    else delete normalized.warnings
  }

  return Object.keys(normalized).length > 0 ? normalized : undefined
}

/** Monitor alert fields kept as stored when a config omits them: the server's effective default is not a single value. */
const MONITOR_KEEP_STORED = ['notificationProviders', 'incidentEnabled', 'autoResolveIncident', 'incidentSeverity', 'runbookUrl']

/**
 * Monitor alert fields at their default, the values normalizeAlertConfig strips; deploy sends these for fields a
 * config omits so the server's stored value does not linger. The failure threshold default follows the server's create default (2 for MCP monitors).
 * Channels, incident toggles and severity are not here: omitted means keep what is stored.
 */
export function monitorAlertDefaults(monitorType?: unknown): Record<string, unknown> {
  return {
    enabled: false,
    alertOnFailure: true,
    alertOnRecovery: true,
    alertOnSslExpiration: false,
    failureThreshold: monitorType === 'mcp_server' ? 2 : 1,
    recoveryThreshold: 1,
    customMessage: '',
  }
}

/**
 * A local alertConfig as the server would store it after an update, then stripped like the remote copy, for diffing only.
 * Jobs keep a stored field the config omits. Monitor configs are declarative: an omitted flag, threshold or warning means its
 * default, and deploy sends those defaults on update (the server would otherwise keep the stored value); channels and incident
 * fields keep the stored value. The deploy payload keeps the user's original values so an explicit `false` is still sent.
 */
export function normalizeLocalAlertConfig(alert: Record<string, unknown>, remote: unknown, resourceType?: string, monitorType?: unknown): Record<string, unknown> | undefined {
  const stored = remote && typeof remote === 'object' ? remote as Record<string, unknown> : undefined
  if (resourceType === 'job' && stored) return normalizeAlertConfig({ ...stored, ...alert })
  if (resourceType === 'monitor') {
    const kept = Object.fromEntries(MONITOR_KEEP_STORED.filter((key) => alert[key] === undefined && stored?.[key] !== undefined).map((key) => [key, stored![key]]))
    const defined = Object.fromEntries(Object.entries(alert).filter(([, value]) => value !== undefined))
    return normalizeAlertConfig({ ...monitorAlertDefaults(monitorType), ...kept, ...defined, enabled: Boolean(alert.enabled) }, monitorType)
  }
  return normalizeAlertConfig({ ...alert, enabled: Boolean(alert.enabled) })
}
