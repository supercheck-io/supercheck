import { alertConfigSchema, jobDefinitionSchema, monitorDefinitionSchema, notificationProviderDefinitionSchema, requirementDefinitionSchema, statusPageDefinitionSchema } from '../config/schema.js'

type Parser = { safeParse(input: unknown): { success: boolean } }
type Check = { field: string; value: (def: Record<string, unknown>) => unknown; schema: Parser; reason?: string }

const severity: Check = {
  field: 'alertConfig.incidentSeverity',
  value: (def) => (def.alertConfig as { incidentSeverity?: unknown } | undefined)?.incidentSeverity,
  schema: alertConfigSchema.shape.incidentSeverity,
}

/**
 * Fields that keep a resource out of the config: closed enums the config loader checks (taken from the loader's own zod
 * schema), and a test with no script. A server value outside them (a monitor type added after this CLI shipped, an
 * empty script) cannot be in the config. Field names match both the pulled definition and the normalized remote
 * resource, so `pull` and `reconcile` judge the same resource the same way.
 */
const CHECKS: Record<string, Check[]> = {
  monitor: [{ field: 'type', value: (def) => def.type, schema: monitorDefinitionSchema.shape.type }, severity],
  job: [{ field: 'jobType', value: (def) => def.jobType, schema: jobDefinitionSchema.shape.jobType }, severity],
  notificationProvider: [{ field: 'type', value: (def) => def.type, schema: notificationProviderDefinitionSchema.shape.type }],
  statusPage: [{ field: 'status', value: (def) => def.status, schema: statusPageDefinitionSchema.shape.status }],
  requirement: [{ field: 'priority', value: (def) => def.priority, schema: requirementDefinitionSchema.shape.priority }],
  // A test's script is a file locally, and pull skips one with no script content, so it is never in the config.
  // The normalized remote script is '' or absent for an empty script (see `normalizeRemoteRaw`).
  test: [{ field: 'script', value: (def) => def.script, schema: { safeParse: (input) => ({ success: typeof input === 'string' && input.trim() !== '' }) }, reason: 'it has no script content, so pull cannot write it to a test file.' }],
}

/** The first field of a resource this CLI cannot write to config, or undefined when every checked field is accepted. */
export function unsupportedField(kind: string, def: Record<string, unknown>): { field: string; value: string; reason?: string } | undefined {
  for (const check of CHECKS[kind] ?? []) {
    const value = check.value(def)
    // An absent optional value (no alert severity) is fine; the schema decides whether absence is allowed.
    if (!check.schema.safeParse(value).success) return { field: check.field, value: String(value ?? ''), reason: check.reason }
  }
  return undefined
}
