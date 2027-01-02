import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import type { ApiClient } from '../../api/client.js'
import { ApiRequestError, CLIError, ExitCode } from '../errors.js'
import {
  applyStatusPage,
  compareComponents,
  normalizeLocalStatusPage,
  OLD_SERVER_STATUS_PAGE_MESSAGE,
  statusPageToDefinition,
  toApiSettings,
  assertComponentsClear, validateStatusPageDefinition,
} from '../status-pages.js'
import { reconcile } from '../reconcile.js'
import { assertReferencesResolvable } from '../../commands/deploy.js'

const PAGE = '019a0000-0000-7000-8000-0000000000c1'
const M1 = '019a0000-0000-7000-8000-0000000000a1'
const M2 = '019a0000-0000-7000-8000-0000000000a2'

interface Call { method: string; path: string; body?: unknown }

function fakeClient(options: { remoteComponents?: unknown[]; failOn?: (call: Call) => Error | undefined } = {}) {
  const calls: Call[] = []
  const run = async (method: string, path: string, body?: unknown) => {
    const call = { method, path, body }
    calls.push(call)
    const failure = options.failOn?.(call)
    if (failure) throw failure
    if (method === 'POST' && path === '/api/status-pages') return { data: { statusPage: { id: PAGE } } }
    if (method === 'GET') return { data: { components: options.remoteComponents ?? [] } }
    return { data: {} }
  }
  const client = {
    get: (path: string) => run('GET', path),
    post: (path: string, body?: unknown) => run('POST', path, body),
    put: (path: string, body?: unknown) => run('PUT', path, body),
    delete: (path: string, body?: unknown) => run('DELETE', path, body),
  } as unknown as ApiClient
  return { client, calls }
}

const resolveMonitor = (ref: string) => ref

