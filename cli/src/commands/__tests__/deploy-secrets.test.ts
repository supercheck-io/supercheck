import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'

const V1 = '019a0000-0000-7000-8000-0000000000e1'
const T1 = '019a0000-0000-7000-8000-000000000001'
const VALUE = 'rotated-4f1c'
const calls: string[] = []
const put = jest.fn<(path: string, body?: unknown) => Promise<{ data: unknown }>>(async (path) => { calls.push(`PUT ${path}`); return { data: {} } })
const post = jest.fn(async (path: string) => { calls.push(`POST ${path}`); return { data: { test: { id: T1 } } } })
const confirmPrompt = jest.fn<(message: string, opts?: unknown) => Promise<void>>(async () => undefined)
const messages: string[] = []
const log = (message: string) => { messages.push(message) }
const outputs: string[] = []
const newTest = { type: 'test', name: 'playwright/home.pw.ts', definition: { title: 'Home', script: "test('x')" } }
let value = VALUE
let extra: unknown[] = []

jest.unstable_mockModule('../../api/authenticated-client.js', () => ({ createAuthenticatedClient: () => ({ post, put, delete: jest.fn(), get: async () => ({ data: [] }) }) }))
jest.unstable_mockModule('../../config/loader.js', () => ({ loadConfig: async () => ({ config: {} }) }))
jest.unstable_mockModule('../../utils/resources.js', () => ({
  buildLocalResources: () => [{ id: V1, type: 'variable', name: 'API_KEY', definition: { key: 'API_KEY', value, isSecret: true } }, ...extra],
  fetchRemoteResources: async () => [{ id: V1, type: 'variable', name: 'API_KEY', raw: { key: 'API_KEY', value: '', isSecret: true } }],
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
const { ApiRequestError } = await import('../../utils/errors.js')

const tty = process.stdin.isTTY
const deploy = async (...flags: string[]) => { await deployCommand.parseAsync(['node', 'deploy', ...flags]) }
const json = () => JSON.parse(outputs.at(-1)!) as Record<string, unknown>
beforeEach(() => {
  calls.length = messages.length = outputs.length = 0
  put.mockClear(); confirmPrompt.mockClear()
  value = VALUE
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

describe('a secret variable whose value may have been rotated', () => {
  it('deploy --force sends the local value, and still reports no change', async () => {
    await deploy('--force')
    expect(put.mock.calls).toEqual([[`/api/variables/${V1}`, { value: VALUE }]])
    expect(json()).toMatchObject({ status: 'no_change', changes: [], secretsSent: ['API_KEY'] })
  })

  it('sends it before the resources that may use it', async () => {
    extra = [newTest]
    await deploy('--force')
    expect(calls).toEqual([`PUT /api/variables/${V1}`, 'POST /api/tests'])
    expect(json()).toMatchObject({ status: 'success', succeeded: 1, failed: 0, secretsSent: ['API_KEY'] })
  })

  it('keeps the stored value when the local one is empty, as pull leaves it', async () => {
    value = ''
    await deploy('--force')
    expect(put).not.toHaveBeenCalled()
    expect(json()).toEqual(expect.not.objectContaining({ secretsSent: expect.anything() }))
  })

  it('a dry run names it and writes nothing', async () => {
    await deploy('--dry-run')
    expect(put).not.toHaveBeenCalled()
    expect(json()).toMatchObject({ status: 'no_change', changes: [], secretsToSend: ['API_KEY'] })
  })

  it('without --force and a terminal it stays a successful no-op that names what was not sent', async () => {
    await deploy()
    expect(put).not.toHaveBeenCalled()
    expect(json()).toMatchObject({ status: 'no_change', secretsToSend: ['API_KEY'] })
    expect(messages.join('\n')).toContain('API_KEY')
  })

  it('asks first in a terminal', async () => {
    process.stdin.isTTY = true
    setOutputFormat('table')
    confirmPrompt.mockRejectedValueOnce(new Error('ABORTED'))
    await expect(deploy()).rejects.toThrow('ABORTED')
    expect(put).not.toHaveBeenCalled()
    await deploy()
    expect(confirmPrompt).toHaveBeenLastCalledWith(expect.stringContaining('API_KEY'), expect.anything())
    expect(put).toHaveBeenCalledTimes(1)
  })

  it('stops before any other write when the value cannot be saved', async () => {
    extra = [newTest]
    put.mockRejectedValueOnce(new ApiRequestError('Forbidden', 403, { error: 'Insufficient permissions' }))
    await expect(deploy('--force')).rejects.toMatchObject({ exitCode: 1, message: expect.stringContaining('API_KEY') })
    expect(calls).toEqual([])
  })

  it('diff says it cannot compare the value and reports no changes', async () => {
    await diffCommand.parseAsync(['node', 'diff'])
    expect(json()).toMatchObject({ hasChanges: false, summary: { 'no-change': 1 }, changes: [{ action: 'no-change', name: 'API_KEY', notes: [expect.stringContaining('cannot be compared')] }] })
    value = ''
    await diffCommand.parseAsync(['node', 'diff'])
    expect((json().changes as object[])[0]).not.toHaveProperty('notes')
  })
})
