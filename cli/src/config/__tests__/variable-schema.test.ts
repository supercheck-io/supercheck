import { describe, expect, it } from '@jest/globals'
import { variableDefinitionSchema } from '../schema.js'

describe('variable schema', () => {
  it('checks the API key rules and reserved names', () => {
    for (const key of ['API_KEY', 'REGION', 'A1_B2', 'A'.repeat(20)]) {
      expect(variableDefinitionSchema.safeParse({ key, value: 'x' }).success).toBe(true)
    }
    for (const key of ['api_key', '1KEY', 'BAD KEY', 'KEY-WITH-DASH', 'ABC', 'A'.repeat(21), 'SUPERCHECK_TOKEN', 'PATH', 'HOME', 'USER', 'NODE_ENV', 'PORT']) {
      expect(variableDefinitionSchema.safeParse({ key, value: 'x' }).success).toBe(false)
    }
  })

  it('requires a value of 1-10000 characters except for an empty secret (keep stored value)', () => {
    expect(variableDefinitionSchema.safeParse({ key: 'API_KEY', value: 'x'.repeat(10000) }).success).toBe(true)
    expect(variableDefinitionSchema.safeParse({ key: 'API_KEY', value: 'x'.repeat(10001) }).success).toBe(false)
    expect(variableDefinitionSchema.safeParse({ key: 'API_KEY', value: '' }).success).toBe(false)
    expect(variableDefinitionSchema.safeParse({ key: 'API_KEY', value: '', isSecret: true }).success).toBe(true)
  })

  it('caps description at 300 characters', () => {
    expect(variableDefinitionSchema.safeParse({ key: 'API_KEY', value: 'x', description: 'd'.repeat(300) }).success).toBe(true)
    expect(variableDefinitionSchema.safeParse({ key: 'API_KEY', value: 'x', description: 'd'.repeat(301) }).success).toBe(false)
  })
})
