import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { hostname, tmpdir } from 'node:os'
import { ApiClient } from '../../api/client.js'
import { managedState, deploymentLock, rejectAmbiguousCreates, verifyContext, describeTarget } from '../managed.js'
import { redact, setRevealSecrets } from '../redact.js'
let dir: string
const context = { organization: { id: 'org' }, project: { id: 'project' } }
const client = new ApiClient({ baseUrl: 'https://example.com' })
const a = '019a1234-1234-7123-8123-000000000001', b = '019a1234-1234-7123-8123-000000000002', c = '019a1234-1234-7123-8123-000000000003'
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'supercheck-state-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }); setRevealSecrets(false) })
describe('target-bound deployment identity', () => {
  it('resolves replacement chains, relative paths, and persisted IDs', () => {
    const path = join(dir, 'supercheck.config.ts')
    const state = managedState(client, context, path)
    state.record('test', 'playwright/home.pw.ts', a)
    expect(state.resolve('test', './_supercheck_/playwright/home.pw.ts')).toBe(a)
    expect(state.resolve('test', '_supercheck_\\playwright\\home.pw.ts')).toBe(a)
    state.record('test', 'playwright/home.pw.ts', b, a)
    state.record('test', 'playwright/home.pw.ts', c, b)
    expect(managedState(client, context, path).resolve('test', a)).toBe(c)
    expect(() => managedState(client, { ...context, project: { id: 'other' } }, path).resolve('test', 'playwright/home.pw.ts')).toThrow('Unresolved')
  })
  it('rejects replacement cycles and overlapping local deployments', () => {
    const path = join(dir, 'supercheck.config.ts')
    const release = deploymentLock(path)
    try { expect(() => deploymentLock(path)).toThrow('DEPLOY_LOCKED') } finally { release() }
    writeFileSync(join(dir, 'supercheck.state.json'), JSON.stringify({ version: 1, targets: { 'https://example.com|org|project': { [`replacement:test:${a}`]: b, [`replacement:test:${b}`]: a } } }))
    expect(() => managedState(client, context, path).resolve('test', a)).toThrow('cycle')
  })
  it('refuses implicit name adoption and duplicate local identities', () => {
    const local = { type: 'monitor' as const, name: 'API', definition: {} }
    expect(() => rejectAmbiguousCreates([local], [{ id: a, type: 'monitor', name: 'API', raw: {} }])).toThrow('UNMANAGED_RESOURCE')
    expect(() => rejectAmbiguousCreates([local, local], [])).toThrow('Duplicate')
    expect(() => rejectAmbiguousCreates([{ ...local, id: a }, { ...local, id: a, name: 'Other' }], [])).toThrow('Duplicate local resource ID')
  })
  it('tells which ID to adopt, and how', () => {
    const monitor = { type: 'monitor' as const, name: 'API', definition: {} }
    const file = (name: string) => ({ type: 'test' as const, name, definition: { title: 'Login' } })
    const login = { id: b, type: 'test' as const, name: 'Login', raw: {} }
    expect(() => rejectAmbiguousCreates([monitor], [{ id: a, type: 'monitor', name: 'API', raw: {} }])).toThrow(`set id: '${a}' in its definition`)
    expect(() => rejectAmbiguousCreates([file('playwright/login.pw.ts')], [login])).toThrow(`rename the file to login.${b}.pw.ts and`)
    expect(() => rejectAmbiguousCreates([{ ...file(`playwright/login.${a}.pw.ts`), id: a }], [login])).toThrow(`rename the file to login.${b}.pw.ts and`)
    expect(() => rejectAmbiguousCreates([file('e2e/login.test.ts')], [login])).toThrow('run `supercheck pull`')
    // A copy of a managed file: adopting the ID would only define it twice.
    expect(() => rejectAmbiguousCreates([{ ...file(`playwright/login.${b}.pw.ts`), id: b }, file('playwright/checkout.pw.ts')], [login])).toThrow('Give the new one its own title')
    // A managed monitor renamed in the config, and a new one with its old name.
    expect(() => rejectAmbiguousCreates([{ ...monitor, id: a, name: 'API v2' }, monitor], [{ id: a, type: 'monitor', name: 'API', raw: {} }])).toThrow('Give the new one its own name')
  })
  it('refuses a same-name create for an ID that is gone from the project', () => {
    const monitor = (id: string) => ({ type: 'monitor' as const, id, name: 'API', definition: {} })
    const remote = (id: string, name = 'API') => ({ id, type: 'monitor' as const, name, raw: {} })
    expect(() => rejectAmbiguousCreates([monitor(a)], [remote(b)])).toThrow(`UNMANAGED_RESOURCE: monitor/API already exists with ID ${b}`)
    // Deleted and not made again, renamed in the app, and a same-name monitor that the config has too.
    expect(() => rejectAmbiguousCreates([monitor(a)], [remote(b, 'Other')])).not.toThrow()
    expect(() => rejectAmbiguousCreates([monitor(a)], [remote(a, 'Renamed'), remote(b)])).not.toThrow()
    expect(() => rejectAmbiguousCreates([monitor(a), monitor(b)], [remote(b)])).not.toThrow()
  })
  it('keeps explicit-ID reference aliases transient when recording unrelated resources', () => {
    const path = join(dir, 'supercheck.config.ts')
    const state = managedState(client, context, path)
    state.apply([{ type: 'notificationProvider', id: a, name: 'Alerts', definition: {} }])
    expect(state.resolve('notificationProvider', 'Alerts')).toBe(a)
    state.record('monitor', 'API', b)
    expect(readFileSync(join(dir, 'supercheck.state.json'), 'utf8')).not.toContain('Alerts')
  })
  it('retires an old name when an explicit ID is renamed without adopting a new same-name definition', () => {
    const path = join(dir, 'supercheck.config.ts')
    managedState(client, context, path).record('monitor', 'Old', a)
    const state = managedState(client, context, path)
    const resources = state.apply([
      { type: 'monitor', id: a, name: 'Renamed', definition: {} },
      { type: 'monitor', name: 'Old', definition: {} },
    ])
    expect(resources.map((resource) => resource.id)).toEqual([a, undefined])
    state.record('monitor', 'Renamed', a)
    expect(() => managedState(client, context, path).resolve('monitor', 'Old')).toThrow('Unresolved')
    expect(managedState(client, context, path).resolve('monitor', 'Renamed')).toBe(a)
  })
})
describe('a renamed test file', () => {
  const file = (name: string, title: string) => ({ type: 'test' as const, name, definition: { title } })
  const remote = (id: string, name: string) => ({ id, type: 'test' as const, name, raw: { title: name } })
  const owned = () => {
    const path = join(dir, 'supercheck.config.ts')
    managedState(client, context, path).record('test', 'playwright/login.pw.ts', a)
    return path
  }
  it('keeps its test when the state file owns one with the same title and no file', () => {
    const path = owned()
    const state = managedState(client, context, path)
    const local = state.apply([file('playwright/sign-in.pw.ts', 'Login')], [remote(a, 'Login'), remote(b, 'Other')])
    expect(local[0].id).toBe(a)
    expect(() => rejectAmbiguousCreates(local, [remote(a, 'Login')])).not.toThrow()
    // References follow the new path; the old one is gone.
    expect(state.resolve('test', '_supercheck_/playwright/sign-in.pw.ts')).toBe(a)
    expect(() => state.resolve('test', 'playwright/login.pw.ts')).toThrow('Unresolved')
    state.record('test', 'playwright/sign-in.pw.ts', a)
    const next = managedState(client, context, path)
    expect(next.apply([file('playwright/sign-in.pw.ts', 'New title')])[0].id).toBe(a)
    expect(() => next.resolve('test', 'playwright/login.pw.ts')).toThrow('Unresolved')
  })
  it.each([
    ['the old file still exists', [file('playwright/login.pw.ts', 'Login'), file('playwright/sign-in.pw.ts', 'Login')], [remote(a, 'Login')], 1],
    ['the title differs', [file('playwright/sign-in.pw.ts', 'Sign in')], [remote(a, 'Login')], 0],
    ['two new files share the title', [file('playwright/x.pw.ts', 'Login'), file('playwright/y.pw.ts', 'Login')], [remote(a, 'Login')], 0],
    ['the state file does not own the test', [file('playwright/sign-in.pw.ts', 'Login')], [remote(b, 'Login')], 0],
  ])('is not guessed when %s', (_name, local, tests, index) => {
    const state = managedState(client, context, owned())
    expect(state.apply(local, tests)[index].id).toBeUndefined()
  })
  it.each(['playwright/login.pw.ts', '_supercheck_/playwright/login.pw.ts'])('is not guessed when another config that shares the state file still has %s', (old) => {
    const path = owned()
    mkdirSync(join(dir, dirname(old)), { recursive: true })
    writeFileSync(join(dir, old), '// @title Login')
    const local = [file('web/login.pw.ts', 'Login')], tests = [remote(a, 'Login')]
    const state = managedState(client, context, path)
    expect(state.apply(local, tests, dir)[0].id).toBeUndefined()
    expect(() => rejectAmbiguousCreates(state.apply(local, tests, dir), tests)).toThrow('UNMANAGED_RESOURCE')
    expect(state.resolve('test', 'playwright/login.pw.ts')).toBe(a)
    rmSync(join(dir, old))
    expect(state.apply(local, tests, dir)[0].id).toBe(a)
  })
  it('is not guessed when the new file is another type of test', () => {
    const typed = (testType?: string) => [{ ...file('playwright/sign-in.pw.ts', 'Login'), definition: { title: 'Login', ...(testType ? { testType } : {}) } }]
    const stored = (testType: string) => [{ ...remote(a, 'Login'), raw: { title: 'Login', testType } }]
    const idOf = (local?: string, test = 'playwright') => managedState(client, context, owned()).apply(typed(local), stored(test))[0].id
    expect(idOf('api')).toBeUndefined()
    expect(idOf('k6')).toBeUndefined()
    expect(idOf('playwright', 'api')).toBeUndefined()
    expect([idOf('playwright'), idOf('api', 'api'), idOf(undefined, 'api')]).toEqual([a, a, a])
  })
  it('is not guessed when the state file owns two such tests', () => {
    const path = owned()
    managedState(client, context, path).record('test', 'playwright/login-2.pw.ts', b)
    expect(managedState(client, context, path).apply([file('playwright/sign-in.pw.ts', 'Login')], [remote(a, 'Login'), remote(b, 'Login')])[0].id).toBeUndefined()
  })
})
describe('deployment lock recovery', () => {
  it('takes over a lock whose owning process is gone and releases idempotently', () => {
    const path = join(dir, 'supercheck.config.ts')
    writeFileSync(join(dir, 'supercheck.state.json.lock'), `2147483646\n${hostname()}\n`)
    const release = deploymentLock(path)
    expect(readFileSync(join(dir, 'supercheck.state.json.lock'), 'utf8')).toBe(`${process.pid}\n${hostname()}\n`)
    release()
    expect(existsSync(join(dir, 'supercheck.state.json.lock'))).toBe(false)
    expect(() => release()).not.toThrow()
  })
  it('keeps a lock held by a live or unidentifiable owner', () => {
    const path = join(dir, 'supercheck.config.ts')
    for (const owner of [`${process.pid}\n${hostname()}\n`, 'garbage', `2147483646\nsome-other-host\n`, '2147483646\n']) {
      writeFileSync(join(dir, 'supercheck.state.json.lock'), owner)
      expect(() => deploymentLock(path)).toThrow('DEPLOY_LOCKED')
    }
  })
})
describe('wrong-target guard', () => {
  const config = { project: { organization: 'acme', project: 'web' } }
  const respond = (target: ApiClient) => jest.spyOn(target, 'get').mockResolvedValue({ data: { organization: { id: 'o', slug: 'acme' }, project: { id: 'p', slug: 'web' } }, status: 200, headers: new Headers() })
  it('refuses a config whose declared API origin differs from the active client', async () => {
    const active = new ApiClient({ baseUrl: 'https://prod.example.com' })
    const get = respond(active)
    await expect(verifyContext(active, config, false, 'https://staging.example.com')).rejects.toThrow('CONTEXT_MISMATCH')
    expect(get).not.toHaveBeenCalled()
  })
  it('accepts a matching origin or a config without a declared origin', async () => {
    const active = new ApiClient({ baseUrl: 'https://prod.example.com' })
    respond(active)
    await expect(verifyContext(active, config, false, 'https://prod.example.com/')).resolves.toMatchObject({ apiUrl: expect.stringContaining('prod.example.com') })
    await expect(verifyContext(active, config)).resolves.toBeDefined()
  })
})
describe('transcript-safe output', () => {
  it('keeps monitor URLs and non-credential headers visible while masking credential headers', () => {
    const monitor = { type: 'http_request', target: 'https://example.com/health', config: { url: 'https://example.com/health', headers: { Accept: 'text/html', Authorization: 'Bearer SENTINEL', 'X-Api-Token': 'SENTINEL' } } }
    const result = redact(monitor)
    expect(result.config.url).toBe('https://example.com/health')
    expect(result.config.headers.Accept).toBe('text/html')
    expect(JSON.stringify(result)).not.toContain('SENTINEL')
  })
  it('does not rewrite script bodies or non-credential identity fields', () => {
    const input = { script: "await page.goto('https://app.example.com/cb?token=abc&x=1')", username: 'bob' }
    expect(redact(input)).toEqual(input)
  })
  it('masks signed monitor URLs and signature headers but not ordinary ones', () => {
    const monitor = { type: 'http_request', config: { url: 'https://example.com/h?sig=SENTINEL&ok=1', headers: { 'X-Signature': 'SENTINEL', 'X-Auth': 'SENTINEL', Accept: 'text/html' } } }
    const result = redact(monitor)
    expect(JSON.stringify(result)).not.toContain('SENTINEL')
    expect(result.config.headers.Accept).toBe('text/html')
  })
  it('masks basic-auth username inside provider configs', () => {
    expect(JSON.stringify(redact({ type: 'webhook', config: { username: 'SENTINEL' } }))).not.toContain('SENTINEL')
  })
  it('masks credentials embedded in messages and in script bodies', () => {
    const input = { message: 'Request to https://api.x.com/v1?token=SENTINEL failed', errorMessage: 'GET https://u:SENTINEL@host/ 500', script: "await page.goto('postgres://u:SENTINEL@db/x')" }
    expect(JSON.stringify(redact(input))).not.toContain('SENTINEL')
  })
  it('masks common credential key variants', () => {
    const input = { refreshToken: 'SENTINEL', webhookSecret: 'SENTINEL', smtpPassword: 'SENTINEL', 'X-Custom-Token': 'SENTINEL', smtpPass: 'SENTINEL', pwd: 'SENTINEL', cookies: 'SENTINEL' }
    expect(JSON.stringify(redact(input))).not.toContain('SENTINEL')
  })
  it('masks every provider credential field while preserving non-credential URLs', () => {
    const config = { webhookUrl: 'SENTINEL', discordWebhookUrl: 'SENTINEL', teamsWebhookUrl: 'SENTINEL', botToken: 'SENTINEL', url: 'https://example.com/SENTINEL', headers: { 'X-Custom': 'SENTINEL' } }
    const input = { type: 'webhook', config, url: 'https://example.com/public' }
    expect(JSON.stringify(redact(input))).not.toContain('SENTINEL')
    expect(redact(input).url).toBe(input.url)
    expect(config.headers['X-Custom']).toBe('SENTINEL')
    setRevealSecrets(true)
    expect(redact(input)).toBe(input)
  })
  it('masks normalized credential headers, provider fields, secret variables and credential URLs', () => {
    const input = { headers: { 'Proxy-Authorization': 'Basic SENTINEL', 'Set-Cookie': 'session=SENTINEL', 'X-Auth-Token': 'SENTINEL', access_token: 'SENTINEL' }, config: { webhookUrl: 'https://example.com/SENTINEL' }, variables: [{ key: 'PASSWORD', isSecret: true, value: 'SENTINEL' }], target: 'https://user:SENTINEL@example.com?api_key=SENTINEL' }
    expect(JSON.stringify(redact(input))).not.toContain('SENTINEL')
    expect(input.headers['Set-Cookie']).toContain('SENTINEL')
    setRevealSecrets(true)
    expect(redact(input)).toBe(input)
  })
})

describe('describeTarget', () => {
  it('shows names, falling back to ids', () => {
    expect(describeTarget({ apiUrl: 'https://x.test', organization: { id: 'o1', name: 'Acme', slug: 'uuid-slug' }, project: { id: 'p1', name: 'Web' } })).toBe('https://x.test · organization Acme · project Web')
    expect(describeTarget({ apiUrl: 'https://x.test', organization: { id: 'o1', name: null }, project: { id: 'p1' } })).toBe('https://x.test · organization o1 · project p1')
  })
})
