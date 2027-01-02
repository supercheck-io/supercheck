import { posix } from 'node:path'
import { z } from 'zod'
import { unknownMonitorConfigKeyMessage, unknownMonitorConfigKeys } from '../utils/monitor-config-keys.js'
import { tagColorError, tagNameError } from '../utils/tag-validation.js'
import { variableKeyError } from '../utils/variable-validation.js'

// --- Leaf schemas ---

export const tagDefinitionSchema = z.object({
  /** Database UUID. Present for existing resources, omitted for new ones. */
  id: z.string().guid().optional(),
  // 100 is the column limit; new tags get the stricter API rules below.
  name: z.string().min(1).max(100),
  color: z.string().optional(),
}).strict()
  .superRefine((tag, ctx) => {
    // Pulled tags (with an id) may predate the API's name and colour rules and must still round-trip; new tags follow them.
    if (tag.id !== undefined) return
    const nameError = tagNameError(tag.name)
    if (nameError) ctx.addIssue({ code: 'custom', path: ['name'], message: nameError })
    const colorError = tagColorError(tag.color)
    if (colorError) ctx.addIssue({ code: 'custom', path: ['color'], message: colorError })
  })

export const variableDefinitionSchema = z.object({
  /** Database UUID. Present for existing resources, omitted for new ones. */
  id: z.string().guid().optional(),
  key: z.string(),
  value: z.string().max(10000, 'Value must be at most 10,000 characters'),
  isSecret: z.boolean().default(false),
  description: z.string().max(300, 'Description must be at most 300 characters').optional(),
}).strict()
  .superRefine((variable, ctx) => {
    const keyError = variableKeyError(variable.key)
    if (keyError) ctx.addIssue({ code: 'custom', path: ['key'], message: keyError })
    // An empty secret value means "keep the stored value" (deploy never sends it); every other value is required.
    if (variable.value.length === 0 && !variable.isSecret) ctx.addIssue({ code: 'custom', path: ['value'], message: 'Value must be 1–10000 characters' })
  })

export const notificationProviderDefinitionSchema = z.object({
  /** Database UUID. Present for existing resources, omitted for new ones. */
  id: z.string().guid().optional(),
  name: z.string().min(1).max(255),
  type: z.enum(['email', 'slack', 'webhook', 'telegram', 'discord', 'teams']),
  config: z.record(z.string(), z.unknown()),
}).strict()

// --- Alert Config ---

/** Base alert configuration shared by monitors and jobs. */
export const alertConfigSchema = z.object({
  enabled: z.boolean().optional(),
  notificationProviders: z.array(z.string()).optional(),
  alertOnFailure: z.boolean().optional(),
  alertOnSuccess: z.boolean().optional(),
  alertOnTimeout: z.boolean().optional(),
  alertOnRecovery: z.boolean().optional(),
  alertOnSslExpiration: z.boolean().optional(),
  failureThreshold: z.number().int().positive().optional(),
  recoveryThreshold: z.number().int().positive().optional(),
  customMessage: z.string().optional(),
  // Incidents: open one when this alerts (default on), its severity, and auto-resolve on recovery (default on).
  incidentEnabled: z.boolean().optional(),
  incidentSeverity: z.enum(['sev1', 'sev2', 'sev3', 'sev4']).optional(),
  autoResolveIncident: z.boolean().optional(),
  // "Open runbook" in alerts and on the incident: an https address; '' removes it.
  runbookUrl: z.string().optional(),
  // Warning-only alerts by kind (e.g. heartbeat_late): notify channels, never open an incident. Unset takes the kind's default.
  warnings: z.record(z.string(), z.boolean()).optional(),
}).passthrough()

/** Keys of monitor/job alertConfig blocks the schema does not know. They are kept (so pulled configs work) but never reach a known field. */
export function unknownAlertConfigKeys(config: { monitors?: Array<{ name: string; alertConfig?: object }>; jobs?: Array<{ name: string; alertConfig?: object }> }): string[] {
  const known = new Set(Object.keys(alertConfigSchema.shape))
  return [
    ...(config.monitors ?? []).map((item) => ['monitor', item] as const),
    ...(config.jobs ?? []).map((item) => ['job', item] as const),
  ].flatMap(([kind, item]) =>
    Object.keys(item.alertConfig ?? {}).filter((key) => !known.has(key)).map((key) => `${kind} "${item.name}": alertConfig.${key}`),
  )
}

// --- Playwright & k6 ---

export const DEFAULT_TEST_MATCH = { playwright: '_supercheck_/playwright/**/*.pw.ts', k6: '_supercheck_/k6/**/*.k6.ts' }

