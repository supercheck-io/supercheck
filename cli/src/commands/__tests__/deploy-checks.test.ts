import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'

const N1 = '019a0000-0000-7000-8000-0000000000d1'
const GONE = '019a0000-0000-7000-8000-0000000000d9'
const R1 = '019a0000-0000-7000-8000-0000000000e1'
const write = jest.fn<(path: string, body?: unknown) => Promise<{ data: unknown }>>(async () => ({ data: { id: R1 } }))
const get = jest.fn<(path: string) => Promise<{ data: unknown }>>(async (path) => ({ data: path === '/api/locations/available' ? { success: true, data: { locations: [{ code: 'eu' }, { code: 'us' }] } } : [] }))
const outputs: string[] = []
const errors: string[] = []
type Item = { id?: string; type: string; name: string; definition: Record<string, unknown> }
let local: Item[] = []
let remote: Array<{ id: string; type: string; name: string; raw: Record<string, unknown> }> = []

jest.unstable_mockModule('../../api/authenticated-client.js', () => ({ createAuthenticatedClient: () => ({ post: write, put: write, delete: write, get, getBaseUrl: () => 'https://app.example.com' }) }))
jest.unstable_mockModule('../../config/loader.js', () => ({ loadConfig: async () => ({ config: {}, configPath: '/nonexistent/supercheck.config.ts' }) }))
jest.unstable_mockModule('../../utils/resources.js', () => ({ buildLocalResources: () => local, fetchRemoteResources: async () => remote, getApiEndpoint: (type: string) => `/api/${type}` }))
jest.unstable_mockModule('../../utils/validation.js', () => ({ normalizeTestTypeForApi: () => 'browser', validateScripts: async () => [], validateScriptTypeMatch: () => null, rejectGlobTestRefs: () => {} }))
jest.unstable_mockModule('../../utils/spinner.js', () => ({ withSpinner: async (_text: string, fn: () => Promise<unknown>) => fn() }))
jest.unstable_mockModule('../../utils/logger.js', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: (text: string) => { errors.push(text) }, success: jest.fn(), debug: jest.fn(), newline: jest.fn(), header: jest.fn(), output: (text: string) => { outputs.push(text) } } }))
const actual = await import('../../utils/managed.js')
jest.unstable_mockModule('../../utils/managed.js', () => ({
  ...actual,
  verifyContext: async () => ({ organization: { id: 'org' }, project: { id: 'project' } }),
  deploymentLock: () => () => undefined,
  managedState: (...args: Parameters<typeof actual.managedState>) => ({ ...actual.managedState(...args), record: () => undefined }),
}))
const { offlineProblems } = await import('../../utils/definition-problems.js')
const { deployCommand } = await import('../deploy.js')
const { diffCommand } = await import('../diff.js')
const { setOutputFormat } = await import('../../output/formatter.js')

const test: Item = { type: 'test', name: 'playwright/home.pw.ts', definition: { title: 'Home', script: "test('x')" } }
const monitor = (definition: Record<string, unknown>): Item => ({ type: 'monitor', name: 'M', definition: { name: 'M', type: 'http_request', target: 'https://example.com', ...definition } })
const job = (definition: Record<string, unknown>): Item => ({ type: 'job', name: 'J', definition: { name: 'J', tests: ['playwright/home.pw.ts'], ...definition } })
const provider = (type: string, config: Record<string, unknown>): Item => ({ type: 'notificationProvider', name: 'P', definition: { name: 'P', type, config } })
const deploy = (...flags: string[]) => deployCommand.parseAsync(['node', 'deploy', ...flags])
const diff = () => diffCommand.parseAsync(['node', 'diff'])

beforeEach(() => {
  outputs.length = errors.length = 0
  write.mockClear(); get.mockClear()
  local = []; remote = []
  setOutputFormat('json')
  for (const option of ['delete', 'dryRun', 'force']) deployCommand.setOptionValue(option, false)
})
afterEach(() => { setOutputFormat('table') })

