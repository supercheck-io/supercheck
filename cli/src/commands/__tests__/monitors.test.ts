import { jest, describe, it, expect, beforeEach } from '@jest/globals'

const MONITOR_ID = '019a0000-0000-7000-8000-0000000000a1'
const TOKEN = `hb_${'a1'.repeat(16)}`
const PING_URL = `https://app.example.com/api/heartbeat/${TOKEN}`

const mockGet = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const mockPost = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const mockPatch = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const stdout: string[] = []
jest.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => { stdout.push(String(chunk).replace(/\n$/, '')); return true })
jest.spyOn(console, 'error').mockImplementation(() => undefined)
const stderr = jest.spyOn(process.stderr, 'write').mockImplementation(() => true)

jest.unstable_mockModule('../../api/authenticated-client.js', () => ({
  createAuthenticatedClient: () => ({ get: mockGet, post: mockPost, patch: mockPatch }),
}))
jest.unstable_mockModule('../../utils/spinner.js', () => ({
  withSpinner: async (_text: string, fn: () => Promise<unknown>) => fn(),
}))

const { setMachineMode } = await import('../../utils/logger.js')
const { monitorCommand, parseDurationMinutes } = await import('../monitors.js')
const { setOutputFormat } = await import('../../output/formatter.js')
const { ExitCode } = await import('../../utils/errors.js')

function reset(command: import('commander').Command): void {
  for (const option of command.options) command.setOptionValue(option.attributeName(), option.defaultValue)
  for (const child of command.commands) reset(child)
}
const run = (...args: string[]) => monitorCommand.parseAsync(['node', 'monitor', ...args])
const json = () => JSON.parse(stdout.join('\n'))
const format = (value: 'table' | 'json' | 'quiet') => { setOutputFormat(value); setMachineMode(value === 'json') }

beforeEach(() => {
  stdout.length = 0
  stderr.mockClear()
  mockGet.mockReset(); mockPost.mockReset(); mockPatch.mockReset()
  reset(monitorCommand)
  format('table')
})

describe('parseDurationMinutes', () => {
  it('converts m/h/d and bare minutes', () => {
    expect(parseDurationMinutes('5m', '--every', 44640)).toBe(5)
    expect(parseDurationMinutes('1h', '--every', 44640)).toBe(60)
    expect(parseDurationMinutes('1d', '--every', 44640)).toBe(1440)
    expect(parseDurationMinutes('31d', '--every', 44640)).toBe(44640)
    expect(parseDurationMinutes('90', '--every', 44640)).toBe(90)
  })
  it.each(['0m', '44641m', '32d', '1w', '', '-5m', '1.5h'])('rejects %p', (value) => {
    expect(() => parseDurationMinutes(value, '--every', 44640)).toThrow(expect.objectContaining({ exitCode: ExitCode.ConfigError }))
  })
})

