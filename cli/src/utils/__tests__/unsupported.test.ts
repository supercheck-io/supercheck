/**
 * `pull` skips a resource this CLI cannot write to config, and `reconcile` must then never plan to delete it.
 * Both call `unsupportedField`, pull on the built definition and reconcile on the normalized remote resource,
 * so these tests pin that the two shapes get the same verdict.
 */
import { describe, expect, it } from '@jest/globals'
import { buildJobDefinitions, buildMonitorDefinitions, buildNotificationProviderDefinitions, buildRequirementDefinitions, buildStatusPageDefinitions } from '../../commands/pull.js'
import { fetchRemoteResources } from '../resources.js'
import { reconcile } from '../reconcile.js'
import { unsupportedField } from '../unsupported.js'

const id = (n: number) => `019a0000-0000-7000-8000-${String(n).padStart(12, '0')}`

const remote = {
  monitors: [
    { id: id(1), name: 'Unknown type', type: 'time_machine' },
    { id: id(2), name: 'Unknown severity', type: 'website', alertConfig: { enabled: true, incidentSeverity: 'sev5' } },
    { id: id(3), name: 'Supported', type: 'website', alertConfig: { enabled: true, incidentSeverity: 'sev2' } },
  ],
  jobs: [
    { id: id(11), name: 'Unknown job type', jobType: 'cypress', tests: [] },
    { id: id(12), name: 'Unknown severity', jobType: 'playwright', tests: [], alertConfig: { enabled: true, incidentSeverity: 'sev9' } },
    { id: id(13), name: 'Supported', jobType: 'k6', tests: [] },
  ],
  providers: [
    { id: id(21), name: 'Pigeon', type: 'carrier_pigeon', config: {} },
    { id: id(22), name: 'Slack', type: 'slack', config: {} },
  ],
  statusPages: [
    { id: id(31), name: 'Paused', subdomain: 'paused', status: 'paused' },
    { id: id(32), name: 'Live', subdomain: 'live', status: 'published' },
  ],
  requirements: [
    { id: id(41), title: 'Urgent', priority: 'urgent', tags: [], testIds: [] },
    { id: id(42), title: 'High', priority: 'high', tags: [], testIds: [] },
  ],
}

const client = {
  get: async (path: string) => {
    if (path.startsWith('/api/status-pages/')) return { data: { components: [] } }
    const lists: Record<string, unknown[]> = {
      '/api/monitors': remote.monitors,
      '/api/jobs': remote.jobs,
      '/api/notification-providers': remote.providers,
      '/api/status-pages': remote.statusPages,
      '/api/requirements': remote.requirements,
    }
    return { data: lists[path] ?? [] }
  },
} as unknown as Parameters<typeof fetchRemoteResources>[0]

describe('unsupportedField', () => {
  it('gives the pulled definition and the normalized remote resource the same verdict', async () => {
    const pulled: Array<[string, Record<string, unknown>]> = [
      ...buildMonitorDefinitions(remote.monitors as never).map((def) => ['monitor', def] as [string, Record<string, unknown>]),
      ...buildJobDefinitions(remote.jobs as never, new Map()).map((def) => ['job', def] as [string, Record<string, unknown>]),
      ...buildNotificationProviderDefinitions(remote.providers as never).map((def) => ['notificationProvider', def] as [string, Record<string, unknown>]),
      ...buildStatusPageDefinitions(remote.statusPages.map((page) => ({ ...page, components: [] })) as never).map((def) => ['statusPage', def] as [string, Record<string, unknown>]),
      ...buildRequirementDefinitions(remote.requirements as never, new Map()).map((def) => ['requirement', def] as [string, Record<string, unknown>]),
    ]
    const fetched = await fetchRemoteResources(client)
    const verdict = (kind: string, def: Record<string, unknown>) => unsupportedField(kind, def)?.field ?? null

    const fromPull = Object.fromEntries(pulled.map(([kind, def]) => [`${kind}:${String(def.id)}`, verdict(kind, def)]))
    const fromRemote = Object.fromEntries(fetched.filter((r) => r.type !== 'test').map((r) => [`${r.type}:${r.id}`, verdict(r.type, r.raw)]))

    expect(fromRemote).toEqual(fromPull)
    expect(fromPull).toEqual({
      [`monitor:${id(1)}`]: 'type',
      [`monitor:${id(2)}`]: 'alertConfig.incidentSeverity',
      [`monitor:${id(3)}`]: null,
      [`job:${id(11)}`]: 'jobType',
      [`job:${id(12)}`]: 'alertConfig.incidentSeverity',
      [`job:${id(13)}`]: null,
      [`notificationProvider:${id(21)}`]: 'type',
      [`notificationProvider:${id(22)}`]: null,
      [`statusPage:${id(31)}`]: 'status',
      [`statusPage:${id(32)}`]: null,
      [`requirement:${id(41)}`]: 'priority',
      [`requirement:${id(42)}`]: null,
    })
  })
})

