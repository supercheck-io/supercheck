import { z } from 'zod'
import { heartbeatScheduleProblem } from './cron.js'
import { HEADER_NAME, validateExpectedStatus } from './monitor-flags.js'
import { unknownMonitorConfigKeyMessage, unknownMonitorConfigKeys } from './monitor-config-keys.js'

type Definition = Record<string, unknown>
const HTTP_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']
const SYNTHETIC_MIN_MINUTES = 5
const MIN_FREQUENCY_MINUTES = 1
const MAX_FREQUENCY_MINUTES = 1440
const HEARTBEAT_MAX_INTERVAL_MINUTES = 44640
const HEARTBEAT_MAX_GRACE_MINUTES = 1440
const MAX_TIMEOUT_SECONDS = 300
// What the API's sanitizer removes from a name (app/src/lib/input-sanitizer.ts); it refuses such a name and keeps any other "<...>".
const UNSAFE_NAME = /<(script|iframe|object|embed|form|input|svg|math|link|style|base|meta|applet)\b[^>]*>|\$\{[^}]*\}/i

const isRecord = (value: unknown): value is Definition => typeof value === 'object' && value !== null && !Array.isArray(value)

export const TARGET_REQUIRED = 'target is required'
// The host rule of the API (app/src/lib/monitor-validation.ts).
const HOSTNAME = /^(?=.{1,253}\.?$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.?$/
const TARGET_HOST = 'target must be a hostname or IP address, without https://, a port or a path'
const TARGET_NUMERIC = 'target ends in a number but is not a valid IPv4 address'
const TARGET_CREDENTIALS = 'target must not include a username or password. Set them in config.auth'
const MCP_TIMEOUT = 'config.timeoutSeconds must be from 5 to 60 for an MCP monitor'
const SSL_NEEDS_HTTPS = 'config.enableSslCheck needs an https:// target'
const PORT_NEEDS_PROTOCOL = 'config.protocol must be tcp or udp'
const TIMEOUT_LIMIT = `must be at most ${MAX_TIMEOUT_SECONDS} seconds`
const TIMEOUT_OVER_INTERVAL = 'must not exceed the check interval'
const SYNTHETIC_MINIMUM = `synthetic monitors can run no more often than every ${SYNTHETIC_MIN_MINUTES} minutes`
/** Rules that a monitor saved before they existed may break: the server keeps it as it is. */
export const mayBeStored = (problem: string): boolean =>
  [TARGET_HOST, TARGET_NUMERIC, TARGET_CREDENTIALS, MCP_TIMEOUT, SSL_NEEDS_HTTPS, PORT_NEEDS_PROTOCOL, SYNTHETIC_MINIMUM].includes(problem) || problem.endsWith(TIMEOUT_LIMIT) || problem.includes(TIMEOUT_OVER_INTERVAL) || problem.startsWith('config.locationConfig.')

/** The API's rule for the runbook link (app/src/lib/runbook-url.ts); empty means none. */
export function runbookUrlProblem(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  const value = typeof raw === 'string' ? raw.trim() : undefined
  if (value === '') return undefined
  if (value && value.replace(/[()|]/g, '%00').length <= 500 && /^https:\/\/[^\s<>"\\\p{Cc}\p{Cf}\p{Cs}]+$/iu.test(value)) {
    try {
      const url = new URL(value)
      if (!url.username && !url.password) return undefined
    } catch { /* reported below */ }
  }
  return 'alertConfig.runbookUrl must be an https:// address of at most 500 characters, without a username or password'
}

/** Alert thresholds and runbook link of a monitor or a job. */
export function alertThresholdProblems(alertConfig: unknown): string[] {
  const alert = isRecord(alertConfig) ? alertConfig : {}
  const runbook = runbookUrlProblem(alert.runbookUrl)
  return [...(runbook ? [runbook] : []), ...['failureThreshold', 'recoveryThreshold'].filter((key) => {
    const value = alert[key] ?? undefined
    return value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100)
  }).map((key) => `alertConfig.${key} must be an integer from 1 to 100`)]
}

const timeoutOf = (def: Definition | undefined): number => (isRecord(def?.config) && typeof def.config.timeoutSeconds === 'number' ? def.config.timeoutSeconds : 0)
/** Seconds by which a check may outlast its interval. */
const timeoutExcess = (def: Definition | undefined): number => (typeof def?.frequencyMinutes === 'number' ? timeoutOf(def) - def.frequencyMinutes * 60 : 0)

// As in app/src/lib/monitor-validation.ts.
const FORBIDDEN_KEY_HEADERS = new Set(['host', 'content-length', 'content-type', 'accept', 'transfer-encoding', 'connection', 'cookie', 'mcp-session-id', 'mcp-protocol-version', 'mcp-method', 'mcp-name'])

/** What an MCP monitor cannot do without. The API checks the optional settings of `config.mcp`. */
function mcpProblem(mcp: unknown): string | undefined {
  if (mcp === undefined || mcp === null) return 'config.mcp is required for an MCP monitor, at least { auth: { type: "none" } }'
  if (!isRecord(mcp)) return 'config.mcp must be an object'
  if (!isRecord(mcp.auth)) return 'config.mcp.auth is required, for example { type: "none" }'
  const { type, secretKey, headerName, ...unknown } = mcp.auth
  if (Object.keys(unknown).length > 0) return `config.mcp.auth has unknown keys: ${Object.keys(unknown).join(', ')}`
  if (type === 'none') return secretKey === undefined && headerName === undefined ? undefined : 'config.mcp.auth.type must be bearer or header when secretKey or headerName is set'
  if (type !== 'bearer' && type !== 'header') return 'config.mcp.auth.type must be none, bearer or header'
  if (typeof secretKey !== 'string' || !secretKey.trim()) return `config.mcp.auth.secretKey is required for the login type ${type}: the name of a project secret`
  if (secretKey.trim().length > 255) return 'config.mcp.auth.secretKey must be at most 255 characters'
  if (type === 'bearer') return headerName === undefined ? undefined : 'config.mcp.auth.headerName is only used with the login type header'
  if (typeof headerName !== 'string' || !headerName) return 'config.mcp.auth.headerName is required for the login type header'
  if (!/^[A-Za-z0-9-]{1,64}$/.test(headerName)) return 'config.mcp.auth.headerName must be a valid header name'
  return FORBIDDEN_KEY_HEADERS.has(headerName.toLowerCase()) ? `config.mcp.auth.headerName must not be ${headerName}` : undefined
}

/**
 * Offline checks of a monitor from `supercheck.config.ts`: the rules the API enforces that need no network. `stored` is
 * the deployed monitor, whose timeout may already be over a limit. Returns one message per problem. A rule here must
 * never be stricter than the API's (app/src/lib/monitor-validation.ts and monitor-write.ts): it would block a deploy that works.
 */
export function monitorDefinitionProblems(def: Definition, stored?: Definition): string[] {
  const problems: string[] = []
  const type = typeof def.type === 'string' ? def.type : ''
  const target = typeof def.target === 'string' ? def.target : ''
  const config = isRecord(def.config) ? def.config : {}
  const name = typeof def.name === 'string' ? def.name : ''

  const unknownKeys = unknownMonitorConfigKeys(config)
  if (unknownKeys.length > 0) problems.push(unknownMonitorConfigKeyMessage(unknownKeys))

  if ([...name].some((char) => { const code = char.charCodeAt(0); return code < 32 || code === 127 || code === 0x85 || code === 0x2028 || code === 0x2029 })) problems.push('name must not contain control characters or line breaks')
  else if (UNSAFE_NAME.test(name)) problems.push('name must not contain HTML tags or ${...} expressions')

  if (type !== 'heartbeat' && type !== 'synthetic_test' && !target.trim()) problems.push(TARGET_REQUIRED)
  if (target && (type === 'http_request' || type === 'website' || type === 'mcp_server')) {
    try {
      const url = new URL(target)
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('protocol')
      if (type === 'mcp_server' && (url.username || url.password || url.hash)) throw new Error('credentials')
      if (url.username || url.password) problems.push(TARGET_CREDENTIALS)
    } catch { problems.push(type === 'mcp_server' ? 'target must be an http(s) URL with no credentials or fragment' : 'target must be a valid HTTP(S) URL') }
  }
  // The server trims the target first.
  const host = target.trim()
  if (host && (type === 'ping_host' || type === 'port_check') && !z.ipv6().safeParse(host).success) {
    if (!HOSTNAME.test(host)) problems.push(TARGET_HOST)
    else if (/(^|\.)\d+\.?$/.test(host) && !z.ipv4().safeParse(host).success) problems.push(TARGET_NUMERIC)
  }
  // A path or another reference to a test is resolved, and checked, by deploy.
  if (type === 'synthetic_test' && (typeof config.testId !== 'string' || !config.testId.trim())) problems.push('config.testId is required for a synthetic monitor: a test file or test ID')
  const mcp = type === 'mcp_server' ? mcpProblem(config.mcp) : undefined
  if (mcp) problems.push(mcp)
  if (type === 'port_check') {
    const port = config.port
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) problems.push('config.port must be an integer from 1 to 65535')
    if (config.protocol !== 'tcp' && config.protocol !== 'udp') problems.push(PORT_NEEDS_PROTOCOL)
  }
  const frequency = def.frequencyMinutes
  const maxFrequency = type === 'heartbeat' ? HEARTBEAT_MAX_INTERVAL_MINUTES : MAX_FREQUENCY_MINUTES
  if (frequency !== undefined && (typeof frequency !== 'number' || !Number.isInteger(frequency) || frequency < MIN_FREQUENCY_MINUTES || frequency > maxFrequency)) {
    problems.push(`frequencyMinutes must be an integer from ${MIN_FREQUENCY_MINUTES} to ${maxFrequency} minutes`)
  } else if (type === 'synthetic_test' && typeof frequency === 'number' && frequency < SYNTHETIC_MIN_MINUTES) problems.push(SYNTHETIC_MINIMUM)
  if (type === 'mcp_server' && config.timeoutSeconds !== undefined) {
    if (typeof config.timeoutSeconds !== 'number' || !(config.timeoutSeconds >= 5 && config.timeoutSeconds <= 60)) problems.push(MCP_TIMEOUT)
  } else if (timeoutOf(def) > Math.max(MAX_TIMEOUT_SECONDS, timeoutOf(stored))) problems.push(`config.timeoutSeconds (${timeoutOf(def)}s) ${TIMEOUT_LIMIT}`)
  else if (timeoutExcess(def) > Math.max(0, timeoutExcess(stored))) {
    problems.push(`config.timeoutSeconds (${String(config.timeoutSeconds)}s) ${TIMEOUT_OVER_INTERVAL} (${Number(frequency) * 60}s)`)
  }
  if (type === 'http_request' || type === 'website') {
    const { method, expectedStatusCodes: codes } = config
    if (method && (typeof method !== 'string' || !HTTP_METHODS.includes(method.toUpperCase()))) problems.push(`config.method must be one of ${HTTP_METHODS.join(', ')}`)
    if (codes && typeof codes !== 'string') problems.push('config.expectedStatusCodes must be text such as "200-299,301,4xx"')
    else if (typeof codes === 'string' && codes.trim()) { try { validateExpectedStatus(codes) } catch { problems.push('config.expectedStatusCodes must be codes, ranges or wildcards such as "200-299,301,4xx"') } }
  }
  if (config.headers !== undefined && config.headers !== null) {
    if (!isRecord(config.headers)) problems.push('config.headers must be an object')
    else for (const [header, value] of Object.entries(config.headers)) {
      // The value can be a credential, so it is never repeated.
      if (!HEADER_NAME.test(header)) problems.push(`config.headers has an invalid header name: ${JSON.stringify(header.slice(0, 64))}`)
      else if (typeof value !== 'number' && (typeof value !== 'string' || /[^\x20-\x7e\x80-\xff]/.test(value))) problems.push(`config.headers.${header} must be text without control characters, line breaks or characters above U+00FF`)
    }
  }
  if (type === 'website') {
    if (config.enableSslCheck === true && /^\s*http:/i.test(target)) problems.push(SSL_NEEDS_HTTPS)
    const days = config.sslDaysUntilExpirationWarning
    if (days !== undefined && (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 365)) problems.push('config.sslDaysUntilExpirationWarning must be an integer from 1 to 365')
  }
  if (type === 'heartbeat') {
    if (target) problems.push('target must be empty for heartbeat monitors')
    const heartbeat = isRecord(config.heartbeat) ? config.heartbeat : {}
    const grace = heartbeat.graceMinutes
    if (grace !== undefined && (typeof grace !== 'number' || !Number.isInteger(grace) || grace < 1 || grace > HEARTBEAT_MAX_GRACE_MINUTES)) problems.push(`config.heartbeat.graceMinutes must be an integer from 1 to ${HEARTBEAT_MAX_GRACE_MINUTES}`)
    const schedule = heartbeatScheduleProblem(heartbeat.cron, heartbeat.timezone)
    if (schedule) problems.push(schedule)
  }
  const location = config.locationConfig
  if (isRecord(location)) {
    if (location.strategy !== undefined && !['all', 'majority', 'any'].includes(String(location.strategy))) problems.push('config.locationConfig.strategy must be all, majority or any')
    if (location.threshold !== undefined && (typeof location.threshold !== 'number' || !Number.isInteger(location.threshold) || location.threshold < 1 || location.threshold > 100)) problems.push('config.locationConfig.threshold must be an integer from 1 to 100')
    if (location.locations !== undefined && location.locations !== null && (!Array.isArray(location.locations) || location.locations.some((code) => typeof code !== 'string' || !code.trim()))) problems.push('config.locationConfig.locations must be a list of location codes')
  }
  const alert = isRecord(def.alertConfig) ? def.alertConfig : {}
  problems.push(...alertThresholdProblems(alert))
  if (Array.isArray(alert.notificationProviders) && alert.notificationProviders.some((id) => typeof id !== 'string' || !id.trim())) problems.push('alertConfig.notificationProviders must be provider IDs or the names of providers in this config')
  return problems
}

