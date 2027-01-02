import type { LocalResource, RemoteResource, ResourceChange } from './reconcile.js'
import { compactLocationConfig } from './location-config.js'
import { cronProblem, jobCronWarning } from './cron.js'
import { CLIError, ExitCode } from './errors.js'
import { logger } from './logger.js'
import { unknownLocationsMessage } from './locations.js'
import { alertThresholdProblems, keptByUpdate, mayBeStored, monitorDefinitionProblems, TARGET_REQUIRED } from './monitor-definition.js'
import { routingKeyFromEnv } from './pagerduty.js'
import { stepLinks } from './escalation-steps.js'
import { extractUuidFromFilename, normalizeTestRef } from './slug.js'
import { tagNameError } from './tag-validation.js'

type Definition = Record<string, unknown>
type JobType = 'playwright' | 'k6'
/** What a test reference points at, or undefined when that is not known here (the server then decides). */
type TestTypeOf = (ref: string) => JobType | undefined

const isRecord = (value: unknown): value is Definition => typeof value === 'object' && value !== null && !Array.isArray(value)
/** What an update leaves behind: the server keeps each field that is not sent, and an undefined one never is. */
const merged = (stored: unknown, own: unknown): Definition => ({
  ...(isRecord(stored) ? stored : {}),
  ...Object.fromEntries(Object.entries(isRecord(own) ? own : {}).filter(([, value]) => value !== undefined)),
})
const isBlank = (value: unknown): boolean => value === undefined || value === null || (typeof value === 'string' ? !value.trim() : Array.isArray(value) && value.length === 0)
const jobTypeOf = (definition: Definition): JobType => (definition.jobType === 'k6' ? 'k6' : 'playwright')
const testTypeFromPath: TestTypeOf = (ref) => (/\.k6\.[jt]s$/.test(ref) ? 'k6' : /\.pw\.[jt]s$/.test(ref) ? 'playwright' : undefined)

/** Alerts that are on need somewhere to go. */
function alertProblems(type: 'monitor' | 'job', stored: Definition | undefined, definition: Definition): string[] {
  const alert = merged(stored?.alertConfig, definition.alertConfig)
  // Deploy switches a monitor's alerts off when the config does not switch them on.
  if ((type === 'monitor' && isRecord(definition.alertConfig) ? definition.alertConfig : alert).enabled !== true) return []
  // Deploy defaults monitor failure alerts to on, but jobs keep omitted fields.
  const failureAlertsOff = type === 'job'
    ? alert.alertOnFailure === false && alert.alertOnTimeout !== true
    : isRecord(definition.alertConfig) && definition.alertConfig.alertOnFailure === false
  if (isBlank(alert.notificationProviders) && (alert.incidentEnabled === false || failureAlertsOff)) return ['alertConfig needs a notification provider in notificationProviders when alerts are on']
  // Omitted, alertOnFailure and alertOnRecovery are on. The stored warnings are not known here, so an update is left to the server.
  if (type === 'monitor' && !stored && alert.alertOnFailure === false && alert.alertOnRecovery === false && !alert.alertOnSslExpiration && !Object.values(isRecord(alert.warnings) ? alert.warnings : {}).includes(true)) return ['alertConfig needs alertOnFailure, alertOnRecovery, alertOnSslExpiration or a warning when alerts are on']
  if (type === 'job' && alert.alertOnFailure === false && !alert.alertOnSuccess && !alert.alertOnTimeout) return ['alertConfig needs alertOnFailure, alertOnSuccess or alertOnTimeout when alerts are on']
  return []
}

/** The rules the API applies to a job. `jobType` is the stored one on an update: the server never changes it. */
function jobProblems(definition: Definition, jobType: JobType, testTypeOf: TestTypeOf): string[] {
  const problems = alertThresholdProblems(definition.alertConfig)
  const tests = Array.isArray(definition.tests) ? definition.tests.map(String) : []
  const seen = new Set<string>()
  for (const ref of tests) {
    const identity = extractUuidFromFilename(ref)?.toLowerCase() ?? normalizeTestRef(ref)
    if (seen.has(identity)) problems.push(`test "${ref}" is listed twice`)
    seen.add(identity)
    const testType = testTypeOf(ref)
    if (testType && testType !== jobType) problems.push(`test "${ref}" is a ${testType} test, but the job's jobType is ${jobType}`)
  }
  if (jobType === 'k6' && tests.length > 1) problems.push('a k6 job runs exactly one test')
  return problems
}

const REQUIRED_PROVIDER_FIELDS: Record<string, string[]> = {
  email: ['emails'], slack: ['webhookUrl'], webhook: ['url'], telegram: ['botToken', 'chatId'], discord: ['discordWebhookUrl'], teams: ['teamsWebhookUrl'],
}
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
/** The addresses of an email provider, read as the server does: a list is joined first, and blanks are dropped. */
const addresses = (emails: unknown): string[] => String(emails ?? '').split(',').map((email) => email.trim()).filter(Boolean)

