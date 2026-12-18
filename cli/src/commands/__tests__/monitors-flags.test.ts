import { jest, describe, it, expect, beforeEach } from '@jest/globals'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mockGet = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const mockPost = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const mockPatch = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
jest.unstable_mockModule('../../api/authenticated-client.js', () => ({ createAuthenticatedClient: () => ({ get: mockGet, post: mockPost, patch: mockPatch }) }))
jest.unstable_mockModule('../../output/formatter.js', () => ({ output: jest.fn(), outputDetail: jest.fn(), outputMutation: jest.fn(), outputPagination: jest.fn(), getOutputFormat: () => 'json' }))
jest.unstable_mockModule('../../utils/logger.js', () => ({ logger: { output: jest.fn(), info: jest.fn(), success: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn(), newline: jest.fn(), header: jest.fn() } }))
jest.unstable_mockModule('../../utils/spinner.js', () => ({ withSpinner: async (_label: string, fn: () => Promise<unknown>) => fn() }))

const { monitorCommand } = await import('../monitors.js')
const { buildAlertConfig, buildRequestConfig, parseRequestHeaders } = await import('../../utils/monitor-flags.js')
const { ExitCode } = await import('../../utils/errors.js')

const ID = '019a0000-0000-7000-8000-0000000000a1'
const PROVIDER = '019c22b5-6df9-79b7-b415-db8317b1bd0b'
function reset(command: import('commander').Command): void {
  for (const option of command.options) command.setOptionValue(option.attributeName(), option.defaultValue)
  for (const child of command.commands) reset(child)
}
const run = (...args: string[]) => { reset(monitorCommand); return monitorCommand.parseAsync(['node', 'monitor', ...args]) }
const configError = (message: string) => expect.objectContaining({ exitCode: ExitCode.ConfigError, message: expect.stringContaining(message) })
const created = () => mockPost.mock.calls[0]![1] as { config: Record<string, unknown>; alertConfig?: Record<string, unknown> }

beforeEach(() => {
  mockGet.mockReset(); mockPost.mockReset(); mockPatch.mockReset()
  mockGet.mockResolvedValue({ data: { type: 'website', config: {} } })
  mockPost.mockResolvedValue({ data: { id: ID } })
  mockPatch.mockResolvedValue({ data: { id: ID } })
})

describe('request flags', () => {
  it('parses headers, repeated, splitting at the first colon', () => {
    expect(parseRequestHeaders(['X-Token: a:b', 'Accept-Language:en'])).toEqual({ 'X-Token': 'a:b', 'Accept-Language': 'en' })
  })
  it.each(['nocolon', ': v', 'Bad Name: v', 'X: a\r\nInjected: 1', 'X: ✓'])('refuses header %j', (header) => {
    expect(() => parseRequestHeaders([header])).toThrow(configError('--request-header'))
  })
  it.each([['200-299,301,4xx', '200-299,301,4xx'], [' 200 , 5XX ', '200,5XX']])('accepts --expected-status %j', (value, out) => {
    expect(buildRequestConfig({ expectedStatus: value }, 'http_request')).toEqual({ expectedStatusCodes: out })
  })
  it.each(['', '99', '300-200', '2xxx', 'ok'])('refuses --expected-status %j', (value) => {
    expect(() => buildRequestConfig({ expectedStatus: value }, 'http_request')).toThrow(configError('--expected-status'))
  })
  it('maps keywords to keywordInBody and its presence flag', () => {
    expect(buildRequestConfig({ keyword: 'ok' }, 'website')).toEqual({ keywordInBody: 'ok', keywordInBodyShouldBePresent: true })
    expect(buildRequestConfig({ keywordAbsent: 'error' }, 'http_request')).toEqual({ keywordInBody: 'error', keywordInBodyShouldBePresent: false })
    expect(() => buildRequestConfig({ keyword: 'a', keywordAbsent: 'b' }, 'website')).toThrow(configError('either --keyword or --keyword-absent'))
    expect(() => buildRequestConfig({ keyword: ' ' }, 'website')).toThrow(configError('non-empty'))
  })
  it('reads a body from text or a file, never both, and not for a website', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'sc-body-')), 'b.json')
    writeFileSync(file, '{"a":1}')
    expect(buildRequestConfig({ bodyFile: file }, 'http_request')).toEqual({ body: '{"a":1}' })
    expect(buildRequestConfig({ body: 'x' }, 'http_request')).toEqual({ body: 'x' })
    expect(() => buildRequestConfig({ body: 'x', bodyFile: file }, 'http_request')).toThrow(configError('either --body or --body-file'))
    expect(() => buildRequestConfig({ bodyFile: join(tmpdir(), 'missing-sc-body') }, 'http_request')).toThrow(configError('Cannot read --body-file'))
    expect(() => buildRequestConfig({ body: 'x' }, 'website')).toThrow(configError('only to http_request'))
  })
  it('refuses request flags on other types and on the AI preset', () => {
    expect(() => buildRequestConfig({ requestHeader: ['A: b'] }, 'ping_host')).toThrow(configError('--request-header applies only to http_request and website'))
    expect(() => buildRequestConfig({ keyword: 'a' }, 'http_request', { aiPreset: true })).toThrow(configError('without --preset'))
  })
  it('maps SSL flags, and a warning period turns the check on', () => {
    expect(buildRequestConfig({ sslCheck: true, sslWarningDays: '14' }, 'website', { targetUrl: 'https://a.test' })).toEqual({ enableSslCheck: true, sslDaysUntilExpirationWarning: 14 })
    expect(buildRequestConfig({ sslWarningDays: '30' }, 'website')).toEqual({ enableSslCheck: true, sslDaysUntilExpirationWarning: 30 })
    expect(buildRequestConfig({ sslCheck: false }, 'website')).toEqual({ enableSslCheck: false })
    expect(() => buildRequestConfig({ sslCheck: true }, 'website', { targetUrl: 'http://a.test' })).toThrow(configError('https://'))
    expect(() => buildRequestConfig({ sslWarningDays: '14' }, 'website', { targetUrl: 'http://a.test' })).toThrow(configError('https://'))
    expect(buildRequestConfig({ sslCheck: false }, 'website', { targetUrl: 'http://a.test' })).toEqual({ enableSslCheck: false })
    expect(() => buildRequestConfig({ sslWarningDays: '0' }, 'website')).toThrow(configError('--ssl-warning-days'))
    expect(() => buildRequestConfig({ sslWarningDays: '366' }, 'website')).toThrow(configError('--ssl-warning-days'))
    expect(() => buildRequestConfig({ sslCheck: true }, 'http_request')).toThrow(configError('only to website'))
  })
})

