import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiClient } from '../../api/client.js'
import { supercheckConfigSchema } from '../../config/schema.js'
import {
  buildMonitorDefinitions,
  buildRequirementDefinitions,
  buildStatusPageDefinitions,
  pullTests,
} from '../../commands/pull.js'
import { buildLocalResources, fetchRemoteResources } from '../resources.js'
import { reconcile } from '../reconcile.js'
import { testRelativePath } from '../paths.js'
import { resolveTagIds } from '../tag-assignment.js'
import { managedState } from '../managed.js'
import { validateStatusPageDefinition } from '../status-pages.js'

const TEST_ID = '019a0000-0000-7000-8000-000000000001'
const TEST_ID_2 = '019a0000-0000-7000-8000-000000000002'
const MONITOR_ID = '019a0000-0000-7000-8000-0000000000a1'
const MONITOR_ID_2 = '019a0000-0000-7000-8000-0000000000a2'
const REQ_ID = '019a0000-0000-7000-8000-0000000000b1'
const PAGE_ID = '019a0000-0000-7000-8000-0000000000c1'
const COMP_ID = '019a0000-0000-7000-8000-0000000000d1'
const COMP_ID_2 = '019a0000-0000-7000-8000-0000000000d2'

const remoteTests = [
  { id: TEST_ID, title: 'Homepage', type: 'browser', priority: 'high', script: "import { test } from '@playwright/test'\ntest('x', async () => {})\n", tags: [{ id: 't1', name: 'smoke' }, { id: 't2', name: 'checkout' }] },
  { id: TEST_ID_2, title: 'Login', type: 'browser', priority: 'low', script: "import { test } from '@playwright/test'\ntest('y', async () => {})\n", tags: [] },
]
const remoteMonitors = [
  {
    id: MONITOR_ID, name: 'API health', type: 'http_request', target: 'https://example.com/health', frequencyMinutes: 5, enabled: true,
    config: { method: 'GET', expectedStatusCodes: '200-299' }, tags: [{ id: 't1', name: 'smoke' }, { id: 't3', name: 'api' }],
  },
  { id: MONITOR_ID_2, name: 'Site', type: 'website', target: 'https://example.com', frequencyMinutes: 10, enabled: true, tags: [] },
]
const requirementDto = {
  id: REQ_ID, title: 'Users can log in', description: 'Login works', priority: 'high', tags: ['auth', 'core'],
  externalId: 'JIRA-1', externalUrl: 'https://jira.example.com/JIRA-1', testIds: [TEST_ID_2, TEST_ID],
  coverage: { status: 'covered', linkedTestCount: 2, passedTestCount: 2, failedTestCount: 0, lastEvaluatedAt: null },
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
}
const statusPageRow = {
  id: PAGE_ID, name: 'Acme Status', subdomain: 'abc123', address: 'acme-status', status: 'published', pageDescription: 'All systems', headline: 'Acme', supportUrl: 'https://acme.example.com/help',
  allowPageSubscribers: true, allowIncidentSubscribers: true, allowEmailSubscribers: true, allowWebhookSubscribers: false, allowSlackSubscribers: true, allowRssFeed: true,
  timezone: 'UTC', language: 'en', customDomain: 'status.acme.example.com',
  cssBodyBackgroundColor: '#FFFFFF', cssFontColor: '#333333', cssLightFontColor: '#666666', cssGreens: '#2ecc71', cssYellows: '#f1c40f', cssOranges: '#e67e22',
  cssBlues: '#3498db', cssReds: '#e74c3c', cssBorderColor: '#ecf0f1', cssGraphColor: '#3498db', cssLinkColor: '#3498db', cssNoData: '#bdc3c7',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
}
const statusPageComponents = [
  { id: COMP_ID_2, name: 'API', description: null, position: 1, monitorIds: [MONITOR_ID_2, MONITOR_ID] },
  { id: COMP_ID, name: 'Website', description: 'Public site', position: 0, monitorIds: [MONITOR_ID_2] },
]

const page = (items: unknown[]) => ({ data: { data: items, pagination: { total: items.length, page: 1, limit: 200, totalPages: 1 } } })