describe('monitor create --type heartbeat', () => {
  it('sends interval and grace in minutes with an empty target', async () => {
    mockPost.mockResolvedValue({ data: { id: MONITOR_ID, type: 'heartbeat', heartbeat: { pingUrl: PING_URL, state: 'pending' } } })
    await run('create', '--name', 'Nightly', '--type', 'heartbeat', '--every', '1h', '--grace', '10m')
    expect(mockPost).toHaveBeenCalledWith('/api/monitors', { name: 'Nightly', target: '', type: 'heartbeat', frequencyMinutes: 60, config: { heartbeat: { graceMinutes: 10 } } })
  })

  it('omits grace when not given', async () => {
    mockPost.mockResolvedValue({ data: { id: MONITOR_ID } })
    await run('create', '--name', 'Nightly', '--type', 'heartbeat', '--every', '1d')
    expect(mockPost.mock.calls[0][1]).toMatchObject({ frequencyMinutes: 1440, config: {} })
  })

  it('prints the ping URL once on stdout in table mode', async () => {
    mockPost.mockResolvedValue({ data: { id: MONITOR_ID, type: 'heartbeat', heartbeat: { pingUrl: PING_URL, state: 'pending' } } })
    await run('create', '--name', 'Nightly', '--type', 'heartbeat', '--every', '1h')
    expect(stdout.join('\n').split(PING_URL)).toHaveLength(2)
  })

  it.each(['json', 'quiet'] as const)('keeps the ping URL out of %s output and says how to reveal it', async (value) => {
    format(value)
    mockPost.mockResolvedValue({ data: { id: MONITOR_ID, type: 'heartbeat', heartbeat: { pingUrl: PING_URL, state: 'pending' } } })
    await run('create', '--name', 'Nightly', '--type', 'heartbeat', '--every', '1h')
    expect(stdout.join('\n')).not.toMatch(/hb_[0-9a-f]{32}/)
    if (value === 'json') expect(json()).toEqual({ id: MONITOR_ID, type: 'heartbeat', heartbeat: { state: 'pending' } })
    expect(stderr.mock.calls.flat().join('\n')).toContain(`supercheck monitor heartbeat-url ${MONITOR_ID}`)
  })

  it.each([
    [['--every', '0m'], '--every'],
    [['--every', '44641m'], '--every'],
    [['--every', '1h', '--grace', '0m'], '--grace'],
    [['--every', '1h', '--grace', '1441m'], '--grace'],
    [['--every', '1h', '--url', 'https://example.com'], '--url'],
    [[], '--every'],
  ])('rejects %p before any request', async (args, flag) => {
    await expect(run('create', '--name', 'N', '--type', 'heartbeat', ...args)).rejects.toThrow(flag)
    expect(mockPost).not.toHaveBeenCalled()
  })

  it('rejects --every on other monitor types', async () => {
    await expect(run('create', '--name', 'N', '--url', 'https://example.com', '--every', '1h')).rejects.toThrow('only to --type heartbeat')
    expect(mockPost).not.toHaveBeenCalled()
  })
})

describe('monitor create rejects inputs the server always rejects', () => {
  const configError = (message: string) => expect.objectContaining({ exitCode: ExitCode.ConfigError, message: expect.stringContaining(message) })

  it.each(['', '   '])('rejects a blank name on --dry-run (%p) without a request', async (name) => {
    format('json')
    await expect(run('create', '--name', name, '--url', 'https://example.com', '--dry-run')).rejects.toThrow(configError('--name must not be empty'))
    expect(mockPost).not.toHaveBeenCalled()
  })

  it('rejects a blank name on a real create without a request', async () => {
    await expect(run('create', '--name', '  ', '--url', 'https://example.com')).rejects.toThrow(configError('--name must not be empty'))
    expect(mockPost).not.toHaveBeenCalled()
  })

  it('rejects a heartbeat with a blank name', async () => {
    await expect(run('create', '--name', '', '--type', 'heartbeat', '--every', '1h', '--dry-run')).rejects.toThrow(configError('--name must not be empty'))
    expect(mockPost).not.toHaveBeenCalled()
  })

  it('rejects a blank name on update without a request', async () => {
    await expect(run('update', MONITOR_ID, '--name', '  ')).rejects.toThrow(configError('--name must not be empty'))
    expect(mockPatch).not.toHaveBeenCalled()
  })

  it('rejects a timeout longer than the interval', async () => {
    format('json')
    await expect(run('create', '--name', 'N', '--url', 'https://example.com', '--timeout', '120', '--interval-minutes', '1', '--dry-run')).rejects.toThrow(configError('--timeout (120s) must not exceed the check interval (60s)'))
    await expect(run('create', '--name', 'N', '--url', 'https://example.com', '--timeout', '301', '--interval-minutes', '60', '--dry-run')).rejects.toThrow(configError('Invalid value for --timeout: 301 exceeds the maximum of 300.'))
    expect(mockPost).not.toHaveBeenCalled()
  })

  it('prints the payload when the timeout equals the interval', async () => {
    format('json')
    await run('create', '--name', 'N', '--url', 'https://example.com', '--timeout', '300', '--interval-minutes', '5', '--dry-run')
    expect(json()).toEqual({ dryRun: true, payload: expect.objectContaining({ name: 'N', frequencyMinutes: 5, config: { timeoutSeconds: 300, method: 'GET' } }) })
    expect(mockPost).not.toHaveBeenCalled()
  })
})

