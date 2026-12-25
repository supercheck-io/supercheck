import { describe, expect, it } from '@jest/globals'
import {
  decodeStoredTestScript,
  encodeStoredTestScript,
  sanitizeTestScript,
  terminalText,
} from '../script.js'

describe('script encoding', () => {
  it('strips appended sourcemap comments and binary bytes before deploy', () => {
    const source = [
      "import { test } from '@playwright/test';",
      "test('ok', async () => {});",
      '//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJzb3VyY2VzIjpbXX0=',
      '\u0000\uFFFD\u0001binary',
    ].join('\n')

    expect(sanitizeTestScript(source)).toBe(
      "import { test } from '@playwright/test';\ntest('ok', async () => {});\n",
    )
  })

  it('treats Windows line endings as the same script', () => {
    const lf = "import { test } from '@playwright/test';\ntest('ok', async () => {\n});\n"
    const crlf = lf.replace(/\n/g, '\r\n')
    expect(sanitizeTestScript(crlf)).toBe(lf)
    expect(decodeStoredTestScript(Buffer.from(crlf, 'utf8').toString('base64'))).toBe(lf)
    expect(encodeStoredTestScript(crlf)).toBe(encodeStoredTestScript(lf))
    // Some editors double the carriage return; diff compares a script cleaned once with one cleaned twice.
    expect(sanitizeTestScript(lf.replace(/\n/g, '\r\r\n'))).toBe(lf)
  })

  it('encodes UTF-8 source as Base64 for the API', () => {
    const source = "import { test } from '@playwright/test';\ntest('ok', async () => {});\n"
    const encoded = encodeStoredTestScript(source)
    expect(encoded).toMatch(/^[A-Za-z0-9+/=]+$/)
    expect(decodeStoredTestScript(encoded)).toBe(source)
  })

  it('does not treat raw TypeScript as Base64', () => {
    const source = "import { test } from '@playwright/test';\ntest('ok', async () => {});\n"
    expect(decodeStoredTestScript(source)).toBe(source)
  })

  it('keeps newlines and tabs while flattening terminal control characters', () => {
    expect(terminalText('a\r\nb\tc\x1b[31m\x1b]52;c;ZGF0YQ==\x07\x07')).toBe('a\nb\tc [31m ]52;c;ZGF0YQ==  ')
  })
})