function fakeClient(): ApiClient {
  return {
    getBaseUrl: () => 'https://example.com',
    get: async (path: string) => {
      switch (path) {
        case '/api/jobs': return page([])
        case '/api/tests?includeScript=true': return page(remoteTests)
        case '/api/monitors': return page(remoteMonitors)
        case '/api/status-pages': return page([statusPageRow])
        case `/api/status-pages/${PAGE_ID}`: return { data: { statusPage: statusPageRow, components: statusPageComponents, monitors: [] } }
        case '/api/requirements': return { data: { data: [{ id: REQ_ID, title: requirementDto.title, tags: [{ id: 'x', name: 'auth' }] }], requirements: [], total: 1, page: 1, pageSize: 200 } }
        case `/api/requirements/${REQ_ID}`: return { data: { requirement: requirementDto } }
        case '/api/variables': case '/api/tags': case '/api/notification-providers': return { data: [] }
        default: throw new Error(`Unexpected path ${path}`)
      }
    },
  } as unknown as ApiClient
}

let dir: string
let cwdSpy: ReturnType<typeof jest.spyOn>
let errorSpy: ReturnType<typeof jest.spyOn>
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'supercheck-roundtrip-')))
  // pull writes are confined to process.cwd()
  cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(dir)
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => { cwdSpy.mockRestore(); errorSpy.mockRestore(); rmSync(dir, { recursive: true, force: true }) })

describe('pull -> buildLocalResources -> reconcile', () => {
  it('reports zero changes for requirements, status pages, tests (priority/tags) and monitors (tags)', async () => {
    const summary = { tests: 0, monitors: 0, jobs: 0, variables: 0, tags: 0, notificationProviders: 0, statusPages: 0, requirements: 0, onCallSchedules: 0, escalationPolicies: 0, skipped: 0, skippedResources: [], warnings: [], files: [], backups: [], errors: [] as string[] }
    pullTests(remoteTests as never, dir, summary)
    expect(summary.errors).toEqual([])

    const testMap = new Map<string, string>(remoteTests.map((t) => [t.id, testRelativePath(t.id, t.title, 'playwright')]))
    const config = supercheckConfigSchema.parse({
      schemaVersion: '1.0',
      project: { organization: 'org', project: 'project' },
      tests: { playwright: {}, k6: {} },
      monitors: buildMonitorDefinitions(remoteMonitors as never),
      requirements: buildRequirementDefinitions([requirementDto] as never, testMap),
      statusPages: buildStatusPageDefinitions([{ ...statusPageRow, components: statusPageComponents }] as never),
    })

    const client = fakeClient()
    const state = managedState(client, { organization: { id: 'org' }, project: { id: 'project' } }, join(dir, 'supercheck.config.ts'))
    const local = state.resolveTests(state.apply(buildLocalResources(config, dir)))
    expect(local.map((r) => r.type).sort()).toEqual(['monitor', 'monitor', 'requirement', 'statusPage', 'test', 'test'])

    const remote = await fetchRemoteResources(client)
    const changes = reconcile(local, remote)
    expect(changes.filter((c) => c.action !== 'no-change').map((c) => ({ type: c.type, name: c.name, details: c.details }))).toEqual([])
    expect(changes.filter((c) => c.action === 'no-change')).toHaveLength(6)
  })

  it('detects real drift in requirement links, tags and status page components', async () => {
    const config = supercheckConfigSchema.parse({
      schemaVersion: '1.0',
      project: { organization: 'org', project: 'project' },
      requirements: [{ id: REQ_ID, title: 'Users can log in', tags: ['auth'], tests: [TEST_ID] }],
      statusPages: [{
        id: PAGE_ID, name: 'Acme Status', branding: { fontColor: '#111111' }, notifications: { allowRssFeed: false },
        components: [{ name: 'Website', description: 'Public site', monitors: [MONITOR_ID] }],
      }],
    })
    const client = fakeClient()
    const state = managedState(client, { organization: { id: 'org' }, project: { id: 'project' } }, join(dir, 'supercheck.config.ts'))
    const local = state.resolveTests(state.apply(buildLocalResources(config, dir)))
    const changes = reconcile(local, await fetchRemoteResources(client), { deleteMissing: true }).filter((c) => c.action === 'update')
    const requirement = changes.find((c) => c.type === 'requirement')
    expect(requirement?.details?.join('\n')).toContain('tests')
    const statusPage = changes.find((c) => c.type === 'statusPage')
    const text = statusPage?.details?.join('\n') ?? ''
    expect(text).toContain('branding')
    expect(text).toContain('notifications')
    expect(text).toContain('components: ~ "Website" (monitors)')
    expect(text).toContain('components: - "API"')
  })
})

