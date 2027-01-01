import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

let resources: Record<string, unknown> = {}
let requirementsError: Error | undefined
let onCallError: Error | undefined
const confirm = jest.fn<(...args: unknown[]) => Promise<void>>()
const install = jest.fn<(...args: unknown[]) => Promise<void>>(async () => undefined)
const messages: string[] = []
const log = (message: string) => messages.push(message)
jest.unstable_mockModule('../../api/authenticated-client.js', () => ({
  createAuthenticatedClient: () => ({
    getBaseUrl: () => 'https://app.supercheck.io',
    get: async (path: string) => ({ data: path === '/api/context'
      ? { organization: { id: 'org' }, project: { id: 'project' } }
      : resources[path] ?? [] }),
  }),
}))
let existingConfig: unknown = null
jest.unstable_mockModule('../../config/loader.js', () => ({ tryLoadConfig: async () => existingConfig }))
jest.unstable_mockModule('../../utils/resources.js', () => ({
  fetchOnCallSchedules: async () => {
    if (onCallError) throw onCallError
    return resources['/api/on-call/schedules'] ?? []
  },
  fetchEscalationPolicies: async () => resources['/api/on-call/policies'] ?? [],
  onCallScheduleToDefinition: (item: unknown) => item,
  escalationPolicyToDefinition: (item: unknown) => item,
  fetchAllPages: async (_client: unknown, path: string) => resources[path] ?? [],
  fetchRemoteRequirements: async () => {
    if (requirementsError) throw requirementsError
    return resources['/api/requirements'] ?? []
  },
  fetchStatusPagesWithComponents: async () => resources['/api/status-pages'] ?? [],
}))
jest.unstable_mockModule('../../utils/spinner.js', () => ({
  withSpinner: async (_text: string, fn: () => Promise<unknown>) => fn(),
}))
jest.unstable_mockModule('../../utils/prompt.js', () => ({ confirmPrompt: confirm }))
jest.unstable_mockModule('../../utils/package-manager.js', () => ({
  detectPackageManager: () => 'npm', ensurePackageJson: jest.fn(), installDependencies: install,
}))
jest.unstable_mockModule('../../utils/logger.js', () => ({
  logger: { info: log, warn: log, success: log, error: log, header: log, debug: jest.fn(), newline: jest.fn() },
}))
const { ApiRequestError } = await import('../../utils/errors.js')
const { pullCommand } = await import('../pull.js')
const { setRevealSecrets } = await import('../../utils/redact.js')
const remoteTest = { id: '019a0000-0000-7000-8000-000000000001', title: 'Homepage', type: 'browser', script: '// @title Homepage\n' }
let cwd: string
let cwdSpy: ReturnType<typeof jest.spyOn>
const output = () => messages.join('\n')
const pull = (...flags: string[]) => pullCommand.parseAsync(['node', 'pull', ...flags])

beforeEach(() => {
  cwd = mkdtempSync(resolve(tmpdir(), 'supercheck-pull-output-'))
  cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(cwd)
  writeFileSync(resolve(cwd, 'package.json'), '{}')
  resources = { '/api/monitors': [{ id: 'monitor', name: 'Website', type: 'website' }],
    '/api/notification-providers': [{ id: 'provider', name: 'Discord', type: 'discord', config: {} }] }
  messages.length = 0
  onCallError = undefined
  existingConfig = null
  confirm.mockReset().mockRejectedValue(new Error('ABORTED'))
  install.mockClear()
  for (const option of ['force', 'testsOnly', 'configOnly', 'dryRun']) pullCommand.setOptionValue(option, false)
})
afterEach(() => {
  cwdSpy.mockRestore()
  rmSync(cwd, { recursive: true, force: true })
})

