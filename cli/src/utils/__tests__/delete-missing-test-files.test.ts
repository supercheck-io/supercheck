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
const context = { organization: { id: 'o' }, project: { id: 'p' } }
const remote = [{ id: ID, type: 'test', name: 'home', raw: { title: 'home', script: SCRIPT, testType: 'browser' } }] as RemoteResource[]
let config = supercheckConfigSchema.parse({ schemaVersion: '1.0', project: { organization: 'o', project: 'p' } })
let cwd: string
let folder: string

jest.unstable_mockModule('../../api/authenticated-client.js', () => ({ createAuthenticatedClient: () => ({ delete: remove, get: async () => ({ data: [] }), getBaseUrl: () => 'https://app.example.com' }) }))
jest.unstable_mockModule('../../config/loader.js', () => ({ loadConfig: async () => ({ config, configPath: join(cwd, 'supercheck.config.ts') }) }))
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
  for (const command of [deployCommand, diffCommand]) command.setOptionValue('delete', false)
})
afterEach(() => {
  jest.restoreAllMocks()
  chmodSync(folder, 0o755)
  rmSync(cwd, { recursive: true, force: true })
})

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

  it('refuses when the file cannot be read', async () => {
    put(`_supercheck_/playwright/${FILE}`)
    chmodSync(join(folder, FILE), 0o000)
    expect(await refusal()).toContain(FILE)
  })

  it('refuses when the folder cannot be read', async () => {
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

  it('ignores copies in node_modules and hidden folders, and unrelated folders that cannot be read', async () => {
    put(`node_modules/x/${FILE}`)
    put(`.worktrees/other/_supercheck_/playwright/${FILE}`)
    put('data/x', '')
    chmodSync(join(cwd, 'data'), 0o000)
    try {
      await deployCommand.parseAsync(['node', 'deploy', '--delete', '--force'])
    } finally { chmodSync(join(cwd, 'data'), 0o755) }
    expect(remove).toHaveBeenCalledTimes(1)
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

  it.each(['_supercheck_/playwright/*.[pt]w.ts', '_supercheck_/playwright/*.@(pw|spec).ts', '_supercheck_/{a,{b,c}}/*.pw.ts', '!_supercheck_/*.pw.ts', '_supercheck_\\playwright\\*.pw.ts'])('refuses %s, which matches nothing', async (testMatch) => {
    match(testMatch)
    expect(await refusal()).toContain(`tests.playwright.testMatch "${testMatch}" matches no files`)
  })

  it('accepts brackets that are part of a folder name, and patterns without files yet', async () => {
    put(`app/[slug]/${FILE}`)
    match('app/[slug]/*.pw.ts', 'load/{a,b}/*.k6.ts')
    expect(await refusal()).toBe('')
  })
})