describe('monitor create config.method', () => {
  it('sends a method only for HTTP and website monitors', async () => {
    format('json')
    const payload = async (...args: string[]) => {
      stdout.length = 0
      reset(monitorCommand)
      await run('create', '--name', 'N', '--dry-run', ...args)
      return json().payload.config as Record<string, unknown>
    }
    expect(await payload('--url', 'https://example.com')).toHaveProperty('method', 'GET')
    expect(await payload('--url', 'https://example.com', '--type', 'website')).toHaveProperty('method', 'GET')
    expect(await payload('--url', 'example.com', '--type', 'ping_host')).not.toHaveProperty('method')
    expect(await payload('--url', 'example.com', '--type', 'port_check', '--port', '443')).not.toHaveProperty('method')
  })
})

describe('monitor create --type heartbeat with --cron', () => {
  it('sends the cron and time zone, with a fallback interval when --every is omitted', async () => {
    mockPost.mockResolvedValue({ data: { id: MONITOR_ID, heartbeat: {}, pingUrl: PING_URL } })
    await run('create', '--name', 'Nightly', '--type', 'heartbeat', '--cron', '0 2 * * *', '--timezone', 'Europe/Berlin', '--grace', '10m')
    expect(mockPost).toHaveBeenCalledWith('/api/monitors', {
      name: 'Nightly', target: '', type: 'heartbeat', frequencyMinutes: 60,
      config: { heartbeat: { graceMinutes: 10, cron: '0 2 * * *', timezone: 'Europe/Berlin' } },
    })
  })

  it('needs --every or --cron, and --timezone needs --cron', async () => {
    await expect(run('create', '--name', 'N', '--type', 'heartbeat')).rejects.toThrow('--every or --cron')
    await expect(run('create', '--name', 'N', '--type', 'heartbeat', '--every', '1h', '--cron', '0 2 * * *')).rejects.toThrow('not both')
    await expect(run('create', '--name', 'N', '--type', 'heartbeat', '--every', '1h', '--timezone', 'UTC')).rejects.toThrow('--timezone needs --cron')
    expect(mockPost).not.toHaveBeenCalled()
  })
})

describe('monitor update heartbeat fields', () => {
  it('sends --every and --grace in minutes', async () => {
    mockGet.mockResolvedValue({ data: { id: MONITOR_ID, type: 'heartbeat', config: {} } })
    mockPatch.mockResolvedValue({ data: { id: MONITOR_ID } })
    await run('update', MONITOR_ID, '--every', '2d', '--grace', '2h')
    expect(mockPatch).toHaveBeenCalledWith(`/api/monitors/${MONITOR_ID}`, { frequencyMinutes: 2880, config: { heartbeat: { graceMinutes: 120, cron: null, timezone: null } } })
  })

  it('lets update lower a legacy timeout above 300, and refuses any other value above 300', async () => {
    mockGet.mockResolvedValue({ data: { id: MONITOR_ID, type: 'http_request', config: { timeoutSeconds: 900 } } })
    mockPatch.mockResolvedValue({ data: { id: MONITOR_ID } })
    await run('update', MONITOR_ID, '--timeout', '600')
    expect(mockPatch).toHaveBeenCalledWith(`/api/monitors/${MONITOR_ID}`, expect.objectContaining({ config: expect.objectContaining({ timeoutSeconds: 600 }) }))
    await expect(run('update', MONITOR_ID, '--timeout', '3601')).rejects.toMatchObject({ exitCode: 3, message: 'Invalid value for --timeout: 3601 exceeds the maximum of 3600.' })
    // Raising past the stored value, or above 300 on a normal monitor, is refused locally with the same message as create.
    mockPatch.mockClear()
    await expect(run('update', MONITOR_ID, '--timeout', '901')).rejects.toMatchObject({ exitCode: 3, message: 'Invalid value for --timeout: 901 exceeds the maximum of 300.' })
    mockGet.mockResolvedValue({ data: { id: MONITOR_ID, type: 'http_request', config: { timeoutSeconds: 30 } } })
    await expect(run('update', MONITOR_ID, '--timeout', '600')).rejects.toMatchObject({ exitCode: 3, message: 'Invalid value for --timeout: 600 exceeds the maximum of 300.' })
    expect(mockPatch).not.toHaveBeenCalled()
  })

  it('sets a cron schedule and keeps the stored grace and time zone it does not touch', async () => {
    mockGet.mockResolvedValue({ data: { id: MONITOR_ID, type: 'heartbeat', config: { heartbeat: { graceMinutes: 15, timezone: 'Europe/Berlin' } } } })
    mockPatch.mockResolvedValue({ data: { id: MONITOR_ID } })
    await run('update', MONITOR_ID, '--cron', '0 2 * * *')
    expect(mockPatch).toHaveBeenCalledWith(`/api/monitors/${MONITOR_ID}`, { config: { heartbeat: { graceMinutes: 15, timezone: 'Europe/Berlin', cron: '0 2 * * *' } } })
  })
})

