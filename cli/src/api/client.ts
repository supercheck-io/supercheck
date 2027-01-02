import { assertSafeApiPath, isTokenSafeUrl } from '../utils/api-url.js'
import { ApiRequestError, CLIError, ExitCode, TimeoutError, networkErrorMessage } from '../utils/errors.js'
import { logger } from '../utils/logger.js'
import { CLI_VERSION } from '../version.js'
import { getProxyAgent as getSharedProxyAgent, clearProxyAgents, getProxyEnv } from '../utils/proxy.js'

export { clearProxyAgents }

const DEFAULT_BASE_URL = 'https://app.supercheck.io'
const DEFAULT_TIMEOUT_MS = 30_000
const MAX_RETRIES = 3
const RETRY_BACKOFF_MS = 1_000
const MAX_RETRY_AFTER_SECONDS = 60
// A timed-out read is retried once: more would leave a black-holed endpoint hanging for minutes.
const MAX_TIMEOUT_RETRIES = 1
// Failures before the request was sent, so retrying any method cannot duplicate a write.
const CONNECT_PHASE_CODES = new Set(['UND_ERR_CONNECT_TIMEOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'])

function isConnectPhaseError(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== 'object' || depth > 5) return false
  const { code, cause, errors } = error as { code?: unknown; cause?: unknown; errors?: unknown[] }
  if (typeof code === 'string' && CONNECT_PHASE_CODES.has(code)) return true
  // An AggregateError counts only when every attempt failed before sending (e.g. each resolved address refused).
  if (Array.isArray(errors) && errors.length > 0) return errors.every((e) => isConnectPhaseError(e, depth + 1))
  return isConnectPhaseError(cause, depth + 1)
}

/** How long a 429 waits for the server's reason. */
const RATE_LIMIT_BODY_MS = 1000
/** The reason is a short JSON object; anything larger is a proxy page. */
const RATE_LIMIT_BODY_BYTES = 64 * 1024

/** A JSON error body, or undefined: HTML/proxy diagnostics are untrusted and may contain credentials or huge documents. */
function parseJsonBody(text: string): unknown {
  try { return JSON.parse(text) } catch { return undefined }
}

export interface ApiClientOptions {
  baseUrl?: string
  token?: string
  timeout?: number
  proxy?: string
}

export interface ApiResponse<T = unknown> {
  data: T
  status: number
  headers: Headers
}

export interface PaginatedResponse<T = unknown> {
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

export class ApiClient {
  private baseUrl: string
  private token: string | null
  private timeout: number
  private proxy: string | null

  constructor(options: ApiClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '')
    this.token = options.token ?? null
    this.timeout = options.timeout ?? DEFAULT_TIMEOUT_MS
    this.proxy = options.proxy ?? null
  }

  getBaseUrl(): string { const url = new URL(this.baseUrl); return url.origin + url.pathname.replace(/\/$/, '') }

  setToken(token: string): void {
    this.token = token
  }

  setBaseUrl(url: string): void {
    this.baseUrl = url.replace(/\/$/, '')
  }

  setTimeout(timeout: number): void {
    this.timeout = timeout
  }

  setProxy(proxy: string | null): void {
    this.proxy = proxy
  }

  private buildHeaders(extraHeaders?: Record<string, string>): Headers {
    const headers = new Headers({
      'Content-Type': 'application/json',
      'User-Agent': `supercheck-cli/${CLI_VERSION}`,
      ...extraHeaders,
    })

    if (this.token) {
      headers.set('Authorization', `Bearer ${this.token}`)
    }

    return headers
  }

