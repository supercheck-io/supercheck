import { beforeEach, describe, expect, it, jest } from '@jest/globals'

const M1 = '019a0000-0000-7000-8000-0000000000a1'
const TOKEN = `hb_${'5e'.repeat(16)}`
const PING_URL = `https://app.example.com/api/heartbeat/${TOKEN}`
const post = jest.fn<(path: string, body?: unknown) => Promise<{ data: unknown }>>(async () => ({ data: { id: M1, type: 'heartbeat', heartbeat: { pingUrl: PING_URL, state: 'pending' } } }))
const put = jest.fn<(path: string, body?: unknown) => Promise<{ data: unknown }>>(async () => ({ data: {} }))
const record = jest.fn()
const output = jest.fn()
const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
let remote: unknown[] = []
let localId: string | undefined

const definition = {
  name: 'Nightly backup', type: 'heartbeat', frequencyMinutes: 1440,
  config: { heartbeat: { graceMinutes: 60 } },
  alertConfig: { enabled: true, warnings: { heartbeat_late: true } },
}

jest.unstable_mockModule('../../api/authenticated-client.js', () => ({ createAuthenticatedClient: () => ({ post, put, delete: jest.fn(), get: jest.fn(async () => ({ data: [] })) }) }))
jest.unstable_mockModule('../../config/loader.js', () => ({ loadConfig: async () => ({ config: {} }) }))
jest.unstable_mockModule('../../utils/resources.js', () => ({
  buildLocalResources: () => [{ id: localId, type: 'monitor', name: definition.name, definition }],
  fetchRemoteResources: async () => remote,
  getApiEndpoint: () => '/api/monitors',
}))
jest.unstable_mockModule('../../utils/validation.js', () => ({
  normalizeTestTypeForApi: () => 'browser', validateScripts: async () => [], validateScriptTypeMatch: () => null, rejectGlobTestRefs: () => {},
}))
jest.unstable_mockModule('../../utils/spinner.js', () => ({ withSpinner: async (_text: string, fn: () => Promise<unknown>) => fn() }))
jest.unstable_mockModule('../../utils/logger.js', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn(), debug: jest.fn(), newline: jest.fn(), header: jest.fn(), output } }))
jest.unstable_mockModule('../../utils/managed.js', () => ({
  describeTarget: () => 'target',
  verifyContext: async () => ({ organization: { id: 'org' }, project: { id: 'project' } }),
  deploymentLock: () => () => undefined,
  rejectAmbiguousCreates: () => undefined,
  managedState: () => ({ path: 'state.json', apply: (v: unknown) => v, resolveTests: (v: unknown) => v, record, resolve: (_t: string, ref: string) => ref }),
}))
const { deployCommand, deployErrorMessage, verificationLine } = await import('../deploy.js')
const { ApiRequestError } = await import('../../utils/errors.js')
const { exitAfterWrite } = await import('../../utils/interrupt.js')
const { setOutputFormat } = await import('../../output/formatter.js')
const { monitorAlertDefaults, normalizeAlertConfig, normalizeLocalAlertConfig } = await import('../../utils/alert-config.js')
const MONITOR_ALERT_DEFAULTS = monitorAlertDefaults('heartbeat')

beforeEach(() => {
  post.mockClear(); put.mockClear(); record.mockClear(); output.mockClear(); stderr.mockClear()
  remote = []
  localId = undefined
  setOutputFormat('table')
  deployCommand.setOptionValue('delete', false); deployCommand.setOptionValue('dryRun', false); deployCommand.setOptionValue('force', false)
})