/**
 * Whether the API lets an update leave this problem of the `stored` monitor in place. It skips some rules for a value
 * that does not change, and others only for a field that is not `sent`.
 */
export function keptByUpdate(problem: string, sent: Definition, stored: Definition): boolean {
  if (!monitorDefinitionProblems(stored).includes(problem)) return false
  if (problem === SSL_NEEDS_HTTPS || problem.startsWith('Unknown monitor config key')) return true
  if (problem === TARGET_NUMERIC || problem === TARGET_CREDENTIALS) {
    // A read-only token gets the stored credentials masked, so they cannot be compared.
    return typeof sent.target !== 'string' || sent.target.trim() === stored.target || (problem === TARGET_CREDENTIALS && new URL(String(stored.target)).username === 'REDACTED')
  }
  // A read-only token sees only part of the stored login.
  if (problem.startsWith('config.mcp')) return sent.config === undefined
  if (problem === SYNTHETIC_MINIMUM) return sent.frequencyMinutes === undefined || sent.frequencyMinutes === stored.frequencyMinutes
  if (problem.startsWith('frequencyMinutes ')) return sent.frequencyMinutes === undefined
  if (problem.startsWith('alertConfig.')) return sent.alertConfig === undefined
  const location = /^config\.locationConfig\.(\w+)/.exec(problem)?.[1]
  if (location) {
    const value = ({ config }: Definition) => JSON.stringify(isRecord(config) && isRecord(config.locationConfig) ? config.locationConfig[location] : undefined)
    return sent.config === undefined || value(sent) === value(stored)
  }
  return sent.config === undefined && /^config\.(method|expectedStatusCodes|headers)\b/.test(problem)
}
