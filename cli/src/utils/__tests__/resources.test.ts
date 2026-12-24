/**
 * Resources Utility Unit Tests
 *
 * Tests for resource utility functions covering:
 * - safeTokenPreview edge cases (empty, short, normal tokens)
 * - getApiEndpoint mapping
 * - fetchAllPages pagination logic
 */

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { jest, describe, it, expect } from '@jest/globals'
import { safeTokenPreview, getApiEndpoint, fetchAllPages, fetchRemoteResources, buildLocalResources } from '../resources.js'
import { supercheckConfigSchema } from '../../config/schema.js'

type PaginatedPayload<T> = {
  data: T[]
  pagination: {
    total: number
    page: number
    limit: number
    totalPages: number
    hasNextPage: boolean
    hasPrevPage: boolean
  }
}

type MockGetResponse<T> = {
  data: PaginatedPayload<T>
  status: number
  headers: Headers
}

type MockGet = (
  path: string,
  params?: Record<string, string | number | boolean | undefined>,
) => Promise<MockGetResponse<Record<string, unknown>>>

function createPageResponse(
  data: Record<string, unknown>[],
  pagination: PaginatedPayload<Record<string, unknown>>['pagination'],
): MockGetResponse<Record<string, unknown>> {
  return {
    data: { data, pagination },
    status: 200,
    headers: new Headers(),
  }
}

// Mock logger
jest.unstable_mockModule('../logger.js', () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}))

describe('safeTokenPreview', () => {
  it('should return "(empty)" for empty string', () => {
    expect(safeTokenPreview('')).toBe('(empty)')
  })

  it('should handle single character token', () => {
    expect(safeTokenPreview('a')).toBe('a***')
  })

  it('should handle 2-char token', () => {
    const result = safeTokenPreview('ab')
    expect(result).toBe('a***')
  })

  it('should handle 4-char token', () => {
    const result = safeTokenPreview('abcd')
    expect(result).toBe('a***')
  })

  it('should handle 5-char token (short, ≤ 8)', () => {
    const result = safeTokenPreview('abcde')
    expect(result).toBe('abcd...')
  })

  it('should handle 8-char token', () => {
    const result = safeTokenPreview('abcdefgh')
    expect(result).toBe('abcd...')
  })

  it('should handle mid-length token (9-20 chars)', () => {
    const result = safeTokenPreview('sck_live_abc')
    // 12 chars, ≤20: substring(0, min(12-4=8, 12)) → first 8 chars + '...'
    expect(result).toBe('sck_live...')
  })

  it('should handle long token with prefix and suffix', () => {
    const result = safeTokenPreview('sck_live_abcdefghijklmnopqrst')
    expect(result).toBe('sck_live_abc...qrst')
  })

  it('should handle standard CLI token format', () => {
    const result = safeTokenPreview('sck_live_0123456789abcdef')
    expect(result.startsWith('sck_live_')).toBe(true)
    expect(result.endsWith('...')).toBe(false) // Long enough for suffix
  })
})

describe('getApiEndpoint', () => {
  it('should map job to /api/jobs', () => {
    expect(getApiEndpoint('job')).toBe('/api/jobs')
  })

  it('should map test to /api/tests', () => {
    expect(getApiEndpoint('test')).toBe('/api/tests')
  })

  it('should map monitor to /api/monitors', () => {
    expect(getApiEndpoint('monitor')).toBe('/api/monitors')
  })

  it('should map variable to /api/variables', () => {
    expect(getApiEndpoint('variable')).toBe('/api/variables')
  })

  it('should map tag to /api/tags', () => {
    expect(getApiEndpoint('tag')).toBe('/api/tags')
  })

  it('should map notificationProvider to /api/notification-providers', () => {
    expect(getApiEndpoint('notificationProvider')).toBe('/api/notification-providers')
  })

  it('should throw for unknown resource type', () => {
    expect(() => getApiEndpoint('unknown')).toThrow(/Unknown resource type/)
  })
})

