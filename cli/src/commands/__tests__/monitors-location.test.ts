import { jest, describe, it, expect, beforeEach } from '@jest/globals'

const mockGet = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const mockPost = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const mockPatch = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
jest.unstable_mockModule('../../api/authenticated-client.js', () => ({
  createAuthenticatedClient: () => ({ get: mockGet, post: mockPost, patch: mockPatch }),
}))
jest.unstable_mockModule('../../output/formatter.js', () => ({
  output: jest.fn(), outputDetail: jest.fn(), outputMutation: jest.fn(), outputPagination: jest.fn(), getOutputFormat: () => 'json',
}))
jest.unstable_mockModule('../../utils/logger.js', () => ({
  logger: { output: jest.fn(), info: jest.fn(), success: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn(), newline: jest.fn(), header: jest.fn() },
}))
jest.unstable_mockModule('../../utils/spinner.js', () => ({ withSpinner: async (_label: string, fn: () => Promise<unknown>) => fn() }))

const { buildLocationConfig, monitorCommand } = await import('../monitors.js')
const { ExitCode } = await import('../../utils/errors.js')

const ID = '019a0000-0000-7000-8000-0000000000a1'
function reset(command: import('commander').Command): void {
  for (const option of command.options) command.setOptionValue(option.attributeName(), option.defaultValue)
  for (const child of command.commands) reset(child)
}
const run = (...args: string[]) => { reset(monitorCommand); return monitorCommand.parseAsync(['node', 'monitor', ...args]) }
const configError = (message: string) => expect.objectContaining({ exitCode: ExitCode.ConfigError, message: expect.stringContaining(message) })
const KNOWN = { data: { success: true, data: [{ code: 'eu-central' }, { code: 'us-east' }, { code: 'asia' }] } }

beforeEach(() => {
  mockGet.mockReset(); mockPost.mockReset(); mockPatch.mockReset()
  mockGet.mockImplementation(async (path) => (path === '/api/locations' ? KNOWN : { data: { type: 'http_request', config: {} } }))
  mockPost.mockResolvedValue({ data: { id: ID } })
  mockPatch.mockResolvedValue({ data: { id: ID } })
})

describe('buildLocationConfig', () => {
  it('maps repeated and comma-separated codes, de-duplicated, with the majority default', () => {
    expect(buildLocationConfig({ location: ['eu-central, us-east', 'eu-central'] }, 'create')).toEqual({ enabled: true, locations: ['eu-central', 'us-east'], strategy: 'majority', threshold: 50 })
  })
  it.each([['all', 100], ['majority', 50], ['ANY', 1]])('maps strategy %s to threshold %s', (strategy, threshold) => {
    expect(buildLocationConfig({ location: ['a'], locationStrategy: strategy }, 'create')).toMatchObject({ strategy: strategy.toLowerCase(), threshold })
  })
  it('leaves the strategy alone on update unless given, and sends nothing without flags', () => {
    expect(buildLocationConfig({ location: ['a'] }, 'update')).toEqual({ enabled: true, locations: ['a'] })
    expect(buildLocationConfig({}, 'update')).toBeUndefined()
  })
  it.each([[{ location: [' , '] }, '--location needs at least one'], [{ location: ['a'], locationStrategy: 'some' }, '--location-strategy must be one of'], [{ location: ['a'], locationStrategy: 'constructor' }, '--location-strategy must be one of'], [{ locationStrategy: 'all' }, '--location-strategy needs --location']])('refuses %j', (options, message) => {
    expect(() => buildLocationConfig(options, 'create')).toThrow(configError(message))
  })
})

describe('monitor create --location', () => {
  it('sends config.locationConfig with the codes the API lists', async () => {
    await run('create', '--name', 'N', '--url', 'https://example.com', '--location', 'eu-central', '--location', 'us-east', '--location-strategy', 'all')
    expect(mockPost).toHaveBeenCalledWith('/api/monitors', expect.objectContaining({ config: expect.objectContaining({ locationConfig: { enabled: true, locations: ['eu-central', 'us-east'], strategy: 'all', threshold: 100 } }) }))
  })
  it('names the valid codes when one is unknown, without creating', async () => {
    await expect(run('create', '--name', 'N', '--url', 'https://example.com', '--location', 'mars')).rejects.toThrow(configError('Unknown location code: mars. Available: eu-central, us-east, asia.'))
    expect(mockPost).not.toHaveBeenCalled()
  })
  it('defers to the server when the location list cannot be read', async () => {
    mockGet.mockRejectedValue(new Error('down'))
    await run('create', '--name', 'N', '--url', 'https://example.com', '--location', 'mars')
    expect(mockPost).toHaveBeenCalled()
  })
  it('does not call the API on --dry-run and refuses heartbeats', async () => {
    await run('create', '--name', 'N', '--url', 'https://example.com', '--location', 'a', '--dry-run')
    expect(mockGet).not.toHaveBeenCalled()
    await expect(run('create', '--name', 'N', '--type', 'heartbeat', '--every', '1h', '--location', 'a')).rejects.toThrow(configError('--location does not apply to heartbeat'))
  })
})

describe('monitor update --location', () => {
  it('replaces the locations and keeps the stored strategy', async () => {
    await run('update', ID, '--location', 'asia,us-east')
    expect(mockPatch).toHaveBeenCalledWith(`/api/monitors/${ID}`, { config: { locationConfig: { enabled: true, locations: ['asia', 'us-east'] } } })
  })
  it('changes only the strategy of a monitor that already has locations', async () => {
    mockGet.mockImplementation(async () => ({ data: { type: 'http_request', config: { locationConfig: { enabled: true, locations: ['asia'] } } } }))
    await run('update', ID, '--location-strategy', 'any')
    expect(mockPatch).toHaveBeenCalledWith(`/api/monitors/${ID}`, { config: { locationConfig: { strategy: 'any', threshold: 1 } } })
  })
  it('refuses a strategy alone on a monitor with no locations, an unknown code, and a heartbeat', async () => {
    await expect(run('update', ID, '--location-strategy', 'any')).rejects.toThrow(configError('has no locations yet'))
    await expect(run('update', ID, '--location', 'mars')).rejects.toThrow(configError('Unknown location code'))
    mockGet.mockImplementation(async () => ({ data: { type: 'heartbeat', config: {} } }))
    await expect(run('update', ID, '--location', 'asia')).rejects.toThrow(configError('--location does not apply to heartbeat'))
    expect(mockPatch).not.toHaveBeenCalled()
  })
})