/** Wrong values in a notification provider's config. The values can be credentials, so no message repeats one. */
function providerProblems({ type, config }: Definition): string[] {
  const fields = isRecord(config) ? config : {}
  if (type === 'email') {
    const texts = [fields.emails ?? ''].flat().every((item) => typeof item === 'string')
    return texts && addresses(fields.emails).every((email) => EMAIL.test(email)) ? [] : ['config.emails must be valid email addresses']
  }
  if (type === 'telegram') return []
  return (REQUIRED_PROVIDER_FIELDS[String(type)] ?? []).filter((field) => !isBlank(fields[field])).flatMap((field) => {
    let protocol = ''
    let path = ''
    try { ({ protocol, pathname: path } = new URL(String(fields[field]))) } catch { /* reported below */ }
    // As the server does: a Discord webhook needs its id and its token.
    if (type === 'discord' && protocol === 'https:' && !/^\/api\/(v\d+\/)?webhooks\/[^/]+\/[^/]+/.test(path)) return [`config.${field} must be a webhook address, like https://discord.com/api/webhooks/...`]
    // A self-hosted server may allow plain http, but only for a generic webhook.
    return protocol === 'https:' || (type === 'webhook' && protocol === 'http:') ? [] : [`config.${field} must be an https:// URL`]
  })
}

/**
 * A value that the API needs and the config leaves empty, usually because an environment variable is not set.
 * Only a real deploy needs it, so a preview without the secrets still works. A stored provider keeps what is left out.
 */
export function missingValue({ type, name, definition }: Pick<LocalResource, 'type' | 'name' | 'definition'>, stored = false): string | null {
  if (stored && type !== 'notificationProvider') return null
  if (type === 'variable' && definition.isSecret === true && isBlank(definition.value)) return `Secret variable "${name}" has no value. Set its environment variable before deploying.`
  if (type !== 'notificationProvider') return null
  const config = isRecord(definition.config) ? definition.config : {}
  const unset = (field: string) => (field === 'emails' ? addresses(config.emails).length === 0 : isBlank(config[field]))
  const missing = (REQUIRED_PROVIDER_FIELDS[String(definition.type)] ?? []).filter((field) => unset(field) && !(stored && config[field] === undefined))
  if (stored) return missing.length > 0 ? `Notification provider "${name}": ${missing.map((field) => `config.${field}`).join(' and ')} is empty. Set a value, or leave it out to keep the stored one.` : null
  if (config.preset === 'pagerduty') {
    return config.bodyTemplate || routingKeyFromEnv() ? null : `PagerDuty provider "${name}" needs its routing key to be created: set PAGERDUTY_ROUTING_KEY for this deploy, or create it with notification create --type pagerduty.`
  }
  return missing.length > 0 ? `Notification provider "${name}" needs ${missing.map((field) => `config.${field}`).join(' and ')} to be created.` : null
}

/**
 * What can be said about one resource of the config without the server. One that is `deployed` already may hold a value
 * from before a rule existed, which the server keeps: that is a warning.
 */
export function offlineProblems({ type, name, definition }: Pick<LocalResource, 'type' | 'name' | 'definition'>, deployed: boolean): { problems: string[]; warnings: string[] } {
  const problems: string[] = []
  const warnings: string[] = []
  const label = (problem: string) => `${type}/${name}: ${problem}`
  const report = (found: string[]) => (deployed ? warnings : problems).push(...found.map(label))
  if (type === 'monitor') {
    // A deployed monitor keeps the target or config that is left out here.
    const kept = (problem: string) => deployed && ((definition.target === undefined && problem === TARGET_REQUIRED) || (definition.config === undefined && problem.startsWith('config.')))
    const found = monitorDefinitionProblems(definition).filter((problem) => !kept(problem))
    problems.push(...found.filter((problem) => !mayBeStored(problem)).map(label))
    report(found.filter(mayBeStored))
  }
  if (type === 'notificationProvider') report(providerProblems(definition))
  if ((type === 'monitor' || type === 'job') && !deployed) report(alertProblems(type, undefined, definition))
  if (type === 'job') {
    // Without a jobType in the config, only the server knows the type of a deployed job.
    report(jobProblems(definition, jobTypeOf(definition), deployed && !definition.jobType ? () => undefined : testTypeFromPath))
    const cron = cronProblem(definition.cronSchedule)
    if (cron && deployed) warnings.push(jobCronWarning(name, String(definition.cronSchedule))!)
    else if (cron) problems.push(label(`cronSchedule ${cron}`))
  }
  if (type === 'requirement' && Array.isArray(definition.tags)) {
    for (const tag of definition.tags) {
      const error = tagNameError(String(tag))
      if (error) warnings.push(label(`tag "${String(tag)}": ${error}.`))
    }
  }
  const missing = missingValue({ type, name, definition }, deployed)
  if (missing) warnings.push(missing)
  return { problems, warnings }
}

/**
 * Every rule the API is known to apply to the resources this deploy writes, checked before the first write. An old
 * problem of the stored monitor is left out when the server keeps accepting it.
 */
