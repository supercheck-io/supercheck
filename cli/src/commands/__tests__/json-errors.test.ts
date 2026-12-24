import { describe, expect, it } from '@jest/globals'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('../../bin/supercheck.ts', import.meta.url))
describe('nested command JSON failures', () => {
  it.each([
    ['incident', 'list', '--status', 'bogus'],
    ['incident', 'list', '--severity', 'bogus'],
    ['job', 'run'],
    ['job', 'run', '--id', ''],
    ['var', 'set', 'AB', 'value'],
    ['tag', 'create', 'AB'],
  ])('emits one JSON error for %s', (...args) => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', entry, '--json', ...args], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } })
    expect(result.status).not.toBe(0)
    expect(result.stdout).toBe('')
    expect(JSON.parse(result.stderr)).toMatchObject({ error: expect.any(String), exitCode: result.status, code: expect.any(String), retryable: expect.any(Boolean), nextActions: expect.any(Array) })
  })
})

describe('an option value outside its choices', () => {
  it('exits 1 (usage error) with INVALID_ARGUMENT, like a missing required flag', () => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', entry, '--json', 'run', 'list', '--status', 'nope'], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } })
    expect(result.status).toBe(1)
    expect(JSON.parse(result.stderr)).toMatchObject({ exitCode: 1, code: 'INVALID_ARGUMENT' })
  })
})

describe('deployments list --limit', () => {
  const run = (limit: string) =>
    spawnSync(process.execPath, ['--import', 'tsx', entry, '--json', 'deployments', 'list', '--limit', limit], {
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1', SUPERCHECK_TOKEN: '' },
    })
  it('accepts the documented maximum of 200 before any request', () => {
    expect(run('150').stderr).not.toContain('--limit')
  })
  it('rejects more than 200', () => {
    expect(JSON.parse(run('201').stderr).error).toContain('--limit')
  })
})

it('runs without the login saved on this machine (jest.global-setup.js)', () => {
  expect(process.env.HOME).toContain('supercheck-cli-test-')
  const result = spawnSync(process.execPath, ['--import', 'tsx', entry, '--json', 'whoami'], { encoding: 'utf8', env: process.env })
  expect(JSON.parse(result.stderr)).toMatchObject({ exitCode: 2 })
})

describe('notification test without a saved channel', () => {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ['--import', 'tsx', entry, '--json', 'notification', 'test', ...args], {
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1', SUPERCHECK_TOKEN: '' },
    })
  it('accepts --type and --payload without an id', () => {
    const result = run('--type', 'webhook', '--payload', '{"url":"https://example.com"}')
    expect(result.stderr).not.toContain('must be a valid UUID')
    expect(JSON.parse(result.stderr)).toMatchObject({ exitCode: 2 }) // only the missing login stops it
  })
  it('still checks an id that is given', () => {
    expect(JSON.parse(run('nope').stderr)).toMatchObject({ exitCode: 3, error: 'id must be a valid UUID.' })
  })
})

describe('arguments refused before any request', () => {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ['--import', 'tsx', entry, '--json', ...args], {
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1', SUPERCHECK_TOKEN: 'sck_live_test', SUPERCHECK_URL: 'http://127.0.0.1:9' },
    })
  it.each([
    [['job', 'keys', 'delete', '019a0000-0000-7000-8000-0000000000a1', '019a0000-0000-7000-8000-0000000000a1'], 'Revoke trigger key 019a0000-0000-7000-8000-0000000000a1?'],
    [['discover', '--root', '/nonexistent-folder'], '--root is not a folder'],
    [['deployments', 'list', '--since', 'yesterday'], '--since: "yesterday" is not an ISO 8601 date-time'],
    [['deployments', 'record', '--service', 'api', '--started-at', '2026-12-01'], '--started-at: "2026-12-01" is not an ISO 8601 date-time'],
  ])('%j', (args, message) => {
    const result = run(...args)
    expect(JSON.parse(result.stderr)).toMatchObject({ exitCode: 3, error: expect.stringContaining(message) })
  })
})
