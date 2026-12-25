import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mockGet = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const mockPut = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const mockPatch = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const mockDelete = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const mockPost = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const mockUnauthenticatedGet = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const mockOutput = jest.fn<(...args: unknown[]) => void>()
const mockOutputDetail = jest.fn<(...args: unknown[]) => void>()
const mockOutputMutation = jest.fn<(...args: unknown[]) => void>()
const mockOutputPagination = jest.fn<(...args: unknown[]) => void>()
const mockSuccess = jest.fn<(...args: unknown[]) => void>()
const mockWarn = jest.fn<(...args: unknown[]) => void>()
const mockError = jest.fn<(...args: unknown[]) => void>()
const mockInfo = jest.fn<(...args: unknown[]) => void>()
const mockHeader = jest.fn<(...args: unknown[]) => void>()
const mockLoadConfig = jest.fn<(...args: unknown[]) => Promise<{ config: Record<string, unknown>; configPath: string; warnings?: string[] }>>()
const mockWaitForRun = jest.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>()
const mockBuildLocalResources = jest.fn<(...args: unknown[]) => Array<Record<string, unknown>>>()
const mockValidateScripts = jest.fn<(...args: unknown[]) => Promise<Array<Record<string, unknown>>>>()
const mockRejectGlobTestRefs = jest.fn<(...args: unknown[]) => void>()
const mockConfirmPrompt = jest.fn<(...args: unknown[]) => Promise<void>>()
let outputFormat = 'table'
let authenticated = true

let noCredentials = false
jest.unstable_mockModule('../../api/authenticated-client.js', () => ({
  createAuthenticatedClient: () => { if (noCredentials) throw new Error('requireAuth called'); return { get: mockGet, put: mockPut, patch: mockPatch, post: mockPost, delete: mockDelete } },
  getResolvedConfigBaseUrl: () => 'https://config.test',
}))

jest.unstable_mockModule('../../api/client.js', () => ({
  ApiClient: class {},
  getApiClient: () => ({ get: mockUnauthenticatedGet }),
}))

jest.unstable_mockModule('../../auth/store.js', () => ({
  getStoredBaseUrl: () => null,
  isAuthenticated: () => authenticated,
  requireAuth: () => 'test-token',
  requireTriggerKey: () => 'test-trigger-key',
  getToken: () => 'test-token',
  getTriggerKey: () => null,
  getStoredOrganization: () => null,
  getStoredProject: () => null,
  validateTokenFormat: () => true,
  validateTriggerKeyFormat: () => true,
  setToken: () => undefined,
  clearAuth: () => undefined,
  setBaseUrl: () => undefined,
  setOrganization: () => undefined,
  setProject: () => undefined,
}))

jest.unstable_mockModule('../../output/formatter.js', () => ({
  output: mockOutput,
  outputDetail: mockOutputDetail,
  outputMutation: mockOutputMutation,
  outputPagination: mockOutputPagination,
  getOutputFormat: () => outputFormat,
}))

jest.unstable_mockModule('../../utils/logger.js', () => ({
  logger: {
    output: mockOutput,
    info: mockInfo,
    success: mockSuccess,
    error: mockError,
    warn: mockWarn,
    header: mockHeader,
    newline: jest.fn(),
  },
}))

jest.unstable_mockModule('../../utils/spinner.js', () => ({
  withSpinner: async (_text: string, fn: () => Promise<unknown>) => fn(),
  createSpinner: () => ({
    start: () => undefined,
    stop: () => undefined,
    fail: () => undefined,
    succeed: () => undefined,
    setText: () => undefined,
  }),
}))

jest.unstable_mockModule('../../utils/prompt.js', () => ({
  confirmPrompt: mockConfirmPrompt,
}))

jest.unstable_mockModule('../../utils/wait.js', () => ({
  waitForRun: mockWaitForRun,
}))

jest.unstable_mockModule('../../config/loader.js', () => ({
  loadConfig: mockLoadConfig,
}))

jest.unstable_mockModule('../../utils/resources.js', () => ({
  buildLocalResources: mockBuildLocalResources,
}))

jest.unstable_mockModule('../../utils/validation.js', () => ({
  normalizeTestTypeForApi: (value: unknown) => value ?? 'playwright',
  validateScripts: mockValidateScripts,
  rejectGlobTestRefs: mockRejectGlobTestRefs,
  validateScriptTypeMatch: (script: string, declaredType: string) =>
    script.includes('k6') && declaredType !== 'k6' ? 'script does not match declared test type' : null,
}))

const { jobCommand } = await import('../jobs.js')
const { tagCommand } = await import('../tags.js')
const { auditCommand } = await import('../audit.js')
const { alertCommand } = await import('../alerts.js')
const { healthCommand, locationsCommand } = await import('../health.js')
const { runCommand, dashboardCommand } = await import('../runs.js')
const { configCommand } = await import('../config.js')
const { skillsCommand, schemaCommand, capabilitiesCommand } = await import('../skills.js')
const { validateCommand } = await import('../validate.js')
const { ExitCode, ApiRequestError, CLIError } = await import('../../utils/errors.js')
const { classifyError } = await import('../../utils/error-codes.js')

function resetCommandState(command: import('commander').Command): void {
  for (const option of command.options) {
    command.setOptionValue(option.attributeName(), option.defaultValue)
  }
  for (const child of command.commands) resetCommandState(child)
}