describe('monitors-as-code round trip: AI endpoint and MCP monitors', () => {
  const AI_ID = '019a0000-0000-7000-8000-0000000000e1'
  const MCP_ID = '019a0000-0000-7000-8000-0000000000e2'
  const checkMonitors = [
    {
      id: AI_ID, name: 'Chat API', type: 'http_request', target: 'https://api.example.com/v1/chat/completions', frequencyMinutes: 5, enabled: true, tags: [],
      config: { timeoutSeconds: 60, aiEndpoint: { model: 'gpt-4o-mini', secretKey: 'OPENAI_KEY', maxTokens: 64, warnFirstTokenMs: 2000 }, aiEndpointState: { lastServedModel: 'gpt-4o-mini-2024-07-18' } },
    },
    {
      id: MCP_ID, name: 'Docs MCP', type: 'mcp_server', target: 'https://mcp.example.com/mcp', frequencyMinutes: 5, enabled: true, tags: [],
      config: { timeoutSeconds: 30, mcp: { auth: { type: 'header', secretKey: 'MCP_TOKEN', headerName: 'X-Api-Key' }, requiredTools: ['search'], toolCall: { name: 'search', arguments: { q: 'ping' } }, slowMs: 3000 }, mcpState: { lastCycleKey: 'c1' } },
    },
  ]
  const client = {
    getBaseUrl: () => 'https://example.com',
    get: async (path: string) => path === '/api/monitors' ? page(checkMonitors)
      : path === '/api/variables' || path === '/api/tags' || path === '/api/notification-providers' ? { data: [] }
      : page([]),
  } as unknown as ApiClient
  const localFrom = (monitors: unknown[]) => {
    const config = supercheckConfigSchema.parse({ schemaVersion: '1.0', project: { organization: 'org', project: 'project' }, monitors })
    return buildLocalResources(config, dir)
  }

  it('pulls both types and diffs them as unchanged, so deploy sends nothing', async () => {
    const changes = reconcile(localFrom(buildMonitorDefinitions(checkMonitors as never)), await fetchRemoteResources(client))
    expect(changes.map((c) => [c.name, c.action])).toEqual([['Chat API', 'no-change'], ['Docs MCP', 'no-change']])
  })

  it('shows an edited aiEndpoint or mcp field as an update, which deploy then sends', async () => {
    const pulled = buildMonitorDefinitions(checkMonitors as never) as Array<{ config: Record<string, Record<string, unknown>> }>
    pulled[0].config.aiEndpoint.model = 'gpt-4.1-mini'
    pulled[1].config.mcp.requiredTools = ['search', 'fetch']
    const changes = reconcile(localFrom(pulled), await fetchRemoteResources(client))
    expect(changes.map((c) => c.action)).toEqual(['update', 'update'])
    expect(changes[0].details?.join('\n')).toContain('aiEndpoint')
    expect(changes[1].details?.join('\n')).toContain('mcp')
    expect((changes[0].local?.definition.config as { aiEndpoint: { model: string } }).aiEndpoint.model).toBe('gpt-4.1-mini')
  })
})

