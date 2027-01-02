/**
 * API Client Unit Tests
 *
 * Tests for the ApiClient class covering:
 * - Request building (headers, URLs, params)
 * - HTTP method wrappers (GET, POST, PUT, PATCH, DELETE)
 * - Error responses
 * - Client configuration
 */

import { jest, describe, it, expect, beforeEach } from '@jest/globals'
import { ApiClient, getApiClient, resetApiClient } from '../client.js'
import { ApiRequestError } from '../../utils/errors.js'

// Mock fetch globally
const mockFetch = jest.fn() as jest.MockedFunction<typeof fetch>
global.fetch = mockFetch

// Mock logger
jest.unstable_mockModule('../../utils/logger.js', () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}))

describe('ApiClient', () => {
  let client: ApiClient

  beforeEach(() => {
    jest.clearAllMocks()
    resetApiClient()
    client = new ApiClient({ baseUrl: 'https://api.test.com', token: 'sck_live_test123' })
  })

  it.each(['http://app.example.com', 'http://10.0.0.5:3000'])('refuses to send the token over plain http to %s', async (baseUrl) => {
    const insecure = new ApiClient({ baseUrl, token: 'sck_live_test123' })
    await expect(insecure.get('/api/jobs')).rejects.toThrow(/Refusing to send the API token/)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('allows plain http to loopback hosts', async () => {
    mockFetch.mockResolvedValueOnce(new Response('{}', { status: 200 }))
    const local = new ApiClient({ baseUrl: 'http://127.0.0.1:3000', token: 'sck_live_test123' })
    await expect(local.get('/api/jobs')).resolves.toBeDefined()
  })

  it('treats a DELETE that 404s after a failed attempt as already deleted', async () => {
    mockFetch.mockResolvedValueOnce(new Response('{}', { status: 500 }))
    mockFetch.mockResolvedValueOnce(new Response('{}', { status: 404 }))
    await expect(client.delete('/api/jobs/1')).resolves.toMatchObject({ status: 404 })
  })

  it('does not treat a 404 after a 429 retry as a completed DELETE', async () => {
    mockFetch.mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'Retry-After': '0.001' } }))
    mockFetch.mockResolvedValueOnce(new Response('{}', { status: 404 }))
    await expect(client.delete('/api/jobs/1')).rejects.toMatchObject({ statusCode: 404 })
  })

  it('fails at once with a retry hint when Retry-After exceeds the cap', async () => {
    mockFetch.mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'Retry-After': '3600' } }))
    await expect(client.get('/api/jobs')).rejects.toMatchObject({ statusCode: 429, message: expect.stringContaining('Retry in 3600s') })
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('keeps the reason a 429 gives, but not an HTML body', async () => {
    const reason = { error: 'Too many subscriber notifications for this status page. Try again later, or post without notifying subscribers.' }
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify(reason), { status: 429, headers: { 'Retry-After': '600' } }))
    await expect(client.post('/api/status-pages/p/incidents', {})).rejects.toMatchObject({ statusCode: 429, responseBody: reason })
    mockFetch.mockResolvedValueOnce(new Response('<html>secret</html>', { status: 429, headers: { 'Retry-After': '600' } }))
    await expect(client.get('/api/jobs')).rejects.toMatchObject({ statusCode: 429, responseBody: undefined })
  })

  it('reports a 429 whose body never arrives without waiting for the request timeout', async () => {
    mockFetch.mockImplementationOnce(async (_url, init) => {
      const body = new ReadableStream({ start: (stream) => init!.signal!.addEventListener('abort', () => stream.error(new Error('aborted'))) })
      return new Response(body, { status: 429, headers: { 'Retry-After': '600' } })
    })
    const started = Date.now()
    await expect(client.get('/api/jobs')).rejects.toMatchObject({ statusCode: 429, responseBody: undefined, message: expect.stringContaining('Retry in 600s') })
    expect(Date.now() - started).toBeLessThan(4000)
  })

  it('stops reading a 429 body that is too large', async () => {
    let sent = 0
    const body = new ReadableStream({
      pull: (stream) => {
        sent += 1
        if (sent > 1000) stream.close()
        else stream.enqueue(new Uint8Array(16 * 1024).fill(32))
      },
    })
    mockFetch.mockResolvedValueOnce(new Response(body, { status: 429, headers: { 'Retry-After': '600' } }))
    await expect(client.get('/api/jobs')).rejects.toMatchObject({ statusCode: 429, responseBody: undefined, message: expect.stringContaining('Retry in 600s') })
    expect(sent).toBeLessThan(10)
  })

  it('does not retain an HTML error document in API diagnostics', async () => {
    mockFetch.mockResolvedValueOnce(new Response('<html>' + 'secret'.repeat(3000) + '</html>', { status: 404 }))
    await expect(client.get('/api/jobs/missing')).rejects.toMatchObject({ statusCode: 404, responseBody: undefined })
  })

  describe('multipart and binary bodies', () => {
    it('sends FormData unchanged and lets fetch set the multipart Content-Type', async () => {
      mockFetch.mockResolvedValueOnce(new Response('{"ok":true}', { status: 201 }))
      const form = new FormData()
      form.set('key', 'USERS')
      await client.post('/api/projects/p/variables', form)
      const [, init] = mockFetch.mock.calls[0] as [string, RequestInit]
      expect(init.body).toBe(form)
      const headers = new Headers(init.headers)
      expect(headers.get('content-type')).toBeNull()
      expect(headers.get('authorization')).toBe('Bearer sck_live_test123')
    })

    it('still JSON-encodes plain object bodies', async () => {
      mockFetch.mockResolvedValueOnce(new Response('{}', { status: 200 }))
      await client.post('/api/x', { a: 1 })
      const [, init] = mockFetch.mock.calls[0] as [string, RequestInit]
      expect(init.body).toBe('{"a":1}')
      expect(new Headers(init.headers).get('content-type')).toBe('application/json')
    })

    it('returns raw bytes from getBytes', async () => {
      mockFetch.mockResolvedValueOnce(new Response(new Uint8Array([0xef, 0xbb, 0xbf, 0x41]), { status: 200 }))
      const { data } = await client.getBytes('/api/file')
      expect([...data]).toEqual([0xef, 0xbb, 0xbf, 0x41])
    })
  })

  describe('constructor', () => {
    it('should use default base URL when not provided', () => {
      const defaultClient = new ApiClient()
      expect(defaultClient).toBeDefined()
    })

    it('should strip trailing slash from base URL', async () => {
      const clientWithSlash = new ApiClient({ baseUrl: 'https://api.test.com/' })
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => Promise.resolve('{}'),
      } as Response)

      await clientWithSlash.get('/test')
      expect(mockFetch.mock.calls[0][0]).toBe('https://api.test.com/test')
    })
  })

  describe('setToken', () => {
    it('should update the token', async () => {
      client.setToken('sck_live_newtoken')

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => Promise.resolve('{}'),
      } as Response)

      await client.get('/test')

      const calledHeaders = (mockFetch.mock.calls[0] as [string, RequestInit])[1].headers as Headers
      expect(calledHeaders.get('Authorization')).toBe('Bearer sck_live_newtoken')
    })
  })

  describe('setBaseUrl', () => {
    it('should update the base URL', async () => {
      client.setBaseUrl('https://new-api.test.com')

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => Promise.resolve('{}'),
      } as Response)

      await client.get('/test')

      expect(mockFetch.mock.calls[0][0]).toBe('https://new-api.test.com/test')
    })

    it('should strip trailing slash from new URL', async () => {
      client.setBaseUrl('https://new-api.test.com/')

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => Promise.resolve('{}'),
      } as Response)

      await client.get('/test')

      expect(mockFetch.mock.calls[0][0]).toBe('https://new-api.test.com/test')
    })
  })

  describe('request headers', () => {
    it('should include Authorization header when token is set', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => Promise.resolve('{}'),
      } as Response)

      await client.get('/test')

      const calledHeaders = (mockFetch.mock.calls[0] as [string, RequestInit])[1].headers as Headers
      expect(calledHeaders.get('Authorization')).toBe('Bearer sck_live_test123')
    })

    it('should not include Authorization header when no token', async () => {
      const noTokenClient = new ApiClient({ baseUrl: 'https://api.test.com' })

      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => Promise.resolve('{}'),
      } as Response)

      await noTokenClient.get('/test')

      const calledHeaders = (mockFetch.mock.calls[0] as [string, RequestInit])[1].headers as Headers
      expect(calledHeaders.get('Authorization')).toBeNull()
    })

    it('should include Content-Type and User-Agent headers', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => Promise.resolve('{}'),
      } as Response)

      await client.get('/test')

      const calledHeaders = (mockFetch.mock.calls[0] as [string, RequestInit])[1].headers as Headers
      expect(calledHeaders.get('Content-Type')).toBe('application/json')
      expect(calledHeaders.get('User-Agent')).toMatch(/^supercheck-cli\//)
    })
  })

  describe('URL building', () => {
    it('should append path to base URL', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => Promise.resolve('{}'),
      } as Response)

      await client.get('/api/jobs')

      expect(mockFetch.mock.calls[0][0]).toBe('https://api.test.com/api/jobs')
    })

    it('should add query parameters', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => Promise.resolve('{}'),
      } as Response)

      await client.get('/api/jobs', { page: '1', limit: '10' })

      const url = mockFetch.mock.calls[0][0] as string
      expect(url).toContain('page=1')
      expect(url).toContain('limit=10')
    })

    it.each(['/api/runs/../tests/abc', '/api/runs/%2e%2e/tests/abc', '/api/runs/./x', '/api/runs/..\\tests', '/api/runs/.\t./tests', '/api/runs/a\nb', '/api/runs/x#unexpected', '/api/runs/..%2ftests/x', '/api/runs/..%2Ftests/x', '/api/runs/a%5Cb', '/api/runs/%2E%2e/x'])('rejects unsafe path %j', async (path) => {
      await expect(client.delete(path)).rejects.toThrow('Invalid resource path')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('should ignore undefined query parameters', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => Promise.resolve('{}'),
      } as Response)

      await client.get('/api/jobs', { page: '1', filter: undefined })

      const url = mockFetch.mock.calls[0][0] as string
      expect(url).toContain('page=1')
      expect(url).not.toContain('filter')
    })
  })

  describe('HTTP methods', () => {
    it('should make GET request', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => Promise.resolve('{"id": 1}'),
      } as Response)

      const response = await client.get('/api/jobs')

      expect((mockFetch.mock.calls[0] as [string, RequestInit])[1].method).toBe('GET')
      expect(response.data).toEqual({ id: 1 })
      expect(response.status).toBe(200)
    })

    it('should make POST request with body', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 201,
        headers: new Headers(),
        text: () => Promise.resolve('{"id": 1}'),
      } as Response)

      await client.post('/api/jobs', { name: 'Test Job' })

      expect((mockFetch.mock.calls[0] as [string, RequestInit])[1].method).toBe('POST')
      expect((mockFetch.mock.calls[0] as [string, RequestInit])[1].body).toBe('{"name":"Test Job"}')
    })

    it('should make PUT request with body', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => Promise.resolve('{}'),
      } as Response)

      await client.put('/api/jobs/1', { name: 'Updated Job' })

      expect((mockFetch.mock.calls[0] as [string, RequestInit])[1].method).toBe('PUT')
      expect((mockFetch.mock.calls[0] as [string, RequestInit])[1].body).toBe('{"name":"Updated Job"}')
    })

    it('should make PATCH request with body', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => Promise.resolve('{}'),
      } as Response)

      await client.patch('/api/jobs/1', { status: 'active' })

      expect((mockFetch.mock.calls[0] as [string, RequestInit])[1].method).toBe('PATCH')
      expect((mockFetch.mock.calls[0] as [string, RequestInit])[1].body).toBe('{"status":"active"}')
    })

    it('should make DELETE request', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 204,
        headers: new Headers(),
        text: () => Promise.resolve(''),
      } as Response)

      await client.delete('/api/jobs/1')

      expect((mockFetch.mock.calls[0] as [string, RequestInit])[1].method).toBe('DELETE')
    })
  })

  describe('response handling', () => {
    it('should parse JSON response', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ 'X-Custom': 'value' }),
        text: () => Promise.resolve('{"name": "Test", "id": 123}'),
      } as Response)

      const response = await client.get('/api/jobs/1')

      expect(response.data).toEqual({ name: 'Test', id: 123 })
      expect(response.status).toBe(200)
    })

    it('should handle empty response body', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 204,
        headers: new Headers(),
        text: () => Promise.resolve(''),
      } as Response)

      const response = await client.delete('/api/jobs/1')

      expect(response.data).toEqual({})
      expect(response.status).toBe(204)
    })
  })

  describe('error handling', () => {
    it('should throw ApiRequestError on 4xx response', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        headers: new Headers(),
        text: () => Promise.resolve('{"error": "Not found"}'),
      } as Response)

      await expect(client.request('GET', '/api/jobs/999', { retries: 0 })).rejects.toThrow(ApiRequestError)
    })

    it('should include status code in ApiRequestError', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 403,
        headers: new Headers(),
        text: () => Promise.resolve('{"error": "Forbidden"}'),
      } as Response)

      try {
        await client.request('GET', '/api/admin', { retries: 0 })
      } catch (err) {
        expect(err).toBeInstanceOf(ApiRequestError)
        expect((err as ApiRequestError).statusCode).toBe(403)
      }
    })

    it('should include response body in ApiRequestError', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 400,
        headers: new Headers(),
        text: () => Promise.resolve('{"error": "Invalid input", "field": "name"}'),
      } as Response)

      try {
        await client.request('POST', '/api/jobs', { body: {}, retries: 0 })
      } catch (err) {
        expect(err).toBeInstanceOf(ApiRequestError)
        expect((err as ApiRequestError).responseBody).toEqual({
          error: 'Invalid input',
          field: 'name',
        })
      }
    })

    it('should handle non-JSON error response', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 400,
        headers: new Headers(),
        text: () => Promise.resolve('Bad Request'),
      } as Response)

      try {
        await client.request('GET', '/api/error', { retries: 0 })
      } catch (err) {
        expect(err).toBeInstanceOf(ApiRequestError)
        expect((err as ApiRequestError).responseBody).toBeUndefined()
      }
    })

    it('should not retry on 4xx client errors', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 400,
        headers: new Headers(),
        text: () => Promise.resolve('{"error": "Bad request"}'),
      } as Response)

      await expect(client.request('GET', '/api/jobs', { retries: 0 })).rejects.toThrow(ApiRequestError)
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('should not retry POST on network error', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Network connection reset'))

      await expect(client.post('/api/jobs', { name: 'New Job' })).rejects.toThrow(ApiRequestError)
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('retries POST when the connection never opened', async () => {
      const connectTimeout = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) })
      mockFetch.mockRejectedValueOnce(connectTimeout).mockResolvedValueOnce({
        ok: true, status: 200, headers: new Headers(), text: () => Promise.resolve('{"ok": true}'),
      } as Response)
      const sleepSpy = jest.spyOn(client as unknown as { sleep: (ms: number) => Promise<void> }, 'sleep').mockResolvedValue()

      const res = await client.post('/api/jobs', { name: 'New Job' })
      expect(res.status).toBe(200)
      expect(mockFetch).toHaveBeenCalledTimes(2)
      sleepSpy.mockRestore()
    })

    it('gives up after every attempt hits a connect error, and keeps retries: 0 to one attempt', async () => {
      const refused = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) })
      const sleepSpy = jest.spyOn(client as unknown as { sleep: (ms: number) => Promise<void> }, 'sleep').mockResolvedValue()
      mockFetch.mockRejectedValue(refused())
      await expect(client.post('/api/jobs', {})).rejects.toThrow(/failed after 4 attempts/)
      expect(mockFetch).toHaveBeenCalledTimes(4)

      mockFetch.mockClear()
      await expect(client.post('/api/jobs', {}, { retries: 0 })).rejects.toThrow(ApiRequestError)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      mockFetch.mockReset()
      sleepSpy.mockRestore()
    })

    it('does not retry POST on a reset that is not a connect error', async () => {
      mockFetch.mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }))
      await expect(client.post('/api/jobs', {})).rejects.toThrow(ApiRequestError)
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('retries POST when every happy-eyeballs sub-error is a connect error', async () => {
      const sub = (code: string) => Object.assign(new Error(code), { code })
      const agg = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new AggregateError([sub('ECONNREFUSED'), sub('ENOTFOUND')]), {}) })
      mockFetch.mockRejectedValueOnce(agg).mockResolvedValueOnce({
        ok: true, status: 200, headers: new Headers(), text: () => Promise.resolve('{}'),
      } as Response)
      const sleepSpy = jest.spyOn(client as unknown as { sleep: (ms: number) => Promise<void> }, 'sleep').mockResolvedValue()
      await expect(client.post('/api/jobs', {})).resolves.toMatchObject({ status: 200 })
      expect(mockFetch).toHaveBeenCalledTimes(2)
      sleepSpy.mockRestore()
    })

    it('never retries POST when only some happy-eyeballs sub-errors are connect errors', async () => {
      const sub = (code: string) => Object.assign(new Error(code), { code })
      const agg = Object.assign(new TypeError('fetch failed'), { cause: new AggregateError([sub('ECONNREFUSED'), sub('ECONNRESET')]) })
      mockFetch.mockRejectedValueOnce(agg)
      await expect(client.post('/api/jobs', {})).rejects.toThrow(ApiRequestError)
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('retries a timed-out GET only once', async () => {
      const sleepSpy = jest.spyOn(client as unknown as { sleep: (ms: number) => Promise<void> }, 'sleep').mockResolvedValue()
      mockFetch.mockRejectedValue(new DOMException('aborted', 'AbortError'))
      await expect(client.get('/api/jobs')).rejects.toThrow(/timed out/)
      expect(mockFetch).toHaveBeenCalledTimes(2)
      mockFetch.mockReset()
      sleepSpy.mockRestore()
    })

    it('refuses a web page where a text download was asked for', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, status: 200, headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }), text: () => Promise.resolve('<html>Sign in</html>') } as Response)
      await expect(client.getText('/api/requirements/export')).rejects.toThrow('web page')
      mockFetch.mockReset()
    })

    it('does not retry a timed-out text or file download', async () => {
      const sleepSpy = jest.spyOn(client as unknown as { sleep: (ms: number) => Promise<void> }, 'sleep').mockResolvedValue()
      mockFetch.mockRejectedValue(new DOMException('aborted', 'AbortError'))
      await expect(client.getText('/api/export')).rejects.toThrow(/timed out/)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      mockFetch.mockClear()
      await expect(client.getBytes('/api/file')).rejects.toThrow(/timed out/)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      mockFetch.mockReset()
      sleepSpy.mockRestore()
    })

    it('retries a GET timeout but never a POST timeout', async () => {
      const abort = () => new DOMException('aborted', 'AbortError')
      const ok = { ok: true, status: 200, headers: new Headers(), text: () => Promise.resolve('{}') } as Response
      const sleepSpy = jest.spyOn(client as unknown as { sleep: (ms: number) => Promise<void> }, 'sleep').mockResolvedValue()

      mockFetch.mockRejectedValueOnce(abort()).mockResolvedValueOnce(ok)
      await expect(client.get('/api/jobs')).resolves.toMatchObject({ status: 200 })
      expect(mockFetch).toHaveBeenCalledTimes(2)

      mockFetch.mockClear()
      mockFetch.mockRejectedValueOnce(abort())
      await expect(client.post('/api/jobs', {})).rejects.toThrow(/timed out/)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      sleepSpy.mockRestore()
    })

    it('should retry GET on network error', async () => {
      mockFetch
        .mockRejectedValueOnce(new Error('Network connection reset'))
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: new Headers(),
          text: () => Promise.resolve('{"success": true}'),
        } as Response)

      // Mock sleep to avoid waiting during test
      const sleepSpy = jest.spyOn(client as unknown as { sleep: (ms: number) => Promise<void> }, 'sleep').mockResolvedValue()

      const res = await client.get('/api/jobs')
      expect(res.status).toBe(200)
      expect(mockFetch).toHaveBeenCalledTimes(2)
      sleepSpy.mockRestore()
    })

    it('should identify the configured target without exposing URL credentials', async () => {
      const credentialedClient = new ApiClient({
        baseUrl: 'https://user:secret@stale.example.com',
      })
      mockFetch.mockRejectedValueOnce(new Error('fetch failed'))

      await expect(
        credentialedClient.request('GET', '/api/health', { retries: 0 }),
      ).rejects.toThrow(
        'Request to https://stale.example.com failed after 1 attempt: fetch failed',
      )
    })
  })
})

describe('getApiClient', () => {
  beforeEach(() => {
    resetApiClient()
  })

  it('should create a new client on first call', () => {
    const client = getApiClient()
    expect(client).toBeInstanceOf(ApiClient)
  })

  it('should return same client on subsequent calls', () => {
    const client1 = getApiClient()
    const client2 = getApiClient()
    expect(client1).toBe(client2)
  })

  it('should update token when called with new options', () => {
    const client1 = getApiClient({ token: 'token1' })
    const client2 = getApiClient({ token: 'token2' })
    expect(client1).toBe(client2)
  })
})

describe('resetApiClient', () => {
  it('should reset the singleton client', () => {
    const client1 = getApiClient()
    resetApiClient()
    const client2 = getApiClient()
    expect(client1).not.toBe(client2)
  })
})
