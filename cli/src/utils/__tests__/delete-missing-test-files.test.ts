import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { supercheckConfigSchema, testPatterns } from '../../config/schema.js'
import type { RemoteResource } from '../reconcile.js'

const ID = '019a0000-0000-7000-8000-000000000001'
const FILE = `home.${ID}.pw.ts`
const SCRIPT = "import { test } from '@playwright/test'\n"
const remove = jest.fn<(path: string) => Promise<void>>(async () => undefined)
const warn = jest.fn()
const confirm = jest.fn<() => Promise<void>>(async () => undefined)
const context = { organization: { id: 'o' }, project: { id: 'p' } }
const remote = [{ id: ID, type: 'test', name: 'home', raw: { title: 'home', script: SCRIPT, testType: 'browser' } }] as RemoteResource[]
let config = supercheckConfigSchema.parse({ schemaVersion: '1.0', project: { organization: 'o', project: 'p' } })
let cwd: string
let folder: string

jest.unstable_mockModule('../../api/authenticated-client.js', () => ({ createAuthenticatedClient: () => ({ delete: remove, get: async () => ({ data: [] }), getBaseUrl: () => 'https://app.example.com' }) }))
jest.unstable_mockModule('../../config/loader.js', () => ({ loadConfig: async () => ({ config, configPath: join(cwd, 'supercheck.config.ts') }) }))
jest.unstable_mockModule('../prompt.js', () => ({ confirmPrompt: confirm }))
jest.unstable_mockModule('../spinner.js', () => ({ withSpinner: async (_text: string, fn: () => Promise<unknown>) => fn() }))
jest.unstable_mockModule('../logger.js', () => ({ logger: { info: jest.fn(), warn, error: jest.fn(), success: jest.fn(), debug: jest.fn(), newline: jest.fn(), header: jest.fn(), output: jest.fn() } }))
const resources = await import('../resources.js')
jest.unstable_mockModule('../resources.js', () => ({ ...resources, fetchRemoteResources: async () => remote }))
const managed = await import('../managed.js')
jest.unstable_mockModule('../managed.js', () => ({ ...managed, verifyContext: async () => context }))
const { deployCommand } = await import('../../commands/deploy.js')
const { diffCommand } = await import('../../commands/diff.js')
const { discoverFiles, matchGlob } = await import('../discovery.js')

const match = (testMatch: string, k6?: string) => { config = { ...config, tests: supercheckConfigSchema.shape.tests.parse({ playwright: { testMatch }, ...(k6 ? { k6: { testMatch: k6 } } : {}) }) } }
const put = (path: string, script = SCRIPT) => { mkdirSync(dirname(join(cwd, path)), { recursive: true }); writeFileSync(join(cwd, path), script) }
/** The problems that stop `deploy --delete`, which then deletes nothing. */
async function refusal(run = () => deployCommand.parseAsync(['node', 'deploy', '--delete', '--force'])): Promise<string> {
  const error = await run().then(() => undefined, (e: Error & { details?: { problems?: string[] } }) => e)
  expect(remove).not.toHaveBeenCalled()
  return error ? [error.message, ...(error.details?.problems ?? [])].join('\n') : ''
}

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'supercheck-delete-')))
  folder = join(cwd, '_supercheck_', 'playwright')
  mkdirSync(folder, { recursive: true })
  jest.spyOn(process, 'cwd').mockReturnValue(cwd)
  remove.mockClear(); warn.mockClear()
  config = { ...config, tests: undefined }
  for (const command of [deployCommand, diffCommand]) for (const option of ['delete', 'force']) command.setOptionValue(option, false)
})
afterEach(() => {
  jest.restoreAllMocks()
  chmodSync(folder, 0o755)
  rmSync(cwd, { recursive: true, force: true })
})

// Windows and root can read a file without permissions.
const itUnprivileged = process.platform !== 'win32' && process.getuid?.() !== 0 ? it : it.skip