describe('a config the API would refuse', () => {
  it('refuses a job provider ID in upper case, like the server', async () => {
    remote = [{ id: N1, type: 'notificationProvider', name: 'P', raw: { name: 'P', type: 'slack', config: {} } }]
    local = [test, job({ alertConfig: { enabled: true, notificationProviders: [N1.toUpperCase()] } })]
    await expect(diff()).rejects.toThrow('does not exist in this project')
  })

  it.each<[string, Item, string]>([
    ['monitor interval', monitor({ frequencyMinutes: 5000 }), 'frequencyMinutes must be'],
    ['job cron macro', job({ cronSchedule: '@daily' }), '"@daily" is not a 5-field cron expression'],
    ['job cron with seconds', job({ cronSchedule: '0 0 0 * * *' }), 'is not a 5-field cron expression'],
    ['job cron for a day that does not exist', job({ cronSchedule: '0 0 31 2,4 *' }), 'never runs, because none of its months has such a day'],
    ['monitor runbook link', monitor({ alertConfig: { runbookUrl: 'http://wiki.example.com' } }), 'monitor/M: alertConfig.runbookUrl must be an https:// address'],
    ['job runbook link', job({ alertConfig: { runbookUrl: 'https://a:b@wiki.example.com' } }), 'job/J: alertConfig.runbookUrl must be an https:// address'],
    ['k6 job with a browser test', job({ jobType: 'k6' }), "is a playwright test, but the job's jobType is k6"],
    ['SSL check without https', monitor({ type: 'website', target: 'http://example.com', config: { enableSslCheck: true } }), 'config.enableSslCheck needs an https:// target'],
    ['heartbeat cron', monitor({ type: 'heartbeat', target: undefined, config: { heartbeat: { cron: 'bad' } } }), 'config.heartbeat.cron must be'],
    ['unknown location', monitor({ config: { locationConfig: { locations: ['eu', 'mars'] } } }), 'Unknown location code: mars. Available: eu, us'],
    ['requirement tag', { type: 'requirement', name: 'R', definition: { title: 'R', tags: ['a b'] } }, 'tag "a b"'],
    ['Slack webhook', provider('slack', { webhookUrl: 'http://hooks.slack.com/services/T0/B0/secret' }), 'config.webhookUrl must be an https:// URL'],
    ['Discord webhook without its token', provider('discord', { discordWebhookUrl: 'https://discord.com/api/webhooks/123' }), 'config.discordWebhookUrl must be a webhook address'],
    ['email address', provider('email', { emails: 'nobody' }), 'config.emails must be valid email addresses'],
    ['unset item in an email list', provider('email', { emails: ['ops@example.com', undefined] }), 'config.emails must be valid email addresses'],
    ['notification provider name', monitor({ alertConfig: { enabled: true, notificationProviders: ['Slak'] } }), 'monitor/M: Unresolved notificationProvider reference "Slak"'],
    ['job notification provider ID', job({ alertConfig: { enabled: true, notificationProviders: [GONE] } }), `job/J: notificationProvider "${GONE}" does not exist`],
    ['job success only', job({ alertConfig: { enabled: true, alertOnFailure: false, alertOnSuccess: true } }), 'job/J: alertConfig needs a notification provider'],
    ['job alerts without a channel or incidents', job({ alertConfig: { enabled: true, incidentEnabled: false, notificationProviders: [] } }), 'job/J: alertConfig needs a notification provider'],
    ['job alerts with no alert type', job({ alertConfig: { enabled: true, notificationProviders: ['P'], alertOnFailure: false } }), 'job/J: alertConfig needs alertOnFailure, alertOnSuccess or alertOnTimeout'],
    ['monitor alerts with neither a channel nor incidents', monitor({ alertConfig: { enabled: true, incidentEnabled: false } }), 'monitor/M: alertConfig needs a notification provider'],
    ['monitor alerts with no alert type', monitor({ alertConfig: { enabled: true, notificationProviders: ['P'], alertOnFailure: false, alertOnRecovery: false } }), 'monitor/M: alertConfig needs alertOnFailure, alertOnRecovery, alertOnSslExpiration or a warning'],
    ['port check without a protocol', monitor({ type: 'port_check', target: 'example.com', config: { port: 443 } }), 'monitor/M: config.protocol must be tcp or udp'],
    ['timeout over the limit', monitor({ frequencyMinutes: 60, config: { timeoutSeconds: 301 } }), 'monitor/M: config.timeoutSeconds (301s) must be at most 300 seconds'],
    ['same test twice in a job', job({ tests: ['playwright/home.pw.ts', '_supercheck_/playwright/home.pw.ts'] }), 'job/J: test "_supercheck_/playwright/home.pw.ts" is listed twice'],
    ['same test ID twice in a job', job({ tests: [GONE, `home.${GONE.toUpperCase()}.pw.ts`] }), 'is listed twice'],
    ['ping target with a protocol', monitor({ type: 'ping_host', target: 'https://example.com' }), 'monitor/M: target must be a hostname or IP address'],
    ['port target with a port', monitor({ type: 'port_check', target: 'example.com:443', config: { port: 443, protocol: 'tcp' } }), 'monitor/M: target must be a hostname or IP address'],
    ['credentials in a URL', monitor({ target: 'https://user:B0%2Fsecret@example.com' }), 'monitor/M: target must not include a username or password'],
    ['synthetic monitor without a test', monitor({ type: 'synthetic_test', target: undefined }), 'monitor/M: config.testId is required'],
    ['MCP monitor without its settings', monitor({ type: 'mcp_server' }), 'monitor/M: config.mcp is required'],
    ['synthetic test path', monitor({ type: 'synthetic_test', target: undefined, config: { testId: '_supercheck_/playwright/hme.pw.ts' } }), 'monitor/M: Unresolved test reference'],
  ])('%s: diff, dry run and deploy all stop before any write', async (_name, item, message) => {
    local = [test, item]
    for (const run of [diff, () => deploy('--dry-run', '--force'), () => { deployCommand.setOptionValue('dryRun', false); return deploy('--force') }]) {
      errors.length = 0
      const error = await run().then(() => undefined, (thrown: unknown) => thrown as { exitCode: number; message: string; details?: { problems?: string[] } })
      expect(error).toMatchObject({ exitCode: 3 })
      expect([error!.message, ...(error!.details?.problems ?? [])].join('\n')).toContain(message)
    }
    expect(write).not.toHaveBeenCalled()
    expect(JSON.stringify([errors, outputs])).not.toMatch(/B0(\/|%2F)secret/)
  })

  const alerts = (alertConfig: Record<string, unknown>) => ({ alertConfig: { enabled: true, ...alertConfig } })
  const PORT = { type: 'port_check', target: 'example.com', config: { port: 443 } }
  const located = (threshold: number) => ({ config: { locationConfig: { enabled: true, threshold } } })
  it.each<[string, Record<string, unknown>, Record<string, unknown>, string]>([
    ['an old port check without a protocol', PORT, { ...PORT, description: 'new' }, 'config.protocol must be tcp or udp'],
    ['an old interval that is sent again', { frequencyMinutes: 5000 }, { frequencyMinutes: 5000, description: 'new' }, 'frequencyMinutes must be'],
    ['an old target that changes to another wrong one', { type: 'ping_host', target: '999.1.1.1' }, { type: 'ping_host', target: '999.1.1.2' }, 'target ends in a number'],
    ['an old target that is not a host, which the server checks on every update', { type: 'ping_host', target: 'my_host' }, { type: 'ping_host', target: 'my_host', description: 'new' }, 'target must be a hostname or IP address'],
    ['other credentials in the URL', { target: 'https://u:old@example.com' }, { target: 'https://u:new@example.com' }, 'target must not include a username or password'],
    ['a synthetic monitor whose new config drops the test', { type: 'synthetic_test', target: R1, config: { testId: R1 } }, { type: 'synthetic_test', target: undefined, config: {} }, 'config.testId is required'],
    ['an MCP monitor whose new config drops the login', { type: 'mcp_server', config: { mcp: { auth: { type: 'none' } } } }, { type: 'mcp_server', config: { timeoutSeconds: 10 } }, 'config.mcp is required'],
    ['one wrong interval for another', { type: 'synthetic_test', target: '', config: { testId: R1 }, frequencyMinutes: 1 }, { type: 'synthetic_test', target: '', config: { testId: R1 }, frequencyMinutes: 2 }, 'no more often than every 5 minutes'],
    ['one wrong threshold for another', located(0), located(200), 'threshold must be an integer from 1 to 100'],
    ['failure alerts off without a channel', alerts({}), alerts({ alertOnFailure: false }), 'alertConfig needs a notification provider'],
    ['a check that becomes a heartbeat', {}, { type: 'heartbeat', target: undefined }, 'type cannot change from http_request to heartbeat'],
    ['a heartbeat that becomes a check', { type: 'heartbeat', target: '' }, {}, 'type cannot change from heartbeat to http_request'],
  ])('refuses an update of a monitor: %s', async (_name, stored, change, message) => {
    remote = [{ id: R1, type: 'monitor', name: 'M', raw: monitor(stored).definition }]
    local = [{ id: R1, ...monitor(change) }]
    await expect(deploy('--force')).rejects.toMatchObject({ exitCode: 3, details: { problems: [expect.stringContaining(message)] } })
    expect(write).not.toHaveBeenCalled()
  })

  it('refuses a new monitor with failure alerts off and no channel', async () => {
    local = [monitor(alerts({ alertOnFailure: false }))]
    await expect(deploy('--force')).rejects.toMatchObject({ details: { problems: [expect.stringContaining('alertConfig needs a notification provider')] } })
  })

  it('refuses a new jobType, which the server would ignore', async () => {
    remote = [{ id: R1, type: 'job', name: 'J', raw: { name: 'J', jobType: 'k6', tests: [R1] } }, { id: R1, type: 'test', name: 'T', raw: { testType: 'k6' } }]
    local = [{ id: R1, ...job({ jobType: 'playwright', tests: [R1] }) }]
    await expect(deploy('--force')).rejects.toMatchObject({ details: { problems: ['job/J: jobType cannot change from k6 to playwright. Create a new job instead'] } })
    expect(write).not.toHaveBeenCalled()
  })

  it('validates a deployed monitor offline: a value the server may keep is a warning', () => {
    const check = (definition: Record<string, unknown>, deployed: boolean) => offlineProblems({ type: 'monitor', name: 'M', definition: { name: 'M', ...definition } }, deployed)
    for (const definition of [{ type: 'ping_host', target: '999.1.1.1' }, { type: 'ping_host', target: 'my_host' }, { type: 'website', target: 'https://u:s3cret@example.com' }, { type: 'mcp_server', target: 'https://mcp.example.com', config: { mcp: { auth: { type: 'none' } }, timeoutSeconds: 400 } }]) {
      expect(check(definition, false)).toEqual({ problems: [expect.any(String)], warnings: [] })
      expect(check(definition, true)).toEqual({ problems: [], warnings: [expect.any(String)] })
      expect(JSON.stringify(check(definition, true))).not.toContain('s3cret')
    }
    for (const definition of [{ type: 'synthetic_test' }, { type: 'mcp_server', target: 'https://mcp.example.com' }]) {
      expect(check(definition, false).problems).toHaveLength(1)
      expect(check(definition, true)).toEqual({ problems: [], warnings: [] })
      expect(check({ ...definition, config: {} }, true).problems).toHaveLength(1)
    }
  })

  it('lists every problem at once', async () => {
    local = [monitor({ frequencyMinutes: 5000 }), job({ cronSchedule: '@daily' }), test]
    await expect(deploy('--force')).rejects.toMatchObject({ details: { problems: [expect.stringContaining('monitor/M'), expect.stringContaining('job/J')] } })
  })

  it('refuses a same-name resource it does not own in diff too', async () => {
    local = [monitor({})]
    remote = [{ id: R1, type: 'monitor', name: 'M', raw: {} }]
    await expect(diff()).rejects.toThrow('UNMANAGED_RESOURCE')
  })
})

