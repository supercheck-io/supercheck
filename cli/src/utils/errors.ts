/**
 * Standard CLI exit codes.
 *
 * 0 — Success
 * 1 — General error
 * 2 — Authentication error
 * 3 — Configuration error
 * 4 — Network / API error
 * 5 — Timeout
 */
export enum ExitCode {
  Success = 0,
  GeneralError = 1,
  AuthError = 2,
  ConfigError = 3,
  ApiError = 4,
  Timeout = 5,
  Interrupted = 130,
}

export class CLIError extends Error {
  public readonly exitCode: ExitCode

  constructor(message: string, exitCode: ExitCode = ExitCode.GeneralError, public readonly details?: unknown) {
    super(message)
    this.name = 'CLIError'
    this.exitCode = exitCode
  }
}

export class AuthenticationError extends CLIError {
  constructor(message: string) {
    super(message, ExitCode.AuthError)
    this.name = 'AuthenticationError'
  }
}

export class ConfigurationError extends CLIError {
  constructor(message: string) {
    super(message, ExitCode.ConfigError)
    this.name = 'ConfigurationError'
  }
}

export class ApiRequestError extends CLIError {
  public readonly statusCode?: number
  public readonly responseBody?: unknown
  /** The rejected credential was a job's trigger key, not the CLI token. */
  public triggerKey?: boolean

  constructor(message: string, statusCode?: number, responseBody?: unknown) {
    // A rejected credential is an auth failure on every command, not just the ones that check for it.
    super(message, statusCode === 401 ? ExitCode.AuthError : ExitCode.ApiError)
    this.name = 'ApiRequestError'
    this.statusCode = statusCode
    this.responseBody = responseBody
  }
}

export class TimeoutError extends CLIError {
  constructor(message: string) {
    super(message, ExitCode.Timeout)
    this.name = 'TimeoutError'
  }
}

export class ConfigNotFoundError extends CLIError {
  constructor(message: string = 'No supercheck.config.ts found. Run `supercheck init` to create one.') {
    super(message, ExitCode.ConfigError)
    this.name = 'ConfigNotFoundError'
  }
}

/** Keep network diagnostics useful without copying addresses or request credentials. */
export function networkErrorMessage(error: unknown): string {
  const codes = new Set<string>()
  const visit = (value: unknown, depth = 0): void => {
    if (!value || typeof value !== 'object' || depth > 5) return
    const record = value as { code?: unknown; cause?: unknown; errors?: unknown[] }
    if (typeof record.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(record.code)) codes.add(record.code)
    visit(record.cause, depth + 1)
    if (Array.isArray(record.errors)) for (const child of record.errors) visit(child, depth + 1)
  }
  visit(error)
  const message = error instanceof Error ? error.message : String(error)
  return codes.size ? `${message} (${[...codes].join(', ')})` : message
}

export const TRIGGER_KEY_HINT = 'The trigger key was rejected: it is expired, disabled, revoked or belongs to another job. Set SUPERCHECK_TRIGGER_KEY to an active trigger key of this job.'
export const AUTH_HINT = 'Run `supercheck login --reauth` to sign in again (or set a valid SUPERCHECK_TOKEN).'
/** One recovery line for a rejected credential; JSON mode carries the same advice in nextActions. */
export function authHint(error: unknown): string | null {
  if (!(error instanceof ApiRequestError) || error.statusCode !== 401) return null
  if (error.triggerKey) return TRIGGER_KEY_HINT
  // A set SUPERCHECK_TOKEN outranks any stored login, so re-running login would not help.
  return process.env.SUPERCHECK_TOKEN
    ? 'SUPERCHECK_TOKEN is set and was rejected; browser login cannot override it. Replace it with a valid CLI token or unset it.'
    : AUTH_HINT
}

/** A 404 without a JSON error means the server predates the route, not that the resource is missing. */
export async function withRouteCheck<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    const body = error instanceof ApiRequestError ? error.responseBody : undefined
    const hasJsonError = typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string'
    if (error instanceof ApiRequestError && error.statusCode === 404 && !hasJsonError) {
      throw new CLIError('This command requires a newer Supercheck server. Upgrade the server and try again.', ExitCode.ApiError)
    }
    // A 402 carries the server's own words (plan required); show them as the message, keeping the body for the error code.
    if (error instanceof ApiRequestError && error.statusCode === 402 && hasJsonError) {
      throw new ApiRequestError((body as { error: string }).error, 402, body)
    }
    throw error
  }
}