describe('applyStatusPage', () => {
  beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => undefined) })
  afterEach(() => { jest.restoreAllMocks() })

  it('creates in order: POST, settings PUT, components, status PUT, and never sends subdomain', async () => {
    const { client, calls } = fakeClient()
    const created: string[] = []
    const definition = normalizeLocalStatusPage({
      name: 'Acme', headline: 'Hi', description: 'About', subdomain: 'ignored', timezone: 'Europe/Paris', status: 'published',
      branding: { fontColor: '#ABCDEF' }, notifications: { allowRssFeed: false },
      components: [{ name: 'Web', monitors: [M1] }, { name: 'API', description: 'api', monitors: [M2, M1] }],
    })
    await applyStatusPage(client, { action: 'create', name: 'Acme', definition, deleteMissing: false, resolveMonitor, onCreated: (id) => created.push(id) })

    expect(created).toEqual([PAGE])
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /api/status-pages',
      `PUT /api/status-pages/${PAGE}`,
      `POST /api/status-pages/${PAGE}/components`,
      `POST /api/status-pages/${PAGE}/components`,
      `PUT /api/status-pages/${PAGE}`,
    ])
    expect(calls[0].body).toEqual({ name: 'Acme', headline: 'Hi', pageDescription: 'About' })
    expect(calls[1].body).toEqual({ timezone: 'Europe/Paris', allowRssFeed: false, cssFontColor: '#abcdef' })
    expect(calls[2].body).toEqual({ name: 'Web', monitorIds: [M1], position: 0 })
    expect(calls[3].body).toEqual({ name: 'API', description: 'api', monitorIds: [M1, M2], position: 1 })
    expect(calls[4].body).toEqual({ status: 'published' })
    expect(JSON.stringify(calls)).not.toContain('subdomain')
  })

  it('asks for the address with the page itself, so a taken one leaves no draft behind', async () => {
    const { client, calls } = fakeClient()
    await applyStatusPage(client, { action: 'create', name: 'Acme', definition: { name: 'Acme', address: 'acme-status', status: 'draft' }, deleteMissing: false, resolveMonitor })
    expect(calls.map((c) => c.body)).toEqual([{ name: 'Acme', address: 'acme-status' }])
  })

  it('does not send status for a draft create and skips the settings PUT when nothing else is set', async () => {
    const { client, calls } = fakeClient()
    await applyStatusPage(client, { action: 'create', name: 'Bare', definition: { name: 'Bare', status: 'draft' }, deleteMissing: false, resolveMonitor })
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /api/status-pages'])
  })

  it('syncs components on update: creates, updates, and deletes only with deleteMissing', async () => {
    const remoteComponents = [
      { id: 'c1', name: 'Web', description: null, position: 0, monitorIds: [M1] },
      { id: 'c2', name: 'Old', description: null, position: 1, monitorIds: [] },
    ]
    const definition = normalizeLocalStatusPage({
      name: 'Acme', components: [{ name: 'Web', monitors: [M1, M2] }, { name: 'New', monitors: [] }],
    })
    const remote = statusPageToDefinition({ id: PAGE, name: 'Acme', status: 'draft' })

    const keep = fakeClient({ remoteComponents })
    await applyStatusPage(keep.client, { action: 'update', id: PAGE, name: 'Acme', definition, remote, deleteMissing: false, resolveMonitor })
    expect(keep.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET /api/status-pages/${PAGE}/components`,
      `PUT /api/status-pages/${PAGE}/components/c1`,
      `POST /api/status-pages/${PAGE}/components`,
    ])
    expect(keep.calls[1].body).toEqual({ monitorIds: [M1, M2] })

    const purge = fakeClient({ remoteComponents })
    await applyStatusPage(purge.client, { action: 'update', id: PAGE, name: 'Acme', definition, remote, deleteMissing: true, resolveMonitor })
    expect(purge.calls.at(-1)).toMatchObject({ method: 'DELETE', path: `/api/status-pages/${PAGE}/components/c2` })
  })

  it('matches components by id before name', async () => {
    const remoteComponents = [{ id: 'c1', name: 'Renamed remotely', position: 0, monitorIds: [] }]
    const definition = normalizeLocalStatusPage({ name: 'Acme', components: [{ id: 'c1', name: 'Web', monitors: [] }] })
    const { client, calls } = fakeClient({ remoteComponents })
    await applyStatusPage(client, { action: 'update', id: PAGE, name: 'Acme', definition, remote: { name: 'Acme' }, deleteMissing: false, resolveMonitor })
    expect(calls[1]).toMatchObject({ method: 'PUT', path: `/api/status-pages/${PAGE}/components/c1`, body: { name: 'Web' } })
  })

  it('sends only changed settings on update', async () => {
    const { client, calls } = fakeClient()
    const remote = statusPageToDefinition({ id: PAGE, name: 'Acme', headline: 'Old', status: 'published', timezone: 'UTC' })
    await applyStatusPage(client, { action: 'update', id: PAGE, name: 'Acme', definition: { name: 'Acme', headline: 'New', timezone: 'UTC', status: 'published' }, remote, deleteMissing: false, resolveMonitor })
    expect(calls).toEqual([{ method: 'PUT', path: `/api/status-pages/${PAGE}`, body: { headline: 'New' } }])
  })

  it('resolves monitor references before the first write', async () => {
    const { client, calls } = fakeClient()
    const definition = normalizeLocalStatusPage({ name: 'Acme', components: [{ name: 'Web', monitors: ['missing'] }] })
    await expect(applyStatusPage(client, {
      action: 'create', name: 'Acme', definition, deleteMissing: false,
      resolveMonitor: () => { throw new Error('Unresolved monitor reference "missing"') },
    })).rejects.toThrow('Unresolved monitor')
    expect(calls).toEqual([])
  })

  it.each([404, 405])('maps %i on the first call to the upgrade message', async (status) => {
    const { client, calls } = fakeClient({ failOn: () => new ApiRequestError('nope', status) })
    await expect(applyStatusPage(client, { action: 'create', name: 'Acme', definition: { name: 'Acme' }, deleteMissing: false, resolveMonitor }))
      .rejects.toThrow(OLD_SERVER_STATUS_PAGE_MESSAGE)
    expect(calls).toHaveLength(1)
  })

  it('maps a 404 on the components read to the upgrade message only when the page still exists', async () => {
    const failOn = (call: Call) => (call.path.endsWith('/components') ? new ApiRequestError('nope', 404) : undefined)
    const live = fakeClient({ failOn })
    await expect(applyStatusPage(live.client, { action: 'update', id: PAGE, name: 'Acme', definition: { name: 'Acme', components: [] }, remote: { name: 'Acme' }, deleteMissing: false, resolveMonitor }))
      .rejects.toThrow(OLD_SERVER_STATUS_PAGE_MESSAGE)

    const gone = fakeClient({ failOn: (call) => (call.method === 'GET' ? new ApiRequestError('nope', 404) : undefined) })
    await expect(applyStatusPage(gone.client, { action: 'update', id: PAGE, name: 'Acme', definition: { name: 'Acme', components: [] }, remote: { name: 'Acme' }, deleteMissing: false, resolveMonitor }))
      .rejects.toThrow('no longer exists')
  })

  it('leaves monitor links alone when a component omits monitors, and sends monitorIds only when given', async () => {
    const remoteComponents = [{ id: 'c1', name: 'Web', description: 'x', position: 0, monitorIds: [M1] }]
    const definition = normalizeLocalStatusPage({ name: 'Acme', components: [{ name: 'Web' }] })
    expect((definition.components as Array<{ monitors?: string[] }>)[0].monitors).toBeUndefined()
    const remote = statusPageToDefinition({ id: PAGE, name: 'Acme' }, remoteComponents)
    expect(compareComponents(definition.components, remote.components)).toEqual([])
    const { client, calls } = fakeClient({ remoteComponents })
    await applyStatusPage(client, { action: 'update', id: PAGE, name: 'Acme', definition, remote: { name: 'Acme' }, deleteMissing: false, resolveMonitor })
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([])

    const created = fakeClient()
    await applyStatusPage(created.client, { action: 'create', name: 'Acme', definition, deleteMissing: false, resolveMonitor })
    expect(created.calls.find((c) => c.path.endsWith('/components'))?.body).toEqual({ name: 'Web', position: 0 })

    const cleared = normalizeLocalStatusPage({ name: 'Acme', components: [{ name: 'Web', monitors: [] }] })
    expect(compareComponents(cleared.components, remote.components)).toEqual(['components: ~ "Web" (monitors)'])
  })

  it('normalizes values the server normalizes', () => {
    const def = normalizeLocalStatusPage({ name: ' Acme ', headline: ' Hi ', description: ' d ', customDomain: ' Status.EXAMPLE.com ', supportUrl: 'help@example.com' })
    expect(def).toMatchObject({ name: 'Acme', headline: 'Hi', description: 'd', customDomain: 'status.example.com', supportUrl: 'mailto:help@example.com' })
    expect(normalizeLocalStatusPage({ supportUrl: 'https://example.com' }).supportUrl).toBe('https://example.com/')
    // The server stores #rgb as #rrggbb, so the local copy must match or diff never settles.
    expect(normalizeLocalStatusPage({ branding: { fontColor: '#FFF', backgroundColor: '#123abc' } }).branding).toEqual({ fontColor: '#ffffff', backgroundColor: '#123abc' })
    expect(normalizeLocalStatusPage({ supportUrl: 'mailto:a@b.co' }).supportUrl).toBe('mailto:a@b.co')
  })

  const failSettings = (call: Call) => (call.method === 'PUT' ? new ApiRequestError('custom domain unavailable', 400) : undefined)

  it('deletes the draft it just created when a later step fails, and surfaces the original error', async () => {
    const { client, calls } = fakeClient({ failOn: failSettings })
    const definition = normalizeLocalStatusPage({ name: 'Acme', timezone: 'UTC' })
    const error = await applyStatusPage(client, { action: 'create', name: 'Acme', definition, deleteMissing: false, resolveMonitor }).catch((e) => e)
    expect(error.message).toBe('custom domain unavailable')
    expect(calls.at(-1)).toEqual({ method: 'DELETE', path: `/api/status-pages/${PAGE}`, body: undefined })
  })

  it('never deletes a page that existed before the run', async () => {
    const { client, calls } = fakeClient({ failOn: failSettings })
    const remote = statusPageToDefinition({ id: PAGE, name: 'Acme', status: 'draft', timezone: 'UTC' })
    await expect(applyStatusPage(client, { action: 'update', id: PAGE, name: 'Acme', definition: { name: 'Acme', timezone: 'Europe/Paris' }, remote, deleteMissing: false, resolveMonitor }))
      .rejects.toThrow('custom domain unavailable')
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
  })

  it('reports the created id when a later step fails and the draft cannot be removed', async () => {
    const { client } = fakeClient({ failOn: (call) => (call.method === 'DELETE' ? new ApiRequestError('nope', 500) : call.path.endsWith('/components') ? new ApiRequestError('boom', 500) : undefined) })
    const definition = normalizeLocalStatusPage({ name: 'Acme', components: [{ name: 'Web' }] })
    const error = await applyStatusPage(client, { action: 'create', name: 'Acme', definition, deleteMissing: false, resolveMonitor }).catch((e) => e)
    expect(error.message).toContain(`created (${PAGE})`)
    expect(error.details).toEqual({ id: PAGE })
  })
})

describe('status page mapping', () => {
  it('toApiSettings never includes subdomain or status', () => {
    expect(toApiSettings({ name: 'A', subdomain: 'x', address: 'acme', status: 'published', description: 'd' })).toEqual({ name: 'A', address: 'acme', pageDescription: 'd' })
  })

  it('compareComponents is order-insensitive and reports adds, changes and extras', () => {
    const local = normalizeLocalStatusPage({ components: [{ name: 'B', monitors: [M2, M1], position: 1 }, { name: 'A', monitors: [], position: 0 }] }).components
    const remote = statusPageToDefinition({ id: 'x', name: 'n' }, [
      { id: 'r1', name: 'A', position: 0, monitorIds: [] },
      { id: 'r2', name: 'B', position: 1, monitorIds: [M1, M2] },
    ]).components
    expect(compareComponents(local, remote)).toEqual([])
    expect(compareComponents([...(local as unknown[]), { name: 'C', monitors: [], position: 2 }], remote)).toEqual(['components: + "C"'])
    expect(compareComponents([], remote)).toHaveLength(2)
  })

  it('validates duplicate names and publishing without components', () => {
    expect(() => validateStatusPageDefinition({ components: [{ name: 'A' }, { name: 'A' }] }, 'P')).toThrow('two components named')
    // Deploy trims names, so these collide too.
    expect(() => validateStatusPageDefinition({ components: [{ name: 'API' }, { name: ' API ' }] }, 'P')).toThrow('two components named "API"')
    expect(() => validateStatusPageDefinition({ status: 'published', components: [] }, 'P')).toThrow('at least one component')
    expect(() => validateStatusPageDefinition({ status: 'published' }, 'P')).toThrow('defines no components')
    // Offline: an existing page (it has an id) keeps its remote components when the config omits them.
    expect(() => validateStatusPageDefinition({ id: 'sp-1', status: 'published' }, 'P')).not.toThrow()
    expect(() => validateStatusPageDefinition({ id: 'sp-1', status: 'published' }, 'P', null)).toThrow('defines no components')
    expect(() => validateStatusPageDefinition({ status: 'published' }, 'P', { status: 'published' })).not.toThrow()
    expect(() => validateStatusPageDefinition({ status: 'published' }, 'P', { status: 'draft' })).toThrow('defines no components')
    expect(() => validateStatusPageDefinition({ status: 'published' }, 'P', { status: 'draft', components: [{ name: 'Web' }] })).not.toThrow()
  })
})

describe('assertReferencesResolvable', () => {
  const resolve = (type: string, ref: string) => {
    if (ref === 'known') return 'id'
    throw new CLIError(`Unresolved ${type} reference "${ref}".`, ExitCode.ConfigError)
  }
  const change = (type: string, name: string, definition: Record<string, unknown>, action = 'create') =>
    ({ action, type, name, local: { type, name, definition } }) as never

  it('accepts references to known resources or resources created in the same deploy', () => {
    expect(() => assertReferencesResolvable([
      change('test', 'playwright/new.pw.ts', {}),
      change('monitor', 'API', {}),
      change('requirement', 'R', { tests: ['known', '_supercheck_/playwright/new.pw.ts'] }),
      change('statusPage', 'P', { components: [{ name: 'c', monitors: ['API', 'known'] }] }),
    ], { resolve })).not.toThrow()
  })

  it('rejects unresolved requirement tests and status page monitors before any write', () => {
    expect(() => assertReferencesResolvable([change('requirement', 'R', { tests: ['nope'] })], { resolve })).toThrow('requirement/R')
    expect(() => assertReferencesResolvable([change('job', 'J', { tests: ['_supercheck_/playwright/*.pw.ts'] })], { resolve })).toThrow('job/J')
    expect(() => assertReferencesResolvable([change('statusPage', 'P', { components: [{ name: 'c', monitors: ['nope'] }] })], { resolve })).toThrow('statusPage/P')
  })

  it('rejects a well-formed id that is not in the project, unless this deploy creates it', () => {
    const passthrough = { resolve: (_type: string, ref: string) => ref }
    const remoteIds = { test: new Set(['t-live']), monitor: new Set(['m-live']) }
    const page = (monitors: string[]) => change('statusPage', 'P', { components: [{ name: 'c', monitors }] })
    expect(() => assertReferencesResolvable([page(['m-typo'])], passthrough, remoteIds)).toThrow('statusPage/P: monitor "m-typo" does not exist in this project')
    expect(() => assertReferencesResolvable([change('requirement', 'R', { tests: ['t-gone'] })], passthrough, remoteIds)).toThrow('requirement/R: test "t-gone"')
    const recreated = { ...(change('monitor', 'API', {}) as object), id: 'm-gone' } as never
    expect(() => assertReferencesResolvable([page(['m-live', 'm-gone']), recreated], passthrough, remoteIds)).not.toThrow()
    expect(() => assertReferencesResolvable([change('requirement', 'R', { tests: ['t-live'] })], passthrough, remoteIds)).not.toThrow()
  })

  it('rejects a reference to a resource that deploy --delete removes, including from unchanged definitions', () => {
    const passthrough = { resolve: (_type: string, ref: string) => ref }
    const remoteIds = { test: new Set(['t-old']), monitor: new Set(['m-old']) }
    const deleting = (type: string, id: string) => ({ action: 'delete', type, id, name: id }) as never
    expect(() => assertReferencesResolvable([change('statusPage', 'P', { components: [{ name: 'c', monitors: ['m-old'] }] }, 'no-change'), deleting('monitor', 'm-old')], passthrough, remoteIds))
      .toThrow('statusPage/P: monitor "m-old" is not in the config, so deploy --delete would delete it')
    expect(() => assertReferencesResolvable([change('requirement', 'R', { tests: ['t-old'] }, 'update'), deleting('test', 't-old')], passthrough, remoteIds)).toThrow('requirement/R: test "t-old"')
    expect(() => assertReferencesResolvable([change('requirement', 'R', { tests: ['t-old'] }, 'no-change')], passthrough, remoteIds)).not.toThrow()
  })

  it('rejects publishing a new page that declares no components', () => {
    expect(() => assertReferencesResolvable([change('statusPage', 'P', { status: 'published' })], { resolve })).toThrow('defines no components')
    const existing = (raw: Record<string, unknown>) => ({ ...(change('statusPage', 'P', { status: 'published' }, 'update') as object), remote: { raw } }) as never
    expect(() => assertReferencesResolvable([existing({ status: 'draft', components: [] })], { resolve })).toThrow('defines no components')
    expect(() => assertReferencesResolvable([existing({ status: 'draft', components: [{ id: 'c', name: 'Web' }] })], { resolve })).not.toThrow()
    expect(() => assertReferencesResolvable([existing({ status: 'published' })], { resolve })).not.toThrow()
  })
})

describe('stable diffs', () => {
  const remoteComponents = [
    { id: 'c1', name: 'Web', description: 'Public site', position: 0, monitorIds: [] },
    { id: 'c2', name: 'Extra', description: null, position: 1, monitorIds: [] },
  ]
  const remote = statusPageToDefinition({ id: PAGE, name: 'Acme', status: 'draft' }, remoteComponents)
  const local = (components: unknown[]) => ({ id: PAGE, type: 'statusPage' as const, name: 'Acme', definition: normalizeLocalStatusPage({ name: 'Acme', components }) })
  const remoteResource = { id: PAGE, type: 'statusPage' as const, name: 'Acme', raw: remote }

  it('an omitted component description is left alone: no diff, nothing sent', async () => {
    expect(compareComponents(local([{ name: 'Web' }]).definition.components, remote.components)).toEqual(['components: - "Extra"'])
    const { client, calls } = fakeClient({ remoteComponents })
    await applyStatusPage(client, { action: 'update', id: PAGE, name: 'Acme', definition: local([{ name: 'Web' }, { name: 'Extra', monitors: [M1] }]).definition, remote: { name: 'Acme' }, deleteMissing: false, resolveMonitor })
    expect(JSON.stringify(calls.map((c) => c.body))).not.toContain('description')
  })

  it('an explicit empty description clears the remote one', async () => {
    const { client, calls } = fakeClient({ remoteComponents })
    await applyStatusPage(client, { action: 'update', id: PAGE, name: 'Acme', definition: local([{ name: 'Web', description: '' }]).definition, remote: { name: 'Acme' }, deleteMissing: false, resolveMonitor })
    expect(calls.find((c) => c.method === 'PUT' && c.path.endsWith('/c1'))?.body).toEqual({ description: '' })
  })

  it('stops when a deleted component has a namesake that may be another one, and goes on when it is clear', () => {
    const api = (...ids: (string | undefined)[]) => ids.map((id) => ({ ...(id ? { id } : {}), name: 'API' }))
    const check = (local: unknown[], remote: unknown[]) => () => assertComponentsClear(local as never, remote as never, 'P')
    expect(check(api('a1', 'a2'), api('a1', 'a3'))).toThrow('no longer on the page')
    expect(check(api('a1'), api('b1', 'b2'))).toThrow('supercheck pull')
    expect(check(api('a1', 'a2'), api('b1'))).toThrow('no longer on the page')
    expect(check(api('a1', 'a2'), api('b1', 'b2'))).toThrow('no longer on the page')
    for (const [local, remote] of [[api('a1', 'a2'), api('a1')], [api('a1'), api('b1')], [api('a1', 'a2'), api('a1', 'a2')], [api(undefined), api('b1')]])
      expect(check(local, remote)).not.toThrow()
  })

  it('still says to upgrade when an old server answers the read and refuses the write', async () => {
    const refused = new ApiRequestError('no', 405)
    const client = { get: async () => ({ data: { components: [] } }), put: async () => { throw refused } }
    await expect(applyStatusPage(client as never, { action: 'update', id: PAGE, name: 'P', definition: { name: 'P', headline: 'New', components: [{ name: 'API' }] }, remote: { name: 'P' }, deleteMissing: false, resolveMonitor })).rejects.toThrow(OLD_SERVER_STATUS_PAGE_MESSAGE)
  })

  it('checks a page for replaced components only when it is written, and again on the list read just before', async () => {
    const components = [{ id: 'a1', name: 'API' }, { id: 'a2', name: 'API' }]
    const raw = { components: [{ id: 'a1', name: 'API' }, { id: 'a3', name: 'API' }] }
    const plan = (action: string) => () => assertReferencesResolvable([{ type: 'statusPage', name: 'P', action, local: { type: 'statusPage', name: 'P', definition: { components } }, remote: { raw } } as never], { resolve: resolveMonitor as never })
    expect(plan('update')).toThrow('no longer on the page')
    expect(plan('no-change')).not.toThrow()

    const { client, calls } = fakeClient({ remoteComponents: [{ id: 'a1', name: 'API', position: 0, monitorIds: [] }, { id: 'a3', name: 'API', position: 1, monitorIds: [] }] })
    await expect(applyStatusPage(client, { action: 'update', id: PAGE, name: 'P', definition: { name: 'P', headline: 'New', components }, remote: { name: 'P' }, deleteMissing: false, resolveMonitor })).rejects.toThrow('no longer on the page')
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([])
  })

  it('remote-only components are a note without --delete and a change with it', () => {
    const [plain] = reconcile([local([{ name: 'Web' }, ])], [remoteResource])
    expect(plain.action).toBe('no-change')
    expect(plain.notes?.[0]).toContain('Extra')

    const [purge] = reconcile([local([{ name: 'Web' }])], [remoteResource], { deleteMissing: true })
    expect(purge.action).toBe('update')
    expect(purge.details).toEqual(['components: - "Extra"'])
  })
})
