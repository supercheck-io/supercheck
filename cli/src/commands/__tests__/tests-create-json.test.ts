import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const post = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const stdout: string[] = []
jest.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => { stdout.push(String(chunk).replace(/\n$/, '')); return true })
jest.spyOn(console, 'error').mockImplementation(() => undefined)
jest.spyOn(process.stderr, 'write').mockImplementation(() => true)

jest.unstable_mockModule('../../api/authenticated-client.js', () => ({
  createAuthenticatedClient: () => ({ get: jest.fn(), post, patch: jest.fn() }),
  getResolvedConfigBaseUrl: () => 'https://config.test',
}))

const { testCommand } = await import('../tests.js')
const { setMachineMode } = await import('../../utils/logger.js')
const { setOutputFormat } = await import('../../output/formatter.js')

const pw = "import { test } from '@playwright/test'\ntest('x', async () => {})\n"
const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64')

let dir: string
const run = (...args: string[]) => testCommand.parseAsync(['node', 'test', ...args])
const json = () => JSON.parse(stdout.join('\n'))
const create = (file: string) => run('create', '--title', 'T', '--file', file)

function reset(command: import('commander').Command): void {
  for (const option of command.options) command.setOptionValue(option.attributeName(), option.defaultValue)
  for (const child of command.commands) reset(child)
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'supercheck-create-json-')))
  stdout.length = 0
  post.mockReset()
  reset(testCommand)
  setOutputFormat('json'); setMachineMode(true)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const file = (body: string) => { const p = join(dir, 'a.pw.ts'); writeFileSync(p, body); return p }

describe('test create --json', () => {
  it('prints the test itself with the script decoded, not the envelope', async () => {
    post.mockResolvedValue({ data: { success: true, test: { id: 't1', title: 'T', type: 'browser', priority: 'medium', script: b64(pw) } } })
    await create(file(pw))
    expect(json()).toEqual({ id: 't1', title: 'T', type: 'browser', priority: 'medium', script: pw })
  })

  it('uses a flat response and keeps a script that does not decode', async () => {
    post.mockResolvedValue({ data: { id: 't2', title: 'T', script: '' } })
    await create(file(pw))
    expect(json()).toEqual({ id: 't2', title: 'T', script: '' })
  })
})

describe('test create table output', () => {
  it('keeps the envelope it printed before', async () => {
    setOutputFormat('table'); setMachineMode(false)
    post.mockResolvedValue({ data: { success: true, test: { id: 't3', script: b64(pw) } } })
    await create(file(pw))
    const text = stdout.join('\n')
    expect(text).toContain('Success')
    expect(text).toContain('Test')
    expect(text).not.toContain(pw)
    // The summary counts the decoded source, not the longer base64 that was sent.
    expect(text).toContain(`[script: ${pw.length} chars`)
    expect(text).not.toContain(`[script: ${Buffer.from(pw).toString('base64').length} chars`)
  })
})

describe('an empty script file', () => {
  it.each(['', '  \n'])('is refused by create and update (%j)', async (body) => {
    await expect(create(file(body))).rejects.toThrow('is empty')
    await expect(run('update', '019a0000-0000-7000-8000-0000000000a1', '--file', file(body))).rejects.toThrow('is empty')
    expect(post).not.toHaveBeenCalled()
  })
})

describe('test status --idle-timeout', () => {
  it.each(['5', 'abc'])('refuses %s like the other streaming commands', async (value) => {
    await expect(run('status', '019a0000-0000-7000-8000-0000000000a1', '--idle-timeout', value)).rejects.toThrow('--idle-timeout must be a number of seconds >= 10.')
  })
})