/** Where test files are looked for. A config without a `tests` section uses the defaults: "no patterns" would read as "no local tests", and `deploy --delete` would remove them all. */
export function testPatterns(config: { tests?: { playwright?: { testMatch?: string }; k6?: { testMatch?: string } } }): { playwright: string; k6: string } {
  return {
    // Normalized, because a leading `./` never matches the relative path of a file.
    playwright: posix.normalize(config.tests?.playwright?.testMatch ?? DEFAULT_TEST_MATCH.playwright),
    k6: posix.normalize(config.tests?.k6?.testMatch ?? DEFAULT_TEST_MATCH.k6),
  }
}

export const playwrightTestConfigSchema = z.object({
  testMatch: z.string().default(DEFAULT_TEST_MATCH.playwright),
  browser: z.enum(['chromium', 'firefox', 'webkit']).default('chromium'),
}).strict()

export const k6TestConfigSchema = z.object({
  testMatch: z.string().default(DEFAULT_TEST_MATCH.k6),
}).strict()

export const testsConfigSchema = z.object({
  playwright: playwrightTestConfigSchema.optional(),
  k6: k6TestConfigSchema.optional(),
}).strict()

// --- Monitors ---

export const monitorDefinitionSchema = z.object({
  /** Database UUID. Present for existing resources, omitted for new ones. */
  id: z.string().guid().optional(),
  name: z.string().min(1).max(255),
  description: z.string().optional(),
  type: z.enum(['http_request', 'website', 'ping_host', 'port_check', 'synthetic_test', 'heartbeat', 'mcp_server']),
  /** Not used by `heartbeat` monitors (the job calls their ping URL). */
  target: z.string().optional(),
  /** Check interval; for `heartbeat` the expected ping interval (up to 44640 = 31 days). Grace: config.heartbeat.graceMinutes. */
  frequencyMinutes: z.number().int().positive().optional(),
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).superRefine((config, ctx) => {
    const unknown = unknownMonitorConfigKeys(config)
    if (unknown.length > 0) ctx.addIssue({ code: 'custom', message: unknownMonitorConfigKeyMessage(unknown) })
  }).optional(),
  alertConfig: alertConfigSchema.optional(),
  tags: z.array(z.string()).max(10).optional(),
}).strict()

// --- Jobs ---

export const jobDefinitionSchema = z.object({
  /** Database UUID. Present for existing resources, omitted for new ones. */
  id: z.string().guid().optional(),
  name: z.string().min(1).max(255),
  description: z.string().max(2000).optional(),
  jobType: z.enum(['playwright', 'k6']).optional(),
  tests: z.array(z.string()).min(1).max(50),
  cronSchedule: z.string().optional(),
  // Jobs have no recovery alert (the server drops the key; `alertOnSuccess` covers a passing run), so drop it too and deploy shows no diff.
  alertConfig: alertConfigSchema.transform((alert) => {
    delete alert.alertOnRecovery
    return alert
  }).optional(),
}, {
  error: (issue) => {
    if (issue.code === 'unrecognized_keys' && issue.keys.includes('tags')) {
      const name = (issue.input as { name?: unknown } | undefined)?.name
      return `Jobs do not support tags; remove \`tags\` from job "${typeof name === 'string' ? name : '?'}"`
    }
    if (issue.code === 'unrecognized_keys' && issue.keys.includes('status')) {
      return 'Job `status` is runtime state and is not deployed; remove it from the config'
    }
    return undefined
  },
}).strict()

// --- Status Pages ---