describe('alert flags', () => {
  it('maps every alert flag, and --notify turns alerts on at create', () => {
    expect(buildAlertConfig({ failureThreshold: '3', recoveryThreshold: '2', notify: [PROVIDER.toUpperCase(), PROVIDER], incident: false, incidentSeverity: 'SEV2', sslAlert: true }, 'create')).toEqual({
      failureThreshold: 3, recoveryThreshold: 2, notificationProviders: [PROVIDER], enabled: true, incidentEnabled: false, incidentSeverity: 'sev2', alertOnSslExpiration: true,
    })
    expect(buildAlertConfig({ notify: [PROVIDER], alerts: false }, 'create')).toMatchObject({ enabled: false })
    expect(buildAlertConfig({ notify: [PROVIDER] }, 'update')).not.toHaveProperty('enabled')
    expect(buildAlertConfig({}, 'create')).toBeUndefined()
  })
  it.each([[{ failureThreshold: '0' }, '--failure-threshold'], [{ recoveryThreshold: '101' }, '--recovery-threshold'], [{ notify: ['nope'] }, '--notify takes notification provider IDs'], [{ incidentSeverity: 'sev9' }, '--incident-severity']])('refuses %j', (options, message) => {
    expect(() => buildAlertConfig(options, 'create')).toThrow(configError(message))
  })
  it('refuses thresholds on a heartbeat', () => {
    expect(() => buildAlertConfig({ failureThreshold: '2' }, 'create', 'heartbeat')).toThrow(configError('do not apply to heartbeat'))
    expect(buildAlertConfig({ alerts: true }, 'create', 'heartbeat')).toEqual({ enabled: true })
  })
})

