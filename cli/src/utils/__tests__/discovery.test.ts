import { posix, win32 } from 'node:path'
import { describe, expect, it } from '@jest/globals'
import { DEFAULT_TEST_MATCH } from '../../config/schema.js'
import { matchGlob, testFilePath } from '../discovery.js'

describe('testFilePath', () => {
  it('uses forward slashes on Windows, so the default pattern finds the file', () => {
    const path = testFilePath('C:\\repo', 'C:\\repo\\_supercheck_\\playwright\\shop\\login.pw.ts', win32)
    expect(path).toBe('_supercheck_/playwright/shop/login.pw.ts')
    expect(matchGlob(path, DEFAULT_TEST_MATCH.playwright)).toBe(true)
  })

  it('keeps a backslash in a file name on other systems', () => {
    expect(testFilePath('/repo', '/repo/tests/a\\b.pw.ts', posix)).toBe('tests/a\\b.pw.ts')
  })
})