describe('read-only and operational commands', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    outputFormat = 'table'
    authenticated = true
    for (const command of [
      jobCommand,
      tagCommand,
      auditCommand,
      alertCommand,
      healthCommand,
      locationsCommand,
      runCommand,
      dashboardCommand,
      configCommand,
      skillsCommand,
      schemaCommand,
      capabilitiesCommand,
      validateCommand,
    ]) {
      resetCommandState(command)
    }
  })

  describe('job run --wait', () => {
    const jobId = '019a0000-0000-7000-8000-0000000000aa'
    const start = () => {
      mockGet.mockResolvedValueOnce({ data: { tests: [{ id: 't1', name: 'Login' }] } })
      mockPost.mockResolvedValueOnce({ data: { runId: 'run-1', message: 'queued' } })
    }

    it('waits and prints runId, status and durationMs on a passed run', async () => {
      start()
      mockWaitForRun.mockResolvedValueOnce({ status: 'passed', durationMs: 4200 })
      await jobCommand.parseAsync(['node', 'job', 'run', '--id', jobId, '--wait', '--timeout', '30'])
      expect(mockWaitForRun).toHaveBeenCalledWith(expect.anything(), 'run-1', 30_000)
      expect(mockOutputDetail).toHaveBeenCalledWith({ runId: 'run-1', status: 'passed', durationMs: 4200 })
    })

    it('keeps the failure exit code (1) and the run id', async () => {
      start()
      mockWaitForRun.mockRejectedValueOnce(new CLIError('Run run-1 ended with status failed.', ExitCode.GeneralError, { runId: 'run-1', status: 'failed' }))
      await expect(jobCommand.parseAsync(['node', 'job', 'run', '--id', jobId, '--wait'])).rejects.toMatchObject({ exitCode: ExitCode.GeneralError, details: { runId: 'run-1', status: 'failed' } })
    })

    it('keeps the timeout exit code (5)', async () => {
      start()
      mockWaitForRun.mockRejectedValueOnce(new CLIError('did not complete', ExitCode.Timeout))
      await expect(jobCommand.parseAsync(['node', 'job', 'run', '--id', jobId, '--wait'])).rejects.toMatchObject({ exitCode: ExitCode.Timeout, details: { runId: 'run-1' } })
    })

    it('does not wait without --wait, and ignores --timeout then', async () => {
      start()
      await jobCommand.parseAsync(['node', 'job', 'run', '--id', jobId, '--timeout', 'abc'])
      expect(mockWaitForRun).not.toHaveBeenCalled()
      expect(mockOutputDetail).toHaveBeenCalledWith({ runId: 'run-1', message: 'queued' })
    })

    it('rejects --wait with --local (exit 3)', async () => {
      await expect(jobCommand.parseAsync(['node', 'job', 'run', '--id', jobId, '--wait', '--local'])).rejects.toMatchObject({ exitCode: ExitCode.ConfigError })
      expect(mockPost).not.toHaveBeenCalled()
    })
  })

  describe('job update', () => {
    it('replaces the job test list using the PATCH schema', async () => {
      mockPatch.mockResolvedValueOnce({ data: { id: 'job-1' } })
      await jobCommand.parseAsync(['node', 'job', 'update', 'job-1', '--tests', '019a0000-0000-7000-8000-000000000001', '019a0000-0000-7000-8000-000000000002'])
      expect(mockPatch).toHaveBeenCalledWith('/api/jobs/job-1', { tests: [{ id: '019a0000-0000-7000-8000-000000000001' }, { id: '019a0000-0000-7000-8000-000000000002' }] })
    })
    it('shows test replacements without mutating on dry run', async () => {
      await jobCommand.parseAsync(['node', 'job', 'update', 'job-1', '--tests', '019a0000-0000-7000-8000-000000000001', '--dry-run'])
      expect(mockPatch).not.toHaveBeenCalled()
      expect(mockOutputDetail).toHaveBeenCalledWith({ dryRun: true, payload: { tests: [{ id: '019a0000-0000-7000-8000-000000000001' }] } })
    })
  })

  describe('tag', () => {
    it('creates a tag with an optional colour', async () => {
      mockPost.mockResolvedValueOnce({ data: { id: 'tag-1', name: 'smoke' } })

      await tagCommand.parseAsync(['node', 'tag', 'create', 'smoke', '--color', '#ff0000'])

      expect(mockPost).toHaveBeenCalledWith('/api/tags', { name: 'smoke', color: '#ff0000' })
      expect(mockSuccess).toHaveBeenCalledWith('Tag "smoke" created (tag-1)')
    })

    it('renames a tag and changes its colour with PUT', async () => {
      mockPut.mockResolvedValueOnce({ data: { id: 'tag-1', name: 'smoke2', color: '#00ff00' } })

      await tagCommand.parseAsync(['node', 'tag', 'update', 'tag-1', '--name', 'smoke2', '--color', '#00ff00'])

      expect(mockGet).not.toHaveBeenCalled()
      expect(mockPut).toHaveBeenCalledWith('/api/tags/tag-1', { name: 'smoke2', color: '#00ff00' })

      mockPut.mockResolvedValueOnce({ data: { id: 'tag-1', name: 'smoke3' } })
      await tagCommand.parseAsync(['node', 'tag', 'update', 'tag-1', '--name', 'smoke3'])
      expect(mockPut).toHaveBeenLastCalledWith('/api/tags/tag-1', { name: 'smoke3' })
      expect(mockOutputMutation).toHaveBeenCalledWith(expect.objectContaining({ id: 'tag-1', name: 'smoke2', action: 'updated' }))
    })

    it('sends only the colour on a colour-only update, so a concurrent rename is kept', async () => {
      mockPut.mockResolvedValueOnce({ data: { id: 'tag-1', name: 'renamed', color: '#00ff00' } })

      await tagCommand.parseAsync(['node', 'tag', 'update', 'tag-1', '--color', '#00ff00'])

      expect(mockGet).not.toHaveBeenCalled()
      expect(mockPut).toHaveBeenCalledTimes(1)
      expect(mockPut).toHaveBeenCalledWith('/api/tags/tag-1', { color: '#00ff00' })
    })

    describe('colour-only update on a server that needs the name', () => {
      const needsName = () => new ApiRequestError('API request failed: PUT /api/tags/tag-1 → 400', 400, { error: 'Tag name is required' })

      it('sends the current name, even a short legacy one, matching the tag ID case-insensitively', async () => {
        mockPut.mockRejectedValueOnce(needsName()).mockResolvedValueOnce({ data: { name: 'ai', color: '#00ff00' } })
        mockGet.mockResolvedValueOnce({ data: [{ id: '019a0000-0000-7000-8000-00000000000a', name: 'ai' }] })

        await tagCommand.parseAsync(['node', 'tag', 'update', '019A0000-0000-7000-8000-00000000000A', '--color', '#00ff00'])

        expect(mockPut).toHaveBeenLastCalledWith('/api/tags/019A0000-0000-7000-8000-00000000000A', { name: 'ai', color: '#00ff00' })
        expect(mockOutputMutation).toHaveBeenCalledWith(expect.objectContaining({ id: '019a0000-0000-7000-8000-00000000000a', action: 'updated' }))
      })

      it('reports an unknown tag', async () => {
        mockPut.mockRejectedValueOnce(needsName())
        mockGet.mockResolvedValueOnce({ data: [] })
        await expect(tagCommand.parseAsync(['node', 'tag', 'update', 'tag-9', '--color', '#00ff00'])).rejects.toMatchObject({ statusCode: 404 })
        expect(mockPut).toHaveBeenCalledTimes(1)
      })

      it('does not retry any other refusal', async () => {
        mockPut.mockRejectedValueOnce(new ApiRequestError('bad colour', 400, { error: 'Tag color must be a hex color like #3B82F6' }))
        await expect(tagCommand.parseAsync(['node', 'tag', 'update', 'tag-1', '--color', '#00ff00'])).rejects.toMatchObject({ statusCode: 400 })
        expect(mockGet).not.toHaveBeenCalled()
      })
    })

    it('rejects a tag update with nothing to change', async () => {
      await expect(tagCommand.parseAsync(['node', 'tag', 'update', 'tag-1'])).rejects.toMatchObject({ exitCode: ExitCode.ConfigError })
      expect(mockPut).not.toHaveBeenCalled()
    })

    it('rejects a bad tag name and reports a rename conflict', async () => {
      await expect(tagCommand.parseAsync(['node', 'tag', 'update', 'tag-1', '--name', 'ab'])).rejects.toMatchObject({ exitCode: ExitCode.ConfigError })
      await expect(tagCommand.parseAsync(['node', 'tag', 'update', ' ', '--name', 'smoke2'])).rejects.toMatchObject({ exitCode: ExitCode.ConfigError })
      mockPut.mockRejectedValueOnce(new ApiRequestError('API request failed: PUT /api/tags/tag-1 → 409', 409, { error: 'exists' }))
      await expect(tagCommand.parseAsync(['node', 'tag', 'update', 'tag-1', '--name', 'smoke2'])).rejects.toThrow("Tag 'smoke2' already exists")
      mockPut.mockRejectedValueOnce(new ApiRequestError('boom', 500))
      await expect(tagCommand.parseAsync(['node', 'tag', 'update', 'tag-1', '--name', 'smoke2'])).rejects.toMatchObject({ statusCode: 500 })
    })

    it('reports a duplicate tag as a friendly conflict', async () => {
      mockPost.mockRejectedValueOnce(new ApiRequestError('API request failed: POST /api/tags → 409', 409, { error: 'exists' }))

      await expect(tagCommand.parseAsync(['node', 'tag', 'create', 'smoke'])).rejects.toMatchObject({
        exitCode: ExitCode.ApiError,
        message: "Tag 'smoke' already exists",
        details: { status: 409 },
      })
    })

    it('rejects tag names outside the documented length', async () => {
      await expect(tagCommand.parseAsync(['node', 'tag', 'create', 'ab'])).rejects.toMatchObject({
        exitCode: ExitCode.ConfigError,
        message: 'Tag name must be between 3 and 20 characters',
      })
      expect(mockPost).not.toHaveBeenCalled()
    })

    it('rejects tag names with spaces or characters outside the API charset', async () => {
      for (const name of ['my tag', 'bad!char', 'tag.name']) {
        await expect(tagCommand.parseAsync(['node', 'tag', 'create', name])).rejects.toMatchObject({
          exitCode: ExitCode.ConfigError,
        })
        await expect(tagCommand.parseAsync(['node', 'tag', 'update', 'tag-1', '--name', name])).rejects.toMatchObject({
          exitCode: ExitCode.ConfigError,
        })
      }
      await expect(tagCommand.parseAsync(['node', 'tag', 'create', 'my tag'])).rejects.toThrow('Tag name cannot contain spaces')
      await expect(tagCommand.parseAsync(['node', 'tag', 'create', 'bad!char'])).rejects.toThrow('Tag name can only contain letters, numbers, underscores, and hyphens')
      await expect(tagCommand.parseAsync(['node', 'tag', 'create', ''])).rejects.toThrow('Tag name cannot be empty')
      expect(mockPost).not.toHaveBeenCalled()
      expect(mockPut).not.toHaveBeenCalled()
    })

    it('rejects colours that are not #RRGGBB', async () => {
      for (const color of ['red', '#FFF', '#3B82F6AA', '#GGGGGG']) {
        await expect(tagCommand.parseAsync(['node', 'tag', 'create', 'smoke', '--color', color])).rejects.toMatchObject({
          exitCode: ExitCode.ConfigError,
          message: 'Tag color must be a hex color like #3B82F6',
        })
        await expect(tagCommand.parseAsync(['node', 'tag', 'update', 'tag-1', '--color', color])).rejects.toMatchObject({
          exitCode: ExitCode.ConfigError,
        })
      }
      expect(mockPost).not.toHaveBeenCalled()
      expect(mockPut).not.toHaveBeenCalled()
    })

    it('rejects tag names that are too long', async () => {
      await expect(tagCommand.parseAsync(['node', 'tag', 'create', 'x'.repeat(21)])).rejects.toMatchObject({
        exitCode: ExitCode.ConfigError,
      })
      expect(mockPost).not.toHaveBeenCalled()
    })

    it('rejects an empty tag id before prompting or calling the API', async () => {
      await expect(tagCommand.parseAsync(['node', 'tag', 'delete', '  ', '--force'])).rejects.toMatchObject({
        exitCode: ExitCode.ConfigError,
        message: 'A tag ID is required.',
      })
      expect(mockConfirmPrompt).not.toHaveBeenCalled()
      expect(mockOutputMutation).not.toHaveBeenCalled()
    })

    it('deletes without prompting when --force is passed', async () => {
      await tagCommand.parseAsync(['node', 'tag', 'delete', 'tag-1', '--force'])

      expect(mockConfirmPrompt).not.toHaveBeenCalled()
      expect(mockOutputMutation).toHaveBeenCalledWith({ id: 'tag-1', deleted: true })
    })

    it('requires confirmation for a destructive delete without --force', async () => {
      mockConfirmPrompt.mockResolvedValueOnce(undefined)

      await tagCommand.parseAsync(['node', 'tag', 'delete', 'tag-1'])

      expect(mockConfirmPrompt).toHaveBeenCalledWith('Delete tag tag-1?', { default: false })
    })

    it('prints the canonical tag id on update and delete in JSON mode', async () => {
      const typed = '019A0000-0000-7000-8000-00000000000A'
      const canonical = typed.toLowerCase()
      mockPut.mockResolvedValueOnce({ data: { id: canonical, name: 'Smoke' } })
      await tagCommand.parseAsync(['node', 'tag', 'update', typed, '--name', 'Smoke'])
      expect(mockOutputMutation).toHaveBeenLastCalledWith(expect.objectContaining({ id: canonical, action: 'updated' }))
      expect(mockSuccess).toHaveBeenLastCalledWith(`Tag ${canonical} updated`)

      mockGet.mockResolvedValueOnce({ data: [{ id: canonical, name: 'Smoke' }] })
      mockPut.mockResolvedValueOnce({ data: { name: 'Smoke', color: '#00ff00' } })
      await tagCommand.parseAsync(['node', 'tag', 'update', typed, '--color', '#00ff00'])
      expect(mockOutputMutation).toHaveBeenLastCalledWith(expect.objectContaining({ id: canonical, action: 'updated' }))

      mockDelete.mockResolvedValueOnce({ data: { deletedTag: { id: canonical } } })
      await tagCommand.parseAsync(['node', 'tag', 'delete', typed, '--force'])
      expect(mockOutputMutation).toHaveBeenLastCalledWith({ id: canonical, deleted: true })
      expect(mockSuccess).toHaveBeenLastCalledWith(`Tag ${canonical} deleted`)
    })
  })

  describe('audit', () => {
    it('maps audit log rows and forwards pagination', async () => {
      const pagination = {
        currentPage: 2,
        totalPages: 4,
        totalCount: 61,
        limit: 20,
        hasNext: true,
        hasPrev: true,
      }
      mockGet.mockResolvedValueOnce({
        data: {
          success: true,
          data: {
            logs: [
              {
                id: 'log-1',
                action: 'project.delete',
                details: {},
                createdAt: '2026-10-01T10:00:00.000Z',
                user: { id: 'user-1', name: 'Ada', email: 'ada@example.test' },
              },
              {
                id: 'log-2',
                action: 'project.update',
                details: {},
                createdAt: '2026-10-02T10:00:00.000Z',
                user: { id: 'user-2', name: 'Grace', email: null },
              },
            ],
            pagination,
          },
        },
      })

      await auditCommand.parseAsync(['node', 'audit', '--page', '2', '--search', 'project', '--action', 'delete'])

      expect(mockGet).toHaveBeenCalledWith('/api/audit', {
        page: '2',
        limit: '20',
        search: 'project',
        action: 'delete',
      })
      const [rows] = mockOutput.mock.calls[0] as [Array<Record<string, unknown>>]
      expect(rows).toEqual([
        { id: 'log-1', action: 'project.delete', user: 'ada@example.test', createdAt: '2026-10-01T10:00:00.000Z' },
        { id: 'log-2', action: 'project.update', user: 'Grace', createdAt: '2026-10-02T10:00:00.000Z' },
      ])
      expect(mockOutputPagination).toHaveBeenCalledWith(pagination)
    })

    it('fails with an API error when the server reports failure', async () => {
      mockGet.mockResolvedValueOnce({ data: { success: false, data: { logs: [], pagination: {} } } })

      await expect(auditCommand.parseAsync(['node', 'audit'])).rejects.toMatchObject({
        exitCode: ExitCode.ApiError,
        message: 'Failed to fetch audit logs',
      })
      expect(mockOutput).not.toHaveBeenCalled()
    })
  })

  describe('alert history', () => {
    it('accepts a flat array response', async () => {
      mockGet.mockResolvedValueOnce({ data: [{ id: 'alert-1', status: 'firing' }] })

      await alertCommand.parseAsync(['node', 'alert', 'history'])

      const [rows] = mockOutput.mock.calls[0] as [Array<Record<string, unknown>>]
      expect(rows).toEqual([{ id: 'alert-1', status: 'firing', incident: '', deleted: '' }])
      expect(mockOutputPagination).toHaveBeenCalledWith(null)
    })

    it('shows the linked incident number', async () => {
      mockGet.mockResolvedValueOnce({ data: [{ id: 'a', incident: { id: 'i', number: 7 } }, { id: 'b', incident: null }] })

      await alertCommand.parseAsync(['node', 'alert', 'history'])

      const [rows, options] = mockOutput.mock.calls[0] as [Array<Record<string, unknown>>, { columns: Array<{ key: string }> }]
      expect(rows.map((row) => row.incident)).toEqual(['#7', ''])
      expect(options.columns.map((column) => column.key)).toContain('incident')
    })

    it('marks alerts of a deleted monitor or job', async () => {
      mockGet.mockResolvedValueOnce({ data: [{ id: 'a', targetDeleted: true }, { id: 'b', targetDeleted: false }] })

      await alertCommand.parseAsync(['node', 'alert', 'history'])

      const [rows] = mockOutput.mock.calls[0] as [Array<Record<string, unknown>>]
      expect(rows.map((row) => row.deleted)).toEqual(['deleted', ''])
    })

    it('accepts a paginated response and forwards its metadata', async () => {
      const pagination = { currentPage: 1, totalPages: 1, totalCount: 1, limit: 50, hasNext: false, hasPrev: false }
      mockGet.mockResolvedValueOnce({ data: { data: [{ id: 'alert-2' }], pagination } })

      await alertCommand.parseAsync(['node', 'alert', 'history', '--limit', '25'])

      expect(mockGet).toHaveBeenCalledWith('/api/alerts/history', { page: '1', limit: '25' })
      expect(mockOutputPagination).toHaveBeenCalledWith(pagination)
    })
  })

  describe('health', () => {
    it('reports component status from the health endpoint', async () => {
      mockUnauthenticatedGet.mockResolvedValueOnce({
        data: {
          status: 'ok',
          latencyMs: 12,
          checks: { database: { status: 'ok' }, redis: { status: 'ok' }, s3: { status: 'ok' } },
        },
      })

      await healthCommand.parseAsync(['node', 'health', '--url', 'https://api.test'])

      expect(mockUnauthenticatedGet).toHaveBeenCalledWith('/api/health')
      expect(mockOutput).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'ok', database: 'ok', redis: 'ok', s3: 'ok', latencyMs: 12 }),
        expect.objectContaining({ columns: expect.any(Array) }),
      )
      expect(mockSuccess).toHaveBeenCalledWith('API is healthy at https://api.test')
    })

    it.each(['not-a-url', 'ftp://api.test', 'https://user:pass@api.test'])('rejects --url %s locally with the config exit code', async (url) => {
      await expect(
        healthCommand.parseAsync(['node', 'health', '--url', url]),
      ).rejects.toMatchObject({
        exitCode: ExitCode.ConfigError,
        message: '--url must be an HTTP(S) URL without embedded credentials.',
      })
      expect(mockUnauthenticatedGet).not.toHaveBeenCalled()
    })

    it('throws an API error when the API reports a degraded status', async () => {
      mockUnauthenticatedGet.mockResolvedValueOnce({
        data: { status: 'degraded', checks: { database: { status: 'error' } } },
      })

      await expect(
        healthCommand.parseAsync(['node', 'health', '--url', 'https://api.test']),
      ).rejects.toMatchObject({
        exitCode: ExitCode.ApiError,
        message: 'API reports degraded status at https://api.test',
      })
    })

    it('normalises both locations response shapes', async () => {
      mockGet.mockResolvedValueOnce({ data: { locations: [{ code: 'eu', name: 'EU', region: 'eu-central' }] } })
      await locationsCommand.parseAsync(['node', 'locations'])
      expect(mockOutput).toHaveBeenCalledWith(
        [{ code: 'eu', name: 'EU', region: 'eu-central' }],
        expect.objectContaining({ columns: expect.any(Array) }),
      )

      mockGet.mockResolvedValueOnce({ data: { success: true, data: [{ code: 'us', name: 'US', region: 'us-east' }] } })
      await locationsCommand.parseAsync(['node', 'locations'])
      expect(mockOutput).toHaveBeenLastCalledWith(
        [{ code: 'us', name: 'US', region: 'us-east' }],
        expect.objectContaining({ columns: expect.any(Array) }),
      )
    })
  })

  describe('runs', () => {
    it('lists runs with filters and pagination', async () => {
      const pagination = { currentPage: 1, totalPages: 1, totalCount: 1, limit: 50, hasNext: false, hasPrev: false }
      mockGet.mockResolvedValueOnce({ data: { data: [{ id: 'run-1', status: 'passed' }], pagination } })

      await runCommand.parseAsync(['node', 'run', 'list', '--status', 'passed', '--job', 'job-9'])

      expect(mockGet).toHaveBeenCalledWith('/api/runs', {
        page: '1',
        limit: '50',
        jobId: 'job-9',
        status: 'passed',
      })
      expect(mockOutputPagination).toHaveBeenCalledWith(pagination)
    })

    it('passes --status cancelled through and refuses an unknown status before any request', async () => {
      const pagination = { currentPage: 1, totalPages: 1, totalCount: 0, limit: 50, hasNext: false, hasPrev: false }
      mockGet.mockResolvedValueOnce({ data: { data: [], pagination } })
      await runCommand.parseAsync(['node', 'run', 'list', '--status', 'cancelled'])
      expect(mockGet).toHaveBeenLastCalledWith('/api/runs', expect.objectContaining({ status: 'cancelled' }))

      mockGet.mockClear()
      const list = runCommand.commands.find((c) => c.name() === 'list')!
      list.exitOverride().configureOutput({ writeErr: () => {} })
      await expect(runCommand.parseAsync(['node', 'run', 'list', '--status', 'nope'])).rejects.toMatchObject({ code: 'commander.invalidArgument' })
      expect(mockGet).not.toHaveBeenCalled()
    })

    it('shows a user-cancelled run as cancelled in list, get and status', async () => {
      const pagination = { currentPage: 1, totalPages: 1, totalCount: 2, limit: 50, hasNext: false, hasPrev: false }
      mockGet.mockResolvedValueOnce({ data: { data: [{ id: 'run-1', status: 'error', cancelled: true }, { id: 'run-2', status: 'error', cancelled: false }], pagination } })
      await runCommand.parseAsync(['node', 'run', 'list'])
      expect((mockOutput.mock.calls[0][0] as Array<{ status: string }>).map((r) => r.status)).toEqual(['cancelled', 'error'])

      for (const sub of ['get', 'status']) {
        mockGet.mockResolvedValueOnce({ data: { id: 'run-1', status: 'error', cancelled: true } })
        await runCommand.parseAsync(['node', 'run', sub, 'run-1'])
        expect(mockOutputDetail).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'cancelled', cancelled: true }))
      }
    })

    it('keeps the status of a run that is still stopping, even if an older server flags it cancelled', async () => {
      mockGet.mockResolvedValueOnce({ data: { id: 'run-1', status: 'running', cancelled: true } })
      await runCommand.parseAsync(['node', 'run', 'get', 'run-1'])
      expect(mockOutputDetail).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'running' }))
    })

    it('unwraps the permissions payload when the API nests it in data', async () => {
      mockGet.mockResolvedValueOnce({ data: { data: { canView: true, canCancel: false } } })

      await runCommand.parseAsync(['node', 'run', 'permissions', 'run-1'])

      expect(mockOutputDetail).toHaveBeenCalledWith({ canView: true, canCancel: false })
    })

    it('cancels a run through the dedicated endpoint', async () => {
      mockPost.mockResolvedValueOnce({ data: { success: true } })

      await runCommand.parseAsync(['node', 'run', 'cancel', 'run-1'])

      expect(mockPost).toHaveBeenCalledWith('/api/runs/run-1/cancel')
      expect(mockOutputDetail).toHaveBeenCalledWith({ success: true })
    })

    it('fails with a retryable exit code when the stop signal could not be sent', async () => {
      const data = { success: true, signalSent: false, message: 'retry to stop it' }
      mockPost.mockResolvedValueOnce({ data })
      await expect(runCommand.parseAsync(['node', 'run', 'cancel', 'run-1'])).rejects.toMatchObject({ message: 'retry to stop it', exitCode: 4 })
      expect(mockOutputDetail).toHaveBeenCalledWith(data)
    })

    it('names an already-finished run instead of dumping the 400 body', async () => {
      mockPost.mockRejectedValueOnce(new ApiRequestError(
        'API request failed: POST /api/runs/run-1/cancel → 400',
        400,
        { error: 'Run cannot be cancelled. Only queued, running or pending runs can be cancelled.' },
      ))
      mockGet.mockResolvedValueOnce({ data: { status: 'passed' } })

      const failure = await runCommand.parseAsync(['node', 'run', 'cancel', 'run-1']).catch((error: unknown) => error)
      expect(failure).toMatchObject({
        message: 'Run run-1 already finished (status: passed); nothing to cancel.',
        exitCode: 4,
        details: { status: 400 },
      })
      // --json keeps the API-derived code for a 400.
      expect(classifyError(failure)?.code).toBe('VALIDATION_FAILED')
      expect(mockGet).toHaveBeenCalledWith('/api/runs/run-1/status')
      expect(mockOutputDetail).not.toHaveBeenCalled()
    })

    it('passes any other 400 through with its own message', async () => {
      const original = new ApiRequestError('API request failed: POST /api/runs/run-1/cancel → 400', 400, { error: 'Bad Request' })
      mockPost.mockRejectedValueOnce(original)

      const failure = await runCommand.parseAsync(['node', 'run', 'cancel', 'run-1']).catch((error: unknown) => error)
      expect(failure).toBe(original)
      expect(mockGet).not.toHaveBeenCalled()
    })

    it('deletes a run after confirmation, and skips the prompt with --force', async () => {
      mockDelete.mockResolvedValue({ data: { success: true } })
      mockConfirmPrompt.mockResolvedValueOnce(undefined)
      await runCommand.parseAsync(['node', 'run', 'delete', 'run-1'])
      expect(mockConfirmPrompt).toHaveBeenCalledTimes(1)
      expect(mockDelete).toHaveBeenCalledWith('/api/runs/run-1')
      mockConfirmPrompt.mockClear()
      await runCommand.parseAsync(['node', 'run', 'delete', 'run-2', '--force'])
      expect(mockConfirmPrompt).not.toHaveBeenCalled()
      expect(mockDelete).toHaveBeenCalledWith('/api/runs/run-2')
    })

    it('does not delete when the confirmation is declined', async () => {
      mockConfirmPrompt.mockRejectedValueOnce(new Error('cancelled'))
      await expect(runCommand.parseAsync(['node', 'run', 'delete', 'run-1'])).rejects.toThrow('cancelled')
      expect(mockDelete).not.toHaveBeenCalled()
    })

    it('shows dashboard metrics', async () => {
      mockGet.mockResolvedValueOnce({ data: { monitors: { total: 2 } } })
      await dashboardCommand.parseAsync(['node', 'dashboard'])
      expect(mockGet).toHaveBeenCalledWith('/api/dashboard')
      expect(mockOutputDetail).toHaveBeenCalledWith({ monitors: { total: 2 } })
    })

    it('waits with a bounded deadline converted from seconds', async () => {
      mockWaitForRun.mockResolvedValueOnce({ id: 'run-1', status: 'passed' })

      await runCommand.parseAsync(['node', 'run', 'wait', 'run-1', '--timeout', '90'])

      expect(mockWaitForRun).toHaveBeenCalledWith(expect.anything(), 'run-1', 90_000)
      expect(mockOutputDetail).toHaveBeenCalledWith({ id: 'run-1', status: 'passed' })
    })

    it('rejects a non-numeric timeout instead of waiting forever', async () => {
      await expect(
        runCommand.parseAsync(['node', 'run', 'wait', 'run-1', '--timeout', 'soon']),
      ).rejects.toMatchObject({ exitCode: ExitCode.ConfigError })
      expect(mockWaitForRun).not.toHaveBeenCalled()
    })
  })

  describe('config', () => {
    it('validates and reports the resolved project identity', async () => {
      mockLoadConfig.mockResolvedValueOnce({
        configPath: '/repo/supercheck.config.ts',
        config: { project: { organization: 'acme', project: 'checkout' } },
      })

      await configCommand.parseAsync(['node', 'config', 'validate'])

      expect(mockLoadConfig).toHaveBeenCalledWith({ configPath: undefined, offline: undefined })
      expect(mockSuccess).toHaveBeenCalledWith('Valid configuration loaded from /repo/supercheck.config.ts')
      expect(mockInfo).toHaveBeenCalledWith('  Organization: acme')
      expect(mockInfo).toHaveBeenCalledWith('  Project:      checkout')
    })

    it('rejects a published status page with no components', async () => {
      mockLoadConfig.mockResolvedValueOnce({
        configPath: '/repo/supercheck.config.ts',
        config: { project: { organization: 'acme', project: 'checkout' }, statusPages: [{ name: 'Acme', status: 'published' }] },
      })

      await expect(configCommand.parseAsync(['node', 'config', 'validate'])).rejects.toMatchObject({
        exitCode: ExitCode.ConfigError,
        message: 'Status page "Acme" is published but defines no components. Add at least one component before publishing.',
      })
    })

    it('rejects duplicate status page component names', async () => {
      mockLoadConfig.mockResolvedValueOnce({
        configPath: '/repo/supercheck.config.ts',
        config: { project: { organization: 'acme', project: 'checkout' }, statusPages: [{ name: 'Acme', components: [{ name: 'API' }, { name: 'API' }] }] },
      })

      await expect(configCommand.parseAsync(['node', 'config', 'validate'])).rejects.toMatchObject({
        exitCode: ExitCode.ConfigError,
        message: expect.stringContaining('two components named "API"'),
      })
    })

    it('rejects a job cron and a provider URL that the API would refuse', async () => {
      mockLoadConfig.mockResolvedValueOnce({
        configPath: '/repo/supercheck.config.ts',
        config: {
          project: { organization: 'acme', project: 'checkout' },
          jobs: [{ name: 'Nightly', tests: ['_supercheck_/playwright/home.pw.ts'], cronSchedule: '0 0 0 * * *' }],
          notificationProviders: [{ name: 'Slack', type: 'slack', config: { webhookUrl: 'http://hooks.slack.com/x' } }],
          requirements: [{ title: 'Login', tags: ['a b'] }],
        },
      })

      await expect(configCommand.parseAsync(['node', 'config', 'validate'])).rejects.toMatchObject({
        exitCode: ExitCode.ConfigError,
        details: { problems: [expect.stringContaining('notificationProvider/Slack: config.webhookUrl'), expect.stringContaining('job/Nightly: cronSchedule')], warnings: [expect.stringContaining('requirement/Login: tag "a b"')] },
      })
    })

    it('rejects an unknown monitor config key', async () => {
      mockLoadConfig.mockResolvedValueOnce({
        configPath: '/repo/supercheck.config.ts',
        config: {
          project: { organization: 'acme', project: 'checkout' },
          monitors: [{ name: 'M', type: 'http_request', target: 'https://example.com', config: { bogusKey: true } }],
        },
      })

      await expect(configCommand.parseAsync(['node', 'config', 'validate'])).rejects.toMatchObject({
        exitCode: ExitCode.ConfigError,
        message: expect.stringContaining('1 monitor problem(s)'),
      })
      expect(mockError).toHaveBeenCalledWith('monitor/M: Unknown monitor config key: bogusKey')
    })

    it('accepts a monitor config containing every known config key', async () => {
      const config = {
        method: 'GET', headers: { 'X-Test': '1' }, body: '{}', expectedStatusCodes: '200', keywordInBody: 'ok', keywordInBodyShouldBePresent: true,
        auth: { type: 'none' }, aiEndpoint: { model: 'm' }, heartbeat: { graceMinutes: 5 }, mcp: { auth: { type: 'none' } }, port: 443,
        protocol: 'tcp', expectClosed: false, enableSslCheck: true, sslDaysUntilExpirationWarning: 30, sslCheckFrequencyHours: 24,
        timeoutSeconds: 30, regions: ['us-east-1'], locationConfig: { locations: ['us-east-1'], strategy: 'all', threshold: 50 },
        retryStrategy: { maxRetries: 1, backoffFactor: 1 }, alertChannels: [], testId: '019a0000-0000-7000-8000-000000000001', testTitle: 'T',
        playwrightOptions: { headless: true },
      }
      mockLoadConfig.mockResolvedValueOnce({
        configPath: '/repo/supercheck.config.ts',
        config: {
          project: { organization: 'acme', project: 'checkout' },
          monitors: [{ name: 'All keys', type: 'http_request', target: 'https://example.com', config }],
        },
      })

      await configCommand.parseAsync(['node', 'config', 'validate'])
      expect(mockSuccess).toHaveBeenCalledWith('Valid configuration loaded from /repo/supercheck.config.ts')
    })

    it('includes config warnings in JSON success output', async () => {
      outputFormat = 'json'
      mockLoadConfig.mockResolvedValueOnce({
        configPath: '/repo/supercheck.config.ts',
        config: { project: { organization: 'acme', project: 'checkout' } },
        warnings: ['Unknown alertConfig keys are kept but not recognised by the CLI (check the spelling): monitor "M": alertConfig.legacyKey'],
      })
      await configCommand.parseAsync(['node', 'config', 'validate'])
      const [rendered] = mockOutput.mock.calls[0] as [string]
      expect(JSON.parse(rendered)).toMatchObject({
        valid: true,
        warnings: [expect.stringContaining('alertConfig.legacyKey')],
      })
    })

    it('includes config monitor problems in JSON error details', async () => {
      outputFormat = 'json'
      mockLoadConfig.mockResolvedValueOnce({
        configPath: '/repo/supercheck.config.ts',
        config: {
          project: { organization: 'acme', project: 'checkout' },
          monitors: [{ name: 'qa181-freq', type: 'http_request', target: 'https://example.com', frequencyMinutes: 0 }],
        },
      })
      await expect(configCommand.parseAsync(['node', 'config', 'validate'])).rejects.toMatchObject({
        exitCode: ExitCode.ConfigError,
        details: { problems: [expect.stringContaining('monitor/qa181-freq: frequencyMinutes')] },
      })
    })

    it('prints a redacted configuration so credentials never reach stdout', async () => {
      mockLoadConfig.mockResolvedValueOnce({
        configPath: '/repo/supercheck.config.ts',
        config: {
          project: { organization: 'acme', project: 'checkout' },
          apiToken: 'sck_live_abcdefghijklmnop',
          notifications: [{ type: 'webhook', webhookUrl: 'https://hooks.test/abc' }],
        },
      })

      await configCommand.parseAsync(['node', 'config', 'print'])

      const [rendered] = mockOutput.mock.calls[0] as [string]
      expect(rendered).toContain('"organization": "acme"')
      expect(rendered).toContain('[REDACTED]')
      expect(rendered).not.toContain('sck_live_abcdefghijklmnop')
      expect(rendered).not.toContain('hooks.test/abc')
      expect(JSON.parse(rendered)).toMatchObject({ project: { organization: 'acme', project: 'checkout' } })
    })
  })

  describe('skills', () => {
    it('prints the index when no topic is given', async () => {
      await skillsCommand.parseAsync(['node', 'skills'])

      const [content] = mockOutput.mock.calls[0] as [string]
      expect(content).toContain('# Supercheck agent guide')
      expect(content).toContain('supercheck skills local')
      expect(content).toContain('supercheck skills investigate')
      expect(content).toContain('supercheck skills ship')
    })

    it('prints the ship guide with the wait-and-stop recipe', async () => {
      await skillsCommand.parseAsync(['node', 'skills', 'ship'])
      const [content] = mockOutput.mock.calls[0] as [string]
      expect(content).toContain('# Check after every ship')
      expect(content).toContain('job run --id <job-id> --wait')
    })

    it('rejects an unknown topic', async () => {
      await expect(skillsCommand.parseAsync(['node', 'skills', 'nope'])).rejects.toMatchObject({
        exitCode: ExitCode.ConfigError,
        message: 'Unknown skills topic: nope. Use supercheck skills.',
      })
    })

    it('emits a machine-readable payload for a known topic in json mode', async () => {
      outputFormat = 'json'

      await skillsCommand.parseAsync(['node', 'skills', 'execute'])

      expect(mockOutputDetail).toHaveBeenCalledWith(
        expect.objectContaining({ topic: 'execute', content: expect.stringContaining('# Execute and verify') }),
      )
    })

    describe('install', () => {
      let directory: string

      beforeEach(() => {
        directory = mkdtempSync(join(tmpdir(), 'supercheck-skill-'))
      })

      afterEach(() => {
        rmSync(directory, { recursive: true, force: true })
      })

      it('writes the skill pointer into the requested directory', async () => {
        await skillsCommand.parseAsync(['node', 'skills', 'install', '--path', directory])

        const installed = join(directory, 'SKILL.md')
        expect(existsSync(installed)).toBe(true)
        expect(readFileSync(installed, 'utf8')).toContain('name: supercheck')
        expect(mockOutputDetail).toHaveBeenCalledWith(expect.objectContaining({ installed: true, path: installed }))
      })

      it('refuses to overwrite an existing skill without --force', async () => {
        const installed = join(directory, 'SKILL.md')
        writeFileSync(installed, 'operator notes')

        await expect(
          skillsCommand.parseAsync(['node', 'skills', 'install', '--path', directory]),
        ).rejects.toMatchObject({
          exitCode: ExitCode.ConfigError,
          message: expect.stringContaining('Use --force to replace it.'),
        })
        expect(readFileSync(installed, 'utf8')).toBe('operator notes')
      })

      it('replaces an existing skill when --force is passed', async () => {
        const installed = join(directory, 'SKILL.md')
        writeFileSync(installed, 'operator notes')

        await skillsCommand.parseAsync(['node', 'skills', 'install', '--path', directory, '--force'])

        expect(readFileSync(installed, 'utf8')).toContain('name: supercheck')
      })
    })

    it('describes the configuration schema without network access', async () => {
      outputFormat = 'json'
      await schemaCommand.parseAsync(['node', 'schema', 'config'])

      expect(mockGet).not.toHaveBeenCalled()
      const [payload] = mockOutputDetail.mock.calls[0] as [{ schema: { type: string; properties: Record<string, unknown> } }]
      expect(payload.schema.type).toBe('object')
      expect(payload.schema.properties).toHaveProperty('project')
    })

    it('keeps capabilities offline unless --online is requested', async () => {
      await capabilitiesCommand.parseAsync(['node', 'capabilities'])

      expect(mockGet).not.toHaveBeenCalled()
      expect(mockOutputDetail).toHaveBeenCalledWith(
        expect.objectContaining({ contextVerified: false, context: null, statusPageMutations: true }),
      )
    })

    it('verifies the server context when --online is requested', async () => {
      mockGet.mockResolvedValueOnce({ data: { userId: 'user-1' } })

      await capabilitiesCommand.parseAsync(['node', 'capabilities', '--online'])

      expect(mockGet).toHaveBeenCalledWith('/api/context')
      expect(mockOutputDetail).toHaveBeenCalledWith(
        expect.objectContaining({ contextVerified: true, context: { userId: 'user-1' } }),
      )
    })
  })

  describe('validate', () => {
    const config = { project: { organization: 'acme', project: 'checkout' } }

    it('validates every local test and reports warnings', async () => {
      mockLoadConfig.mockResolvedValueOnce({ config, configPath: '/repo/supercheck.config.ts' })
      mockBuildLocalResources.mockReturnValueOnce([
        { type: 'test', name: 'smoke', definition: { script: 'page.goto()', testType: 'playwright' } },
      ])
      mockValidateScripts.mockResolvedValueOnce([{ name: 'smoke', valid: true, warnings: ['deprecated API'] }])

      await validateCommand.parseAsync(['node', 'validate'])

      expect(mockValidateScripts).toHaveBeenCalledWith(expect.anything(), [
        { name: 'smoke', script: 'page.goto()', testType: 'playwright' },
      ])
      expect(mockInfo).toHaveBeenCalledWith(expect.stringContaining('Warnings: deprecated API'))
      expect(mockSuccess).toHaveBeenCalledWith('All tests passed validation.')
    })

    it('rejects glob test references before calling the server', async () => {
      const resources = [{ type: 'job', name: 'nightly', definition: { tests: ['*.pw.ts'] } }]
      mockLoadConfig.mockResolvedValueOnce({ config, configPath: '/repo/supercheck.config.ts' })
      mockBuildLocalResources.mockReturnValueOnce(resources)
      mockRejectGlobTestRefs.mockImplementationOnce(() => { throw new Error('glob') })

      await expect(validateCommand.parseAsync(['node', 'validate'])).rejects.toThrow('glob')
      expect(mockRejectGlobTestRefs).toHaveBeenCalledWith(resources)
      expect(mockValidateScripts).not.toHaveBeenCalled()
    })

    it('fails when the server rejects a script', async () => {
      mockLoadConfig.mockResolvedValueOnce({ config, configPath: '/repo/supercheck.config.ts' })
      mockBuildLocalResources.mockReturnValueOnce([
        { type: 'test', name: 'smoke', definition: { script: 'page.goto()', testType: 'playwright' } },
      ])
      mockValidateScripts.mockResolvedValueOnce([{ name: 'smoke', valid: false, error: 'syntax error' }])

      await expect(validateCommand.parseAsync(['node', 'validate'])).rejects.toMatchObject({
        exitCode: ExitCode.ConfigError,
        message: 'Validation failed for 1 test(s).',
      })
    })

    it('fails fast on a script/type mismatch without calling the API', async () => {
      mockLoadConfig.mockResolvedValueOnce({ config, configPath: '/repo/supercheck.config.ts' })
      mockBuildLocalResources.mockReturnValueOnce([
        { type: 'test', name: 'load', definition: { script: 'k6 run script.js', testType: 'playwright' } },
      ])

      await expect(validateCommand.parseAsync(['node', 'validate'])).rejects.toMatchObject({
        exitCode: ExitCode.ConfigError,
        message: 'Script-type mismatch detected. Fix the test type or script content before validating.',
      })
      expect(mockValidateScripts).not.toHaveBeenCalled()
    })

    it('fails with a config error when the project has nothing to validate', async () => {
      mockLoadConfig.mockResolvedValueOnce({ config, configPath: '/repo/supercheck.config.ts' })
      mockBuildLocalResources.mockReturnValueOnce([])

      noCredentials = true
      try {
        await expect(validateCommand.parseAsync(['node', 'validate'])).rejects.toMatchObject({ exitCode: ExitCode.ConfigError })
      } finally { noCredentials = false }
      expect(mockValidateScripts).not.toHaveBeenCalled()
    })

    it('warns about requirement test references that match no local test and accepts UUIDs and local paths', async () => {
      mockLoadConfig.mockResolvedValueOnce({ config, configPath: '/repo/supercheck.config.ts' })
      mockBuildLocalResources.mockReturnValueOnce([
        { type: 'requirement', name: 'Login', definition: { tests: ['_supercheck_/playwright/home.pw.ts', '019a0000-0000-7000-8000-000000000001', 'gone.pw.ts'] } },
        // A UUID in the middle of a name is not an id; deploy can't resolve it either.
        { type: 'job', name: 'Nightly', definition: { tests: ['missing-019a0000-0000-7000-8000-000000000001-other'] } },
        { type: 'test', name: 'playwright/home.pw.ts', definition: { script: 'page.goto()', testType: 'playwright' } },
      ])
      mockValidateScripts.mockResolvedValueOnce([{ name: 'playwright/home.pw.ts', valid: true }])

      await validateCommand.parseAsync(['node', 'validate'])

      expect(mockWarn).toHaveBeenCalledTimes(2)
      expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('requirement/Login: test reference "gone.pw.ts" matches no local test file'))
      expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('job/Nightly: test reference "missing-019a0000'))
    })

    it('reports jobs and providers the API would refuse, and warns about what only a deploy can settle', async () => {
      mockLoadConfig.mockResolvedValueOnce({ config, configPath: '/repo/supercheck.config.ts' })
      mockBuildLocalResources.mockReturnValueOnce([
        { type: 'job', name: 'Fast', definition: { cronSchedule: '@daily', tests: ['x.k6.ts'] } },
        { type: 'job', name: 'Load', definition: { jobType: 'k6', tests: ['a.k6.ts', 'b.k6.ts'], alertConfig: { failureThreshold: 500, notificationProviders: ['Slak'] } } },
        { type: 'notificationProvider', name: 'Slack', definition: { type: 'slack', config: { webhookUrl: 'http://x.example.com/secret' } } },
        { type: 'notificationProvider', name: 'Mail', definition: { type: 'email', config: {} } },
        { type: 'requirement', name: 'Login', definition: { tags: ['a b'] } },
        { type: 'monitor', name: 'Flow', definition: { type: 'synthetic_test', config: { testId: '_supercheck_/playwright/gone.pw.ts' } } },
      ])

      const error = await validateCommand.parseAsync(['node', 'validate']).then(() => undefined, (thrown: unknown) => thrown)
      expect(error).toMatchObject({ exitCode: ExitCode.ConfigError, message: 'Validation failed for 5 config problem(s).' })
      expect((error as { details: unknown }).details).toEqual({
        problems: [
          'job/Fast: test "x.k6.ts" is a k6 test, but the job\'s jobType is playwright',
          'job/Fast: cronSchedule "@daily" is not a 5-field cron expression',
          'job/Load: alertConfig.failureThreshold must be an integer from 1 to 100',
          'job/Load: a k6 job runs exactly one test',
          'notificationProvider/Slack: config.webhookUrl must be an https:// URL',
        ],
        warnings: [
          expect.stringContaining('job/Fast: test reference "x.k6.ts"'),
          expect.stringContaining('job/Load: test reference "a.k6.ts"'),
          expect.stringContaining('job/Load: test reference "b.k6.ts"'),
          'job/Load: notification provider "Slak" is not in this config; it must already be deployed.',
          'Notification provider "Mail" needs config.emails to be created.',
          expect.stringContaining('requirement/Login: tag "a b"'),
          expect.stringContaining('monitor/Flow: test reference "_supercheck_/playwright/gone.pw.ts"'),
        ],
      })
    })

    it('only warns about old values of deployed resources, which the server keeps', async () => {
      const id = '019a0000-0000-7000-8000-000000000009'
      mockLoadConfig.mockResolvedValueOnce({ config, configPath: '/repo/supercheck.config.ts' })
      mockBuildLocalResources.mockReturnValueOnce([
        { id, type: 'monitor', name: 'Site', definition: { type: 'website', target: 'http://example.com', config: { enableSslCheck: true } } },
        { id, type: 'monitor', name: 'Slow', definition: { type: 'http_request', target: 'https://example.com', frequencyMinutes: 60, config: { timeoutSeconds: 900 } } },
        { id, type: 'monitor', name: 'Port', definition: { type: 'port_check', target: 'example.com', config: { port: 443 } } },
        { id, type: 'monitor', name: 'Fast', definition: { type: 'http_request', target: 'https://example.com', frequencyMinutes: 1, config: { timeoutSeconds: 120, locationConfig: { threshold: 0 } } } },
        { id, type: 'monitor', name: 'Flow', definition: { type: 'synthetic_test', frequencyMinutes: 1 } },
        { id, type: 'notificationProvider', name: 'Mail', definition: { type: 'email', config: { emails: 'ops@localhost' } } },
        { id, type: 'notificationProvider', name: 'Slack', definition: { type: 'slack', config: {} } },
        { id, type: 'job', name: 'Load', definition: { jobType: 'k6', tests: [`a.${id}.k6.ts`, `b.${id}.k6.ts`] } },
        { id, type: 'job', name: 'Untyped', definition: { tests: [`a.${id}.k6.ts`] } },
      ])

      await validateCommand.parseAsync(['node', 'validate'])
      expect(mockWarn.mock.calls.map(([text]) => text)).toEqual([
        'monitor/Site: config.enableSslCheck needs an https:// target',
        'monitor/Slow: config.timeoutSeconds (900s) must be at most 300 seconds',
        'monitor/Port: config.protocol must be tcp or udp',
        'monitor/Fast: config.timeoutSeconds (120s) must not exceed the check interval (60s)',
        'monitor/Fast: config.locationConfig.threshold must be an integer from 1 to 100',
        'monitor/Flow: synthetic monitors can run no more often than every 5 minutes',
        'notificationProvider/Mail: config.emails must be valid email addresses',
        `job/Load: test "b.${id}.k6.ts" is listed twice`,
        'job/Load: a k6 job runs exactly one test',
      ])
    })

    it('does not ask for what a deployed monitor may leave out', async () => {
      const definitions = [{ type: 'http_request', frequencyMinutes: 10 }, { type: 'port_check', target: 'example.com' }]
      const run = (id?: string) => {
        mockWarn.mockClear()
        mockLoadConfig.mockResolvedValueOnce({ config, configPath: '/tmp/supercheck.config.ts' })
        mockBuildLocalResources.mockReturnValueOnce(definitions.map((definition, index) => ({ id, type: 'monitor', name: `M${index}`, definition })))
        return validateCommand.parseAsync(['node', 'validate'])
      }
      await run('019a0000-0000-7000-8000-000000000009')
      expect(mockWarn).not.toHaveBeenCalled()
      await expect(run()).rejects.toMatchObject({ details: { problems: ['monitor/M0: target is required', expect.stringContaining('monitor/M1: config.port'), expect.stringContaining('monitor/M1: config.protocol')] } })
    })

    it('treats a resource in the state file as deployed, and any other as new', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'supercheck-validate-'))
      const state = (content: string) => { writeFileSync(join(dir, 'supercheck.state.json'), content) }
      const run = () => {
        mockWarn.mockClear()
        mockLoadConfig.mockResolvedValueOnce({ config, configPath: join(dir, 'supercheck.config.ts') })
        mockBuildLocalResources.mockReturnValueOnce([{ type: 'job', name: 'Nightly', definition: { cronSchedule: '0 0 2 * * *' } }])
        return validateCommand.parseAsync(['node', 'validate'])
      }
      try {
        state(JSON.stringify({ version: 1, targets: { 'https://a|org|staging': {}, 'https://a|org|prod': { 'job:Nightly': '019a0000-0000-7000-8000-000000000009' } } }))
        await run()
        expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('Job "Nightly": cronSchedule "0 0 2 * * *" is not a 5-field'))
        for (const other of [JSON.stringify({ version: 1, targets: { 'https://a|org|prod': { 'job:Other': '019a0000-0000-7000-8000-000000000009' } } }), 'not json']) {
          state(other)
          await expect(run()).rejects.toMatchObject({ exitCode: ExitCode.ConfigError })
        }
      } finally { rmSync(dir, { recursive: true, force: true }) }
    })

    it('warns when a deployed job has a cron that is not 5 fields', async () => {
      mockLoadConfig.mockResolvedValueOnce({ config, configPath: '/repo/supercheck.config.ts' })
      mockBuildLocalResources.mockReturnValueOnce([
        { id: '019a0000-0000-7000-8000-000000000009', type: 'job', name: 'Fast', definition: { cronSchedule: '* * * * * *' } },
        { type: 'job', name: 'Ok', definition: { cronSchedule: '*/5 * * * *' } },
      ])

      await validateCommand.parseAsync(['node', 'validate'])

      expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('Job "Fast": cronSchedule "* * * * * *" is not a 5-field'))
      expect(mockWarn).not.toHaveBeenCalledWith(expect.stringContaining('Job "Ok"'))
    })

    it('validates monitors offline and reports every problem, even with no test files', async () => {
      mockLoadConfig.mockResolvedValue({ config, configPath: '/repo/supercheck.config.ts' })
      mockBuildLocalResources.mockReturnValueOnce([
        { type: 'monitor', name: 'Good', definition: { type: 'http_request', target: 'https://example.com', frequencyMinutes: 5, config: { method: 'GET', timeoutSeconds: 30, expectedStatusCodes: '200-299' } } },
        { type: 'monitor', name: 'Bad URL', definition: { type: 'website', target: 'ftp://example.com' } },
        { type: 'monitor', name: 'Slow', definition: { type: 'ping_host', target: 'example.com', frequencyMinutes: 1, config: { timeoutSeconds: 120, locationConfig: { strategy: 'most' } } } },
        { type: 'monitor', name: 'Port', definition: { type: 'port_check', target: 'example.com', config: { port: 70000, protocol: 'tcp' } } },
        { type: 'monitor', name: 'Status', definition: { type: 'http_request', target: 'https://example.com', config: { expectedStatusCodes: '300-200' } } },
        { type: 'monitor', name: 'Named', definition: { type: 'http_request', target: 'https://example.com', config: { expectedStatusCodes: '' }, alertConfig: { notificationProviders: ['Slack'] } } },
      ])
      await expect(validateCommand.parseAsync(['node', 'validate'])).rejects.toMatchObject({ exitCode: ExitCode.ConfigError, message: expect.stringContaining('5 monitor problem(s)') })
      const shown = mockError.mock.calls.map((call) => String(call[0])).join('\n')
      expect(shown).toContain('monitor/Bad URL: target must be a valid HTTP(S) URL')
      expect(shown).toContain('monitor/Slow: config.timeoutSeconds (120s) must not exceed the check interval (60s)')
      expect(shown).toContain('monitor/Slow: config.locationConfig.strategy must be all, majority or any')
      expect(shown).toContain('monitor/Port: config.port must be an integer from 1 to 65535')
      expect(shown).toContain('monitor/Status: config.expectedStatusCodes must be codes')
      expect(shown).not.toContain('monitor/Good')
      expect(shown).not.toContain('monitor/Named')
      expect(mockValidateScripts).not.toHaveBeenCalled()

      mockBuildLocalResources.mockReturnValueOnce([
        { type: 'monitor', name: 'Good', definition: { type: 'http_request', target: 'https://example.com', frequencyMinutes: 5 } },
      ])
      await validateCommand.parseAsync(['node', 'validate'])
      expect(mockInfo).toHaveBeenCalledWith(expect.stringContaining('1 monitor(s) valid'))
    })

    it('rejects a status page with duplicate component names before any network call', async () => {
      mockLoadConfig.mockResolvedValueOnce({ config, configPath: '/repo/supercheck.config.ts' })
      mockBuildLocalResources.mockReturnValueOnce([
        { type: 'statusPage', name: 'Acme', definition: { components: [{ name: 'API' }, { name: 'API' }] } },
      ])

      await expect(validateCommand.parseAsync(['node', 'validate'])).rejects.toMatchObject({
        exitCode: ExitCode.ConfigError,
        message: expect.stringContaining('two components named "API"'),
      })
      expect(mockValidateScripts).not.toHaveBeenCalled()
    })

    it('rejects a published status page with no components before any network call', async () => {
      mockLoadConfig.mockResolvedValueOnce({ config, configPath: '/repo/supercheck.config.ts' })
      mockBuildLocalResources.mockReturnValueOnce([
        { type: 'statusPage', name: 'Acme', definition: { status: 'published' } },
      ])

      await expect(validateCommand.parseAsync(['node', 'validate'])).rejects.toMatchObject({
        exitCode: ExitCode.ConfigError,
        message: 'Status page "Acme" is published but defines no components. Add at least one component before publishing.',
      })
      expect(mockValidateScripts).not.toHaveBeenCalled()
    })

    it('rejects an unknown monitor config key offline', async () => {
      mockLoadConfig.mockResolvedValueOnce({ config, configPath: '/repo/supercheck.config.ts' })
      mockBuildLocalResources.mockReturnValueOnce([
        { type: 'monitor', name: 'M', definition: { type: 'http_request', target: 'https://example.com', config: { bogusKey: true } } },
      ])

      await expect(validateCommand.parseAsync(['node', 'validate'])).rejects.toMatchObject({
        exitCode: ExitCode.ConfigError,
        message: expect.stringContaining('1 monitor problem(s)'),
      })
      expect(mockError).toHaveBeenCalledWith('monitor/M: Unknown monitor config key: bogusKey')
      expect(mockValidateScripts).not.toHaveBeenCalled()
    })

    it('includes config warnings in JSON output with no tests', async () => {
      outputFormat = 'json'
      mockLoadConfig.mockResolvedValueOnce({
        config,
        configPath: '/repo/supercheck.config.ts',
        warnings: ['Unknown alertConfig keys are kept but not recognised by the CLI (check the spelling): monitor "M": alertConfig.legacyKey'],
      })
      mockBuildLocalResources.mockReturnValueOnce([
        { type: 'monitor', name: 'M', definition: { type: 'http_request', target: 'https://example.com', frequencyMinutes: 5 } },
      ])
      await validateCommand.parseAsync(['node', 'validate'])
      const [rendered] = mockOutput.mock.calls[0] as [string]
      expect(JSON.parse(rendered)).toMatchObject({ warnings: [expect.stringContaining('alertConfig.legacyKey')] })
    })

    it('includes config warnings in JSON output with tests', async () => {
      outputFormat = 'json'
      mockLoadConfig.mockResolvedValueOnce({
        config,
        configPath: '/repo/supercheck.config.ts',
        warnings: ['Unknown alertConfig keys are kept but not recognised by the CLI (check the spelling): monitor "M": alertConfig.legacyKey'],
      })
      mockBuildLocalResources.mockReturnValueOnce([
        { type: 'test', name: 'smoke', definition: { script: 'page.goto()', testType: 'playwright' } },
      ])
      mockValidateScripts.mockResolvedValueOnce([{ name: 'smoke', valid: true }])
      await validateCommand.parseAsync(['node', 'validate'])
      const [rendered] = mockOutput.mock.calls[0] as [string]
      expect(JSON.parse(rendered)).toMatchObject({ valid: true, warnings: [expect.stringContaining('alertConfig.legacyKey')] })
    })

    it('includes validate monitor problems in JSON error details', async () => {
      outputFormat = 'json'
      mockLoadConfig.mockResolvedValueOnce({ config, configPath: '/repo/supercheck.config.ts' })
      mockBuildLocalResources.mockReturnValueOnce([
        { type: 'monitor', name: 'qa181-freq', definition: { type: 'http_request', target: 'https://example.com', frequencyMinutes: 0 } },
      ])
      await expect(validateCommand.parseAsync(['node', 'validate'])).rejects.toMatchObject({
        exitCode: ExitCode.ConfigError,
        details: { problems: [expect.stringContaining('monitor/qa181-freq: frequencyMinutes')] },
      })
    })
  })
})
