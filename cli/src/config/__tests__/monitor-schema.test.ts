import { describe, it, expect } from '@jest/globals'
import { monitorDefinitionSchema } from '../schema.js'
import { MONITOR_CONFIG_KEYS } from '../../utils/monitor-config-keys.js'
import { monitorDefinitionProblems } from '../../utils/monitor-definition.js'

const monitor = (config: Record<string, unknown>) => ({ name: 'M', type: 'website' as const, target: 'https://example.com', config })

describe('monitor config keys', () => {
  it('accepts canonical keys', () => {
    expect(monitorDefinitionSchema.safeParse(monitor({ enableSslCheck: true, sslDaysUntilExpirationWarning: 21, expectedStatusCodes: '200-299', method: 'GET' })).success).toBe(true)
  })
  it('rejects misnamed keys', () => {
    const result = monitorDefinitionSchema.safeParse(monitor({ sslCheck: true, mthod: 'GET' }))
    expect(result.success).toBe(false)
    expect(JSON.stringify(result.error?.issues)).toContain('Unknown monitor config keys: sslCheck, mthod')
  })
  it('accepts every known config key and rejects unknown top-level keys in monitorDefinitionProblems', () => {
    const config = {
      method: 'GET', headers: { 'X-Test': '1' }, body: '{}', expectedStatusCodes: '200', keywordInBody: 'ok', keywordInBodyShouldBePresent: true,
      auth: { type: 'none' }, aiEndpoint: { model: 'm' }, heartbeat: { graceMinutes: 5 }, mcp: { auth: { type: 'none' } }, port: 443,
      protocol: 'tcp', expectClosed: false, enableSslCheck: true, sslDaysUntilExpirationWarning: 30, sslCheckFrequencyHours: 24,
      timeoutSeconds: 30, regions: ['us-east-1'], locationConfig: { locations: ['us-east-1'], strategy: 'all', threshold: 50 },
      retryStrategy: { maxRetries: 1, backoffFactor: 1 }, alertChannels: [], testId: '019a0000-0000-7000-8000-000000000001', testTitle: 'T',
      playwrightOptions: { headless: true },
    }
    expect([...MONITOR_CONFIG_KEYS].filter((key) => !(key in config))).toEqual([])
    const definition = { name: 'M', type: 'http_request', target: 'https://example.com', config }
    expect(monitorDefinitionProblems(definition)).toEqual([])
    expect(monitorDefinitionProblems({ ...definition, config: { ...config, bogusKey: true } })).toEqual(['Unknown monitor config key: bogusKey'])
  })
})
