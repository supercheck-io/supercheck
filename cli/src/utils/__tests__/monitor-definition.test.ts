import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from '@jest/globals'
import { keptByUpdate, monitorDefinitionProblems } from '../monitor-definition.js'

const definition = (overrides: Record<string, unknown>) => ({
  type: 'http_request',
  target: 'https://example.com',
  ...overrides,
})

describe('monitorDefinitionProblems frequencyMinutes', () => {
  it.each([1, 1440])('accepts %i minutes for a non-heartbeat monitor', (frequencyMinutes) => {
    expect(monitorDefinitionProblems(definition({ frequencyMinutes }))).toEqual([])
  })

  it.each([0, 1441, 2.5])('rejects %s minutes for a non-heartbeat monitor', (frequencyMinutes) => {
    expect(monitorDefinitionProblems(definition({ frequencyMinutes }))).toContain('frequencyMinutes must be an integer from 1 to 1440 minutes')
  })

  it.each([1, 44640])('accepts %i minutes for a heartbeat monitor', (frequencyMinutes) => {
    expect(monitorDefinitionProblems(definition({ type: 'heartbeat', target: '', frequencyMinutes }))).toEqual([])
  })

  it.each([0, 44641])('rejects %i minutes for a heartbeat monitor', (frequencyMinutes) => {
    expect(monitorDefinitionProblems(definition({ type: 'heartbeat', target: '', frequencyMinutes }))).toContain('frequencyMinutes must be an integer from 1 to 44640 minutes')
  })

  it('accepts a synthetic monitor at the 5-minute minimum', () => {
    expect(monitorDefinitionProblems(definition({ type: 'synthetic_test', target: '', config: { testId: 'playwright/home.pw.ts' }, frequencyMinutes: 5 }))).toEqual([])
  })

  it('rejects a synthetic monitor below the 5-minute minimum', () => {
    expect(monitorDefinitionProblems(definition({ type: 'synthetic_test', target: '', config: { testId: 'playwright/home.pw.ts' }, frequencyMinutes: 4 }))).toContain('synthetic monitors can run no more often than every 5 minutes')
  })

  it('rejects a synthetic monitor above 1440 minutes', () => {
    expect(monitorDefinitionProblems(definition({ type: 'synthetic_test', target: '', config: { testId: 'playwright/home.pw.ts' }, frequencyMinutes: 1441 }))).toContain('frequencyMinutes must be an integer from 1 to 1440 minutes')
  })
})

