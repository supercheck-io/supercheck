import { describe, expect, it } from '@jest/globals'
import { monitorDefinitionProblems } from '../monitor-definition.js'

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
    expect(monitorDefinitionProblems(definition({ type: 'synthetic_test', target: '', frequencyMinutes: 5 }))).toEqual([])
  })

  it('rejects a synthetic monitor below the 5-minute minimum', () => {
    expect(monitorDefinitionProblems(definition({ type: 'synthetic_test', target: '', frequencyMinutes: 4 }))).toContain('synthetic monitors can run no more often than every 5 minutes')
  })

  it('rejects a synthetic monitor above 1440 minutes', () => {
    expect(monitorDefinitionProblems(definition({ type: 'synthetic_test', target: '', frequencyMinutes: 1441 }))).toContain('frequencyMinutes must be an integer from 1 to 1440 minutes')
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
