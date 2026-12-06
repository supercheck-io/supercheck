/**
 * Validation Utility Unit Tests
 *
 * Tests for parseIntStrict covering:
 * - Valid integer parsing
 * - NaN rejection
 * - Min/max constraint enforcement
 * - Clear error messages
 */

import { describe, it, expect, jest } from '@jest/globals'
import { parseBooleanStrict, parseIntStrict } from '../number.js'
import { ApiRequestError, CLIError, ExitCode } from '../errors.js'
import {
  isK6Script,
  validateScriptTypeMatch,
  normalizeTestTypeForApi,
  validateScripts,
  rejectGlobTestRefs,
} from '../validation.js'

describe('rejectGlobTestRefs', () => {
  it('rejects a job test glob, which deploy could never resolve', () => {
    expect(() => rejectGlobTestRefs([{ type: 'job', name: 'nightly', definition: { tests: ['login.pw.ts', 'checkout/*.pw.ts'] } }]))
      .toThrow(expect.objectContaining({ exitCode: ExitCode.ConfigError, message: expect.stringContaining('job/nightly: test reference "checkout/*.pw.ts"') }))
  })

  it('rejects a requirement test glob', () => {
    expect(() => rejectGlobTestRefs([{ type: 'requirement', name: 'r', definition: { tests: ['**/*.pw.ts'] } }])).toThrow(CLIError)
  })

  it('accepts a reference that exactly names a local test, even with a literal `*`', () => {
    expect(() => rejectGlobTestRefs([
      { type: 'test', name: 'star*.pw.ts', definition: {} },
      { type: 'job', name: 'j', definition: { tests: ['star*.pw.ts', '_supercheck_/star*.pw.ts'] } },
    ])).not.toThrow()
  })

  it('accepts names with brackets or braces, UUIDs, and other resource types', () => {
    expect(() => rejectGlobTestRefs([
      { type: 'job', name: 'j', definition: { tests: ['checkout [smoke].pw.ts', '{a}.pw.ts', '018f0000-0000-7000-8000-000000000001'] } },
      { type: 'monitor', name: 'm', definition: { tests: ['*'] } },
    ])).not.toThrow()
  })
})

describe('parseIntStrict', () => {
  it('rejects integers that cannot be represented precisely', () => {
    expect(() => parseIntStrict('9007199254740993', '--limit')).toThrow(
      'not a valid integer',
    )
  })
  describe('valid inputs', () => {
    it('should parse a valid positive integer', () => {
      expect(parseIntStrict('42', '--timeout')).toBe(42)
    })

    it('should parse zero', () => {
      expect(parseIntStrict('0', '--retries')).toBe(0)
    })

    it('should parse negative integers', () => {
      expect(parseIntStrict('-5', '--offset')).toBe(-5)
    })

    it('should parse large integers', () => {
      expect(parseIntStrict('86400', '--timeout')).toBe(86400)
    })

    it('should parse integers with leading whitespace (parseInt behavior)', () => {
      expect(parseIntStrict('  100', '--value')).toBe(100)
    })
  })

  describe('invalid inputs', () => {
    it('should throw CLIError for non-numeric strings', () => {
      expect(() => parseIntStrict('abc', '--timeout')).toThrow(CLIError)
    })

    it('should throw CLIError for partial numeric strings (e.g. 30abc)', () => {
      expect(() => parseIntStrict('30abc', '--timeout')).toThrow(CLIError)
    })

    it('should throw CLIError for empty string', () => {
      expect(() => parseIntStrict('', '--timeout')).toThrow(CLIError)
    })

    it('should throw with ConfigError exit code', () => {
      try {
        parseIntStrict('abc', '--timeout')
      } catch (err) {
        expect(err).toBeInstanceOf(CLIError)
        expect((err as CLIError).exitCode).toBe(ExitCode.ConfigError)
      }
    })

    it('should include the option name in error message', () => {
      expect(() => parseIntStrict('xyz', '--expires-in')).toThrow(
        /--expires-in/,
      )
    })

    it('should include the invalid value in error message', () => {
      expect(() => parseIntStrict('xyz', '--timeout')).toThrow(/"xyz"/)
    })
  })

  describe('min constraint', () => {
    it('should accept values at the minimum', () => {
      expect(parseIntStrict('60', '--expires-in', { min: 60 })).toBe(60)
    })

    it('should accept values above the minimum', () => {
      expect(parseIntStrict('120', '--expires-in', { min: 60 })).toBe(120)
    })

    it('should throw for values below the minimum', () => {
      expect(() => parseIntStrict('30', '--expires-in', { min: 60 })).toThrow(
        /below the minimum/,
      )
    })

    it('should include the minimum value in error message', () => {
      expect(() => parseIntStrict('0', '--timeout', { min: 1 })).toThrow(
        /minimum of 1/,
      )
    })
  })

  describe('max constraint', () => {
    it('should accept values at the maximum', () => {
      expect(parseIntStrict('100', '--retries', { max: 100 })).toBe(100)
    })

    it('should accept values below the maximum', () => {
      expect(parseIntStrict('50', '--retries', { max: 100 })).toBe(50)
    })

    it('should throw for values above the maximum', () => {
      expect(() => parseIntStrict('200', '--retries', { max: 100 })).toThrow(
        /exceeds the maximum/,
      )
    })
  })

  describe('combined constraints', () => {
    it('should accept values within range', () => {
      expect(
        parseIntStrict('60', '--expires-in', { min: 60, max: 86400 }),
      ).toBe(60)
    })

    it('should reject values below min in combined constraints', () => {
      expect(() =>
        parseIntStrict('1', '--expires-in', { min: 60, max: 86400 }),
      ).toThrow(/below the minimum/)
    })

    it('should reject values above max in combined constraints', () => {
      expect(() =>
        parseIntStrict('100000', '--expires-in', { min: 60, max: 86400 }),
      ).toThrow(/exceeds the maximum/)
    })
  })
})