describe('pull output and local file effects', () => {
  it('identifies config resources when the remote has no tests and safely defaults to no', async () => {
    await expect(pull()).rejects.toThrow('ABORTED')
    expect(output()).toContain('1 monitor(s), 1 notification provider(s)')
    expect(output()).toContain('No remote test scripts to pull.')
    expect(output()).toContain('replace supercheck.config.ts')
    expect(output()).not.toContain('write test scripts')
    expect(confirm).toHaveBeenCalledWith('Continue?', expect.objectContaining({ default: false, changes: expect.any(Array), context: expect.any(Object) }))
    expect(existsSync(resolve(cwd, 'supercheck.config.ts'))).toBe(false)
  })

  it.each([
    { flags: ['--tests-only'], writesConfig: false, writesTests: true },
    { flags: ['--config-only'], writesConfig: true, writesTests: false },
    { flags: [], writesConfig: true, writesTests: true },
  ])('describes only the selected writes: $flags', async ({ flags, writesConfig, writesTests }) => {
    resources['/api/tests'] = [remoteTest]
    await expect(pull(...flags)).rejects.toThrow('ABORTED')
    expect(output().includes('replace supercheck.config.ts')).toBe(writesConfig)
    expect(output().includes('write test scripts')).toBe(writesTests)
    expect(output()).toContain('Pull only copies remote resources to local files.')
  })

  it('scopes an empty tests-only result to test scripts', async () => {
    await pull('--tests-only')
    expect(output()).toContain('No test scripts found on the remote project.')
    expect(output()).toContain('Local-only test scripts are preserved')
    expect(confirm).not.toHaveBeenCalled()
  })

  it('refuses to pull when the config declares requirements but the server has no requirements API', async () => {
    const configPath = resolve(cwd, 'supercheck.config.ts')
    writeFileSync(configPath, 'keep me')
    existingConfig = { config: { project: { organization: 'org', project: 'project' }, requirements: [{ title: 'Login' }] }, configPath }
    requirementsError = new ApiRequestError('Not Found', 404)
    try {
      await expect(pull('--force')).rejects.toThrow('does not support requirements')
      expect(readFileSync(configPath, 'utf-8')).toBe('keep me')
    } finally {
      existingConfig = null
      requirementsError = undefined
    }
  })

  it('writes @tags from the list item when the detail response carries no tags', async () => {
    const { id } = remoteTest
    resources['/api/tests'] = [{ id, title: 'Homepage', type: 'browser', tags: [{ id: 't', name: 'core' }] }]
    resources[`/api/tests/${id}`] = { id, title: 'Homepage', type: 'browser', script: "test('home', async () => {})\n" }
    await pull('--tests-only', '--force')
    const folder = resolve(cwd, '_supercheck_/playwright')
    const file = readdirSync(folder).find((name) => name.includes(id))!
    expect(readFileSync(resolve(folder, file), 'utf-8')).toContain('// @tags core')
  })

  it('preserves local-only scripts when pulling config resources', async () => {
    const folder = resolve(cwd, '_supercheck_/playwright')
    mkdirSync(folder, { recursive: true })
    const path = resolve(folder, 'local-only.019a0000-0000-7000-8000-000000000002.pw.ts')
    writeFileSync(path, 'local-only script')
    confirm.mockResolvedValue(undefined)
    await pull()
    expect(readFileSync(path, 'utf-8')).toBe('local-only script')
    expect(readFileSync(resolve(cwd, 'supercheck.config.ts'), 'utf-8')).toContain('Website')
    expect(output()).toContain('Local-only test scripts are preserved')
    expect(output()).not.toContain('Install dependencies:')
  })

  it.each([
    ['_supercheck_/playwright/**/*.pw.ts', '_supercheck_/playwright'],
    ['./e2e/**/*.pw.ts', 'e2e'],
    ['e2e/**/*.{pw,spec}.ts', 'e2e'],
    ['e2e/{smoke}/**/*.pw.ts', 'e2e/{smoke}'], // literal braces
    ['{e2e,web}/*.pw.ts', undefined],
  ])('restores an empty or missing test file with testMatch %s', async (testMatch, folder) => {
    resources['/api/tests'] = [{ ...remoteTest, script: Buffer.from('export {}\n').toString('base64') }]
    existingConfig = { config: { schemaVersion: '1.0', project: { organization: 'org', project: 'project' }, tests: { playwright: { testMatch } } }, configPath: resolve(cwd, 'supercheck.config.ts') }
    if (!folder) {
      await expect(pull('--tests-only', '--force')).rejects.toThrow('Cannot import test into custom pattern')
      return
    }
    await pull('--tests-only', '--force')
    const [name] = readdirSync(resolve(cwd, folder))
    const file = resolve(cwd, folder, name!)
    expect(readFileSync(file, 'utf8')).toContain('export {}')
    writeFileSync(file, '')
    await pull('--tests-only', '--force')
    expect(readFileSync(file, 'utf8')).toContain('export {}')
    expect(readdirSync(resolve(cwd, folder)).filter((entry) => entry.endsWith('.pw.ts'))).toEqual([name])
  })
  it('keeps dry-run read-only and labels skipped file variables', async () => {
    unlinkSync(resolve(cwd, 'package.json'))
    resources['/api/variables'] = [{ id: 'file', key: 'UPLOAD', type: 'file' }]
    await pull('--dry-run')
    expect(output()).toContain('No remote test scripts to pull.')
    expect(output()).toContain('(file; skipped — managed via dashboard)')
    expect(output()).toContain('Dry run — no files written.')
    expect(output()).toContain('A pull would create or replace supercheck.config.ts')
    expect(output()).toContain('A pull would also create package.json')
    expect(confirm).not.toHaveBeenCalled()
    expect(install).not.toHaveBeenCalled()
    expect(existsSync(resolve(cwd, 'supercheck.config.ts'))).toBe(false)
    expect(existsSync(resolve(cwd, 'package.json'))).toBe(false)
  })

  it('labels each test with its real type in the dry-run preview', async () => {
    resources['/api/tests'] = [
      { id: '019a0000-0000-7000-8000-000000000011', title: 'Payments API', type: 'api' },
      { id: '019a0000-0000-7000-8000-000000000012', title: 'Orders DB', type: 'database' },
    ]
    await pull('--dry-run')
    expect(output()).toContain('Payments API (api)')
    expect(output()).toContain('Orders DB (database)')
    expect(output()).not.toContain('(playwright)')
  })

  it('strips terminal control sequences from on-call names in the dry-run preview', async () => {
    resources['/api/on-call/schedules'] = [{ id: '019a0000-0000-7000-8000-000000000021', name: 'Primary\x1b[31m\x1b]52;c;ZGF0YQ==\x07', timezone: 'UTC', rotation: 'weekly', handoffTime: '09:00', handoffWeekday: 1, members: [] }]
    resources['/api/on-call/policies'] = [{ id: '019a0000-0000-7000-8000-000000000022', name: 'Prod\x07', wholeProject: true, services: [], steps: [{ targetType: 'schedule', targetId: '019a0000-0000-7000-8000-000000000021' }] }]
    await pull('--dry-run')
    expect(output()).toContain('On-call schedules (1):')
    expect(output()).toContain('Primary')
    expect(Array.from(output()).some((char) => {
      const code = char.codePointAt(0) ?? 0
      return (code < 0x20 && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f)
    })).toBe(false)
  })

  it('writes schedules used by project policies and retains configured schedules', async () => {
    const primary = { id: '019a0000-0000-7000-8000-000000000021', name: 'Primary', timezone: 'UTC', rotation: 'daily', handoffTime: '09:00' }
    const configured = { id: '019a0000-0000-7000-8000-000000000023', name: 'Configured spare' }
    const tracked = { name: 'Previously deployed' }
    const trackedId = '019a0000-0000-7000-8000-000000000025'
    writeFileSync(resolve(cwd, 'supercheck.state.json'), JSON.stringify({
      version: 1, targets: { 'https://app.supercheck.io|org|project': { 'onCallSchedule:Previously deployed': trackedId } },
    }))
    const local = { name: 'Local draft' }
    const configPath = resolve(cwd, 'supercheck.config.ts')
    existingConfig = { configPath, config: { project: { organization: 'org', project: 'project' }, onCallSchedules: [configured, tracked, local] } }
    resources['/api/on-call/schedules'] = [
      primary, { ...primary, ...configured }, { ...primary, id: trackedId, name: tracked.name }, { ...primary, id: '019a0000-0000-7000-8000-000000000024', name: 'Other project schedule' },
    ]
    resources['/api/on-call/policies'] = [{
      id: '019a0000-0000-7000-8000-000000000022', name: 'Production',
      steps: [{ targetType: 'schedule', targetId: primary.id, waitMinutes: 5 }],
    }]
    await pull('--config-only', '--force')
    const text = readFileSync(configPath, 'utf8')
    expect(text).toContain('Primary')
    expect(text).toContain('Configured spare')
    expect(text).toContain(trackedId)
    expect(text.match(/Previously deployed/g)).toHaveLength(1)
    expect(text).toContain('Local draft')
    expect(text).not.toContain('Other project schedule')
  })

  it('writes a schedule once when the config names it without its id', async () => {
    const primary = { id: '019a0000-0000-7000-8000-000000000021', name: 'Primary', timezone: 'UTC', rotation: 'daily', handoffTime: '09:00' }
    const configPath = resolve(cwd, 'supercheck.config.ts')
    existingConfig = { configPath, config: { project: { organization: 'org', project: 'project' }, onCallSchedules: [{ name: 'Primary' }] } }
    resources['/api/on-call/schedules'] = [primary]
    resources['/api/on-call/policies'] = [{ id: '019a0000-0000-7000-8000-000000000022', name: 'Production', steps: [{ targetType: 'schedule', targetId: primary.id, waitMinutes: 5 }] }]
    await pull('--config-only', '--force')
    const text = readFileSync(configPath, 'utf8')
    expect(text.match(/Primary/g)).toHaveLength(1)
    expect(text.split('onCallSchedules')[1]!.split('escalationPolicies')[0]).toContain(primary.id)
  })

  it.each([403, 404])('refuses to rewrite on-call config when on-call answers %s', async (status) => {
    const configPath = resolve(cwd, 'supercheck.config.ts')
    existingConfig = { configPath, config: { project: { organization: 'org', project: 'project' }, escalationPolicies: [{ name: 'Production' }] } }
    onCallError = new ApiRequestError('Not available', status)
    await expect(pull('--config-only', '--force')).rejects.toThrow('On-call could not be read')
    expect(existsSync(configPath)).toBe(false)
  })

  it.each([403, 404])('pulls other resources when on-call answers %s and is not in the config', async (status) => {
    onCallError = new ApiRequestError('Not available', status)
    await pull('--config-only', '--force')
    expect(readFileSync(resolve(cwd, 'supercheck.config.ts'), 'utf8')).toContain('Website')
  })

  it('discloses dependency installation before confirmation', async () => {
    unlinkSync(resolve(cwd, 'package.json'))
    await expect(pull()).rejects.toThrow('ABORTED')
    expect(output()).toContain('create package.json, install dependencies, and create tsconfig.supercheck.json if missing')
    expect(install).not.toHaveBeenCalled()
  })

  it('limits the up-to-date claim to selected remote resources', async () => {
    resources = { '/api/tests': [remoteTest] }
    await pull('--tests-only', '--force')
    const localOnly = resolve(cwd, '_supercheck_/playwright/local-only.pw.ts')
    writeFileSync(localOnly, 'local-only script')
    messages.length = 0
    await pull('--tests-only', '--force')
    expect(output()).toContain('Selected remote resources are already up to date locally.')
    expect(output()).not.toContain('Everything is already in sync.')
    expect(existsSync(resolve(cwd, 'supercheck.config.ts'))).toBe(false)
    expect(readFileSync(localOnly, 'utf-8')).toBe('local-only script')
    expect(confirm).not.toHaveBeenCalled()
  })
})


