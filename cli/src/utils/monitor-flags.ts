import { readFileSync } from 'node:fs'
import { CLIError, ExitCode } from './errors.js'
import { parseIntStrict } from './number.js'
import { runbookUrlProblem } from './monitor-definition.js'

/** Request, SSL and alert flags of `monitor create` and `monitor update`, written as the same config and alertConfig fields monitoring-as-code uses. */
export interface MonitorFlagOptions {
  sslCheck?: boolean
  sslWarningDays?: string
  sslAlert?: boolean
  requestHeader?: string[]
  body?: string
  bodyFile?: string
  expectedStatus?: string
  keyword?: string
  keywordAbsent?: string
  alerts?: boolean
  failureThreshold?: string
  recoveryThreshold?: string
  notify?: string[]
  incident?: boolean
  incidentSeverity?: string
  runbookUrl?: string
}

const fail = (message: string): never => { throw new CLIError(message, ExitCode.ConfigError) }
export const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
// Same status-code grammar as the API: 200, 200-299 or 4xx, comma separated.
const STATUS_PART = /^(?:[1-5]\d\d|[1-5]xx)$/i
const MAX_BODY_BYTES = 512 * 1024
// The only methods whose check sends a body.
const BODY_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE']
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function parseRequestHeaders(values: string[]): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const raw of values) {
    const at = raw.indexOf(':')
    const name = at > 0 ? raw.slice(0, at).trim() : ''
    const value = at > 0 ? raw.slice(at + 1).trim() : ''
    if (!name || !HEADER_NAME.test(name)) fail(`Invalid value for --request-header: "${raw}". Use "Name: value".`)
    // Header values are bytes: no line breaks or control characters, nothing above U+00FF (the API refuses these too).
    if (/[^\t\x20-\x7e\x80-\xff]/.test(value)) fail(`--request-header "${name}" must not contain control characters, line breaks or characters above U+00FF.`)
    headers[name] = value
  }
  return headers
}

export function validateExpectedStatus(value: string): string {
  const parts = value.split(',').map((part) => part.trim())
  const ok = parts.every((part) => {
    const range = /^([1-5]\d\d)\s*-\s*([1-5]\d\d)$/.exec(part)
    return range ? Number(range[1]) <= Number(range[2]) : STATUS_PART.test(part)
  })
  if (!value.trim() || !ok) fail(`Invalid value for --expected-status: "${value}". Use codes, ranges or wildcards such as "200-299,301,4xx".`)
  return parts.join(',')
}

/** `config` fields for the request flags. `type` is the monitor's type; `aiPreset` marks an AI endpoint monitor, which owns its own request. */
export function buildRequestConfig(options: MonitorFlagOptions, type: string | undefined, { aiPreset = false, targetUrl, method }: { aiPreset?: boolean; targetUrl?: string; method?: string } = {}): Record<string, unknown> {
  const http = type === undefined || type === 'http_request' || type === 'website'
  const given = {
    '--request-header': options.requestHeader !== undefined, '--body': options.body !== undefined, '--body-file': options.bodyFile !== undefined,
    '--expected-status': options.expectedStatus !== undefined, '--keyword': options.keyword !== undefined, '--keyword-absent': options.keywordAbsent !== undefined,
  }
  const ssl = options.sslCheck !== undefined || options.sslWarningDays !== undefined
  for (const [flag, used] of Object.entries(given)) {
    if (used && (!http || aiPreset)) fail(`${flag} applies only to ${flag.startsWith('--body') ? 'http_request monitors' : 'http_request and website monitors'} without --preset.`)
  }
  if (ssl && type !== undefined && type !== 'website') fail('--ssl-check, --no-ssl-check and --ssl-warning-days apply only to website monitors.')
  if (options.body !== undefined && options.bodyFile !== undefined) fail('Use either --body or --body-file, not both.')
  if (options.keyword !== undefined && options.keywordAbsent !== undefined) fail('Use either --keyword or --keyword-absent, not both.')
  if ((options.body !== undefined || options.bodyFile !== undefined) && type === 'website') fail('--body applies only to http_request monitors (a website check is a GET).')

  const config: Record<string, unknown> = {}
  if (options.requestHeader?.length) config.headers = parseRequestHeaders(options.requestHeader)
  if (options.bodyFile !== undefined) {
    let text: string
    try { text = readFileSync(options.bodyFile, 'utf8') } catch { return fail(`Cannot read --body-file "${options.bodyFile}".`) }
    if (Buffer.byteLength(text) > MAX_BODY_BYTES) fail(`--body-file is larger than ${MAX_BODY_BYTES / 1024} KiB.`)
    config.body = text
  } else if (options.body !== undefined) {
    if (Buffer.byteLength(options.body) > MAX_BODY_BYTES) fail(`--body is larger than ${MAX_BODY_BYTES / 1024} KiB.`)
    config.body = options.body
  }
  if (config.body && method !== undefined && !BODY_METHODS.includes(method)) fail(`--body needs --method POST, PUT, PATCH or DELETE: a ${method} check sends no body.`)
  if (options.expectedStatus !== undefined) config.expectedStatusCodes = validateExpectedStatus(options.expectedStatus)
  const keyword = options.keyword ?? options.keywordAbsent
  if (keyword !== undefined) {
    if (!keyword.trim()) fail('--keyword and --keyword-absent need a non-empty text.')
    config.keywordInBody = keyword
    config.keywordInBodyShouldBePresent = options.keyword !== undefined
  }
  if (options.sslCheck !== undefined) {
    config.enableSslCheck = options.sslCheck
  }
  if (options.sslWarningDays !== undefined) {
    config.sslDaysUntilExpirationWarning = parseIntStrict(options.sslWarningDays, '--ssl-warning-days', { min: 1, max: 365 })
    if (options.sslCheck === undefined) config.enableSslCheck = true
  }
  if (config.enableSslCheck === true && targetUrl !== undefined && !/^https:/i.test(targetUrl)) fail('SSL checks need an https:// --url: only an https target has a certificate.')
  return config
}