  private buildUrl(path: string, params?: Record<string, string | number | boolean | undefined>): string {
    assertSafeApiPath(path)
    const url = new URL(`${this.baseUrl}${path}`)
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) {
          url.searchParams.set(key, String(value))
        }
      }
    }
    return url.toString()
  }

  /**
   * Execute an HTTP request with retries, timeout, and rate limit handling.
   *
   * Retry policy:
   * - 429 (rate limit): retried for all methods (with Retry-After header)
   * - 5xx (server error): retried only for idempotent methods (GET, PUT, DELETE, HEAD, OPTIONS)
   * - Network errors: retried only for idempotent methods
   * - Connect-phase failures (connect timeout, refused, DNS): retried for every method, because no request bytes were sent
   * - Timeouts: retried once, only for GET, HEAD and OPTIONS (the server may still be running a slow write), and
   *   never for text or binary downloads, which are large and already had the full timeout
   * - POST and PATCH are NOT retried on 5xx/other network errors to prevent duplicate mutations
   */
  async request<T = unknown>(
    method: string,
    path: string,
    options?: {
      body?: unknown
      params?: Record<string, string | number | boolean | undefined>
      headers?: Record<string, string>
      retries?: number
      /** Per-request timeout in ms; overrides the client default. */
      timeout?: number
      /** Return the raw response text as `data` instead of parsing JSON (e.g. CSV exports). */
      text?: boolean
      /** Return the raw response bytes as `data` (byte-exact file downloads). */
      binary?: boolean
    },
  ): Promise<ApiResponse<T>> {
    const url = this.buildUrl(path, options?.params)
    const parsedUrl = new URL(url)
    if (this.token && !isTokenSafeUrl(url)) {
      throw new CLIError(`Refusing to send the API token to ${parsedUrl.origin}: use https, or http only for localhost/127.0.0.1, and no credentials in the URL.`, ExitCode.ConfigError)
    }
    // Show only the origin in connection errors. This helps users spot a stale
    // configured target without exposing URL credentials, paths, or query data.
    const targetOrigin = parsedUrl.origin
    const headers = this.buildHeaders(options?.headers)
    // Multipart bodies need fetch to set the boundary-bearing Content-Type itself.
    if (options?.body instanceof FormData) headers.delete('Content-Type')
    const maxRetries = options?.retries ?? MAX_RETRIES
    const timeout = options?.timeout ?? this.timeout
    const attemptCount = maxRetries + 1
    const attemptLabel = `${attemptCount} ${attemptCount === 1 ? 'attempt' : 'attempts'}`

    // Only retry idempotent methods on server errors and network failures.
    // POST and PATCH are non-idempotent — retrying them risks duplicate creates/triggers/deletes.
    const upperMethod = method.toUpperCase()
    const isIdempotent = ['GET', 'PUT', 'DELETE', 'HEAD', 'OPTIONS'].includes(upperMethod)

    let lastError: Error | null = null
    let failedAttempt = false // a 5xx or network error may mean the server already ran the request

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let timeoutId: ReturnType<typeof setTimeout> | null = null
      try {
        const controller = new AbortController()
        timeoutId = setTimeout(() => controller.abort(), timeout)

        // Use explicitly-set proxy, otherwise resolve from env vars (NO_PROXY-aware)
        const proxy = this.proxy || getProxyEnv(parsedUrl)
        const fetchOptions: RequestInit & { dispatcher?: unknown } = {
          method,
          headers,
          body: options?.body instanceof FormData ? options.body : options?.body ? JSON.stringify(options.body) : undefined,
          signal: controller.signal,
        }

        if (proxy) {
          fetchOptions.dispatcher = getSharedProxyAgent(proxy)
        }

        const response = await fetch(url, fetchOptions)


        // Rate limit handling
        if (response.status === 429) {
          const retryAfter = response.headers.get('Retry-After')
          const parsedSeconds = retryAfter ? Number(retryAfter) : NaN
          // A longer wait would hang the command: fail now and let the hint tell the user when to retry.
          if (attempt >= maxRetries || parsedSeconds > MAX_RETRY_AFTER_SECONDS) {
            const hint = Number.isFinite(parsedSeconds) && parsedSeconds > 0 ? ` Retry in ${Math.ceil(parsedSeconds)}s.` : ''
            throw new ApiRequestError(
              `Rate limited${attempt >= maxRetries ? ` after ${attemptLabel}` : ''}: ${method} ${path}.${hint}`,
              429,
              // The server's reason: which limit was reached, and what still works.
              parseJsonBody(await this.readShortBody(response, controller)),
            )
          }

          const waitMs = Number.isFinite(parsedSeconds) && parsedSeconds > 0
            ? parsedSeconds * 1000
            : RETRY_BACKOFF_MS * Math.pow(2, attempt)

          logger.warn(`Rate limited. Retrying in ${Math.round(waitMs / 1000)}s...`)
          await this.sleep(waitMs)
          continue
        }

        // Server error — retry only for idempotent methods
        if (response.status >= 500 && attempt < maxRetries && isIdempotent) {
          const waitMs = RETRY_BACKOFF_MS * Math.pow(2, attempt)
          failedAttempt = true
          logger.debug(`Server error ${response.status}. Retrying in ${waitMs}ms...`)
          await this.sleep(waitMs)
          continue
        }

        if (options?.binary && response.ok) return { data: new Uint8Array(await response.arrayBuffer()) as T, status: response.status, headers: response.headers }
        // Read response body as text first to safely handle empty/non-JSON responses (e.g. 204 No Content)
        const text = await response.text()

        // A DELETE retried after a failed attempt may find the resource already gone: the goal is met.
        if (upperMethod === 'DELETE' && failedAttempt && response.status === 404) {
          return { data: {} as T, status: response.status, headers: response.headers }
        }

        // Client error — don't retry
        if (!response.ok) {
          throw new ApiRequestError(
            `API request failed: ${method} ${path} → ${response.status}`,
            response.status,
            parseJsonBody(text),
          )
        }

        // A sign-in page of a proxy must not end up in the user's file.
        if (options?.text && response.headers.get('content-type')?.includes('text/html')) {
          throw new ApiRequestError(`Unexpected web page from ${targetOrigin}: ${method} ${path}`, response.status)
        }
        if (options?.text) return { data: text as T, status: response.status, headers: response.headers }

        let data: T
        try { data = text ? JSON.parse(text) as T : {} as T } catch {
          throw new ApiRequestError(`Invalid JSON response from ${targetOrigin}: ${method} ${path}`, response.status)
        }

        return {
          data,
          status: response.status,
          headers: response.headers,
        }
      } catch (err) {
        if (err instanceof ApiRequestError) throw err

        if (err instanceof DOMException && err.name === 'AbortError') {
          if (
            ['GET', 'HEAD', 'OPTIONS'].includes(upperMethod) && !options?.text && !options?.binary &&
            attempt < Math.min(maxRetries, MAX_TIMEOUT_RETRIES)
          ) {
            logger.debug(`Request to ${targetOrigin} timed out. Retrying...`)
            await this.sleep(RETRY_BACKOFF_MS * Math.pow(2, attempt))
            continue
          }
          throw new TimeoutError(`Request to ${targetOrigin} timed out after ${timeout}ms: ${method} ${path}`)
        }

        lastError = err as Error
        failedAttempt = true

        // Non-idempotent methods (POST, PATCH) must NOT be retried on network errors to prevent duplicate mutations
        if (!isIdempotent && !isConnectPhaseError(err)) {
          throw new ApiRequestError(
            `Request to ${targetOrigin} failed: ${networkErrorMessage(err)}`,
          )
        }

        if (attempt < maxRetries) {
          const waitMs = RETRY_BACKOFF_MS * Math.pow(2, attempt)
          logger.debug(`Network error reaching ${targetOrigin}: ${networkErrorMessage(err)}. Retrying in ${waitMs}ms...`)
          await this.sleep(waitMs)
        }
      } finally {
        if (timeoutId !== null) clearTimeout(timeoutId)
      }
    }

    throw new ApiRequestError(
      `Request to ${targetOrigin} failed after ${attemptLabel}: ${networkErrorMessage(lastError)}`,
    )
  }

  async get<T = unknown>(
    path: string,
    params?: Record<string, string | number | boolean | undefined>,
  ): Promise<ApiResponse<T>> {
    return this.request<T>('GET', path, { params })
  }

  /** GET a non-JSON body (e.g. CSV) as text. */
  async getText(path: string, params?: Record<string, string | number | boolean | undefined>): Promise<ApiResponse<string>> {
    return this.request<string>('GET', path, { params, text: true })
  }

  /** GET a file body as raw bytes. */
  async getBytes(path: string): Promise<ApiResponse<Uint8Array>> {
    return this.request<Uint8Array>('GET', path, { binary: true })
  }

  async post<T = unknown>(
    path: string,
    body?: unknown,
    options?: { timeout?: number; retries?: number },
  ): Promise<ApiResponse<T>> {
    return this.request<T>('POST', path, { body, ...options })
  }

  async put<T = unknown>(path: string, body?: unknown, options?: { retries?: number }): Promise<ApiResponse<T>> {
    return this.request<T>('PUT', path, { body, ...options })
  }

  async patch<T = unknown>(path: string, body?: unknown): Promise<ApiResponse<T>> {
    return this.request<T>('PATCH', path, { body })
  }

  async delete<T = unknown>(path: string, body?: unknown): Promise<ApiResponse<T>> {
    return this.request<T>('DELETE', path, { body })
  }

  /** A 429's body, or an empty text when it is slow or large: the status and headers already say enough to fail now. */
  private async readShortBody(response: Response, controller: AbortController): Promise<string> {
    const timer = setTimeout(() => controller.abort(), RATE_LIMIT_BODY_MS)
    try {
      const reader = response.body?.getReader()
      if (!reader) return ''
      const chunks: Uint8Array[] = []
      let size = 0
      for (let read = await reader.read(); !read.done; read = await reader.read()) {
        size += read.value.byteLength
        if (size > RATE_LIMIT_BODY_BYTES) {
          await reader.cancel()
          return ''
        }
        chunks.push(read.value)
      }
      return Buffer.concat(chunks).toString('utf8')
    } catch {
      return ''
    } finally {
      clearTimeout(timer)
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
}

let defaultClient: ApiClient | null = null

/**
 * Get or create the default API client singleton.
 * If options are provided and a client already exists, the token and baseUrl
 * are updated to reflect the caller's intent (e.g., after login).
 */
export function getApiClient(options?: ApiClientOptions): ApiClient {
  if (!defaultClient) {
    defaultClient = new ApiClient(options)
  } else if (options) {
    if (options.token !== undefined) defaultClient.setToken(options.token)
    if (options.baseUrl !== undefined) defaultClient.setBaseUrl(options.baseUrl)
    if (options.timeout !== undefined) defaultClient.setTimeout(options.timeout)
    if (options.proxy !== undefined) defaultClient.setProxy(options.proxy)
  }
  return defaultClient
}

/**
 * Reset the default API client (useful for testing).
 */
export function resetApiClient(): void {
  defaultClient = null
}
