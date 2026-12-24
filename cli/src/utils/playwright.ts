import { ensureGitignoreEntries } from './gitignore.js'
import { CLIError, ExitCode } from './errors.js'
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

export type TempPlaywrightConfig = {
  path: string
  cleanup: () => void
}

/**
 * Playwright reads file arguments as regular expressions and `testMatch` strings as globs, so a folder such as
 * `shop (copy)` or a Windows path would not match itself.
 */
export function exactFilePattern(path: string, platform: NodeJS.Platform = process.platform): string {
  const segments = path.split(platform === 'win32' ? /[\\/]/ : '/')
  const separator = platform === 'win32' ? '[\\\\/]' : '/'
  return `${segments.map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(separator)}$`
}

export function createTempPlaywrightConfig(cwd: string, files: string[], browser = 'chromium', configPath?: string): TempPlaywrightConfig {
  if (configPath) {
    const path = resolve(cwd, configPath)
    if (!existsSync(path)) throw new CLIError(`Playwright config not found: ${path}`, ExitCode.ConfigError)
    return { path, cleanup: () => undefined }
  }
  ensureGitignoreEntries(cwd)
  const dir = mkdtempSync(join(cwd, '.supercheck-playwright-'))
  const filePath = join(dir, 'playwright.supercheck.config.mjs')
  const testMatch = files.map((file) => `new RegExp(${JSON.stringify(exactFilePattern(file))}, 'i')`)

  const contents = [
    "import { defineConfig } from '@playwright/test'",
    '',
    'export default defineConfig({',
    `  testDir: ${JSON.stringify(cwd)},`,
    `  outputDir: ${JSON.stringify(resolve(cwd, '.supercheck-artifacts'))},`,
    `  use: { browserName: ${JSON.stringify(browser)}, trace: 'retain-on-failure', screenshot: 'only-on-failure' },`,
    `  testMatch: [${testMatch.join(', ')}],`,
    '})',
    '',
  ].join('\n')

  writeFileSync(filePath, contents, 'utf-8')

  return {
    path: filePath,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
