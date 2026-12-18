import { describe, expect, it } from '@jest/globals'
import { tagDefinitionSchema } from '../schema.js'

describe('tag schema', () => {
  it('keeps an existing tag named before the 3-character rule, but refuses a new one', () => {
    expect(tagDefinitionSchema.parse({ id: '7b0c4f8e-2d1a-4c3b-9e5f-6a7b8c9d0e1f', name: 'ai' }).name).toBe('ai')
    expect(() => tagDefinitionSchema.parse({ name: 'ai' })).toThrow(/between 3 and 20/)
    expect(tagDefinitionSchema.parse({ name: 'api' }).name).toBe('api')
  })

  it('checks the same name charset and length as the API', () => {
    for (const name of ['api', 'release_1', 'eu-west', 'a'.repeat(20)]) {
      expect(tagDefinitionSchema.safeParse({ name }).success).toBe(true)
    }
    for (const name of ['my tag', 'bad!char', 'a'.repeat(21), 'ab']) {
      expect(tagDefinitionSchema.safeParse({ name }).success).toBe(false)
    }
    // A pulled tag keeps its stored name even when it predates the rules.
    expect(tagDefinitionSchema.safeParse({ id: '7b0c4f8e-2d1a-4c3b-9e5f-6a7b8c9d0e1f', name: 'my tag' }).success).toBe(true)
    expect(tagDefinitionSchema.safeParse({ id: '7b0c4f8e-2d1a-4c3b-9e5f-6a7b8c9d0e1f', name: 'release-candidate-2025-q4' }).success).toBe(true)
  })

  it('checks the colour format as #RRGGBB', () => {
    for (const color of [undefined, '', '#3B82F6', '#abcdef']) {
      expect(tagDefinitionSchema.safeParse({ name: 'api', color }).success).toBe(true)
    }
    for (const color of ['red', '#FFF', '#3B82F6AA', '#GGGGGG']) {
      expect(tagDefinitionSchema.safeParse({ name: 'api', color }).success).toBe(false)
    }
  })
})