describe('parseBooleanStrict', () => {
  it('should parse true values', () => {
    expect(parseBooleanStrict('true', '--active')).toBe(true)
    expect(parseBooleanStrict(' TRUE ', '--active')).toBe(true)
  })

  it('should parse false values', () => {
    expect(parseBooleanStrict('false', '--active')).toBe(false)
    expect(parseBooleanStrict(' False ', '--active')).toBe(false)
  })

  it('should reject invalid boolean strings', () => {
    expect(() => parseBooleanStrict('yes', '--active')).toThrow(CLIError)
    expect(() => parseBooleanStrict('1', '--active')).toThrow(
      /Expected "true" or "false"/,
    )
  })
})

describe('script type validation helpers', () => {
  const k6Script =
    "import http from 'k6/http'\nexport default function() { http.get('https://example.com') }"
  const playwrightScript =
    "import { test } from '@playwright/test'\ntest('ok', async ({ page }) => { await page.goto('https://example.com') })"

  it('detects k6 scripts by import pattern', () => {
    expect(isK6Script(k6Script)).toBe(true)
    expect(isK6Script(playwrightScript)).toBe(false)
  })

  it('detects identical k6 scripts on consecutive calls', () => {
    expect(isK6Script(k6Script)).toBe(true)
    expect(isK6Script(k6Script)).toBe(true)
    expect(validateScriptTypeMatch(k6Script, 'performance')).toBeUndefined()
    expect(validateScriptTypeMatch(k6Script, 'browser')).toContain('k6 imports')
  })

  it.each(['performance', 'browser'] as const)(
    'leaves syntax diagnostics to the server for %s scripts', (type) => {
      const script = "import http from 'k6/http'; const value = ;"
      expect(validateScriptTypeMatch(script, type)).toBeUndefined()
    },
  )

  it('rejects k6 script declared as browser type', () => {
    const error = validateScriptTypeMatch(k6Script, 'browser')
    expect(error).toContain('k6 imports')
    expect(error).toContain('performance')
  })

  it('rejects non-k6 script declared as performance type', () => {
    const error = validateScriptTypeMatch(playwrightScript, 'performance')
    expect(error).toContain('does not contain k6 imports')
  })

  it('accepts matching script/type combinations', () => {
    expect(validateScriptTypeMatch(k6Script, 'performance')).toBeUndefined()
    expect(validateScriptTypeMatch(playwrightScript, 'browser')).toBeUndefined()
  })

  it('normalizes local type aliases to API types', () => {
    expect(normalizeTestTypeForApi('playwright')).toBe('browser')
    expect(normalizeTestTypeForApi('k6')).toBe('performance')
    expect(normalizeTestTypeForApi('load')).toBe('performance')
    expect(normalizeTestTypeForApi('api')).toBe('api')
    expect(normalizeTestTypeForApi(' Agent ')).toBe('agent')
    expect(normalizeTestTypeForApi('AGENT')).toBe('agent')
    expect(normalizeTestTypeForApi('unknown')).toBeUndefined()
    expect(normalizeTestTypeForApi('agents')).toBeUndefined()
  })
})

