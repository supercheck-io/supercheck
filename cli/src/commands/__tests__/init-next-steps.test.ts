import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

const messages: string[] = []
const log = (message: string) => messages.push(message)
let token: string | null = null

jest.unstable_mockModule('../../utils/logger.js', () => ({
  logger: { info: log, warn: log, success: log, error: log, header: log, debug: jest.fn(), newline: jest.fn() },
}))
jest.unstable_mockModule('../../output/formatter.js', () => ({ outputMutation: jest.fn() }))
jest.unstable_mockModule('../../utils/gitignore.js', () => ({ ensureGitignoreEntries: () => [] }))
jest.unstable_mockModule('../../utils/package-manager.js', () => ({
  detectPackageManager: () => 'npm', ensurePackageJson: () => false, installDependencies: jest.fn(),
}))
jest.unstable_mockModule('../../utils/deps.js', () => ({
  installPlaywrightBrowsers: jest.fn(), isK6Installed: () => ({ installed: true }), getK6InstallHint: () => '',
}))
jest.unstable_mockModule('../../auth/store.js', () => ({
  getStoredBaseUrl: () => 'https://app.example.com',
  getStoredOrganization: () => null,
  getStoredProject: () => null,
  getToken: () => token,
}))
jest.unstable_mockModule('../../api/client.js', () => ({
  getApiClient: () => ({ request: async () => ({ data: { organization: { id: 'org' }, project: { id: 'project' } } }) }),
}))

const { initCommand } = await import('../init.js')

let cwd: string
let cwdSpy: ReturnType<typeof jest.spyOn>
const output = () => messages.join('\n')
const init = () => initCommand.parseAsync(['node', 'init', '--skip-install', '--skip-examples'])

beforeEach(() => {
  cwd = mkdtempSync(resolve(tmpdir(), 'supercheck-init-steps-'))
  cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(cwd)
  messages.length = 0
  initCommand.setOptionValue('force', false)
})
afterEach(() => {
  cwdSpy.mockRestore()
  rmSync(cwd, { recursive: true, force: true })
})

describe('init next steps', () => {
  it('tells an unauthenticated user to log in', async () => {
    token = null
    await init()
    expect(output()).toContain('supercheck login --token <your-token>')
  })

  it('does not tell an authenticated user to log in again', async () => {
    token = 'sck_live_test'
    await init()
    expect(output()).not.toContain('supercheck login')
    expect(output()).toContain('supercheck diff')
  })
})
