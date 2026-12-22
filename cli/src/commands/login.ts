import { Command } from 'commander'
import {
  setCredentials,
  clearAuth,
  getToken,
  getStoredToken,
  getStoredBaseUrl,
  getPersistedBaseUrl,
  validateTokenFormat,
} from '../auth/store.js'
import { getApiClient } from '../api/client.js'
import { logger } from '../utils/logger.js'
import { ApiRequestError, AUTH_HINT, CLIError, ExitCode } from '../utils/errors.js'
import { safeTokenPreview } from '../utils/resources.js'
import { withSpinner } from '../utils/spinner.js'
import { getOutputFormat } from '../output/formatter.js'
import { getResolvedConfigBaseUrl } from '../api/authenticated-client.js'
import pc from '../utils/colors.js'

export const loginCommand = new Command('login')
  .description('Authenticate with Supercheck')
  .option('--token <token>', 'Provide a CLI token directly (for CI/CD)')
  .option('--url <url>', 'Supercheck API URL (for self-hosted instances)')
  .option('--reauth', 'Start a new browser login even if you are already signed in')
  .option('--no-browser', 'Print the login URL and code without opening a browser')
  .option('--wait', 'Wait for browser approval instead of returning immediately (default in interactive terminals)')
  .option('--timeout <seconds>', 'With --wait: give up after this many seconds', '900')
  .action(async (options: { token?: string; url?: string; reauth?: boolean; browser?: boolean; wait?: boolean; timeout?: string }) => {
    if (options.token !== undefined) {
      const token = options.token.trim()
      if (!validateTokenFormat(token)) {
        throw new CLIError(
          'TOKEN_INVALID: `supercheck login` requires a CLI token (sck_live_* or sck_test_*). Trigger keys (sck_trigger_* / job_*) are only for `supercheck job trigger` via SUPERCHECK_TRIGGER_KEY.',
          ExitCode.AuthError,
        )
      }

      const baseUrl = options.url ?? getStoredBaseUrl() ?? getResolvedConfigBaseUrl() ?? 'https://app.supercheck.io'
      let target: URL
      try { target = new URL(baseUrl) } catch { throw new CLIError('Invalid API URL. Expected an http:// or https:// URL.', ExitCode.ConfigError) }
      if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new CLIError('Invalid API URL. Use HTTP(S) without embedded credentials.', ExitCode.ConfigError)
      // Verify and persist the same target; read-only users need no token-management permission.
      const client = getApiClient({
        baseUrl,
        token,
      })

      try {
        // Verify token using a Bearer-auth-compatible endpoint
        await withSpinner(
          'Verifying token...',
          () => client.get('/api/context'),
          { successText: 'Token verified' },
        )
      } catch (error) {
        if (!(error instanceof ApiRequestError && [401, 403].includes(error.statusCode ?? 0))) throw error
        throw new CLIError(
          'Token verification failed. Please check your token and try again.',
          ExitCode.AuthError,
        )
      }

      // Token verified — now persist credentials
      setCredentials(token, baseUrl)

      const tokenPreview = safeTokenPreview(token)
      if (getOutputFormat() === 'json') logger.output(JSON.stringify({ authenticated: true, apiUrl: baseUrl }))
      logger.success('Authentication successful')
      logger.info(`  Token: ${tokenPreview}`)
      logger.info(`  API URL: ${baseUrl}`)
      return
    }

    // Browser (device) login. Loaded lazily so token-only flows never touch the device client.
    const { runDeviceLogin } = await import('./login-device.js')
    await runDeviceLogin(options)
  })

export const logoutCommand = new Command('logout')
  .description('Revoke the stored key and remove stored credentials. Tokens and trigger keys created with it keep working')
  .option('--keep-key', 'Remove stored credentials without revoking the key on the server')
  .action(async (options: { keepKey?: boolean }) => {
    const storedToken = getStoredToken()
    const hadStored = storedToken !== null
    let keyRevoked = false
    let kept: { tokens: number; triggerKeys: number } | undefined
    // Best effort: logout must still clear local credentials offline or when revocation fails.
    if (storedToken && !options.keepKey) {
      try {
        // Pair the token with the host it was stored for; env or project URL overrides must never receive it.
        const { data } = await getApiClient({ token: storedToken, baseUrl: getPersistedBaseUrl() ?? undefined })
          .delete<{ kept?: { tokens: number; triggerKeys: number } }>('/api/cli-tokens/current')
        keyRevoked = true
        kept = data?.kept
      } catch {
        // Reported below; the key may still be valid.
      }
    }
    clearAuth()
    // Only a *usable* environment credential counts (a malformed or trigger-key value is rejected by getToken).
    const envToken = getToken() !== null
    const keyNote = !hadStored || keyRevoked ? ''
      : options.keepKey ? 'The key was removed from this machine only. To invalidate it, revoke it under Organization → CLI Tokens.'
        : 'The key may still be valid. To invalidate it, revoke it under Organization → CLI Tokens.'
    const note = [envToken ? 'SUPERCHECK_TOKEN is still set in the environment' : '', keyNote].filter(Boolean).join('. ')
    if (getOutputFormat() === 'json') logger.output(JSON.stringify({ authenticated: envToken, removedStoredCredentials: hadStored, ...(hadStored ? { keyRevoked } : {}), ...(kept ? { kept } : {}), ...(note ? { note } : {}) }))
    logger.success(hadStored ? 'Logged out successfully. Stored credentials removed.' : 'No stored credentials were found.')
    if (keyNote) logger[options.keepKey ? 'info' : 'warn'](keyNote)
    if (kept && kept.tokens + kept.triggerKeys > 0) {
      // The revoked token is gone, so a later dashboard revoke of it cannot reach these; they must be revoked one by one.
      const parts = [
        kept.tokens > 0 ? `${kept.tokens} CLI token(s) under Organization → CLI Tokens` : '',
        kept.triggerKeys > 0 ? `${kept.triggerKeys} trigger key(s) in each job's CI/CD settings` : '',
      ].filter(Boolean)
      logger.info(`Left active: ${parts.join(' and ')}. Revoke them there if you no longer need them.`)
    }
    if (envToken) logger.warn('SUPERCHECK_TOKEN is still set in your environment and will keep being used. Unset it to finish signing out.')
  })