describe('validation diagnostics', () => {
  it('formats structured server errors once with their source location', async () => {
    const { ApiClient } = await import('../../api/client.js')
    const client = new ApiClient()
    jest.spyOn(client, 'post').mockRejectedValue(new ApiRequestError(
      'API request failed: POST /api/validate-script → 400', 400,
      { error: 'Syntax error: Unexpected ";"', line: 4, column: 13 },
    ))
    const [result] = await validateScripts(client, [{ name: 'bad', script: 'const x = ;' }])
    expect(result.error).toBe('Syntax error: Unexpected ";" (line 4, column 13)')
  })

  it('shows the server message, not the request method and path, for a 413', async () => {
    const { ApiClient } = await import('../../api/client.js')
    const client = new ApiClient()
    jest.spyOn(client, 'post').mockRejectedValue(new ApiRequestError(
      'API request failed: POST /api/validate-script → 413', 413, { error: 'Script cannot exceed 1000000 characters' },
    ))
    const [result] = await validateScripts(client, [{ name: 'large', script: 'test()' }])
    expect(result.error).toBe('Script cannot exceed 1000000 characters')
  })

  it.each([
    [413, ''],
    [413, '<html><body>Request Entity Too Large</body></html>'],
    [400, undefined],
  ])('keeps the %s status when the error body is empty or HTML', async (status, body) => {
    const { ApiClient } = await import('../../api/client.js')
    const client = new ApiClient()
    jest.spyOn(client, 'post').mockRejectedValue(new ApiRequestError(
      'API request failed: POST /api/validate-script → ' + status, status, body,
    ))
    const [result] = await validateScripts(client, [{ name: 'big', script: 'test()' }])
    expect(result.error).toBe(`${status}: Validation failed`)
  })

  it.each([401, 403, 404, 405, 408, 409, 429, 503, undefined])('rethrows a %s failure instead of reporting an invalid script', async (status) => {
    const { ApiClient } = await import('../../api/client.js')
    const client = new ApiClient()
    jest.spyOn(client, 'post').mockRejectedValue(new ApiRequestError('failed', status, 'upstream unavailable'))
    await expect(validateScripts(client, [{ name: 'test', script: 'test()' }])).rejects.toBeInstanceOf(ApiRequestError)
  })
})

describe('k6 module detection parity', () => {
  it.each([
    "import 'k6/http'; export default function() {}",
    "  import http from 'k6/http'; export default function() {}",
    "import {\n check,\n sleep\n} from 'k6'; export default function() {}",
  ])('detects supported import forms: %s', (script) => {
    expect(isK6Script(script)).toBe(true)
  })
})

describe('commented imports', () => {
  it('does not classify a browser test from an example in a comment', () => {
    expect(
      isK6Script(
        "// import http from 'k6/http';\nimport { test } from '@playwright/test';\ntest('x', () => {});",
      ),
    ).toBe(false)
  })
})

describe('runtime import parsing', () => {
  it.each([
    [
      "/*\nimport http from 'k6/http';\n*/\nimport {test} from '@playwright/test'; test('x',()=>{});",
      false,
    ],
    ['const text = "; import http from \'k6/http\';";', false],
    [
      "import value from 'example'; import http from 'k6/http'; export default function(){}",
      true,
    ],
    ["import type {X} from 'k6'; export const x = 1;", false],
    ["export type {X} from 'k6';", false],
    ["import {type X} from 'k6';", true],
    ["export {type X} from 'k6';", true],
    ["export {check} from 'k6';", true],
    ["import http from 'k6/http'; export default function(){}", true],
  ])('classifies only runtime imports: %s', (script, expected) => {
    expect(isK6Script(script as string)).toBe(expected)
  })
})

it('inspects imports without evaluating submitted code or resolving modules', () => {
  expect(
    isK6Script(
      "throw new Error('do not execute'); import http from 'k6/http'; import value from 'missing-package';",
    ),
  ).toBe(true)
})