describe('deploy --delete and a test whose file is still there', () => {
  it('keeps a test with a normal file', async () => {
    put(`_supercheck_/playwright/${FILE}`)
    expect(await refusal()).toBe('')
  })

  it('deletes a test whose file is gone', async () => {
    await deployCommand.parseAsync(['node', 'deploy', '--delete', '--force'])
    expect(remove).toHaveBeenCalledWith(`/api/tests/${ID}`)
  })

  it('refuses when the file is empty, and names it', async () => {
    put(`_supercheck_/playwright/${FILE}`, '')
    expect(await refusal()).toContain(`test/home: would be deleted, but its file _supercheck_/playwright/${FILE} is still there`)
    expect(warn).toHaveBeenCalledWith(`Skipped empty test file: _supercheck_/playwright/${FILE}`)
  })

  itUnprivileged('refuses when the file cannot be read', async () => {
    put(`_supercheck_/playwright/${FILE}`)
    chmodSync(join(folder, FILE), 0o000)
    expect(await refusal()).toContain(FILE)
  })

  itUnprivileged('refuses when the folder cannot be read', async () => {
    put(`_supercheck_/playwright/${FILE}`)
    chmodSync(folder, 0o000)
    expect(await refusal()).toContain(`Cannot read folder ${folder} (EACCES)`)
  })

  it.each(['vendor', 'build'])('refuses when the file is in a folder named %s', async (name) => {
    put(`_supercheck_/playwright/${name}/${FILE}`)
    expect(await refusal()).toContain(`${name}/${FILE}`)
  })

  it('refuses when testMatch no longer covers the file', async () => {
    put(`_supercheck_/playwright/${FILE}`)
    match('e2e/**/*.pw.ts')
    expect(await refusal()).toContain(FILE)
  })

  it('refuses when the file is in a folder that testMatch covered before', async () => {
    put(`e2e/${FILE}`)
    expect(await refusal()).toContain(`e2e/${FILE}`)
  })

  it.each([undefined, '*.pw.ts', 'e2e/**/*.pw.ts'])('ignores copies in node_modules and in another checkout (testMatch %s)', async (testMatch) => {
    if (testMatch) match(testMatch)
    put(`node_modules/x/${FILE}`)
    put('.worktrees/other/.git', 'gitdir: ../../.git/worktrees/other')
    put(`.worktrees/other/_supercheck_/playwright/${FILE}`)
    await deployCommand.parseAsync(['node', 'deploy', '--delete', '--force'])
    expect(remove).toHaveBeenCalledTimes(1)
  })

  it('refuses when the file moved to a hidden folder outside the test folders', async () => {
    put(`e2e/.archive/${FILE}`)
    expect(await refusal()).toContain(`e2e/.archive/${FILE}`)
  })

  itUnprivileged('still deletes when a hidden folder outside the test folders cannot be read', async () => {
    mkdirSync(join(cwd, '.data'), { mode: 0o000 })
    try {
      await deployCommand.parseAsync(['node', 'deploy', '--delete', '--force'])
      expect(remove).toHaveBeenCalledTimes(1)
    } finally { chmodSync(join(cwd, '.data'), 0o755) }
  })

  it('checks each test again right before it is deleted', async () => {
    const second = '019a0000-0000-7000-8000-000000000002'
    remote.push({ ...remote[0]!, id: second, name: 'second' })
    // Whichever goes first, the other one's file comes back while it is deleted.
    remove.mockImplementationOnce(async (path) => { put(`_supercheck_/playwright/back.${path.endsWith(ID) ? second : ID}.pw.ts`) })
    try {
      await expect(deployCommand.parseAsync(['node', 'deploy', '--delete', '--force'])).rejects.toThrow('1 succeeded, 1 failed')
      expect(remove).toHaveBeenCalledTimes(1)
    } finally { remote.pop() }
  })

  it.each([undefined, 'e2e/**/*.pw.ts'])('refuses when the file is in a hidden folder of a test folder (testMatch %s)', async (testMatch) => {
    put(`_supercheck_/playwright/.archive/${FILE}`, '')
    if (testMatch) match(testMatch)
    expect(await refusal()).toContain(`.archive/${FILE}`)
  })

  itUnprivileged('refuses to delete while a folder cannot be read, and still deploys without --delete', async () => {
    put(`data/${FILE}`)
    chmodSync(join(cwd, 'data'), 0o000)
    try {
      expect(await refusal()).toContain('the folder data cannot be read')
      deployCommand.setOptionValue('delete', false)
      expect(await refusal(() => deployCommand.parseAsync(['node', 'deploy', '--force']))).toBe('')
    } finally { chmodSync(join(cwd, 'data'), 0o755) }
  })

  it('refuses for a test that a deploy created again under a new ID', async () => {
    const old = '019a0000-0000-7000-8000-0000000000aa'
    put(`_supercheck_/playwright/home.${old}.pw.ts`, '')
    writeFileSync(join(cwd, 'supercheck.state.json'), JSON.stringify({ version: 1, targets: { 'https://app.example.com|o|p': { [`replacement:test:${old}`]: ID } } }))
    expect(await refusal()).toContain(`home.${old}.pw.ts is still there`)
  })

  it('checks again after the confirmation', async () => {
    confirm.mockImplementationOnce(async () => { put(`_supercheck_/playwright/${FILE}`) })
    expect(await refusal(() => deployCommand.parseAsync(['node', 'deploy', '--delete']))).toContain('0 succeeded, 1 failed')
  })

  it('refuses for a file known only from the state file', async () => {
    put('_supercheck_/playwright/home.pw.ts', '')
    writeFileSync(join(cwd, 'supercheck.state.json'), JSON.stringify({ version: 1, targets: { 'https://app.example.com|o|p': { 'test:playwright/home.pw.ts': ID } } }))
    expect(await refusal()).toContain('its file playwright/home.pw.ts is still there')
    rmSync(join(folder, 'home.pw.ts'))
    await deployCommand.parseAsync(['node', 'deploy', '--delete', '--force'])
    expect(remove).toHaveBeenCalledTimes(1)
  })

  it('diff refuses only when it shows deletions', async () => {
    put(`_supercheck_/playwright/${FILE}`, '')
    expect(await refusal(() => diffCommand.parseAsync(['node', 'diff']))).toBe('')
    expect(await refusal(() => diffCommand.parseAsync(['node', 'diff', '--delete']))).toContain(FILE)
  })
})

