import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'

const V1 = '019a0000-0000-7000-8000-0000000000e1'
const T1 = '019a0000-0000-7000-8000-000000000001'
const VALUE = 'rotated-4f1c'
const calls: string[] = []
const put = jest.fn<(path: string, body?: unknown) => Promise<{ data: unknown }>>(async (path) => { calls.push(`PUT ${path}`); return { data: {} } })
const post = jest.fn<(path: string, body?: unknown) => Promise<{ data: unknown }>>(async (path) => { calls.push(`POST ${path}`); return { data: { test: { id: T1 } } } })
const confirmPrompt = jest.fn<(message: string, opts?: unknown) => Promise<void>>(async () => undefined)
const messages: string[] = []
const log = (message: string) => { messages.push(message) }
const outputs: string[] = []
const newTest = { type: 'test', name: 'playwright/home.pw.ts', definition: { title: 'Home', script: "test('x')" } }
let local: Record<string, unknown> = {}
let remote: Record<string, unknown> = {}
let extra: unknown[] = []

jest.unstable_mockModule('../../api/authenticated-client.js', () => ({ createAuthenticatedClient: () => ({ post, put, delete: jest.fn(), get: async () => ({ data: [] }) }) }))
jest.unstable_mockModule('../../config/loader.js', () => ({ loadConfig: async () => ({ config: {} }) }))
jest.unstable_mockModule('../../utils/resources.js', () => ({
  buildLocalResources: () => [{ id: V1, type: 'variable', name: 'API_KEY', definition: { key: 'API_KEY', value: VALUE, isSecret: true, ...local } }, ...extra],
  fetchRemoteResources: async () => [{ id: V1, type: 'variable', name: 'API_KEY', raw: { key: 'API_KEY', value: '', isSecret: true, ...remote } }],
  getApiEndpoint: (type: string) => `/api/${type}s`,
}))
jest.unstable_mockModule('../../utils/validation.js', () => ({
  normalizeTestTypeForApi: () => 'browser', validateScripts: async () => [], validateScriptTypeMatch: () => null, rejectGlobTestRefs: () => {},
}))
jest.unstable_mockModule('../../utils/prompt.js', () => ({ confirmPrompt }))
jest.unstable_mockModule('../../utils/spinner.js', () => ({ withSpinner: async (_text: string, fn: () => Promise<unknown>) => fn() }))
jest.unstable_mockModule('../../utils/logger.js', () => ({ logger: { info: log, warn: log, error: log, success: log, debug: jest.fn(), newline: jest.fn(), header: jest.fn(), output: (text: string) => { outputs.push(text) } } }))
jest.unstable_mockModule('../../utils/managed.js', () => ({
  describeTarget: () => 'target',
  verifyContext: async () => ({ organization: { id: 'org' }, project: { id: 'project' } }),
  deploymentLock: () => () => undefined,
  rejectAmbiguousCreates: () => undefined,
  managedState: () => ({ path: 'state.json', apply: (v: unknown) => v, resolveTests: (v: unknown) => v, record: jest.fn(), resolve: (_t: string, ref: string) => ref }),
}))
const { deployCommand } = await import('../deploy.js')
const { diffCommand } = await import('../diff.js')
const { setOutputFormat } = await import('../../output/formatter.js')

const tty = process.stdin.isTTY
const deploy = async (...flags: string[]) => { await deployCommand.parseAsync(['node', 'deploy', ...flags]) }
const json = () => JSON.parse(outputs.at(-1)!) as Record<string, unknown>
beforeEach(() => {
  calls.length = messages.length = outputs.length = 0
  put.mockClear(); post.mockClear(); confirmPrompt.mockClear()
  local = {}
  remote = {}
  extra = []
  process.stdin.isTTY = false
  setOutputFormat('json')
  for (const option of ['delete', 'dryRun', 'force']) deployCommand.setOptionValue(option, false)
})
afterEach(() => {
  process.stdin.isTTY = tty
  setOutputFormat('table')
  // The value itself never reaches any output.
  expect(JSON.stringify([messages, outputs])).not.toContain(VALUE)
})

describe('a secret variable that is deployed already', () => {
  const line = () => messages.filter((message) => message.includes('API_KEY'))

  it.each([[['--force']], [['--dry-run']], [[]]])('deploy %j never sends its value, and names it', async (flags) => {
    process.stdin.isTTY = true
    await deploy(...flags)
    expect(calls).toEqual([])
    expect(confirmPrompt).not.toHaveBeenCalled()
    expect(json()).toMatchObject({ status: 'no_change', changes: [], secretsNotCompared: ['API_KEY'] })
    expect(line()).toEqual([expect.stringContaining('supercheck var set <key> --secret --value-stdin')])
  })

  it('is not part of the question before other changes', async () => {
    extra = [newTest]
    await deploy()
    expect(confirmPrompt).toHaveBeenCalledWith('Apply these changes?', expect.anything())
    expect(calls).toEqual(['POST /api/tests'])
    expect(json()).toMatchObject({ status: 'success', succeeded: 1, failed: 0, secretsNotCompared: ['API_KEY'] })
    expect(line()).toHaveLength(1)
  })

  it('keeps its stored value when something else about it changes', async () => {
    local = { description: 'new' }
    remote = { description: 'old' }
    await deploy('--dry-run')
    expect(json()).toMatchObject({ status: 'preview', secretsNotCompared: ['API_KEY'] })
    await deploy('--force')
    expect(put.mock.calls).toEqual([[`/api/variables/${V1}`, { key: 'API_KEY', isSecret: true, description: 'new' }]])
    expect(json()).toMatchObject({ status: 'success', secretsNotCompared: ['API_KEY'] })
  })

  it.each(['', '  '])('is not named when the config has no value for it (%j)', async (value) => {
    local = { value }
    await deploy('--force')
    expect(json()).not.toHaveProperty('secretsNotCompared')
    await diffCommand.parseAsync(['node', 'diff'])
    expect(json()).not.toHaveProperty('secretsNotCompared')
    expect(line()).toEqual([])
  })

  it('diff names it and reports no changes', async () => {
    await diffCommand.parseAsync(['node', 'diff'])
    expect(json()).toMatchObject({ hasChanges: false, summary: { 'no-change': 1 }, secretsNotCompared: ['API_KEY'] })
    expect((json().changes as object[])[0]).not.toHaveProperty('notes')
    expect(line()).toHaveLength(1)
  })
})

describe('a secret value that is sent', () => {
  it('when the variable is new', async () => {
    remote = { isSecret: true }
    extra = [{ type: 'variable', name: 'NEW_KEY', definition: { key: 'NEW_KEY', value: VALUE, isSecret: true } }]
    await deploy('--force')
    expect(post.mock.calls).toEqual([['/api/variables', { key: 'NEW_KEY', value: VALUE, isSecret: true }]])
    expect(json()).toMatchObject({ secretsNotCompared: ['API_KEY'] })
  })

  it.each([
    ['a plain variable becomes a secret', { isSecret: true }, { isSecret: false, value: 'plain' }],
    ['a secret becomes a plain variable, which needs its value', { isSecret: false }, { isSecret: true }],
  ])('when %s', async (_name, definition, raw) => {
    local = definition
    remote = raw
    await deploy('--force')
    expect(put.mock.calls).toEqual([[`/api/variables/${V1}`, { key: 'API_KEY', value: VALUE, ...definition }]])
    expect(json()).not.toHaveProperty('secretsNotCompared')
  })
})