/** Mirrors the server's support contact rule: empty (clears it), an email address, or an http(s)/mailto URL. */
function isSupportContact(value: string): boolean {
  const isEmail = (text: string) => z.string().email().safeParse(text.trim()).success
  if (value === '' || isEmail(value)) return true
  try {
    const url = new URL(value)
    if (url.protocol === 'mailto:') return isEmail(decodeURIComponent(url.pathname))
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

export const statusPageComponentDefinitionSchema = z.object({
  /** Database UUID. Present for existing resources, omitted for new ones. */
  id: z.string().guid().optional(),
  name: z.string().min(1).max(255),
  description: z.string().max(2000).optional(),
  monitors: z.array(z.string()).max(100).optional(),
  position: z.number().int().min(0).max(1000).optional(),
}).strict()

const hexColor = z.string().regex(/^#(?:[0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/, 'Expected a #RGB or #RRGGBB hex color')

const isValidTimeZone = (zone: string): boolean => {
  if (!zone || zone.length > 64) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

export const statusPageBrandingSchema = z.object({
  bodyBackgroundColor: hexColor.optional(),
  fontColor: hexColor.optional(),
  lightFontColor: hexColor.optional(),
  greens: hexColor.optional(),
  yellows: hexColor.optional(),
  oranges: hexColor.optional(),
  blues: hexColor.optional(),
  reds: hexColor.optional(),
  borderColor: hexColor.optional(),
  graphColor: hexColor.optional(),
  linkColor: hexColor.optional(),
  noData: hexColor.optional(),
}).strict()

/** No defaults: an absent flag means "leave the remote value alone". */
export const statusPageNotificationsSchema = z.object({
  allowPageSubscribers: z.boolean().optional(),
  allowEmailSubscribers: z.boolean().optional(),
  allowWebhookSubscribers: z.boolean().optional(),
  allowSlackSubscribers: z.boolean().optional(),
  allowIncidentSubscribers: z.boolean().optional(),
  allowRssFeed: z.boolean().optional(),
}).strict()

export const statusPageDefinitionSchema = z.object({
  /** Database UUID. Present for existing resources, omitted for new ones. */
  id: z.string().guid().optional(),
  name: z.string().min(1).max(255),
  /** Read-only: written by `pull`, never compared and never sent (the server generates it). */
  subdomain: z.string().optional(),
  /** The name before the status page domain. "" goes back to the generated subdomain. The server has the list of reserved names. */
  address: z.string().regex(/^$|^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/, 'Expected 3 to 40 lowercase letters, numbers or hyphens, such as "acme-status"').optional(),
  status: z.enum(['draft', 'published', 'archived']).optional(),
  description: z.string().max(2000).optional(),
  headline: z.string().max(255).optional(),
  supportUrl: z.string().trim().max(500).refine(isSupportContact, 'Expected an email address or an http(s)/mailto URL').optional(),
  language: z.string().regex(/^[a-z]{2,3}(-[A-Z]{2})?$/, 'Expected a language code such as "en" or "pt-BR"').optional(),
  timezone: z.string().max(50).refine((value) => !value || isValidTimeZone(value), 'Unknown time zone').optional(),
  customDomain: z.string().max(255).regex(/^$|^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/, 'Expected a domain such as status.example.com').optional(),
  components: z.array(statusPageComponentDefinitionSchema).optional(),
  branding: statusPageBrandingSchema.optional(),
  notifications: statusPageNotificationsSchema.optional(),
}).strict()

// --- Requirements ---

export const requirementDefinitionSchema = z.object({
  /** Database UUID. Present for existing resources, omitted for new ones. */
  id: z.string().guid().optional(),
  title: z.string().trim().min(1).max(500),
  description: z.string().optional(),
  /** "" clears it. */
  priority: z.enum(['low', 'medium', 'high']).or(z.literal('')).optional(),
  tags: z.array(z.string().trim().min(1).max(50)).max(10).optional(),
  externalId: z.string().max(255).optional(),
  /** "" clears it. http(s) only, like the server (app/src/lib/requirements/http-url-schema.ts). */
  externalUrl: z.string().url().refine((v) => /^https?:\/\//i.test(v), 'URL must start with http:// or https://').or(z.literal('')).optional(),
  /** Linked tests, referenced the same way as a job's `tests` (file path or UUID). */
  tests: z.array(z.string()).max(100).optional(),
}).strict()

// --- On-call ---

const idSchema = z.string().guid().toLowerCase()
const allDifferent = (ids: string[]) => new Set(ids).size === ids.length

export const onCallScheduleDefinitionSchema = z.object({
  /** Database UUID. Present for existing resources, omitted for new ones. */
  id: idSchema.optional(),
  name: z.string().trim().min(1).max(100),
  timezone: z.string().trim().min(1).max(64).refine(isValidTimeZone, 'Unknown time zone'),
  rotation: z.enum(['daily', 'weekly']),
  handoffTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected HH:MM'),
  /** Weekly only: 0 is Sunday. */
  handoffWeekday: z.number().int().min(0).max(6).optional(),
  /** User ids in the order they take over (`supercheck on-call people`). Can be empty in a pulled config: everyone in it has left. A deploy that would change such a schedule is refused. */
  memberIds: z.array(idSchema).max(50).refine(allDifferent, 'List each person once'),
}).strict().refine((schedule) => (schedule.rotation === 'weekly') === (schedule.handoffWeekday !== undefined), {
  path: ['handoffWeekday'], error: 'A weekly rotation needs handoffWeekday, and a daily one cannot have it',
})

export const escalationPolicyDefinitionSchema = z.object({
  /** Database UUID. Present for existing resources, omitted for new ones. */
  id: idSchema.optional(),
  name: z.string().trim().min(1).max(100),
  steps: z.array(z.discriminatedUnion('targetType', [
    /** `targetId`: the UUID, or the name of a schedule or notification provider in this config. `next`: the next person in turn, after a step that pages the same schedule. */
    z.object({ targetType: z.literal('schedule'), targetId: z.string().trim().min(1), waitMinutes: z.number().int().min(1).max(1440), next: z.literal(true).optional() }).strict(),
    z.object({ targetType: z.literal('channel'), targetId: z.string().trim().min(1), waitMinutes: z.number().int().min(1).max(1440) }).strict(),
    z.object({ targetType: z.literal('user'), targetId: idSchema, waitMinutes: z.number().int().min(1).max(1440) }).strict(),
  ])).min(1).max(5),
  /** How many more times all steps run when nobody acknowledges. */
  repeatCount: z.number().int().min(0).max(5).optional(),
  /** Minutes until whoever acknowledged is asked if they are still on it. Null never asks. */
  askAgainMinutes: z.literal([30, 60, 120, 240]).nullable().optional(),
  /** Call people who don't answer a SEV1 or SEV2 page. Left out keeps what the server has. */
  callUnanswered: z.boolean().optional(),
  /** Use it for every incident whose service has no policy of its own. */
  wholeProject: z.boolean().optional(),
  serviceIds: z.array(idSchema).max(500).refine(allDifferent, 'List each service once').optional(),
}).strict()

// --- Project, API, Defaults ---

export const projectConfigSchema = z.object({
  organization: z.string().min(1),
  project: z.string().min(1),
}).strict()

export const apiConfigSchema = z.object({
  baseUrl: z.string().url().default('https://app.supercheck.io'),
}).strict()

export const defaultsConfigSchema = z.object({
  runLocation: z.string().optional(),
  timeout: z.number().int().positive().optional(),
}).strict()

// --- Root config ---

export const supercheckConfigSchema = z.object({
  schemaVersion: z.literal('1.0'),
  project: projectConfigSchema,
  api: apiConfigSchema.optional(),
  defaults: defaultsConfigSchema.optional(),
  tests: testsConfigSchema.optional(),
  // Inline arrays only: glob discovery is not implemented, and a string would be ignored (and plan remote deletions).
  monitors: z.array(monitorDefinitionSchema, { error: 'monitors must be an inline array; glob patterns are not supported' }).optional(),
  statusPages: z.array(statusPageDefinitionSchema, { error: 'statusPages must be an inline array; glob patterns are not supported' }).optional(),
  jobs: z.array(jobDefinitionSchema).optional(),
  requirements: z.array(requirementDefinitionSchema).optional(),
  onCallSchedules: z.array(onCallScheduleDefinitionSchema).optional(),
  // A project and a service each use one policy; two claims would swap it back and forth on every deploy.
  escalationPolicies: z.array(escalationPolicyDefinitionSchema)
    .refine((policies) => policies.filter((policy) => policy.wholeProject).length <= 1, 'Only one escalation policy can have wholeProject: true')
    .refine((policies) => allDifferent(policies.flatMap((policy) => policy.serviceIds ?? [])), 'A service can be in the serviceIds of only one escalation policy')
    .optional(),
  notificationProviders: z.array(notificationProviderDefinitionSchema).optional(),
  variables: z.array(variableDefinitionSchema).optional(),
  tags: z.array(tagDefinitionSchema).optional(),
}).strict()

// --- Inferred types ---

export type AlertConfig = z.infer<typeof alertConfigSchema>
export type SupercheckConfig = z.infer<typeof supercheckConfigSchema>
export type SupercheckUserConfig = z.input<typeof supercheckConfigSchema>
export type ProjectConfig = z.infer<typeof projectConfigSchema>
export type ApiConfig = z.infer<typeof apiConfigSchema>
export type DefaultsConfig = z.infer<typeof defaultsConfigSchema>
export type TestsConfig = z.infer<typeof testsConfigSchema>
export type PlaywrightTestConfig = z.infer<typeof playwrightTestConfigSchema>
export type K6TestConfig = z.infer<typeof k6TestConfigSchema>
export type MonitorDefinition = z.infer<typeof monitorDefinitionSchema>
export type JobDefinition = z.infer<typeof jobDefinitionSchema>
export type RequirementDefinition = z.infer<typeof requirementDefinitionSchema>
export type OnCallScheduleDefinition = z.infer<typeof onCallScheduleDefinitionSchema>
export type EscalationPolicyDefinition = z.infer<typeof escalationPolicyDefinitionSchema>
export type StatusPageDefinition = z.infer<typeof statusPageDefinitionSchema>
export type StatusPageComponentDefinition = z.infer<typeof statusPageComponentDefinitionSchema>
export type NotificationProviderDefinition = z.infer<typeof notificationProviderDefinitionSchema>
export type VariableDefinition = z.infer<typeof variableDefinitionSchema>
export type TagDefinition = z.infer<typeof tagDefinitionSchema>

/** The kinds only some configs manage. A kind the config leaves out is never compared or pruned. */
export const managedKinds = (config: SupercheckConfig) => ({
  requirements: config.requirements !== undefined,
  onCallSchedules: config.onCallSchedules !== undefined,
  escalationPolicies: config.escalationPolicies !== undefined,
})