describe('reconcile with --delete', () => {
  it('never plans to delete a remote resource this CLI cannot represent', async () => {
    const fetched = await fetchRemoteResources(client)
    const deleted = reconcile([], fetched, { deleteMissing: true }).filter((c) => c.action === 'delete').map((c) => c.id).sort()
    expect(deleted).toEqual([id(3), id(13), id(22), id(32), id(42)])
  })
})

describe('a test with no script', () => {
  // `pull` skips a test with no script content, and its normalized remote script is '' or absent.
  const tests = [
    { id: id(91), title: 'Empty script', type: 'browser', script: '' },
    { id: id(92), title: 'No script', type: 'browser' },
    { id: id(93), title: 'Blank script', type: 'browser', script: Buffer.from('  \n').toString('base64') },
    { id: id(94), title: 'Real script', type: 'browser', script: Buffer.from('test("ok")\n').toString('base64') },
  ]
  const testClient = {
    get: async (path: string) => ({ data: path === '/api/tests?includeScript=true' ? tests : [] }),
  } as unknown as Parameters<typeof fetchRemoteResources>[0]

  it('is kept, and one with a script is still deleted', async () => {
    const fetched = await fetchRemoteResources(testClient)
    expect(fetched.map((r) => `${r.name}:${unsupportedField(r.type, r.raw)?.field ?? 'ok'}`)).toEqual([
      'Empty script:script',
      'No script:script',
      'Blank script:script',
      'Real script:ok',
    ])
    const deleted = reconcile([], fetched, { deleteMissing: true }).filter((c) => c.action === 'delete').map((c) => c.id)
    expect(deleted).toEqual([id(94)])
  })
})

describe('reconcile keeps what a kept resource uses', () => {
  it('does not delete the tests of a job it keeps', () => {
    const job = { id: id(51), type: 'job' as const, name: 'Kept job', raw: { name: 'Kept job', jobType: 'cypress', tests: [id(61)] } }
    const used = { id: id(61), type: 'test' as const, name: 'Used test', raw: { title: 'Used test', script: 'test("ok")\n' } }
    const unused = { id: id(62), type: 'test' as const, name: 'Unused test', raw: { title: 'Unused test', script: 'test("ok")\n' } }
    const deleted = reconcile([], [job, used, unused], { deleteMissing: true }).filter((c) => c.action === 'delete').map((c) => c.id)
    expect(deleted).toEqual([id(62)])
  })

  it('does not delete a tag a kept monitor uses by name', () => {
    const monitor = { id: id(81), type: 'monitor' as const, name: 'Kept monitor', raw: { name: 'Kept monitor', type: 'time_machine', tags: ['prod'] } }
    const used = { id: id(82), type: 'tag' as const, name: 'prod', raw: { name: 'prod' } }
    const unused = { id: id(83), type: 'tag' as const, name: 'old', raw: { name: 'old' } }
    const deleted = reconcile([], [monitor, used, unused], { deleteMissing: true }).filter((c) => c.action === 'delete').map((c) => c.id)
    expect(deleted).toEqual([id(83)])
  })

  it('still deletes a resource whose id only appears inside text of a kept one', () => {
    const requirement = { id: id(71), type: 'requirement' as const, name: 'Kept', raw: { title: 'Kept', priority: 'urgent', externalUrl: `https://tracker.example/${id(72)}`, tests: [] } }
    const mentioned = { id: id(72), type: 'test' as const, name: 'Mentioned test', raw: { title: 'Mentioned test', script: 'test("ok")\n' } }
    const deleted = reconcile([], [requirement, mentioned], { deleteMissing: true }).filter((c) => c.action === 'delete').map((c) => c.id)
    expect(deleted).toEqual([id(72)])
  })
})
