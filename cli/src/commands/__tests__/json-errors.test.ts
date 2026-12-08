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
  it('exits 3 (config error) with a JSON error, not 1', () => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', entry, '--json', 'run', 'list', '--status', 'nope'], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } })
    expect(result.status).toBe(3)
    expect(JSON.parse(result.stderr)).toMatchObject({ exitCode: 3 })
  })
})

describe('deployments list --limit', () => {
  const run = (limit: string) =>
    spawnSync(process.execPath, ['--import', 'tsx', entry, '--json', 'deployments', 'list', '--limit', limit], {
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1', SUPERCHECK_TOKEN: '', SUPERCHECK_CONFIG_DIR: '/nonexistent' },
    })
  it('accepts the documented maximum of 200 before any request', () => {
    expect(run('150').stderr).not.toContain('--limit')
  })
  it('rejects more than 200', () => {
    expect(JSON.parse(run('201').stderr).error).toContain('--limit')
  })
})