describe('tag casing', () => {
  it('compares requirement, test and monitor tags case-insensitively', () => {
    const resource = (type: 'requirement' | 'test' | 'monitor', local: string[], remote: string[]) =>
      reconcile([{ id: 'x', type, name: 'n', definition: { tags: local } }], [{ id: 'x', type, name: 'n', raw: { tags: remote } }])[0].action
    for (const type of ['requirement', 'test', 'monitor'] as const) {
      expect(resource(type, ['smoke', 'API'], ['Smoke', 'api'])).toBe('no-change')
      expect(resource(type, ['smoke'], ['Smoke', 'extra'])).toBe('update')
    }
  })

  it('keeps the spelling written in config for requirement tags', () => {
    const config = supercheckConfigSchema.parse({ schemaVersion: '1.0', project: { organization: 'o', project: 'p' }, requirements: [{ title: 'R', tags: ['smoke', 'Smoke', 'Core'] }] })
    expect(buildLocalResources(config, dir)[0].definition.tags).toEqual(['Core', 'smoke'])
  })

  it('resolves tag references case-insensitively when there is no exact match', async () => {
    const client = { get: async () => ({ data: [{ id: 'id-1', name: 'Smoke' }, { id: 'id-2', name: 'smoke2' }] }) } as unknown as ApiClient
    await expect(resolveTagIds(client, ['smoke', 'smoke2'])).resolves.toEqual(['id-1', 'id-2'])
    await expect(resolveTagIds(client, ['nope'])).rejects.toThrow('does not exist')
  })
})

describe('synthetic monitor test reference', () => {
  it('shows no change once the test path resolves to its id, although the server adds testTitle to the config', () => {
    const state = managedState(new ApiClient({ baseUrl: 'https://example.com' }), { organization: { id: 'org' }, project: { id: 'project' } }, join(dir, 'supercheck.config.ts'))
    state.record('test', 'playwright/portal-quote.pw.ts', TEST_ID)
    state.record('monitor', 'Portal quote', MONITOR_ID)
    const local = state.resolveTests(state.apply([{ type: 'monitor', name: 'Portal quote', definition: { name: 'Portal quote', type: 'synthetic_test', config: { testId: 'playwright/portal-quote.pw.ts' } } }]))
    const remote = [{ id: MONITOR_ID, type: 'monitor' as const, name: 'Portal quote', raw: { name: 'Portal quote', type: 'synthetic_test', target: TEST_ID, config: { testId: TEST_ID, testTitle: 'Portal quote' } } }]
    expect(reconcile(local, remote)[0].action).toBe('no-change')
    remote[0].raw.config.testId = TEST_ID_2
    expect(reconcile(local, remote)[0].action).toBe('update')
  })

  it('lets the test decide the target, so a pulled config that links another test settles after one deploy', () => {
    const state = managedState(new ApiClient({ baseUrl: 'https://example.com' }), { organization: { id: 'org' }, project: { id: 'project' } }, join(dir, 'supercheck.config.ts'))
    const [local] = state.resolveTests([{ id: MONITOR_ID, type: 'monitor', name: 'Flow', definition: { name: 'Flow', type: 'synthetic_test', target: TEST_ID, config: { testId: TEST_ID_2 } } }])
    const plan = (target: string, testId: string) => reconcile([local], [{ id: MONITOR_ID, type: 'monitor', name: 'Flow', raw: { name: 'Flow', type: 'synthetic_test', target, config: { testId } } }])[0].action
    expect(plan(TEST_ID, TEST_ID)).toBe('update')
    expect(plan(TEST_ID_2, TEST_ID_2)).toBe('no-change')
  })

  it('reads the documented region defaults as no change, and a selection the server has off as one', () => {
    const config = { locationConfig: { enabled: true, strategy: 'majority', threshold: 50, locations: ['eu-central', 'us-east'] } }
    const plan = (raw: Record<string, unknown>) => reconcile(
      [{ id: MONITOR_ID, type: 'monitor', name: 'API', definition: { name: 'API', type: 'http_request', config } }],
      [{ id: MONITOR_ID, type: 'monitor', name: 'API', raw: { name: 'API', type: 'http_request', ...raw } }],
    )[0].action
    // The remote side as `fetchRemoteResources` normalizes it: defaults removed, a disabled selection left out.
    expect(plan({ config: { locationConfig: { locations: ['eu-central', 'us-east'] } } })).toBe('no-change')
    expect(plan({})).toBe('update')
  })
})