describe('monitorDefinitionProblems follows the API', () => {
  it.each<[string, Record<string, unknown>]>([
    ['a name with a comparison or a plain tag', { name: 'p95 < 200 <eu> ok' }],
    ['null for an unset request field', { config: { method: null, expectedStatusCodes: null, headers: null, locationConfig: { locations: null } } }],
    ['an empty or numeric header value', { config: { headers: { 'X-Empty': '', 'X-Retry': 3 } } }],
    ['request fields on a type that has no request', { type: 'ping_host', target: 'example.com', config: { method: 'PING', expectedStatusCodes: 'x', sslDaysUntilExpirationWarning: 900 } }],
    ['an SSL check of an https website', { type: 'website', config: { enableSslCheck: true, sslDaysUntilExpirationWarning: 14 } }],
    ['a monthly heartbeat in a zone with a clock change', { type: 'heartbeat', target: '', config: { heartbeat: { graceMinutes: 60, cron: '0 3 1 * *', timezone: 'Europe/Berlin' } } }],
  ])('accepts %s', (_name, overrides) => {
    expect(monitorDefinitionProblems(definition(overrides))).toEqual([])
  })

  it.each<[string, Record<string, unknown>, string]>([
    ['a script tag in the name', { name: 'x <script>1</script>' }, 'name must not contain HTML tags'],
    ['a template expression in the name', { name: 'x ${y}' }, 'name must not contain HTML tags'],
    ['an SSL check without https', { type: 'website', target: 'http://example.com', config: { enableSslCheck: true } }, 'config.enableSslCheck needs an https:// target'],
    ['a heartbeat target', { type: 'heartbeat' }, 'target must be empty for heartbeat monitors'],
    ['a heartbeat grace period of 0', { type: 'heartbeat', target: '', config: { heartbeat: { graceMinutes: 0 } } }, 'config.heartbeat.graceMinutes must be an integer from 1 to 1440'],
    ['a heartbeat cron with seconds', { type: 'heartbeat', target: '', config: { heartbeat: { cron: '0 0 0 * * *' } } }, 'config.heartbeat.cron must be a standard 5-field cron expression'],
    ['a yearly heartbeat cron', { type: 'heartbeat', target: '', config: { heartbeat: { cron: '0 0 1 1 *' } } }, 'config.heartbeat.cron must fire at least every 31 days'],
    ['a heartbeat cron that never fires', { type: 'heartbeat', target: '', config: { heartbeat: { cron: '0 0 30 2 *' } } }, 'config.heartbeat.cron must'],
    ['an unknown time zone', { type: 'heartbeat', target: '', config: { heartbeat: { cron: '0 0 * * *', timezone: 'Mars/Base' } } }, 'config.heartbeat.timezone must be an IANA time zone'],
    ['a time zone without a cron', { type: 'heartbeat', target: '', config: { heartbeat: { timezone: 'UTC' } } }, 'config.heartbeat.timezone needs config.heartbeat.cron'],
  ])('rejects %s', (_name, overrides, message) => {
    expect(monitorDefinitionProblems(definition(overrides))).toEqual([expect.stringContaining(message)])
  })

  it('never repeats a header value', () => {
    const problems = monitorDefinitionProblems(definition({ config: { headers: { Authorization: 'Bearer s3cret\n', 'Bad Name': 's3cret' } } }))
    expect(problems).toHaveLength(2)
    expect(problems.join()).not.toContain('s3cret')
  })

  it('limits a timeout to 300 seconds, and lets a longer stored one stay or shrink', () => {
    const at = (timeoutSeconds: number) => definition({ frequencyMinutes: 60, config: { timeoutSeconds } })
    expect(monitorDefinitionProblems(at(300))).toEqual([])
    expect(monitorDefinitionProblems(at(301))).toEqual(['config.timeoutSeconds (301s) must be at most 300 seconds'])
    expect(monitorDefinitionProblems(at(900), at(900))).toEqual([])
    expect(monitorDefinitionProblems(at(600), at(900))).toEqual([])
    expect(monitorDefinitionProblems(at(901), at(900))).toEqual(['config.timeoutSeconds (901s) must be at most 300 seconds'])
  })

  it.each(['tcp', 'udp'])('accepts a %s port check', (protocol) => {
    expect(monitorDefinitionProblems({ type: 'port_check', target: 'example.com', config: { port: 443, protocol } })).toEqual([])
  })

  it('accepts a stored timeout above the interval, but not a longer one', () => {
    const at = (timeoutSeconds: number) => definition({ frequencyMinutes: 1, config: { timeoutSeconds } })
    expect(monitorDefinitionProblems(at(90), at(90))).toEqual([])
    expect(monitorDefinitionProblems(at(120), at(90))).toEqual([expect.stringContaining('must not exceed the check interval')])
  })
})

