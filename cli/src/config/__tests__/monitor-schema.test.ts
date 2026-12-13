import { describe, it, expect } from '@jest/globals'
import { monitorDefinitionSchema } from '../schema.js'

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
})