export function changeProblems(changes: ResourceChange[], remote: RemoteResource[], locationCodes?: string[]): string[] {
  const locals = changes.filter((change) => change.local && change.type === 'test')
  const remoteTests = new Map(remote.filter((item) => item.type === 'test').map((item) => [item.id, item]))
  const testTypeOf: TestTypeOf = (ref) => {
    const id = extractUuidFromFilename(ref)
    const local = locals.find((test) => (id ? test.id === id : normalizeTestRef(test.name) === normalizeTestRef(ref)))
    const known = local?.local ?? remoteTests.get(id ?? '')
    if (!known) return testTypeFromPath(ref)
    return ('definition' in known ? known.definition : known.raw).testType === 'k6' ? 'k6' : 'playwright'
  }
  const tags = new Set([...remote, ...changes].filter((item) => item.type === 'tag').map((item) => item.name.toLowerCase()))
  return changes.filter((change) => change.local && (change.action === 'create' || change.action === 'update')).flatMap((change) => {
    const definition = change.local!.definition
    const stored = change.action === 'update' ? change.remote?.raw : undefined
    const problems: string[] = []
    if (change.type === 'monitor') {
      if (stored?.type && definition.type && (stored.type === 'heartbeat') !== (definition.type === 'heartbeat')) problems.push(`type cannot change from ${String(stored.type)} to ${String(definition.type)}. Create a new monitor instead`)
      else problems.push(...monitorDefinitionProblems(merged(stored, definition), stored).filter((problem) => !stored || !keptByUpdate(problem, definition, stored)))
      const codes = selectedLocations(definition)
      const unknown = locationCodes && codes && String(codes) !== String(selectedLocations(stored)) ? unknownLocationsMessage(codes, locationCodes) : null
      if (unknown) problems.push(unknown)
    }
    if ((change.type === 'monitor' || change.type === 'job') && isRecord(definition.alertConfig)) problems.push(...alertProblems(change.type, stored, definition))
    if (change.type === 'job') {
      const cron = cronProblem(definition.cronSchedule)
      if (cron) problems.push(`cronSchedule ${cron}`)
      // The server ignores a new jobType, so the change would come back on every deploy.
      if (stored && definition.jobType && definition.jobType !== jobTypeOf(stored)) problems.push(`jobType cannot change from ${jobTypeOf(stored)} to ${String(definition.jobType)}. Create a new job instead`)
      else problems.push(...jobProblems(definition, jobTypeOf(stored ?? definition), testTypeOf))
    }
    if (change.type === 'onCallSchedule' && Array.isArray(definition.memberIds) && definition.memberIds.length === 0) problems.push('memberIds needs at least one person')
    if (change.type === 'notificationProvider') problems.push(...providerProblems(definition))
    if (change.type === 'requirement' && Array.isArray(definition.tags)) {
      const kept = new Set((Array.isArray(stored?.tags) ? stored.tags : []).map((tag) => String(tag).toLowerCase()))
      for (const tag of definition.tags.map(String)) {
        const error = tagNameError(tag)
        if (error && !tags.has(tag.toLowerCase()) && !kept.has(tag.toLowerCase())) problems.push(`tag "${tag}": ${error}`)
      }
    }
    return problems.map((problem) => `${change.type}/${change.name}: ${problem}`)
  })
}

/** The location codes a monitor is set to run from, or undefined when it uses the default. */
export function selectedLocations(definition: Definition | undefined): string[] | undefined {
  const config = isRecord(definition?.config) ? definition.config : {}
  const selection = isRecord(config.locationConfig) ? compactLocationConfig(config.locationConfig) : undefined
  return selection && (selection.locations as unknown[]).map(String)
}

export type RefType = 'test' | 'monitor' | 'notificationProvider' | 'onCallSchedule'

/** The notification providers a monitor or job alerts, the test a synthetic monitor runs, and what an escalation policy pages. */
export function linksOf(type: string, definition: Definition = {}): Array<[RefType, string]> {
  if (type === 'escalationPolicy') return stepLinks(definition)
  if (type !== 'monitor' && type !== 'job') return []
  const { notificationProviders } = (definition.alertConfig ?? {}) as { notificationProviders?: unknown }
  const { testId } = (definition.config ?? {}) as { testId?: unknown }
  return [
    ...(Array.isArray(notificationProviders) ? notificationProviders.map((ref): [RefType, string] => ['notificationProvider', String(ref)]) : []),
    ...(type === 'monitor' && definition.type === 'synthetic_test' && typeof testId === 'string' ? [['test', testId] as [RefType, string]] : []),
  ]
}

/** Logs every problem and stops, so one run shows all there is to fix. */
export function failOnProblems(problems: string[], warnings: string[] = []): void {
  if (problems.length === 0) return
  for (const problem of problems) logger.error(problem)
  const kind = problems.every((problem) => problem.startsWith('monitor/')) ? 'monitor' : 'config'
  throw new CLIError(`Validation failed for ${problems.length} ${kind} problem(s).`, ExitCode.ConfigError, { problems, ...(warnings.length > 0 ? { warnings } : {}) })
}