describe('monitorDefinitionProblems: settings the server refuses', () => {
  const HOST = 'target must be a hostname or IP address'
  const NUMERIC = 'target ends in a number but is not a valid IPv4 address'
  const mcp = (config?: unknown, more: Record<string, unknown> = {}) => ({ type: 'mcp_server', target: 'https://mcp.example.com', config: { mcp: config, ...more } })

  it.each(['example.com', 'example.com.', ' example.com ', 'localhost', 'web-1', '203.0.113.7', '2001:db8::1', '1.example'])('accepts the host %j for ping and port checks', (target) => {
    expect(monitorDefinitionProblems({ type: 'ping_host', target })).toEqual([])
    expect(monitorDefinitionProblems({ type: 'port_check', target, config: { port: 443, protocol: 'tcp' } })).toEqual([])
  })

  it.each([
    ['https://example.com', HOST], ['https://user:s3cret@example.com', HOST], ['example.com:443', HOST], ['example.com/path', HOST], ['my_host', HOST], ['[2001:db8::1]', HOST], ['a b', HOST],
    ['999.1.1.1', NUMERIC], ['10', NUMERIC], ['203.0.113.7.', NUMERIC],
  ])('rejects the host %j for ping and port checks', (target, message) => {
    for (const problems of [monitorDefinitionProblems({ type: 'ping_host', target }), monitorDefinitionProblems({ type: 'port_check', target, config: { port: 443, protocol: 'tcp' } })]) {
      expect(problems).toEqual([expect.stringContaining(message)])
      expect(problems.join()).not.toContain('s3cret')
    }
  })

  it.each(['https://user:s3cret@example.com', 'https://user@example.com', 'https:user:s3cret@example.com', 'https://:s3cret@example.com'])('rejects credentials in the URL %s without repeating them', (target) => {
    for (const type of ['http_request', 'website']) {
      const problems = monitorDefinitionProblems({ type, target })
      expect(problems).toEqual([expect.stringContaining('target must not include a username or password')])
      expect(problems.join()).not.toMatch(/s3cret|user[:@]/)
    }
  })

  it('accepts an @ in the path or query of a URL', () => {
    expect(monitorDefinitionProblems(definition({ target: 'https://example.com/@team?mail=a:b@example.com' }))).toEqual([])
  })

  it.each([[undefined], [{}], [{ testId: null }], [{ testId: ' ' }], [{ testId: 7 }]])('needs a testId in a synthetic monitor: %j', (config) => {
    expect(monitorDefinitionProblems({ type: 'synthetic_test', config })).toEqual([expect.stringContaining('config.testId is required')])
  })

  it.each(['019a0000-0000-7000-8000-000000000001', '_supercheck_/playwright/home.pw.ts'])('accepts the testId %s', (testId) => {
    expect(monitorDefinitionProblems({ type: 'synthetic_test', config: { testId } })).toEqual([])
  })

  it.each<[unknown, Record<string, unknown>?]>([
    [{ auth: { type: 'none' } }], [{ auth: { type: 'bearer', secretKey: 'TOKEN' } }, { timeoutSeconds: 5 }], [{ auth: { type: 'header', secretKey: 'TOKEN', headerName: 'X-Key' } }, { timeoutSeconds: 60 }],
    [{ auth: { type: 'none', secretKey: undefined } }],
  ])('accepts the MCP settings %j', (config, more = {}) => {
    expect(monitorDefinitionProblems(mcp(config, more))).toEqual([])
  })

  it.each<[unknown, string, Record<string, unknown>?]>([
    [undefined, 'config.mcp is required'], [null, 'config.mcp is required'], ['x', 'config.mcp must be an object'],
    [{}, 'config.mcp.auth is required'], [{ auth: {} }, 'config.mcp.auth.type must be none, bearer or header'], [{ auth: { type: 'basic' } }, 'config.mcp.auth.type must be'],
    [{ auth: { type: 'none', secretKey: 'TOKEN' } }, 'config.mcp.auth.type must be bearer or header'],
    [{ auth: { type: 'bearer' } }, 'config.mcp.auth.secretKey is required'], [{ auth: { type: 'bearer', secretKey: ' ' } }, 'config.mcp.auth.secretKey is required'],
    [{ auth: { type: 'header', secretKey: 'TOKEN' } }, 'config.mcp.auth.headerName is required'],
    [{ auth: { type: 'header', secretKey: 'TOKEN', headerName: 'X Api Key' } }, 'config.mcp.auth.headerName must be a valid header name'],
    [{ auth: { type: 'header', secretKey: 'TOKEN', headerName: 'Cookie' } }, 'config.mcp.auth.headerName must not be Cookie'],
    [{ auth: { type: 'bearer', secretKey: 'T'.repeat(256) } }, 'config.mcp.auth.secretKey must be at most 255'],
    [{ auth: { type: 'bearer', secretKey: 'TOKEN', token: 'x' } }, 'config.mcp.auth has unknown keys: token'],
    [{ auth: { type: 'bearer', secretKey: 'TOKEN', headerName: 'X-Key' } }, 'config.mcp.auth.headerName is only used'],
    [{ auth: { type: 'none' } }, 'config.timeoutSeconds must be from 5 to 60', { timeoutSeconds: 4 }], [{ auth: { type: 'none' } }, 'config.timeoutSeconds must be from 5 to 60', { timeoutSeconds: 400 }],
  ])('rejects the MCP settings %j', (config, message, more = {}) => {
    expect(monitorDefinitionProblems(mcp(config, more))).toEqual([expect.stringContaining(message)])
  })

  it('uses the host rule and MCP time limits of the API', () => {
    const file = new URL('../../../../app/src/lib/monitor-validation.ts', import.meta.url)
    if (!existsSync(file)) return
    const server = readFileSync(file, 'utf8')
    const own = readFileSync(new URL('../monitor-definition.ts', import.meta.url), 'utf8')
    const hostname = /const HOSTNAME = (\/.+\/)\n/.exec(own)![1]
    expect(server).toContain(`const hostnamePattern =\n  ${hostname};`)
    expect(server).toContain('/(^|\\.)\\d+\\.?$/')
    expect(own).toContain('/(^|\\.)\\d+\\.?$/')
    expect(server).toContain('config.timeoutSeconds must be between 5 and 60 for MCP monitors')
  })

  it('keeps an old target only while it does not change', () => {
    for (const [type, old, other] of [['ping_host', '999.1.1.1', '999.1.1.2'], ['website', 'https://u:p@example.com', 'https://u:p@example.org']]) {
      const stored = { type, target: old }
      const [problem] = monitorDefinitionProblems(stored)
      expect(keptByUpdate(problem, { type, target: ` ${old} ` }, stored)).toBe(true)
      expect(keptByUpdate(problem, { type }, stored)).toBe(true)
      expect(keptByUpdate(problem, { type, target: other }, stored)).toBe(false)
    }
    // The server checks these on every update.
    const host = { type: 'ping_host', target: 'https://example.com' }
    expect(keptByUpdate(monitorDefinitionProblems(host)[0], host, host)).toBe(false)
  })
})
