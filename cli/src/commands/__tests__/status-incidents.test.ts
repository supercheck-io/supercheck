import { jest, describe, it, expect, beforeEach } from '@jest/globals'

const mockPost = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const mockOutputDetail = jest.fn<(...args: unknown[]) => void>()

jest.unstable_mockModule('../../api/authenticated-client.js', () => ({ createAuthenticatedClient: () => ({ post: mockPost }) }))
jest.unstable_mockModule('../../output/formatter.js', () => ({ output: jest.fn(), outputDetail: mockOutputDetail, getOutputFormat: () => 'json' }))
jest.unstable_mockModule('../../utils/logger.js', () => ({
  logger: { info: jest.fn(), success: jest.fn(), warn: jest.fn(), error: jest.fn(), newline: jest.fn(), header: jest.fn() },
}))
jest.unstable_mockModule('../../utils/spinner.js', () => ({ withSpinner: async (_t: string, fn: () => Promise<unknown>) => fn() }))

const { statusIncidentCommand } = await import('../status-incidents.js')

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const run = (...args: string[]) => statusIncidentCommand.parseAsync(['node', 'status-incident', ...args])

describe('status-incident CLI', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    for (const command of statusIncidentCommand.commands) for (const option of command.options) command.setOptionValue(option.attributeName(), option.defaultValue)
    mockPost.mockResolvedValue({ data: { incident: { id: id(7), status: 'investigating' } } })
  })

  it('posts an incident with one POST, no retries and no notification by default', async () => {
    await run('create', '--status-page', id(1), '--title', 'API down', '--component', id(2), '--component', id(3), '--impact', 'major', '--message', 'Looking')
    expect(mockPost).toHaveBeenCalledWith(`/api/status-pages/${id(1)}/incidents`, {
      name: 'API down', componentIds: [id(2), id(3)], impact: 'major', message: 'Looking', notifySubscribers: false,
    }, { retries: 0 })
    expect(mockOutputDetail).toHaveBeenCalledWith({ id: id(7), status: 'investigating' })
  })

  it('posts a retrospective with ISO times', async () => {
    await run('create', '--status-page', id(1), '--title', 'Past', '--component', id(2), '--started-at', '2026-12-01T10:00:00Z', '--resolved-at', '2026-12-01T11:30:00Z')
    expect(mockPost.mock.calls[0]![1]).toMatchObject({ startedAt: '2026-12-01T10:00:00.000Z', resolvedAt: '2026-12-01T11:30:00.000Z', notifySubscribers: false })
  })

  it.each([
    ['one retrospective time', ['--started-at', '2026-12-01T10:00:00Z'], 'go together'],
    ['a time without an offset', ['--started-at', '2026-12-01T10:00:00', '--resolved-at', '2026-12-01T11:00:00Z'], 'explicit offset'],
    ['a bad time', ['--started-at', '2026-13-45T10:00:00Z', '--resolved-at', '2026-12-01T10:00:00Z'], 'ISO 8601'],
    ['a bad component', ['--component', 'nope'], 'UUID'],
    ['--notify on a retrospective', ['--started-at', '2026-12-01T10:00:00Z', '--resolved-at', '2026-12-01T11:00:00Z', '--notify'], 'never notifies'],
  ])('rejects %s before calling the API', async (_name, extra, text) => {
    await expect(run('create', '--status-page', id(1), '--title', 'T', '--component', id(2), ...extra)).rejects.toThrow(text)
    expect(mockPost).not.toHaveBeenCalled()
  })

  it('needs a component', async () => {
    await expect(run('create', '--status-page', id(1), '--title', 'T')).rejects.toThrow('--component')
  })

  it('posts an update and notifies only with --notify', async () => {
    await run('update', id(5), '--status-page', id(1), '--status', 'monitoring', '--message', 'Fix out', '--notify')
    expect(mockPost).toHaveBeenCalledWith(`/api/status-pages/${id(1)}/incidents/${id(5)}/updates`, { status: 'monitoring', message: 'Fix out', notifySubscribers: true }, { retries: 0 })
  })

  it('resolves with the resolved status', async () => {
    await run('resolve', id(5), '--status-page', id(1), '--message', 'Done')
    expect(mockPost).toHaveBeenCalledWith(`/api/status-pages/${id(1)}/incidents/${id(5)}/updates`, { status: 'resolved', message: 'Done', notifySubscribers: false }, { retries: 0 })
  })

  it('rejects a non-UUID incident id', async () => {
    await expect(run('resolve', 'abc', '--status-page', id(1), '--message', 'Done')).rejects.toThrow('UUID')
    expect(mockPost).not.toHaveBeenCalled()
  })
})