describe('deploy heartbeat monitors', () => {
  it('creates with interval, grace and warnings, and prints the ping URL once without redaction', async () => {
    await deployCommand.parseAsync(['node', 'deploy', '--force'])
    expect(post).toHaveBeenCalledWith('/api/monitors', definition)
    const lines = output.mock.calls.filter(([text]) => String(text).includes(PING_URL))
    expect(lines).toHaveLength(1)
    expect(lines[0][1]).toEqual({ redact: false })
    // Managed state stores only the id.
    expect(JSON.stringify(record.mock.calls)).not.toContain(TOKEN)
  })

  it('drains buffered stdout before honoring an interrupt', async () => {
    const events: string[] = []
    const stdout = jest.spyOn(process.stdout, 'write').mockImplementation((chunk, callback: unknown) => {
      setImmediate(() => {
        events.push(String(chunk))
        if (typeof callback === 'function') callback()
      })
      return false
    })
    try {
      output.mockImplementationOnce((line) => process.stdout.write(String(line)))
      post.mockImplementationOnce(async () => {
        exitAfterWrite(() => { events.push('exit'); throw new Error('stopped') })
        return { data: { id: M1, heartbeat: { pingUrl: PING_URL } } }
      })
      await expect(deployCommand.parseAsync(['node', 'deploy', '--force'])).rejects.toThrow('stopped')
      expect(events.at(0)).toContain(PING_URL)
      expect(events.at(-1)).toBe('exit')
    } finally {
      stdout.mockRestore()
    }
  })

  it('saves the ID and shows the ping URL before a Ctrl+C during the request takes effect', async () => {
    post.mockImplementationOnce(async () => {
      exitAfterWrite(() => { throw new Error('stopped') })
      return { data: { id: M1, type: 'heartbeat', heartbeat: { pingUrl: PING_URL, state: 'pending' } } }
    })
    await expect(deployCommand.parseAsync(['node', 'deploy', '--force'])).rejects.toThrow('stopped')
    expect(record).toHaveBeenCalledWith('monitor', definition.name, M1, undefined)
    expect(output).toHaveBeenCalledWith(expect.stringContaining(PING_URL), { redact: false })
  })

  it.each(['json', 'quiet'] as const)('keeps the ping URL out of %s output and says how to reveal it', async (format) => {
    setOutputFormat(format)
    await deployCommand.parseAsync(['node', 'deploy', '--force'])
    const stdout = output.mock.calls.map(([text]) => String(text)).join('\n')
    expect(stdout).not.toMatch(/hb_[0-9a-f]{32}/)
    if (format === 'json') expect(JSON.parse(String(output.mock.calls.at(-1)?.[0])).results).toEqual([expect.objectContaining({ action: 'create', type: 'monitor', id: M1, pingUrlHidden: true })])
    // Straight to stderr: --json and --quiet silence logger warnings.
    expect(stderr.mock.calls.flat().join('')).toContain(`supercheck monitor heartbeat-url ${M1}`)
  })

  it('an update that lists locations without `enabled`, as pull writes them, keeps the selection on', async () => {
    localId = M1
    const config = { ...definition.config, locationConfig: { strategy: 'all', locations: ['eu-central', 'us-east'] } }
    remote = [{ id: M1, type: 'monitor', name: definition.name, raw: { ...definition, frequencyMinutes: 99, config } }]
    const original = definition.config
    Object.assign(definition, { config })
    try {
      await deployCommand.parseAsync(['node', 'deploy', '--force'])
    } finally { Object.assign(definition, { config: original }) }
    expect(put).toHaveBeenCalledWith(`/api/monitors/${M1}`, expect.objectContaining({ config: { ...original, locationConfig: { enabled: true, strategy: 'all', locations: ['eu-central', 'us-east'] } } }))
  })

  it('an update that drops an enabled warning sends it as false, so the next diff is clean', async () => {
    localId = M1
    remote = [{ id: M1, type: 'monitor', name: definition.name, raw: { ...definition, alertConfig: { enabled: true, warnings: { heartbeat_late: true } } } }]
    const local = { ...definition, alertConfig: { enabled: true } }
    const original = definition.alertConfig
    Object.assign(definition, { alertConfig: local.alertConfig })
    try {
      await deployCommand.parseAsync(['node', 'deploy', '--force'])
    } finally { Object.assign(definition, { alertConfig: original }) }
    expect(put).toHaveBeenCalledWith(`/api/monitors/${M1}`, { ...local, alertConfig: { ...MONITOR_ALERT_DEFAULTS, enabled: true, warnings: { heartbeat_late: false } } })
  })

  it('an update that drops a turned-off default-on warning sends it as true (its default)', async () => {
    localId = M1
    remote = [{ id: M1, type: 'monitor', name: definition.name, raw: { ...definition, alertConfig: { enabled: true, warnings: { mcp_tools_changed: false } } } }]
    const local = { ...definition, alertConfig: { enabled: true } }
    const original = definition.alertConfig
    Object.assign(definition, { alertConfig: local.alertConfig })
    try {
      await deployCommand.parseAsync(['node', 'deploy', '--force'])
    } finally { Object.assign(definition, { alertConfig: original }) }
    expect(put).toHaveBeenCalledWith(`/api/monitors/${M1}`, { ...local, alertConfig: { ...MONITOR_ALERT_DEFAULTS, enabled: true, warnings: { mcp_tools_changed: true } } })
  })

  it('an update treats an undefined alert flag as omitted and sends its default', async () => {
    localId = M1
    remote = [{ id: M1, type: 'monitor', name: definition.name, raw: { ...definition, alertConfig: { enabled: true, alertOnFailure: false } } }]
    const original = definition.alertConfig
    Object.assign(definition, { alertConfig: { enabled: true, alertOnFailure: undefined } })
    try {
      await deployCommand.parseAsync(['node', 'deploy', '--force'])
    } finally { Object.assign(definition, { alertConfig: original }) }
    expect(put).toHaveBeenCalledWith(`/api/monitors/${M1}`, expect.objectContaining({ alertConfig: { ...MONITOR_ALERT_DEFAULTS, enabled: true } }))
  })

  it('an update sends defaults for omitted thresholds and message, and keeps channels and incident settings as stored', async () => {
    localId = M1
    const stored = { enabled: true, failureThreshold: 2, customMessage: 'hi', notificationProviders: [M1], incidentEnabled: true, autoResolveIncident: false, incidentSeverity: 'sev2' }
    remote = [{ id: M1, type: 'monitor', name: definition.name, raw: { ...definition, alertConfig: stored } }]
    const original = definition.alertConfig
    Object.assign(definition, { alertConfig: { enabled: true } })
    try {
      await deployCommand.parseAsync(['node', 'deploy', '--force'])
    } finally { Object.assign(definition, { alertConfig: original }) }
    const sent = (put.mock.calls.at(-1)?.[1] as { alertConfig: Record<string, unknown> }).alertConfig
    // Payload carries no provider or incident keys, so the server keeps them (an empty list would also fail its validation).
    expect(sent).toEqual({ ...MONITOR_ALERT_DEFAULTS, enabled: true })
    // Plan compares the same pair as equal for the fields it keeps, and as a change for the ones deploy resets.
    expect(normalizeLocalAlertConfig({ enabled: true }, { ...stored, failureThreshold: 1, customMessage: '' }, 'monitor', 'heartbeat')).toEqual(normalizeAlertConfig({ ...stored, failureThreshold: 1, customMessage: '' }))
    expect(normalizeLocalAlertConfig({ enabled: true }, stored, 'monitor', 'heartbeat')).not.toEqual(normalizeAlertConfig(stored))
  })

  it('an MCP monitor defaults an omitted failureThreshold to 2 in plan and deploy', () => {
    expect(monitorAlertDefaults('mcp_server').failureThreshold).toBe(2)
    expect(monitorAlertDefaults('http_request').failureThreshold).toBe(1)
    const remoteAlert = { enabled: true, failureThreshold: 2, incidentEnabled: true, incidentSeverity: 'sev2' }
    expect(normalizeLocalAlertConfig({ enabled: true }, remoteAlert, 'monitor', 'mcp_server')).toEqual(normalizeAlertConfig(remoteAlert, 'mcp_server'))
  })

  it('an update shows no ping URL (it is returned only on create)', async () => {
    localId = M1
    remote = [{ id: M1, type: 'monitor', name: definition.name, raw: { ...definition, frequencyMinutes: 60 } }]
    put.mockResolvedValueOnce({ data: { heartbeat: { pingUrl: PING_URL } } })
    await deployCommand.parseAsync(['node', 'deploy', '--force'])
    // An update sends the default for each alert flag the config omits, so the stored value cannot linger.
    expect(put).toHaveBeenCalledWith(`/api/monitors/${M1}`, { ...definition, alertConfig: { ...MONITOR_ALERT_DEFAULTS, ...definition.alertConfig } })
    expect(JSON.stringify(output.mock.calls)).not.toContain(TOKEN)
  })
})