describe('a config the API accepts', () => {
  it('resolves providers and tests created by the same deploy', async () => {
    local = [
      test, provider('slack', { webhookUrl: 'https://hooks.slack.com/services/T0/B0/x' }),
      monitor({ type: 'synthetic_test', target: undefined, config: { testId: '_supercheck_/playwright/home.pw.ts' }, alertConfig: { enabled: true, notificationProviders: ['P'] } }),
      job({ alertConfig: { enabled: true, notificationProviders: ['P'] } }),
    ]
    await diff()
    expect(JSON.parse(outputs[0])).toMatchObject({ hasChanges: true, summary: { create: 4 } })
  })

  it.each([true, false])('deploys a job without channels (failure alerts %s)', async (alertOnFailure) => {
    remote = [{ id: R1, type: 'test', name: 'T', raw: {} }]
    const alertConfig = { enabled: true, alertOnFailure, alertOnTimeout: !alertOnFailure }
    expect(offlineProblems({ type: 'job', name: 'J', definition: { tests: [test.name], alertConfig } }, false).problems).toEqual([])
    local = [job({ tests: [R1], alertConfig })]
    await deploy('--force')
    expect(write).toHaveBeenCalledWith('/api/job', expect.objectContaining({ alertConfig }))
  })

  it('sends the default alert type of a new job, which pull leaves out', async () => {
    remote = [{ id: N1, type: 'notificationProvider', name: 'P', raw: { name: 'P', type: 'slack', config: {} } }, { id: R1, type: 'test', name: 'T', raw: {} }]
    for (const alertOnFailure of [undefined, false]) {
      write.mockClear()
      local = [job({ tests: [R1], alertConfig: { enabled: true, notificationProviders: [N1], alertOnSuccess: true, ...(alertOnFailure === false ? { alertOnFailure } : {}) } })]
      await deploy('--force')
      expect(write).toHaveBeenCalledWith('/api/job', expect.objectContaining({ alertConfig: { enabled: true, notificationProviders: [N1], alertOnSuccess: true, alertOnFailure: alertOnFailure ?? true } }))
    }
  })

  it('counts the alert settings a stored job keeps when the config omits them', async () => {
    remote = [{ id: R1, type: 'job', name: 'J', raw: { name: 'J', tests: [R1], alertConfig: { enabled: true, notificationProviders: [N1] } } }, { id: R1, type: 'test', name: 'T', raw: {} }]
    local = [{ id: R1, ...job({ description: 'new', tests: [R1], alertConfig: { enabled: true, failureThreshold: 2 } }) }]
    await diff()
    expect(JSON.parse(outputs[0])).toMatchObject({ summary: { update: 1 } })
  })

  it.each<[string, unknown]>([
    ['an unset variable', ['ops@example.com', '']],
    ['a joined item', ['a@example.com, b@example.com', ' ops@example.com ']],
    ['a trailing comma', 'ops@example.com,'],
  ])('reads an email list like the server: %s', async (_name, emails) => {
    local = [provider('email', { emails })]
    await deploy('--force')
    expect(write).toHaveBeenCalledTimes(1)
  })

  it.each([[['']], [' , '], [[]]])('needs at least one address in a new email list: %j', async (emails) => {
    local = [provider('email', { emails })]
    await expect(deploy('--force')).rejects.toMatchObject({ exitCode: 3, details: { problems: [expect.stringContaining('needs config.emails')] } })
  })

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['the target of a monitor', { type: 'http_request', target: 'https://example.com', frequencyMinutes: 5 }, { target: undefined, frequencyMinutes: 10 }],
    ['the config of a port check', { type: 'port_check', target: 'example.com', config: { port: 443, protocol: 'tcp' } }, { type: 'port_check', target: 'example.com', frequencyMinutes: 10 }],
  ])('lets an update leave out %s, which the server keeps', async (_name, stored, change) => {
    remote = [{ id: R1, type: 'monitor', name: 'M', raw: { name: 'M', ...stored } }]
    local = [{ id: R1, ...monitor(change) }]
    await deploy('--force')
    expect(write).toHaveBeenCalledTimes(1)
  })

  it('lets a monitor alert on a warning alone, and leaves an update of the alert types to the server', async () => {
    const off = { alertOnFailure: false, alertOnRecovery: false }
    remote = [{ id: N1, type: 'notificationProvider', name: 'P', raw: { name: 'P', type: 'slack', config: {} } }, { id: R1, type: 'monitor', name: 'Old', raw: { name: 'Old', type: 'http_request', target: 'https://example.com', alertConfig: { enabled: true, notificationProviders: [N1] } } }]
    local = [
      monitor({ alertConfig: { enabled: true, notificationProviders: [N1], ...off, warnings: { location_stale: true } } }),
      // A warning that is stored at its default counts, but the CLI does not see it.
      { id: R1, ...monitor({ name: 'Old', alertConfig: { enabled: true, ...off } }), name: 'Old' },
    ]
    await diff()
    expect(JSON.parse(outputs[0])).toMatchObject({ summary: { create: 1, update: 1 } })
  })

  it('accepts a provider ID in upper case on a monitor, and sees no change when it is the stored one', async () => {
    const alertConfig = { enabled: true, notificationProviders: [N1] }
    remote = [{ id: N1, type: 'notificationProvider', name: 'P', raw: { name: 'P', type: 'slack', config: {} } }, { id: R1, type: 'monitor', name: 'M', raw: { name: 'M', type: 'http_request', target: 'https://example.com', alertConfig } }]
    local = [{ id: R1, ...monitor({ alertConfig: { enabled: true, notificationProviders: [N1.toUpperCase()] } }) }]
    await diff()
    expect(JSON.parse(outputs[0])).toMatchObject({ hasChanges: false })
    local = [monitor({ name: 'New', alertConfig: { enabled: true, notificationProviders: [N1.toUpperCase()] } })].map((item) => ({ ...item, name: 'New' }))
    await deploy('--force')
    expect(write).toHaveBeenCalledWith('/api/monitor', expect.objectContaining({ alertConfig: expect.objectContaining({ notificationProviders: [N1] }) }))
  })

  it('checks a stored timeout against a new interval', async () => {
    remote = [{ id: R1, type: 'monitor', name: 'M', raw: { name: 'M', type: 'http_request', target: 'https://example.com', frequencyMinutes: 5, config: { timeoutSeconds: 120 } } }]
    local = [{ id: R1, ...monitor({ frequencyMinutes: 1 }) }]
    await expect(diff()).rejects.toMatchObject({ details: { problems: [expect.stringContaining('config.timeoutSeconds (120s) must not exceed the check interval (60s)')] } })
  })

  it('reads an undefined alert setting as left out', async () => {
    const alertConfig = { enabled: true, notificationProviders: [N1], alertOnFailure: false, alertOnSuccess: true }
    remote = [
      { id: R1, type: 'job', name: 'J', raw: { name: 'J', tests: [R1], alertConfig } }, { id: R1, type: 'test', name: 'T', raw: {} },
      // Deploy sends enabled: false for a monitor whose config does not switch alerts on.
      { id: R1, type: 'monitor', name: 'M', raw: { name: 'M', type: 'http_request', target: 'https://example.com', alertConfig: { enabled: true, incidentEnabled: false } } },
    ]
    local = [
      { id: R1, ...job({ tests: [R1], alertConfig: { enabled: true, notificationProviders: undefined, alertOnSuccess: undefined, failureThreshold: 2 } }) },
      { id: R1, ...monitor({ alertConfig: { enabled: undefined, incidentEnabled: false } }) },
    ]
    await diff()
    expect(JSON.parse(outputs[0])).toMatchObject({ summary: { update: 2 } })
  })

  it('does not hold an old value of the stored resource against an update', async () => {
    const stored = { name: 'M', type: 'website', target: 'http://example.com', frequencyMinutes: 1, config: { enableSslCheck: true, timeoutSeconds: 90, locationConfig: { enabled: true, locations: ['retired'] } }, alertConfig: { enabled: true, notificationProviders: [GONE] } }
    remote = [{ id: R1, type: 'monitor', name: 'M', raw: stored }]
    local = [{ id: R1, ...monitor({ ...stored, description: 'new' }) }]
    await diff()
    expect(JSON.parse(outputs[0])).toMatchObject({ changes: [{ action: 'update' }] })
  })

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['an unchanged synthetic interval', { type: 'synthetic_test', target: '', config: { testId: R1 }, frequencyMinutes: 1 }, { type: 'synthetic_test', target: '', config: { testId: R1 }, frequencyMinutes: 1 }],
    ['an unchanged numeric host', { type: 'ping_host', target: '999.1.1.1' }, { type: 'ping_host', target: '999.1.1.1' }],
    ['unchanged credentials in the URL', { target: 'https://u:p@example.com' }, { target: 'https://u:p@example.com' }],
    ['credentials that a read-only token cannot compare', { target: 'https://REDACTED@example.com/' }, { target: 'https://u:p@example.com' }],
    ['the test of a synthetic monitor that the update leaves out', { type: 'synthetic_test', target: R1, config: { testId: R1 } }, { type: 'synthetic_test', target: undefined }],
    ['an MCP login that a read-only token sees in part', { type: 'mcp_server', config: { mcp: { auth: { type: 'bearer' } } } }, { type: 'mcp_server' }],
    ['an unchanged location threshold', { config: { locationConfig: { enabled: true, threshold: 0 } } }, { config: { locationConfig: { enabled: true, threshold: 0 } } }],
    ['fields the update leaves out', { frequencyMinutes: 5000, config: { method: 'TRACE' }, alertConfig: { failureThreshold: 500 } }, {}],
    ['failure alerts that deploy switches on again', { alertConfig: { enabled: true, alertOnFailure: false, notificationProviders: [] } }, { alertConfig: { enabled: true } }],
  ])('keeps an old value that the server accepts: %s', async (_name, stored, change) => {
    remote = [{ id: R1, type: 'monitor', name: 'M', raw: monitor(stored).definition }]
    local = [{ id: R1, ...monitor({ ...change, description: 'new' }) }]
    await deploy('--force')
    expect(write).toHaveBeenCalledTimes(1)
  })

  it('never checks unchanged resources, except for links that --delete would break', async () => {
    const stored = { name: 'M', type: 'http_request', target: 'https://example.com', frequencyMinutes: 5000, alertConfig: { enabled: true, notificationProviders: [N1] } }
    remote = [{ id: R1, type: 'monitor', name: 'M', raw: stored }, { id: N1, type: 'notificationProvider', name: 'P', raw: { name: 'P', type: 'slack', config: {} } }]
    local = [{ id: R1, ...monitor(stored) }]
    await deploy('--force')
    expect(JSON.parse(outputs[0])).toMatchObject({ status: 'no_change' })
    await expect(deploy('--force', '--delete')).rejects.toThrow(`monitor/M: notificationProvider "${N1}" is not in the config, so deploy --delete would delete it`)
    expect(write).not.toHaveBeenCalled()
  })

  it('asks for locations only when a monitor selects some, and lets the server decide when they cannot be read', async () => {
    local = [monitor({})]
    await diff()
    expect(get).not.toHaveBeenCalledWith('/api/locations/available')
    get.mockRejectedValueOnce(new Error('404'))
    local = [monitor({ config: { locationConfig: { locations: ['mars'] } } })]
    await diff()
    expect(outputs).toHaveLength(2)
  })
})