describe('pull write boundaries', () => {
  it('refuses a symlinked config without changing its target', async () => {
    const outside = mkdtempSync(resolve(tmpdir(), 'supercheck-outside-'))
    const target = resolve(outside, 'config.ts')
    writeFileSync(target, 'outside sentinel')
    symlinkSync(target, resolve(cwd, 'supercheck.config.ts'))
    try {
      await expect(pull('--config-only', '--force')).rejects.toThrow(/outside|symlink/i)
      expect(readFileSync(target, 'utf8')).toBe('outside sentinel')
    } finally { rmSync(outside, { recursive: true, force: true }) }
  })

  it.each(['https://user:pw@example.com/p?token=abc&public=yes', 'HTTPS://user:pw@example.com/p?token=abc&public=yes', 'Https://user@example.com/p?token=abc&public=yes'])('masks monitor URL credentials in generated files: %s', async (target) => {
    resources = { '/api/monitors': [{ id: 'monitor', name: 'Secret', type: 'http_request', target }] }
    await pull('--config-only', '--force')
    const text = readFileSync(resolve(cwd, 'supercheck.config.ts'), 'utf8')
    expect(text).not.toContain('user:pw')
    expect(text).not.toContain('user@example.com')
    expect(text).not.toContain('token=abc')
    expect(text).toContain('public=yes')
    expect(text).toContain('REDACTED')
  })
})

  it('masks request credentials and warns before a pulled config can be deployed', async () => {
    resources = { '/api/monitors': [{ id: 'monitor', name: 'Secret header', type: 'http_request', target: 'https://example.com', config: { headers: { Authorization: 'Bearer private-value' } } }] }
    await pull('--config-only', '--force')
    const text = readFileSync(resolve(cwd, 'supercheck.config.ts'), 'utf8')
    expect(text).not.toContain('private-value')
    expect(text).toContain('[REDACTED]')
    expect(output()).toContain('restore them securely')
  })

  it('reveals URL credentials only with an explicit secrets preference', async () => {
    resources = { '/api/monitors': [{ id: 'monitor', name: 'Secret', type: 'http_request', target: 'https://user:pw@example.com/?token=abc' }] }
    setRevealSecrets(true)
    try {
      await pull('--config-only', '--force')
      expect(readFileSync(resolve(cwd, 'supercheck.config.ts'), 'utf8')).toContain('user:pw@example.com/?token=abc')
    } finally { setRevealSecrets(false) }
  })