/** `alertConfig` fields for the alert flags, or undefined when none is given. `--notify` on create also turns alerts on, unless `--no-alerts` says otherwise. */
export function buildAlertConfig(options: MonitorFlagOptions, mode: 'create' | 'update', type?: string): Record<string, unknown> | undefined {
  const used = options.alerts !== undefined || options.failureThreshold !== undefined || options.recoveryThreshold !== undefined || options.notify !== undefined
    || options.incident !== undefined || options.incidentSeverity !== undefined || options.runbookUrl !== undefined || options.sslAlert !== undefined
  if (!used) return undefined
  if (type === 'heartbeat' && (options.failureThreshold !== undefined || options.recoveryThreshold !== undefined)) fail('--failure-threshold and --recovery-threshold do not apply to heartbeat monitors: one missed ping is one failure.')
  const alert: Record<string, unknown> = {}
  if (options.alerts !== undefined) alert.enabled = options.alerts
  if (options.failureThreshold !== undefined) alert.failureThreshold = parseIntStrict(options.failureThreshold, '--failure-threshold', { min: 1, max: 100 })
  if (options.recoveryThreshold !== undefined) alert.recoveryThreshold = parseIntStrict(options.recoveryThreshold, '--recovery-threshold', { min: 1, max: 100 })
  if (options.notify !== undefined) {
    const ids = [...new Set(options.notify.flatMap((value) => value.split(',')).map((id) => id.trim().toLowerCase()).filter(Boolean))]
    const bad = ids.find((id) => !UUID.test(id))
    if (bad || ids.length === 0) fail(`--notify takes notification provider IDs (UUIDs); see \`supercheck notification list\`.${bad ? ` Got "${bad}".` : ''}`)
    alert.notificationProviders = ids
    if (mode === 'create' && options.alerts === undefined) alert.enabled = true
  }
  if (options.incident !== undefined) alert.incidentEnabled = options.incident
  if (options.incidentSeverity !== undefined) {
    const severity = options.incidentSeverity.trim().toLowerCase()
    if (!['sev1', 'sev2', 'sev3', 'sev4'].includes(severity)) fail(`Invalid value for --incident-severity: "${options.incidentSeverity}". Expected sev1, sev2, sev3 or sev4.`)
    alert.incidentSeverity = severity
  }
  if (options.runbookUrl !== undefined) {
    if (runbookUrlProblem(options.runbookUrl)) fail('--runbook-url must be an https:// address of at most 500 characters, without a username or password ("" removes it).')
    alert.runbookUrl = options.runbookUrl.trim()
  }
  if (options.sslAlert !== undefined) alert.alertOnSslExpiration = options.sslAlert
  return alert
}

/** `--ssl-alert` only makes sense when the monitor will check its certificate and alerts are on. */
export function validateSslAlertFlag(options: MonitorFlagOptions, effective: { sslCheck: boolean; alerts: boolean }, type?: string): void {
  if (options.sslAlert !== true) return
  if (type !== undefined && type !== 'website') fail('--ssl-alert applies only to website monitors.')
  if (!effective.sslCheck) fail('--ssl-alert needs the SSL certificate check on: pass --ssl-check (or --ssl-warning-days).')
  if (!effective.alerts) fail('--ssl-alert needs alerts on: pass --alerts.')
}