describe('testMatch', () => {
  it.each(['_supercheck_/playwright/**/*.{pw,spec}.ts', './_supercheck_/playwright/**/*.pw.ts', `_supercheck_/playwright/${FILE}`])('finds the file with %s', async (testMatch) => {
    put(`_supercheck_/playwright/${FILE}`)
    match(testMatch)
    expect(discoverFiles(cwd, testPatterns(config)).map((file) => file.relativePath)).toEqual([`_supercheck_/playwright/${FILE}`])
    expect(await refusal()).toBe('')
  })

  it('takes either part of {a,b} and nothing else', () => {
    expect(['a/x.pw.ts', 'b/x.pw.ts', 'c/x.pw.ts', '{a,b}/x.pw.ts'].map((path) => matchGlob(path, '{a,b}/*.pw.ts'))).toEqual([true, true, false, false])
  })

  it('lists a file once when the test folders overlap', () => {
    put(`_supercheck_/playwright/${FILE}`)
    match('_supercheck_/{playwright,web}/*.pw.ts', '_supercheck_/playwright/*.k6.ts')
    expect(discoverFiles(cwd, testPatterns(config))).toHaveLength(1)
  })

  it.each(['_supercheck_/playwright/*.[pt]w.ts', '_supercheck_/playwright/*.@(pw|spec).ts', '_supercheck_/{a,{b,c}}/*.pw.ts', '!_supercheck_/*.pw.ts', '_supercheck_\\playwright\\*.pw.ts'])('warns about %s, which matches nothing, and deletes no test', async (testMatch) => {
    put(`_supercheck_/playwright/${FILE}`)
    match(testMatch)
    expect(await refusal()).toContain(`${FILE} is still there`)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`tests.playwright.testMatch "${testMatch}" matches no files`))
  })

  it('accepts brackets that are part of a folder name, and patterns without files yet', async () => {
    put(`app/[slug]/${FILE}`)
    match('app/[slug]/*.pw.ts', 'load/{a,b}/*.k6.ts')
    expect(await refusal()).toBe('')
  })

  it('deletes the last test of a folder with brackets in its name', async () => {
    match('app/[slug]/*.pw.ts')
    await deployCommand.parseAsync(['node', 'deploy', '--delete', '--force'])
    expect(remove).toHaveBeenCalledTimes(1)
  })
})
