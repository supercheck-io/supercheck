/**
 * Formatter Unit Tests
 *
 * Tests for output formatting functions covering:
 * - outputDetail rendering for scalars, nested objects, and arrays
 * - summarizeArray for array-of-object displays
 * - JSON and quiet mode output
 * - formatValue edge cases
 */

import { jest, describe, it, expect, beforeEach } from '@jest/globals'

// Mock logger before imports
const mockOutput = jest.fn<(...args: unknown[]) => void>()
const mockInfo = jest.fn<(...args: unknown[]) => void>()
const hasControl = (text: string) => Array.from(text).some((char) => {
  const code = char.codePointAt(0) ?? 0
  return (code < 0x20 && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f)
})

jest.unstable_mockModule('../../utils/logger.js', () => ({
  logger: {
    output: mockOutput,
    info: mockInfo,
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    success: jest.fn(),
    header: jest.fn(),
  },
}))

const { output, outputDetail, setOutputFormat, getOutputFormat, setWideOutput, outputNarrative } = await import('../formatter.js')
const { setRevealSecrets } = await import('../../utils/redact.js')

describe('Formatter numbers and dates', () => {
  beforeEach(() => { mockOutput.mockClear(); setOutputFormat('table') })
  const shown = () => String(mockOutput.mock.calls[0]![0])
  it('shows an uptime percentage as a number, not as a date', () => {
    outputDetail({ uptime: 63.33 })
    expect(shown()).toContain('63.33')
    expect(shown()).not.toContain('1970')
  })
  it('shows a small number under a date-like key as it is, and a millisecond timestamp as a date', () => {
    outputDetail({ responseTime: 120, resetTime: Date.UTC(2026, 11, 1) })
    expect(shown()).toContain('120')
    expect(shown()).toContain('2026-12-01 00:00:00')
    expect(shown()).not.toContain('1970')
  })
  it('still formats ISO dates', () => {
    outputDetail({ createdAt: '2026-12-01T10:00:00.000Z' })
    expect(shown()).toContain('2026-12-01 10:00:00')
  })
})

describe('Formatter large and cyclic values', () => {
  beforeEach(() => { mockOutput.mockClear(); setOutputFormat('table') })
  it('terminates on a very long nested cell', () => {
    outputDetail({ schema: { blob: '{"ab":1},'.repeat(5000) } })
    expect(mockOutput).toHaveBeenCalled()
  }, 5000)
  it('terminates on a cyclic object', () => {
    const cyc: Record<string, unknown> = { a: 1 }
    cyc.self = cyc
    outputDetail({ x: { cyc } }, { redact: false })
    expect(mockOutput).toHaveBeenCalled()
  }, 5000)
})