describe('fetchAllPages', () => {
  it('should fetch single page when totalPages is 1', async () => {
    const getMock = jest.fn<MockGet>()
    getMock.mockResolvedValue(createPageResponse(
      [{ id: '1', name: 'Job 1' }, { id: '2', name: 'Job 2' }],
      { total: 2, page: 1, limit: 200, totalPages: 1, hasNextPage: false, hasPrevPage: false },
    ))

    const mockClient = {
      get: getMock,
    } as unknown as ReturnType<typeof import('../../api/client.js').getApiClient>

    const result = await fetchAllPages(mockClient, '/api/jobs', 'jobs')

    expect(result).toHaveLength(2)
    expect(mockClient.get).toHaveBeenCalledTimes(1)
  })

  it('should fetch all pages when totalPages > 1', async () => {
    const getMock = jest.fn<MockGet>()
    getMock
      .mockResolvedValueOnce(createPageResponse(
        [{ id: '1' }, { id: '2' }],
        { total: 4, page: 1, limit: 2, totalPages: 2, hasNextPage: true, hasPrevPage: false },
      ))
      .mockResolvedValueOnce(createPageResponse(
        [{ id: '3' }, { id: '4' }],
        { total: 4, page: 2, limit: 2, totalPages: 2, hasNextPage: false, hasPrevPage: true },
      ))

    const mockClient = {
      get: getMock,
    } as unknown as ReturnType<typeof import('../../api/client.js').getApiClient>

    const result = await fetchAllPages(mockClient, '/api/jobs', 'jobs')

    expect(result).toHaveLength(4)
    expect(mockClient.get).toHaveBeenCalledTimes(2)
    expect(mockClient.get).toHaveBeenCalledWith('/api/jobs', { limit: '200', page: '1' })
    expect(mockClient.get).toHaveBeenCalledWith('/api/jobs', { limit: '200', page: '2' })
  })

  it('should fetch 3 pages correctly', async () => {
    const getMock = jest.fn<MockGet>()
    getMock
      .mockResolvedValueOnce(createPageResponse(
        Array.from({ length: 200 }, (_, i) => ({ id: String(i + 1) })),
        { total: 500, page: 1, limit: 200, totalPages: 3, hasNextPage: true, hasPrevPage: false },
      ))
      .mockResolvedValueOnce(createPageResponse(
        Array.from({ length: 200 }, (_, i) => ({ id: String(i + 201) })),
        { total: 500, page: 2, limit: 200, totalPages: 3, hasNextPage: true, hasPrevPage: true },
      ))
      .mockResolvedValueOnce(createPageResponse(
        Array.from({ length: 100 }, (_, i) => ({ id: String(i + 401) })),
        { total: 500, page: 3, limit: 200, totalPages: 3, hasNextPage: false, hasPrevPage: true },
      ))

    const mockClient = {
      get: getMock,
    } as unknown as ReturnType<typeof import('../../api/client.js').getApiClient>

    const result = await fetchAllPages(mockClient, '/api/tests', 'tests')

    expect(result).toHaveLength(500)
    expect(mockClient.get).toHaveBeenCalledTimes(3)
  })

  it('should propagate API errors', async () => {
    const getMock = jest.fn<MockGet>()
    getMock.mockRejectedValue(new Error('Network error'))

    const mockClient = {
      get: getMock,
    } as unknown as ReturnType<typeof import('../../api/client.js').getApiClient>

    await expect(fetchAllPages(mockClient, '/api/jobs', 'jobs')).rejects.toThrow('Network error')
  })
})

describe('fetchRemoteResources', () => {
  it('normalizes remote test types for reconcile consistency', async () => {
    const getMock = jest.fn<MockGet>().mockImplementation(async (path: string) => {
      if (path === '/api/jobs' || path === '/api/monitors' || path === '/api/status-pages') {
        return createPageResponse(
          [],
          { total: 0, page: 1, limit: 200, totalPages: 1, hasNextPage: false, hasPrevPage: false },
        )
      }

      if (path === '/api/tests?includeScript=true') {
        return createPageResponse(
          [
            { id: 't-1', title: 'API test', type: 'api', script: 'console.log(1)', createdByName: 'Ada', createdByImage: '/api/users/u1/avatar?v=x' },
            { id: 't-2', title: 'K6 test', type: 'performance', script: "import http from 'k6/http'" },
          ],
          { total: 2, page: 1, limit: 200, totalPages: 1, hasNextPage: false, hasPrevPage: false },
        )
      }

      if (path === '/api/requirements') {
        return { data: { data: [], total: 0, page: 1, pageSize: 200 }, status: 200, headers: new Headers() } as unknown as MockGetResponse<Record<string, unknown>>
      }

      if (path === '/api/variables' || path === '/api/tags' || path === '/api/notification-providers') {
        return {
          data: [],
          status: 200,
          headers: new Headers(),
        } as unknown as MockGetResponse<Record<string, unknown>>
      }

      throw new Error(`Unexpected path in test: ${path}`)
    })

    const mockClient = {
      get: getMock,
    } as unknown as ReturnType<typeof import('../../api/client.js').getApiClient>

    const resources = await fetchRemoteResources(mockClient)
    const testResources = resources.filter((resource) => resource.type === 'test')

    expect(testResources).toHaveLength(2)
    const apiTest = testResources.find((resource) => resource.id === 't-1')
    const perfTest = testResources.find((resource) => resource.id === 't-2')

    expect(apiTest?.raw.testType).toBe('api')
    expect(apiTest?.raw.type).toBeUndefined()
    expect(perfTest?.raw.testType).toBe('k6')
    expect(perfTest?.raw.type).toBeUndefined()
    // Read-only creator fields never reach config or diffs.
    expect(apiTest?.raw).not.toHaveProperty('createdByName')
    expect(apiTest?.raw).not.toHaveProperty('createdByImage')
  })
})