describe('monitor update switches a cron heartbeat back to an interval', () => {
  const stored = { id: MONITOR_ID, type: 'heartbeat', config: { heartbeat: { graceMinutes: 15, cron: '0 2 * * *', timezone: 'Europe/Berlin' } } }
  beforeEach(() => {
    mockGet.mockResolvedValue({ data: stored })
    mockPatch.mockResolvedValue({ data: { id: MONITOR_ID } })
  })

  it.each([
    [['--every', '2h'], { frequencyMinutes: 120 }],
    [['--interval-minutes', '30'], { frequencyMinutes: 30 }],
    [['--interval', '600'], { frequencyMinutes: 10 }],
  ])('%j drops the cron and time zone and keeps the grace', async (flags, frequency) => {
    await run('update', MONITOR_ID, ...flags)
    // PATCH merges config.heartbeat, so the cron and time zone are deleted by sending them as null.
    expect(mockPatch).toHaveBeenCalledWith(`/api/monitors/${MONITOR_ID}`, { ...frequency, config: { heartbeat: { graceMinutes: 15, cron: null, timezone: null } } })
  })

  it('--cron "" does the same without touching the interval', async () => {
    await run('update', MONITOR_ID, '--cron', '')
    expect(mockPatch).toHaveBeenCalledWith(`/api/monitors/${MONITOR_ID}`, { config: { heartbeat: { graceMinutes: 15, cron: null, timezone: null } } })
  })

  it('rejects --cron with an interval, and a time zone with an empty cron, before any request', async () => {
    await expect(run('update', MONITOR_ID, '--cron', '0 3 * * *', '--every', '1h')).rejects.toThrow('either --cron or an interval')
    await expect(run('update', MONITOR_ID, '--cron', '', '--timezone', 'UTC')).rejects.toThrow('--timezone needs a --cron')
    await expect(run('update', MONITOR_ID, '--every', '1h', '--timezone', 'UTC')).rejects.toThrow('--timezone needs a --cron')
    expect(mockPatch).not.toHaveBeenCalled()
  })

  it('leaves another monitor type alone', async () => {
    mockGet.mockResolvedValue({ data: { id: MONITOR_ID, type: 'http_request', config: {} } })
    await run('update', MONITOR_ID, '--interval-minutes', '5')
    expect(mockPatch).toHaveBeenCalledWith(`/api/monitors/${MONITOR_ID}`, { frequencyMinutes: 5 })
  })

  it.each([[['--every', '1h']], [['--grace', '10m']], [['--cron', '0 2 * * *']], [['--timezone', 'UTC']]])('rejects heartbeat-only %j on another monitor type', async (flags) => {
    mockGet.mockResolvedValue({ data: { id: MONITOR_ID, type: 'http_request', config: {} } })
    await expect(run('update', MONITOR_ID, ...flags)).rejects.toThrow(expect.objectContaining({ exitCode: ExitCode.ConfigError }))
    expect(mockPatch).not.toHaveBeenCalled()
  })
})

