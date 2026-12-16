import { parseRequestHeaders, validateExpectedStatus } from './monitor-flags.js'
import { unknownMonitorConfigKeyMessage, unknownMonitorConfigKeys } from './monitor-config-keys.js'

type Definition = Record<string, unknown>
const HTTP_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']
const SYNTHETIC_MIN_MINUTES = 5
const MIN_FREQUENCY_MINUTES = 1
const MAX_FREQUENCY_MINUTES = 1440
const HEARTBEAT_MAX_INTERVAL_MINUTES = 44640

const isRecord = (value: unknown): value is Definition => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Offline checks of a monitor from `supercheck.config.ts`: the rules the API enforces that need no network,
 * so `validate` reports them before `diff` or `deploy` does. Returns one message per problem.
 */
export function monitorDefinitionProblems(def: Definition): string[] {
  const problems: string[] = []
  const type = typeof def.type === 'string' ? def.type : ''
  const target = typeof def.target === 'string' ? def.target : ''
  const config = isRecord(def.config) ? def.config : {}
  const name = typeof def.name === 'string' ? def.name : ''

  const unknownKeys = unknownMonitorConfigKeys(config)
  if (unknownKeys.length > 0) problems.push(unknownMonitorConfigKeyMessage(unknownKeys))

  if ([...name].some((char) => { const code = char.charCodeAt(0); return code < 32 || code === 127 || code === 0x85 || code === 0x2028 || code === 0x2029 })) problems.push('name must not contain control characters or line breaks')
  else if (/<[^>]*>|\$\{/.test(name)) problems.push('name must not contain HTML tags or ${...} expressions')

  if (type !== 'heartbeat' && type !== 'synthetic_test' && !target.trim()) problems.push('target is required')
  if (target && (type === 'http_request' || type === 'website' || type === 'mcp_server')) {
    try {
      const url = new URL(target)
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('protocol')
      if (type === 'mcp_server' && (url.username || url.password || url.hash)) throw new Error('credentials')
    } catch { problems.push(type === 'mcp_server' ? 'target must be an http(s) URL with no credentials or fragment' : 'target must be a valid HTTP(S) URL') }
  }
  if (type === 'port_check') {
    const port = config.port
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) problems.push('config.port must be an integer from 1 to 65535')
  }
  const frequency = def.frequencyMinutes
  const maxFrequency = type === 'heartbeat' ? HEARTBEAT_MAX_INTERVAL_MINUTES : MAX_FREQUENCY_MINUTES
  if (frequency !== undefined && (typeof frequency !== 'number' || !Number.isInteger(frequency) || frequency < MIN_FREQUENCY_MINUTES || frequency > maxFrequency)) {
    problems.push(`frequencyMinutes must be an integer from ${MIN_FREQUENCY_MINUTES} to ${maxFrequency} minutes`)
  } else if (type === 'synthetic_test' && typeof frequency === 'number' && frequency < SYNTHETIC_MIN_MINUTES) problems.push(`synthetic monitors can run no more often than every ${SYNTHETIC_MIN_MINUTES} minutes`)
  if (typeof config.timeoutSeconds === 'number' && typeof frequency === 'number' && config.timeoutSeconds > frequency * 60) {
    problems.push(`config.timeoutSeconds (${config.timeoutSeconds}s) must not exceed the check interval (${frequency * 60}s)`)
  }
  if (config.method !== undefined && (typeof config.method !== 'string' || (config.method !== '' && !HTTP_METHODS.includes(config.method.toUpperCase())))) problems.push(`config.method must be one of ${HTTP_METHODS.join(', ')}`)
  if (config.headers !== undefined) {
    if (!isRecord(config.headers)) problems.push('config.headers must be an object')
    else {
      try { parseRequestHeaders(Object.entries(config.headers).map(([key, value]) => `${key}: ${String(value)}`)) } catch (error) { problems.push(`config.headers: ${(error as Error).message.replace(/^.*?: /, '')}`) }
    }
  }
  if (config.expectedStatusCodes !== undefined && config.expectedStatusCodes !== '') {
    if (typeof config.expectedStatusCodes !== 'string') problems.push('config.expectedStatusCodes must be text such as "200-299,301,4xx"')
    else { try { validateExpectedStatus(config.expectedStatusCodes) } catch { problems.push('config.expectedStatusCodes must be codes, ranges or wildcards such as "200-299,301,4xx"') } }
  }
  const days = config.sslDaysUntilExpirationWarning
  if (days !== undefined && (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 365)) problems.push('config.sslDaysUntilExpirationWarning must be an integer from 1 to 365')
  const location = config.locationConfig
  if (isRecord(location)) {
    if (location.strategy !== undefined && !['all', 'majority', 'any'].includes(String(location.strategy))) problems.push('config.locationConfig.strategy must be all, majority or any')
    if (location.threshold !== undefined && (typeof location.threshold !== 'number' || !Number.isInteger(location.threshold) || location.threshold < 1 || location.threshold > 100)) problems.push('config.locationConfig.threshold must be an integer from 1 to 100')
    if (location.locations !== undefined && (!Array.isArray(location.locations) || location.locations.some((code) => typeof code !== 'string' || !code.trim()))) problems.push('config.locationConfig.locations must be a list of location codes')
  }
  const alert = isRecord(def.alertConfig) ? def.alertConfig : {}
  for (const key of ['failureThreshold', 'recoveryThreshold']) {
    const value = alert[key]
    if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100)) problems.push(`alertConfig.${key} must be an integer from 1 to 100`)
  }
  if (Array.isArray(alert.notificationProviders) && alert.notificationProviders.some((id) => typeof id !== 'string' || !id.trim())) problems.push('alertConfig.notificationProviders must be provider IDs or the names of providers in this config')
  return problems
}
