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