describe('buildLocalResources', () => {
  it('omits runtime-only job status from local definitions', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'supercheck-resources-'))
    const resources = buildLocalResources({
      schemaVersion: '1.0',
      project: {
        organization: 'org-1',
        project: 'proj-1',
      },
      jobs: [
        {
          id: '01912345-abcd-7000-8000-000000000001',
          name: 'Nightly',
          tests: ['01912345-abcd-7000-8000-000000000010'],
        },
      ],
    }, cwd)

    expect(resources).toHaveLength(1)
    expect(resources[0]?.type).toBe('job')
    expect(resources[0]?.definition.status).toBeUndefined()
  })

  // Without this, `deploy --delete` planned to remove every remote test.
  it.each([
    ['no tests section', {}],
    ['only a playwright section', { tests: { playwright: {} } }],
    ['only a k6 section', { tests: { k6: {} } }],
  ])('finds the scripts in the default folders with %s', (_name, extra) => {
    const cwd = mkdtempSync(join(tmpdir(), 'supercheck-resources-'))
    for (const [folder, file] of [['playwright', 'home.pw.ts'], ['k6', 'load.k6.ts']]) {
      mkdirSync(join(cwd, '_supercheck_', folder), { recursive: true })
      writeFileSync(join(cwd, '_supercheck_', folder, file), 'export default function () {}\n')
    }
    const config = supercheckConfigSchema.parse({ schemaVersion: '1.0', project: { organization: 'o', project: 'p' }, ...extra })
    expect(buildLocalResources(config, cwd).map((resource) => resource.name).sort()).toEqual(['k6/load.k6.ts', 'playwright/home.pw.ts'])
  })
})

describe('fetchRemoteResources requirement scope', () => {
  const REQ = '019a0000-0000-7000-8000-0000000000c1'
  const makeClient = () => {
    const get = jest.fn(async (path: string): Promise<{ data: unknown }> => {
      if (path === '/api/requirements') return { data: { data: [{ id: REQ, title: 'Dashboard requirement', tags: [], testIds: [] }], total: 1, page: 1, pageSize: 200 } }
      return { data: [] }
    })
    return { get } as unknown as ReturnType<typeof import('../../api/client.js').getApiClient>
  }

  it('includes remote requirements by default', async () => {
    const resources = await fetchRemoteResources(makeClient())
    expect(resources).toContainEqual(expect.objectContaining({ id: REQ, type: 'requirement' }))
  })

  it('leaves remote requirements out when the config does not manage them, so --delete cannot prune them', async () => {
    const client = makeClient()
    const resources = await fetchRemoteResources(client, { requirements: false })
    expect(resources.some((resource) => resource.type === 'requirement')).toBe(false)
    expect((client.get as jest.Mock).mock.calls.some(([path]) => String(path).startsWith('/api/requirements'))).toBe(false)
  })
})

describe('buildLocalResources @title annotation', () => {
  const title = (script: string) => {
    const cwd = mkdtempSync(join(tmpdir(), 'supercheck-title-'))
    mkdirSync(join(cwd, '_supercheck_', 'playwright'), { recursive: true })
    writeFileSync(join(cwd, '_supercheck_', 'playwright', 'home.019a0000-0000-7000-8000-000000000001.pw.ts'), script)
    return buildLocalResources(supercheckConfigSchema.parse({ schemaVersion: '1.0', project: { organization: 'o', project: 'p' } }), cwd)[0]?.definition.title
  }

  it.each([
    ["// @title\n\nimport { test } from '@playwright/test'\n"],
    ["// @title \t\nimport { test } from '@playwright/test'\n"],
    ["// @title\r\n// @priority high\r\n\r\nimport { test } from '@playwright/test'\r\n"],
    ["/**\n * @title\n * Signs in.\n */\nimport { test } from '@playwright/test'\n"],
    ["// @title\n\nimport { test } from '@playwright/test'\n// see @title handling in the docs\n"],
  ])('uses the file name when the title is empty, never the next line: %j', (script) => {
    expect(title(script)).toBe('home')
  })

  it('reads the header first and otherwise the first match in the script', () => {
    expect(title('// @title Login\n// @tags a\nfoo()\n')).toBe('Login')
    expect(title('/** docs */\nfoo() // @title Late title\n')).toBe('Late title')
  })
})

describe('buildLocalResources @priority annotation', () => {
  const build = (header: string) => {
    const cwd = mkdtempSync(join(tmpdir(), 'supercheck-priority-'))
    mkdirSync(join(cwd, '_supercheck_', 'playwright'), { recursive: true })
    writeFileSync(join(cwd, '_supercheck_', 'playwright', 'home.019a0000-0000-7000-8000-000000000001.pw.ts'), `${header}\nimport { test } from '@playwright/test'\n`)
    const config = supercheckConfigSchema.parse({ schemaVersion: '1.0', project: { organization: 'o', project: 'p' }, tests: { playwright: {}, k6: {} } })
    return buildLocalResources(config, cwd).find((resource) => resource.type === 'test')
  }

  it('accepts any letter case and sends the lowercase value', () => {
    expect(build('// @priority High')?.definition.priority).toBe('high')
  })

  it('rejects a value that is not low, medium or high', () => {
    expect(() => build('// @priority P1')).toThrow('@priority must be low, medium or high')
  })
})