describe('Formatter', () => {
  beforeEach(() => {
    mockOutput.mockClear()
    mockInfo.mockClear()
    setOutputFormat('table')
  })

  describe('one-time CLI token keys', () => {
    const token = { id: 't1', name: 'ci', key: 'sck_live_0123456789abcdef0123456789abcdef' }

    it('redacts the key by default', () => {
      setOutputFormat('json')
      outputDetail(token)
      expect(String(mockOutput.mock.calls[0][0])).not.toContain(token.key)
    })

    it('prints the key in table and JSON output under --show-secrets', () => {
      setRevealSecrets(true)
      try {
        outputDetail(token)
        setOutputFormat('json')
        outputDetail(token)
        expect(mockOutput.mock.calls.map(([line]) => String(line)).join('\n')).toContain(token.key)
        expect(String(mockOutput.mock.calls.at(-1)?.[0])).toContain(token.key)
      } finally {
        setRevealSecrets(false)
      }
    })
  })

  describe('setOutputFormat / getOutputFormat', () => {
    it('should default to table format', () => {
      expect(getOutputFormat()).toBe('table')
    })

    it('should switch to json format', () => {
      setOutputFormat('json')
      expect(getOutputFormat()).toBe('json')
      setOutputFormat('table')
    })

    it('should switch to quiet format', () => {
      setOutputFormat('quiet')
      expect(getOutputFormat()).toBe('quiet')
      setOutputFormat('table')
    })
  })

  describe('outputDetail — table mode', () => {
    it('should display scalar key-value pairs', () => {
      outputDetail({ id: '123', name: 'Test', status: 'active' })
      // One Field/Value table contains all scalar fields.
      expect(mockOutput).toHaveBeenCalledTimes(1)
      // Check that all keys are present in output
      const calls = mockOutput.mock.calls.map((c) => String(c[0]))
      expect(calls.some((c) => c.toLowerCase().includes('id') && c.includes('123'))).toBe(true)
      expect(calls.some((c) => c.toLowerCase().includes('name') && c.includes('Test'))).toBe(true)
    })

    it('should handle empty data', () => {
      outputDetail({})
      expect(mockInfo).toHaveBeenCalledWith('No details available.')
    })

    it('should render nested objects as indented sub-sections', () => {
      outputDetail({
        id: '123',
        config: { method: 'GET', timeout: 30 },
      })
      const calls = mockOutput.mock.calls.map((c) => String(c[0]))
      // Should have: id line, empty line, config: header, method line, timeout line
      expect(calls.some((c) => c.toLowerCase().includes('id'))).toBe(true)
      expect(calls.some((c) => c.toLowerCase().includes('config'))).toBe(true)
      expect(calls.some((c) => c.toLowerCase().includes('method') && c.includes('GET'))).toBe(true)
      expect(calls.some((c) => c.toLowerCase().includes('timeout') && c.includes('30'))).toBe(true)
    })

    it('should summarize arrays of objects with count and identifiers', () => {
      outputDetail({
        id: 'job-1',
        tests: [
          { id: 't-1', name: 'Homepage Check' },
          { id: 't-2', name: 'Login Flow' },
        ],
      })
      const calls = mockOutput.mock.calls.map((c) => String(c[0]))
      // tests line should show count and names
      const testsLine = calls.find((c) => c.toLowerCase().includes('tests'))
      expect(testsLine).toBeDefined()
      expect(testsLine).toContain('2 items')
      expect(testsLine).toContain('Homepage Check')
      expect(testsLine).toContain('Login Flow')
    })

    it('should summarize large arrays with ellipsis', () => {
      outputDetail({
        items: [
          { name: 'A' },
          { name: 'B' },
          { name: 'C' },
          { name: 'D' },
        ],
      })
      const calls = mockOutput.mock.calls.map((c) => String(c[0]))
      const itemsLine = calls.find((c) => c.toLowerCase().includes('items'))
      expect(itemsLine).toBeDefined()
      expect(itemsLine).toContain('4 items')
      expect(itemsLine).toContain('...')
    })

    it('should join arrays of primitives with commas', () => {
      outputDetail({
        tags: ['alpha', 'beta', 'gamma'],
      })
      const calls = mockOutput.mock.calls.map((c) => String(c[0]))
      const tagsLine = calls.find((c) => c.toLowerCase().includes('tags'))
      expect(tagsLine).toBeDefined()
      expect(tagsLine).toContain('alpha, beta, gamma')
    })

    it('should show (none) for empty arrays', () => {
      outputDetail({
        tags: [],
      })
      const calls = mockOutput.mock.calls.map((c) => String(c[0]))
      const tagsLine = calls.find((c) => c.toLowerCase().includes('tags'))
      expect(tagsLine).toBeDefined()
    })

    it('should handle boolean values with checkmarks', () => {
      outputDetail({ enabled: true, archived: false })
      const calls = mockOutput.mock.calls.map((c) => String(c[0]))
      expect(calls.some((c) => c.toLowerCase().includes('enabled') && c.includes('✓'))).toBe(true)
      expect(calls.some((c) => c.toLowerCase().includes('archived') && c.includes('✗'))).toBe(true)
    })

    it('should handle null and undefined values with dash', () => {
      outputDetail({ description: null, notes: undefined })
      const calls = mockOutput.mock.calls.map((c) => String(c[0]))
      expect(calls.some((c) => c.toLowerCase().includes('description'))).toBe(true)
    })
  })

  describe('outputDetail — JSON mode', () => {
    it('should output JSON string in json mode', () => {
      setOutputFormat('json')
      const data = { id: '123', name: 'Test' }
      outputDetail(data)
      expect(mockOutput).toHaveBeenCalledWith(JSON.stringify(data, null, 2), {})
      setOutputFormat('table')
    })
  })

  describe('outputDetail — quiet mode', () => {
    it('should output only ID in quiet mode', () => {
      setOutputFormat('quiet')
      outputDetail({ id: 'abc-123', name: 'Test' })
      expect(mockOutput).toHaveBeenCalledTimes(1)
      expect(mockOutput).toHaveBeenCalledWith('abc-123')
      setOutputFormat('table')
    })

    it('should output nothing if no id in quiet mode', () => {
      setOutputFormat('quiet')
      outputDetail({ name: 'Test' })
      expect(mockOutput).not.toHaveBeenCalled()
      setOutputFormat('table')
    })
  })

  describe('output — table mode', () => {
    it('should output a table for array data', () => {
      output([
        { id: 'abc', name: 'Homepage Check' },
        { id: 'def', name: 'Login Flow' },
      ])
      expect(mockOutput).toHaveBeenCalledTimes(1)
      const tableStr = String(mockOutput.mock.calls[0][0])
      expect(tableStr).toContain('Homepage Check')
      expect(tableStr).toContain('Login Flow')
    })

    it('should handle empty arrays', () => {
      output([])
      expect(mockInfo).toHaveBeenCalledWith('No results found.')
    })

    it('should use provided columns', () => {
      output(
        [{ id: '1', name: 'Test', hidden: 'secret' }],
        { columns: [{ key: 'id', header: 'ID' }, { key: 'name', header: 'Name' }] },
      )
      expect(mockOutput).toHaveBeenCalledTimes(1)
      const tableStr = String(mockOutput.mock.calls[0][0])
      expect(tableStr).toContain('Test')
      expect(tableStr).not.toContain('secret')
    })
  })

  describe('output — JSON mode', () => {
    it('should output JSON array', () => {
      setOutputFormat('json')
      const data = [{ id: '1' }, { id: '2' }]
      output(data)
      expect(mockOutput).toHaveBeenCalledWith(JSON.stringify(data, null, 2))
      setOutputFormat('table')
    })
  })

  describe('output — quiet mode', () => {
    it('should output only IDs', () => {
      setOutputFormat('quiet')
      output([{ id: 'a' }, { id: 'b' }])
      expect(mockOutput).toHaveBeenCalledTimes(2)
      expect(mockOutput).toHaveBeenCalledWith('a')
      expect(mockOutput).toHaveBeenCalledWith('b')
      setOutputFormat('table')
    })
  })
  it('bounds timeline table width, omits ANSI in pipes, and preserves full JSON', () => {
    const data = [{ eventData: 'x'.repeat(4111), status: 'identified' }]
    output(data)
    const rendered = String(mockOutput.mock.calls[0][0])
    expect(Math.max(...rendered.split('\n').map((line) => line.length))).toBeLessThanOrEqual(120)
    expect(rendered).not.toContain('\x1b[')
    setOutputFormat('json')
    output(data)
    expect(JSON.parse(String(mockOutput.mock.calls[1][0]))).toEqual(data)
    setOutputFormat('table'); setWideOutput(true)
    output(data)
    expect(String(mockOutput.mock.calls[2][0])).toContain('x'.repeat(4111))
    setWideOutput(false)
  })

  it('summarizes nested scripts in human output, retaining JSON payloads', () => {
    const data = { test: { id: 'test', script: 'Ly8g'.repeat(100) } }
    outputDetail(data)
    expect(mockOutput.mock.calls.flat().join(' ')).not.toContain(data.test.script)
    setOutputFormat('json'); outputDetail(data)
    expect(JSON.parse(String(mockOutput.mock.calls.at(-1)?.[0]))).toEqual(data)
  })

  it('wraps detail tables to narrow terminal widths without truncating long values', () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.stdout, 'columns')
    Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 50 })
    try {
      const value = 'meaningful evidence '.repeat(30)
      outputDetail({ investigationRunId: '019a0000-0000-7000-8000-000000000001', summary: value })
      const text = mockOutput.mock.calls.map((call) => String(call[0])).join('\n')
      expect(Math.max(...text.split('\n').map((line) => line.length))).toBeLessThanOrEqual(50)
      expect(text).not.toContain('…')
      expect(text.match(/meaningful/g)?.length).toBe(30)
    } finally {
      if (descriptor) Object.defineProperty(process.stdout, 'columns', descriptor)
      else Reflect.deleteProperty(process.stdout, 'columns')
    }
  })

  it('keeps narrative text lossless and suppresses it in quiet/JSON mode', () => {
    outputNarrative('Copilot', '# Findings\n\nFirst paragraph\n\n- Next check\n')
    expect(mockOutput.mock.calls.map((call) => call[0]).join('\n')).toContain('# Findings\n\nFirst paragraph\n\n- Next check')
    mockOutput.mockClear(); setOutputFormat('quiet')
    outputNarrative('Copilot', 'private evidence')
    expect(mockOutput).not.toHaveBeenCalled()
    setOutputFormat('json'); outputNarrative('Copilot', 'private evidence')
    expect(mockOutput).not.toHaveBeenCalled()
  })

  it('resolves IDs from resource and investigation envelopes in quiet mode', () => {
    setOutputFormat('quiet')
    outputDetail({ success: true, test: { id: 'test-1', script: 'large script' } })
    outputDetail({ accepted: true, investigationRunId: 'run-1' })
    outputDetail({ id: undefined, summary: 'report' })
    expect(mockOutput.mock.calls.map((call) => call[0])).toEqual(['test-1', 'run-1'])
  })

  it('strips terminal control sequences from server text in tables and detail, leaving JSON unchanged', () => {
    const title = 'Outage \x1b[31mred\x1b[0m \x1b]52;c;ZGF0YQ==\x07\x07'
    const data = [{ title, tags: ['one\x1b[32m', 'two\x07'] }]
    output(data)
    const rendered = String(mockOutput.mock.calls[0][0])
    expect(rendered).toContain('Outage')
    expect(hasControl(rendered)).toBe(false)

    mockOutput.mockClear()
    outputDetail({ title })
    const detail = mockOutput.mock.calls.map((call) => String(call[0])).join('\n')
    expect(detail).toContain('Outage')
    expect(hasControl(detail)).toBe(false)

    mockOutput.mockClear()
    setOutputFormat('json')
    output(data)
    expect(JSON.parse(String(mockOutput.mock.calls[0][0]))).toEqual(data)
    setOutputFormat('table')
  })

})
