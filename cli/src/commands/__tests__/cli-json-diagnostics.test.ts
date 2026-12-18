import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('../../bin/supercheck.ts', import.meta.url))
const cliRoot = fileURLToPath(new URL('../../../', import.meta.url))

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sc-cli-qa181-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const write = (name: string, config: string): string => {
  const path = join(dir, name)
  writeFileSync(path, `export default ${config}\n`)
  return path
}
const run = (args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', entry, ...args], {
  cwd: cliRoot,
  encoding: 'utf8',
  env: { ...process.env, NO_COLOR: '1' },
})

const validWithWarning = `{
  schemaVersion: '1.0',
  project: { organization: 'o', project: 'p' },
  monitors: [{ name: 'M', type: 'http_request', target: 'https://example.com', frequencyMinutes: 5, alertConfig: { legacyKey: true } }],
}`

describe('validate JSON diagnostics', () => {
  it('returns warnings and monitor problems in JSON', () => {
    const good = write('good.mjs', validWithWarning)
    const ok = run(['--json', 'validate', '--config', good])
    expect(ok.status).toBe(0)
    expect(ok.stderr).toBe('')
    expect(JSON.parse(ok.stdout)).toMatchObject({ warnings: [expect.stringContaining('alertConfig.legacyKey')] })

    const bad = write('bad.mjs', `{
      schemaVersion: '1.0',
      project: { organization: 'o', project: 'p' },
      monitors: [{ name: 'qa181-freq', type: 'http_request', target: 'https://example.com', frequencyMinutes: 2000 }],
    }`)
    const failed = run(['--json', 'validate', '--config', bad])
    expect(failed.status).toBe(3)
    expect(failed.stdout).toBe('')
    expect(JSON.parse(failed.stderr)).toMatchObject({
      exitCode: 3,
      details: { problems: ['monitor/qa181-freq: frequencyMinutes must be an integer from 1 to 1440 minutes'] },
    })
  })

  it('warns about an unknown alertConfig key once in table mode', () => {
    const config = write('warn.mjs', validWithWarning)
    const result = run(['validate', '--config', config])
    expect(result.status).toBe(0)
    expect(result.stderr.match(/Unknown alertConfig keys/g)).toHaveLength(1)
  })
})
