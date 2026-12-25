import { jest, describe, it, expect, beforeEach } from '@jest/globals'

const mockGet = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const mockPost = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const mockPatch = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const mockPut = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const mockDelete = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const mockOutput = jest.fn<(...args: unknown[]) => void>()
const mockOutputDetail = jest.fn<(...args: unknown[]) => void>()
const mockWarn = jest.fn<(...args: unknown[]) => void>()
const mockSuccess = jest.fn<(...args: unknown[]) => void>()
const mockConfirm = jest.fn<(...args: unknown[]) => Promise<void>>()

jest.unstable_mockModule('../../api/authenticated-client.js', () => ({ createAuthenticatedClient: () => ({ get: mockGet, post: mockPost, patch: mockPatch, put: mockPut, delete: mockDelete }) }))
jest.unstable_mockModule('../../output/formatter.js', () => ({ output: mockOutput, outputDetail: mockOutputDetail, getOutputFormat: () => 'json' }))
jest.unstable_mockModule('../../utils/logger.js', () => ({ logger: { info: jest.fn(), success: mockSuccess, warn: mockWarn, error: jest.fn(), newline: jest.fn(), header: jest.fn() } }))
jest.unstable_mockModule('../../utils/spinner.js', () => ({ withSpinner: async (_t: string, fn: () => Promise<unknown>) => fn() }))
jest.unstable_mockModule('../../utils/prompt.js', () => ({ confirmPrompt: mockConfirm }))

const { onCallCommand, parseStep } = await import('../on-call.js')
const { incidentCommand } = await import('../incidents.js')

type Cmd = typeof onCallCommand
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const reset = (command: Cmd) => { for (const option of command.options) command.setOptionValue(option.attributeName(), option.defaultValue); command.commands.forEach((child) => reset(child as Cmd)) }
const run = (...args: string[]) => onCallCommand.parseAsync(['node', 'on-call', ...args])