describe('deploy API errors', () => {
  const failed = (body: unknown) => new ApiRequestError('API request failed: POST /api/monitors → 400', 400, body)
  it('appends the server error and details to a rejected request', () => {
    expect(deployErrorMessage(failed({ error: 'Invalid configuration', details: 'config.url must be https' }))).toBe('API request failed: POST /api/monitors → 400: Invalid configuration: config.url must be https')
    expect(deployErrorMessage(failed({ error: 'Invalid name' }))).toBe('API request failed: POST /api/monitors → 400: Invalid name')
  })
  it('shows structured details as JSON', () => {
    expect(deployErrorMessage(failed({ error: 'Invalid request body', details: { fieldErrors: { description: ['Too long'], name: ['Required', 'Too short'] } } }))).toBe('API request failed: POST /api/monitors → 400: Invalid request body: description: Too long; name: Required, Too short')
  })
  it('shows a JSON string body on one line, capped, and skips empty field errors', () => {
    expect(deployErrorMessage(failed('  name is required\u001b[31m \n '))).toBe('API request failed: POST /api/monitors → 400: name is required [31m')
    expect(deployErrorMessage(failed('   '))).toBe('API request failed: POST /api/monitors → 400')
    expect(deployErrorMessage(failed({ error: 'Invalid', details: { fieldErrors: { name: [], url: ['Required'] } } }))).toBe('API request failed: POST /api/monitors → 400: Invalid: url: Required')
  })
  it('caps a very long error with no details', () => {
    expect(deployErrorMessage(failed({ error: 'a'.repeat(5000) })).length).toBeLessThan(560)
  })
  it('truncates at item boundaries instead of cutting a field in half', () => {
    const fieldErrors = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`field${i}`, ['must be a valid value here']]))
    const message = deployErrorMessage(failed({ error: 'Invalid', details: { fieldErrors } }))
    expect(message).toMatch(/\(\+\d+ more\)$/)
    const shown = message.replace(/^.*?: Invalid: /, '').replace(/ \(\+\d+ more\)$/, '')
    expect(shown.split('; ').every((item) => /^field\d+: must be a valid value here$/.test(item))).toBe(true)
  })
  it('keeps the plain message without a usable body, and flattens control characters', () => {
    expect(deployErrorMessage(failed(undefined))).toBe('API request failed: POST /api/monitors → 400')
    expect(deployErrorMessage(failed({ error: 'a\u001b[31mb' }))).not.toContain('\u001b')
    expect(deployErrorMessage(new Error('boom'))).toBe('boom')
  })
})

describe('verification lines', () => {
  it('prints one line per result', () => {
    expect(verificationLine({ name: 'Home', runId: 'r1', status: 'passed' })).toBe('  ✓ verified Home (run r1)')
    expect(verificationLine({ name: 'Home', runId: 'r2', status: 'failed' })).toBe('  ✗ Home failed (run r2)')
    expect(verificationLine({ name: 'Agent', status: 'skipped', reason: 'Only browser tests are verified automatically; agent tests are not run implicitly.' })).toBe('  – Agent skipped: Only browser tests are verified automatically; agent tests are not run implicitly.')
    expect(verificationLine({ name: 'X', status: 'error', reason: 'timeout' })).toBe('  ✗ X could not be verified: timeout')
  })
})