export const whoamiCommand = new Command('whoami')
  .description('Show current authentication context')
  .action(async () => {
    const token = getToken()
    if (!token) {
      throw new CLIError(
        process.env.SUPERCHECK_TOKEN?.trim() || getStoredToken()
          ? 'TOKEN_INVALID: The supplied credential is not a CLI token. Replace it or run `supercheck login --reauth`.'
          : 'Not authenticated. Run `supercheck login` to authenticate.',
        ExitCode.AuthError,
      )
    }

    const baseUrl = getStoredBaseUrl() ?? getResolvedConfigBaseUrl()
    const client = getApiClient({ token, baseUrl: baseUrl ?? undefined })

    try {
      const context = await withSpinner(
        'Fetching context...',
        async () => {
          const { data } = await client.get<{
            success: boolean
            user: { id: string; role: string }
            organization: { id: string; name: string | null; slug: string | null }
            project: { id: string; name: string; slug: string | null }
          }>('/api/context')
          return data
        },
        { successText: 'Context loaded' },
      )

      const tokenPreview = safeTokenPreview(token)

      // Token metadata is optional: project viewers cannot list API keys.
      let tokens: Array<{ start: string; name: string; createdByName: string | null; expiresAt: string | null; lastRequest: string | null }> = []
      try {
        const { data } = await client.get<{ tokens: typeof tokens }>('/api/cli-tokens')
        tokens = data.tokens ?? []
      } catch (error) {
        if (!(error instanceof ApiRequestError && error.statusCode === 403)) throw error
      }

      // Match the current token against the server's token list by prefix
      const activeToken = tokens.find((t) => t.start && token.startsWith(t.start.replace(/\.+$/, '')))

      // JSON output mode
      if (getOutputFormat() === 'json') {
        const jsonData: Record<string, unknown> = {
          user: activeToken?.createdByName ?? null,
          tokenName: activeToken?.name ?? null,
          tokenPreview,
          apiUrl: baseUrl ?? 'https://app.supercheck.io',
          expiresAt: activeToken?.expiresAt ?? null,
          lastUsed: activeToken?.lastRequest ?? null,
          userId: context.user.id,
          role: context.user.role,
          organization: context.organization,
          project: context.project,
        }
        logger.output(JSON.stringify(jsonData, null, 2))
        return
      }

      // The human report goes to stdout so it can be piped; quiet mode keeps it off stdout.
      const report = (message = ''): void => {
        if (getOutputFormat() === 'table') logger.output(message)
      }
      report()
      report(pc.bold(pc.cyan('Current Context')))
      report()
      if (activeToken?.createdByName && activeToken.createdByName !== '-') {
        report(`  User:    ${activeToken.createdByName}`)
      }
      if (activeToken?.name) {
        report(`  Token:   ${activeToken.name} (${tokenPreview})`)
      } else {
        report(`  Token:   ${tokenPreview}`)
      }
      report(`  API URL: ${baseUrl ?? 'https://app.supercheck.io'}`)
      report(`  Project: ${context.project.name} (${context.project.id})`)
      report(`  Role:    ${context.user.role}`)
      if (activeToken?.expiresAt) {
        report(`  Expires: ${activeToken.expiresAt}`)
      }
      if (activeToken?.lastRequest) {
        report(`  Last used: ${activeToken.lastRequest}`)
      }
      report()
    } catch (error) {
      if (!(error instanceof ApiRequestError && [401, 403].includes(error.statusCode ?? 0))) throw error
      throw new CLIError(
        `Failed to verify authentication. Your token may be expired or invalid.${(error as ApiRequestError).statusCode === 401 ? ` ${AUTH_HINT}` : ''}`,
        ExitCode.AuthError,
        // Lets the JSON error handler classify this like any other 401/403 (code, retryable, nextActions).
        { status: (error as ApiRequestError).statusCode },
      )
    }
  })
