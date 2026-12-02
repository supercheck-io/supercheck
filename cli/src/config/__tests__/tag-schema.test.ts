import { describe, expect, it } from '@jest/globals'
import { tagDefinitionSchema } from '../schema.js'

describe('tag schema', () => {
  it('keeps an existing tag named before the 3-character rule, but refuses a new one', () => {
    expect(tagDefinitionSchema.parse({ id: '7b0c4f8e-2d1a-4c3b-9e5f-6a7b8c9d0e1f', name: 'ai' }).name).toBe('ai')
    expect(() => tagDefinitionSchema.parse({ name: 'ai' })).toThrow(/between 3 and 20/)
    expect(tagDefinitionSchema.parse({ name: 'api' }).name).toBe('api')
  })
})