describe('monitor heartbeat-url', () => {
  it('reveals with GET', async () => {
    mockGet.mockResolvedValue({ data: { pingUrl: PING_URL } })
    await run('heartbeat-url', MONITOR_ID)
    expect(mockGet).toHaveBeenCalledWith(`/api/monitors/${MONITOR_ID}/heartbeat-url`)
    expect(stdout.join('\n')).toContain(PING_URL)
  })

  it('rotates with one POST and no retries', async () => {
    format('json')
    mockPost.mockResolvedValue({ data: { pingUrl: PING_URL } })
    await run('heartbeat-url', MONITOR_ID, '--rotate', '--force')
    expect(mockPost).toHaveBeenCalledWith(`/api/monitors/${MONITOR_ID}/heartbeat-url/rotate`, {}, { retries: 0 })
    expect(json()).toEqual({ id: MONITOR_ID, pingUrl: PING_URL })
  })

  it('needs --force to rotate non-interactively', async () => {
    format('json')
    await expect(run('heartbeat-url', MONITOR_ID, '--rotate')).rejects.toThrow('CONFIRMATION_REQUIRED')
    expect(mockPost).not.toHaveBeenCalled()
  })

  it('prints only the URL in quiet mode', async () => {
    format('quiet')
    mockGet.mockResolvedValue({ data: { pingUrl: PING_URL } })
    await run('heartbeat-url', MONITOR_ID)
    expect(stdout).toEqual([PING_URL])
  })
})

describe('monitor list and get', () => {
  const row = { id: MONITOR_ID, name: 'Nightly', type: 'heartbeat', status: 'up', frequencyMinutes: 60, heartbeat: { state: 'late', lastPingAt: '2026-11-14T10:00:00.000Z', lastPingKind: 'ping', lastStartAt: null, nextExpectedAt: '2026-11-14T11:12:00.000Z', graceMinutes: 12 } }

  it('table shows heartbeat state, interval with grace and last ping', async () => {
    mockGet.mockResolvedValue({ data: { data: [row], pagination: null } })
    await run('list')
    const text = stdout.join('\n')
    expect(text).toContain('late')
    expect(text).toContain('60 (grace 12)')
    expect(text).toContain('Last ping')
  })

  it('--json reports the live heartbeat state as status', async () => {
    format('json')
    mockGet.mockResolvedValue({ data: { data: [row], pagination: null } })
    await run('list')
    const [out] = json()
    expect(out.status).toBe('late')
    expect(out.heartbeat).toEqual(row.heartbeat)
    expect(out.frequencyMinutes).toBe(60)
  })

  it('--json keeps the stored status when there is no live heartbeat state', async () => {
    format('json')
    const plain = { id: MONITOR_ID, name: 'Website', type: 'http_request', status: 'down' }
    const pending = { ...row, status: 'pending', heartbeat: { ...row.heartbeat, state: undefined } }
    mockGet.mockResolvedValue({ data: { data: [plain, pending], pagination: null } })
    await run('list')
    expect(json().map((monitor: { status: string }) => monitor.status)).toEqual(['down', 'pending'])
  })

  it('get --json reports the live heartbeat state and masks a ping URL in free text', async () => {
    format('json')
    mockGet.mockResolvedValue({ data: { ...row, description: `pinged at ${PING_URL}` } })
    await run('get', MONITOR_ID)
    const out = stdout.join('\n')
    expect(json().status).toBe('late')
    expect(json().heartbeat).toEqual(row.heartbeat)
    expect(out).not.toContain(TOKEN)
  })
})