describe('monitor create and update with the flags', () => {
  it('create sends the same config and alertConfig fields as monitoring-as-code', async () => {
    await run('create', '--name', 'Site', '--type', 'website', '--url', 'https://example.com', '--ssl-check', '--ssl-warning-days', '21', '--ssl-alert', '--expected-status', '200-299', '--keyword-absent', 'maintenance', '--request-header', 'X-A: 1', '--failure-threshold', '2', '--notify', PROVIDER, '--incident-severity', 'sev3')
    expect(created().config).toMatchObject({ enableSslCheck: true, sslDaysUntilExpirationWarning: 21, expectedStatusCodes: '200-299', keywordInBody: 'maintenance', keywordInBodyShouldBePresent: false, headers: { 'X-A': '1' } })
    expect(created().alertConfig).toEqual({ failureThreshold: 2, notificationProviders: [PROVIDER], enabled: true, incidentSeverity: 'sev3', alertOnSslExpiration: true })
  })
  it('create refuses a flag its type cannot use before any request', async () => {
    await expect(run('create', '--name', 'P', '--type', 'ping_host', '--url', 'example.com', '--keyword', 'a')).rejects.toThrow(configError('--keyword applies only'))
    await expect(run('create', '--name', 'H', '--type', 'heartbeat', '--every', '1h', '--failure-threshold', '2')).rejects.toThrow(configError('do not apply to heartbeat'))
    await expect(run('create', '--name', 'S', '--url', 'https://example.com', '--port', '443')).rejects.toThrow(configError('--port applies only to --type port_check'))
    await expect(run('create', '--name', 'S', '--url', 'https://example.com', '--protocol', 'tcp')).rejects.toThrow(configError('--protocol applies only to'))
    expect(mockPost).not.toHaveBeenCalled()
  })
  it('create sends alert flags for a heartbeat', async () => {
    await run('create', '--name', 'H', '--type', 'heartbeat', '--every', '1h', '--alerts', '--notify', PROVIDER)
    expect(created().alertConfig).toEqual({ enabled: true, notificationProviders: [PROVIDER] })
  })
  it('update patches only what was given, after checking the monitor type', async () => {
    await run('update', ID, '--no-alerts', '--ssl-warning-days', '10', '--request-header', 'X-B: 2')
    expect(mockPatch).toHaveBeenCalledWith(`/api/monitors/${ID}`, { alertConfig: { enabled: false }, config: { enableSslCheck: true, sslDaysUntilExpirationWarning: 10, headers: { 'X-B': '2' } } })
    mockGet.mockResolvedValue({ data: { type: 'website', target: 'http://plain.test', config: {} } })
    await expect(run('update', ID, '--ssl-check')).rejects.toThrow(configError('https://'))
    mockGet.mockResolvedValue({ data: { type: 'port_check', config: {} } })
    await expect(run('update', ID, '--ssl-check')).rejects.toThrow(configError('only to website'))
  })

  it('create refuses --ssl-alert unless the SSL check and alerts are on', async () => {
    await expect(run('create', '--name', 'Site', '--type', 'website', '--url', 'https://example.com', '--ssl-alert', '--alerts')).rejects.toThrow(configError('--ssl-check'))
    await expect(run('create', '--name', 'Site', '--type', 'website', '--url', 'https://example.com', '--ssl-check', '--ssl-alert')).rejects.toThrow(configError('--alerts'))
    await expect(run('create', '--name', 'Site', '--type', 'website', '--url', 'https://example.com', '--ssl-check', '--ssl-alert', '--no-alerts')).rejects.toThrow(configError('--alerts'))
    expect(mockPost).not.toHaveBeenCalled()

    await run('create', '--name', 'Site', '--type', 'website', '--url', 'https://example.com', '--ssl-warning-days', '14', '--ssl-alert', '--notify', PROVIDER)
    expect(created().alertConfig).toEqual({ notificationProviders: [PROVIDER], enabled: true, alertOnSslExpiration: true })
  })

  it('update refuses --ssl-alert when the resulting SSL check or alerts would be off', async () => {
    mockGet.mockResolvedValue({ data: { type: 'website', target: 'https://example.com', config: { enableSslCheck: false }, alertConfig: { enabled: true } } })
    await expect(run('update', ID, '--ssl-alert')).rejects.toThrow(configError('--ssl-check'))
    mockGet.mockResolvedValue({ data: { type: 'website', target: 'https://example.com', config: { enableSslCheck: true }, alertConfig: { enabled: false } } })
    await expect(run('update', ID, '--ssl-alert')).rejects.toThrow(configError('--alerts'))
    expect(mockPatch).not.toHaveBeenCalled()

    mockGet.mockResolvedValue({ data: { type: 'website', target: 'https://example.com', config: { enableSslCheck: true }, alertConfig: { enabled: true } } })
    await run('update', ID, '--ssl-alert')
    expect(mockPatch).toHaveBeenCalledWith(`/api/monitors/${ID}`, { alertConfig: { alertOnSslExpiration: true } })
  })

  it('rejects update --no-alerts --ssl-alert even when stored alerts are on', async () => {
    mockGet.mockResolvedValue({ data: { type: 'website', target: 'https://example.com', config: { enableSslCheck: true }, alertConfig: { enabled: true } } })
    await expect(run('update', ID, '--no-alerts', '--ssl-alert')).rejects.toThrow(/needs alerts on/)
    expect(mockPatch).not.toHaveBeenCalled()
  })

  it('accepts update --ssl-check --ssl-alert when the stored SSL check is off', async () => {
    mockGet.mockResolvedValue({ data: { type: 'website', target: 'https://example.com', config: { enableSslCheck: false }, alertConfig: { enabled: true } } })
    await run('update', ID, '--ssl-check', '--ssl-alert')
    expect(mockPatch).toHaveBeenCalled()
  })

  it('rejects --ssl-alert on a non-website monitor', async () => {
    mockGet.mockResolvedValue({ data: { type: 'http_request', target: 'https://example.com', config: {}, alertConfig: { enabled: true } } })
    await expect(run('update', ID, '--ssl-alert', '--alerts')).rejects.toThrow(/only to website monitors/)
  })
})