describe('a stored provider whose secret value is not set', () => {
  it('stops when the config sends an empty one, and keeps the stored one when it is left out', async () => {
    remote = [{ id: N1, type: 'notificationProvider', name: 'P', raw: { name: 'P', type: 'slack', config: { name: 'P' }, __maskedFields: ['webhookUrl'] } }]
    local = [{ id: N1, ...provider('slack', { webhookUrl: '' }) }]
    await diff()
    expect((JSON.parse(outputs[0]) as { changes: Array<{ notes?: string[] }> }).changes[0].notes?.join()).toContain('config.webhookUrl is empty')
    await expect(deploy('--force')).rejects.toMatchObject({ exitCode: 3, details: { problems: [expect.stringContaining('config.webhookUrl is empty')] } })
    expect(write).not.toHaveBeenCalled()
    local = [{ id: N1, ...provider('slack', { webhookUrl: undefined, channel: '#ops' }) }]
    await deploy('--force')
    expect(write).toHaveBeenCalledTimes(1)
  })
})

describe('a new resource whose secret value is not set', () => {
  it.each<[string, Item, string]>([
    ['secret variable', { type: 'variable', name: 'API_KEY', definition: { key: 'API_KEY', value: '', isSecret: true } }, 'has no value'],
    ['secret variable of spaces', { type: 'variable', name: 'API_KEY', definition: { key: 'API_KEY', value: ' ', isSecret: true } }, 'has no value'],
    ['PagerDuty provider', provider('webhook', { preset: 'pagerduty' }), 'PAGERDUTY_ROUTING_KEY'],
    ['Slack provider', provider('slack', { webhookUrl: '' }), 'needs config.webhookUrl'],
  ])('%s: a preview says so, and only a real deploy stops', async (_name, item, message) => {
    local = [test, item]
    await diff()
    await deploy('--dry-run')
    for (const text of outputs) expect((JSON.parse(text) as { changes: Array<{ type: string; notes?: string[] }> }).changes.find((change) => change.type === item.type)?.notes?.join()).toContain(message)
    deployCommand.setOptionValue('dryRun', false)
    await expect(deploy('--force')).rejects.toMatchObject({ exitCode: 3, details: { problems: [expect.stringContaining(message)] } })
    expect(write).not.toHaveBeenCalled()
  })
})