describe('texts that the dashboard and the API accept', () => {
  const body = "import { test } from '@playwright/test'\ntest('x', async () => {})\n"
  const summary = () => ({ tests: 0, monitors: 0, jobs: 0, variables: 0, tags: 0, notificationProviders: 0, statusPages: 0, requirements: 0, onCallSchedules: 0, escalationPolicies: 0, skipped: 0, skippedResources: [], warnings: [], files: [] as string[], backups: [], errors: [] as string[] })
  const clientWith = (answers: Record<string, unknown>) => {
    const fake = fakeClient()
    return { ...fake, get: async (path: string) => (path in answers ? answers[path] : path === '/api/requirements' ? { data: { data: [], total: 0 } } : fake.get(path)) } as unknown as ApiClient
  }

  it.each([
    ['a brace at the start', { title: '{env} sign-in' }, body],
    ['the end of a comment', { title: 'glob src/*/x' }, body],
    ['a line break', { title: 'one\ntwo' }, body],
    ['a JSDoc header', { title: '{env} sign-in' }, `/**\n * @title old\n * Checks it.\n */\n${body}`],
    ['stale annotations in the script', { title: 'Plain' }, `// @title Old\n// @priority high\n// @tags smoke\n// @type api\n${body}`],
  ])('pulls a test with %s without a change, twice', async (_name, fields, script) => {
    const tests = [{ id: TEST_ID, type: 'browser', priority: 'low', tags: [], script, ...fields }]
    const client = clientWith({ '/api/tests?includeScript=true': page(tests), '/api/monitors': page([]), '/api/status-pages': page([]) })
    const config = supercheckConfigSchema.parse({ schemaVersion: '1.0', project: { organization: 'org', project: 'project' } })
    pullTests(tests as never, dir, summary())
    expect(reconcile(buildLocalResources(config, dir), await fetchRemoteResources(client)).flatMap((change) => change.details ?? [change.action])).toEqual(['no-change'])
    const again = summary()
    pullTests(tests as never, dir, again)
    expect(again.files).toEqual([])
  })

  it('ignores the spaces the server trims, and an empty text it stores as unset', () => {
    const local = [
      { id: MONITOR_ID, type: 'monitor' as const, name: 'API', definition: { type: 'http_request', description: '', alertConfig: { enabled: true, customMessage: 'Call Sam.\n' } } },
      { id: REQ_ID, type: 'variable' as const, name: 'URL', definition: { key: 'URL', value: 'x', description: '' } },
    ]
    const remote = [
      { id: MONITOR_ID, type: 'monitor' as const, name: 'API', raw: { type: 'http_request', description: null, alertConfig: { enabled: true, customMessage: 'Call Sam.' } } },
      { id: REQ_ID, type: 'variable' as const, name: 'URL', raw: { key: 'URL', value: 'x', description: null } },
    ]
    expect(reconcile(local, remote).flatMap((change) => change.details ?? [change.action])).toEqual(['no-change', 'no-change'])
  })

  it('keeps a status page with spaces around its texts and two components of one name', async () => {
    const row = { ...statusPageRow, headline: ' Acme ', pageDescription: 'All systems\n' }
    const components = [{ id: COMP_ID, name: 'API', description: 'EU', position: 0, monitorIds: [] }, { id: COMP_ID_2, name: 'API', description: 'US', position: 1, monitorIds: [] }]
    const client = clientWith({ '/api/tests?includeScript=true': page([]), '/api/monitors': page([]), '/api/status-pages': page([row]), [`/api/status-pages/${PAGE_ID}`]: { data: { statusPage: row, components } } })
    const config = supercheckConfigSchema.parse({ schemaVersion: '1.0', project: { organization: 'org', project: 'project' }, statusPages: buildStatusPageDefinitions([{ ...row, components }] as never) })
    const [change] = reconcile(buildLocalResources(config, dir), await fetchRemoteResources(client))
    expect(change.details ?? change.action).toBe('no-change')
    expect(() => validateStatusPageDefinition(change.local!.definition, 'Acme')).not.toThrow()
    expect(() => validateStatusPageDefinition({ components: [components[0], { name: 'API' }] }, 'Acme')).toThrow('two components named "API"')
  })
})