describe('on-call CLI', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    reset(onCallCommand)
    reset(incidentCommand)
    mockGet.mockImplementation(async (path) => ({ data:
      path === '/api/on-call/schedules' ? { schedules: [{ id: id(1), name: 'Primary', onCallNow: null, next: null }] }
        : path === '/api/on-call/people' ? { people: [{ id: id(2), name: 'Sam' }, { id: id(3), name: 'Priya' }, { id: id(4), name: 'Alex' }, { id: id(5), name: 'alex' }] }
          : path === '/api/on-call/policies' ? { policies: [{ id: id(6), name: 'Production', steps: [], services: [] }], severities: ['sev1'] }
            : { paging: { status: 'paging', position: 2 } } }))
  })

  it('creates a schedule with people by name, in the order given', async () => {
    mockPost.mockResolvedValueOnce({ data: { schedule: { id: id(1) } } })
    await run('schedule', 'create', '--name', 'Primary', '--person', 'priya', '--person', 'Sam', '--timezone', 'Europe/Berlin')
    expect(mockPost).toHaveBeenCalledWith('/api/on-call/schedules', { name: 'Primary', rotation: 'weekly', handoffWeekday: 1, handoffTime: '09:00', timezone: 'Europe/Berlin', memberIds: [id(3), id(2)] }, { retries: 0 })
  })

  it('refuses an unknown or ambiguous name without writing', async () => {
    await expect(run('schedule', 'create', '--name', 'P', '--person', 'Nobody')).rejects.toThrow('No person named')
    await expect(run('schedule', 'create', '--name', 'P', '--person', 'Alex')).rejects.toThrow('More than one person')
    expect(mockPost).not.toHaveBeenCalled()
  })

  it('an update sends only the flags given', async () => {
    mockPatch.mockResolvedValueOnce({ data: { schedule: { id: id(1) } } })
    await run('schedule', 'update', 'Primary', '--time', '08:30')
    expect(mockPatch).toHaveBeenCalledWith(`/api/on-call/schedules/${id(1)}`, { handoffTime: '08:30' })
    await expect(run('schedule', 'update', 'Primary', '--time', '8:30')).rejects.toThrow('--time')
  })

  it('a switch to daily clears the weekday', async () => {
    mockPatch.mockResolvedValueOnce({ data: { schedule: { id: id(1) } } })
    await run('schedule', 'update', 'Primary', '--rotation', 'daily')
    expect(mockPatch).toHaveBeenCalledWith(expect.any(String), { rotation: 'daily', handoffWeekday: null })
  })

  it('adds cover in UTC and refuses an end before the start', async () => {
    mockPost.mockResolvedValueOnce({ data: { schedule: { id: id(1) } } })
    await run('cover', 'add', 'Primary', '--person', 'Sam', '--from', '2099-01-01T09:00:00+01:00', '--until', '2099-01-02T09:00:00+01:00')
    expect(mockPost).toHaveBeenCalledWith(`/api/on-call/schedules/${id(1)}/covers`, { userId: id(2), startsAt: '2099-01-01T08:00:00.000Z', endsAt: '2099-01-02T08:00:00.000Z' }, { retries: 0 })
    await expect(run('cover', 'add', 'Primary', '--person', 'Sam', '--from', '2099-01-02T09:00:00Z', '--until', '2099-01-01T09:00:00Z')).rejects.toThrow('after')
  })

  it('reads steps, with a colon in the name', () => {
    expect(parseStep('schedule:EU: nights:1h')).toEqual({ type: 'schedule', target: 'EU: nights', waitMinutes: 60 })
    expect(() => parseStep('Primary')).toThrow('not a step')
    expect(() => parseStep('person:Sam:0')).toThrow('1 minute')
  })

  it('creates a policy, and says when it is not used yet', async () => {
    mockPost.mockResolvedValueOnce({ data: { policy: { id: id(6) } } })
    await run('policy', 'create', '--name', 'Production', '--step', 'schedule:Primary:5m', '--step', 'person:Sam:10')
    expect(mockPost).toHaveBeenCalledWith('/api/on-call/policies', {
      name: 'Production', repeatCount: 1, wholeProject: false, serviceIds: [],
      steps: [{ targetType: 'schedule', targetId: id(1), waitMinutes: 5 }, { targetType: 'user', targetId: id(2), waitMinutes: 10 }],
    }, { retries: 0 })
    expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('not used yet'))
  })

  it('updating the name leaves what a policy is used for alone; --no-project and --no-services unlink it', async () => {
    mockPatch.mockResolvedValue({ data: { policy: { id: id(6) } } })
    await run('policy', 'update', 'Production', '--name', 'Prod')
    expect(mockPatch).toHaveBeenLastCalledWith(`/api/on-call/policies/${id(6)}`, { name: 'Prod' })
    reset(onCallCommand)
    await run('policy', 'update', 'Production', '--no-project', '--no-services')
    expect(mockPatch).toHaveBeenLastCalledWith(`/api/on-call/policies/${id(6)}`, { wholeProject: false, serviceIds: [] })
  })

  it('asks before deleting', async () => {
    mockConfirm.mockRejectedValueOnce(new Error('cancelled'))
    await expect(run('policy', 'delete', 'Production')).rejects.toThrow('cancelled')
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('sets severities and refuses an unknown one', async () => {
    mockPut.mockResolvedValueOnce({ data: { severities: ['sev1', 'sev3'] } })
    await run('severities', 'SEV1,sev3')
    expect(mockPut).toHaveBeenCalledWith('/api/on-call/settings', { severities: ['sev1', 'sev3'] })
    await expect(run('severities', 'sev9')).rejects.toThrow('sev1')
  })

  it('escalates from the step it just read, and only while someone is paged', async () => {
    mockPost.mockResolvedValue({ data: {} })
    await incidentCommand.parseAsync(['node', 'incident', 'escalate', id(9)])
    expect(mockPost).toHaveBeenCalledWith(`/api/sre/incidents/${id(9)}/paging`, { action: 'escalate', position: 2 }, { retries: 0 })
    await incidentCommand.parseAsync(['node', 'incident', 'pass', id(9), '--to', 'Sam'])
    expect(mockPost).toHaveBeenLastCalledWith(`/api/sre/incidents/${id(9)}/paging`, { action: 'pass', userId: id(2) }, { retries: 0 })
    mockGet.mockResolvedValue({ data: { paging: null } })
    await expect(incidentCommand.parseAsync(['node', 'incident', 'escalate', id(9)])).rejects.toThrow('Nobody is being paged')
  })

  it('strips terminal control sequences from people names in the test-page message', async () => {
    mockPost.mockResolvedValueOnce({ data: { people: [{ id: id(2), name: 'Sam\x1b[31m\x1b]52;c;ZGF0YQ==\x07' }] } })
    await run('policy', 'test', id(6))
    const message = String(mockSuccess.mock.calls[0]?.[0])
    expect(message).toContain('Test page on its way to Sam')
    expect(Array.from(message).some((char) => {
      const code = char.codePointAt(0) ?? 0
      return (code < 0x20 && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f)
    })).toBe(false)
  })
})
