import { describe, expect, it } from '@jest/globals'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTempPlaywrightConfig, exactFilePattern } from '../playwright.js'

/** Playwright reads a file argument, and a RegExp in testMatch, as a case-insensitive pattern for the absolute path. */
const matches = (pattern: string, file: string) => new RegExp(pattern, 'gi').test(file)

describe('selected local Playwright tests', () => {
  it('includes explicitly selected files outside the default discovery glob', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'supercheck (copy) [c++] '))
    const paths = [join(cwd, 'sample.pw.ts'), join(cwd, 'other.spec.ts')]
    const config = createTempPlaywrightConfig(cwd, paths, 'firefox')
    try {
      const source = readFileSync(config.path, 'utf8')
      const list = /testMatch: (\[.*\]),/.exec(source)?.[1]
      const testMatch = new Function(`return ${list}`)() as RegExp[]
      expect(testMatch).toHaveLength(2)
      for (const path of paths) expect(testMatch.some((re) => re.test(path))).toBe(true)
      expect(testMatch.some((re) => re.test(join(cwd, 'unselected.spec.ts')))).toBe(false)
      expect(source).toContain('browserName: "firefox"')
      expect(source).not.toContain('_supercheck_/playwright')
    } finally { config.cleanup(); rmSync(cwd, { recursive: true, force: true }) }
  })

  it.each(['/home/me/shop (copy)/a.pw.ts', '/home/me/c++ shop/a.pw.ts', '/home/me/shop [new]/a.pw.ts', '/srv/a.b/$x^y{1}|z/a.pw.ts'])(
    'selects exactly the file %s',
    (file) => {
      const pattern = exactFilePattern(file, 'linux')
      expect(matches(pattern, file)).toBe(true)
      expect(matches(pattern, file.replace('a.pw.ts', 'aXpw.ts'))).toBe(false)
      expect(matches(pattern, `${file}x`)).toBe(false)
    },
  )

  it('selects a Windows path, with either separator', () => {
    const file = 'C:\\Users\\me\\shop (copy)\\tests\\a.pw.ts'
    const pattern = exactFilePattern(file, 'win32')
    expect(matches(pattern, file)).toBe(true)
    expect(matches(pattern, file.replace(/\\/g, '/'))).toBe(true)
  })
})
