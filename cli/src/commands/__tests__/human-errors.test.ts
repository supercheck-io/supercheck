import { afterAll, beforeAll, describe, expect, it } from '@jest/globals'
import { spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('../../bin/supercheck.ts', import.meta.url))
const cli = fileURLToPath(new URL('../../..', import.meta.url))

describe('a failed request in the terminal', () => {
  let server: Server
  let cwd: string
  beforeAll(async () => {
    cwd = mkdtempSync(join(tmpdir(), 'supercheck-errors-'))
    server = createServer((_request, response) => response.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Monitor not found' })))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  })
  afterAll(() => {
    server.close()
    rmSync(cwd, { recursive: true, force: true })
  })

  const run = (...args: string[]) => new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', entry, ...args], {
      cwd: cli,
      env: { ...process.env, NO_COLOR: '1', NO_PROXY: '127.0.0.1', SUPERCHECK_CONFIG_DIR: cwd, SUPERCHECK_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, SUPERCHECK_TOKEN: `sck_live_${'a'.repeat(32)}` },
    })
    let stderr = ''
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('close', (code) => resolve({ code, stderr }))
  })
  const id = '01a29b7d-05b3-7063-8757-8c558f534b9b'

  it('starts with the reason, then names the request', async () => {
    const { code, stderr } = await run('monitor', 'get', id)
    expect(code).toBe(4)
    expect(stderr.trim().split('\n').map((line) => line.trim())).toEqual(['✗ Monitor not found', `API request failed: GET /api/monitors/${id} → 404`])
  })

  it('keeps the JSON form scripts rely on', async () => {
    const { stderr } = await run('--json', 'monitor', 'get', id)
    expect(JSON.parse(stderr)).toMatchObject({ error: `API request failed: GET /api/monitors/${id} → 404`, status: 404, code: 'NOT_FOUND', details: { error: 'Monitor not found' } })
  })
})
