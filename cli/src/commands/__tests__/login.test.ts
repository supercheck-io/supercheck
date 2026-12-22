import { jest, describe, it, expect, beforeEach } from '@jest/globals'

const get = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const remove = jest.fn<(...args: unknown[]) => Promise<{ data: unknown }>>()
const getClient = jest.fn<(...args: unknown[]) => { get: typeof get; delete: typeof remove }>(() => ({ get, delete: remove }))
const setCredentials = jest.fn()
const output = jest.fn()
let storedUrl: string | null = null
let storedToken: string | null = null
let defaultLoggedIn = true
const clearAuth = jest.fn()
const warn = jest.fn()
const info = jest.fn()
jest.unstable_mockModule('../../auth/store.js', () => ({
  // A usable environment token wins; otherwise the default fixture login exists until clearAuth removes it.
  getToken: () => (process.env.SUPERCHECK_TOKEN?.startsWith('sck_live_') ? process.env.SUPERCHECK_TOKEN : defaultLoggedIn ? 'sck_live_fixture' : null), getStoredBaseUrl: () => process.env.SUPERCHECK_URL ?? storedUrl, getPersistedBaseUrl: () => storedUrl,
  validateTokenFormat: () => true, setCredentials, clearAuth, getStoredToken: () => storedToken,
}))
jest.unstable_mockModule('../../api/client.js', () => ({ getApiClient: getClient }))
jest.unstable_mockModule('../../api/authenticated-client.js', () => ({ getResolvedConfigBaseUrl: () => 'https://config.example.com' }))
jest.unstable_mockModule('../../utils/logger.js', () => ({ logger: { output, info, success: jest.fn(), warn, newline: jest.fn(), header: jest.fn() } }))
jest.unstable_mockModule('../../utils/spinner.js', () => ({ withSpinner: async (_text: string, fn: () => Promise<unknown>) => fn() }))
jest.unstable_mockModule('../../utils/resources.js', () => ({ safeTokenPreview: () => 'sck_live_...' }))
let outputFormat = 'json'
jest.unstable_mockModule('../../output/formatter.js', () => ({ getOutputFormat: () => outputFormat }))
const { loginCommand, logoutCommand, whoamiCommand } = await import('../login.js')
const { ApiRequestError } = await import('../../utils/errors.js')
const { classifyError } = await import('../../utils/error-codes.js')

describe('CLI authentication', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    getClient.mockReturnValue({ get, delete: remove })
    remove.mockResolvedValue({ data: {} })
    storedUrl = 'https://supercheck.example.com'
    storedToken = null
    defaultLoggedIn = true
    outputFormat = 'json'
    clearAuth.mockImplementation(() => { storedToken = null; defaultLoggedIn = false })
    delete process.env.SUPERCHECK_TOKEN
    loginCommand.setOptionValue('url', undefined)
  })

  it('verifies and persists the same stored target when --url is omitted', async () => {
    get.mockResolvedValue({ data: { success: true } })
    await loginCommand.parseAsync(['node', 'login', '--token', 'sck_live_fixture'])
    expect(getClient).toHaveBeenCalledWith({ token: 'sck_live_fixture', baseUrl: storedUrl })
    expect(get).toHaveBeenCalledWith('/api/context')
    expect(setCredentials).toHaveBeenCalledWith('sck_live_fixture', storedUrl)
  })

  it('uses explicit --url ahead of the stored target', async () => {
    get.mockResolvedValue({ data: { success: true } })
    await loginCommand.parseAsync(['node', 'login', '--token', 'sck_live_fixture', '--url', 'https://explicit.example.com'])
    expect(getClient).toHaveBeenCalledWith({ token: 'sck_live_fixture', baseUrl: 'https://explicit.example.com' })
    expect(setCredentials).toHaveBeenCalledWith('sck_live_fixture', 'https://explicit.example.com')
  })

  it('uses config URL when no stored target exists', async () => {
    storedUrl = null
    get.mockResolvedValue({ data: { success: true } })
    await loginCommand.parseAsync(['node', 'login', '--token', 'sck_live_fixture'])
    expect(setCredentials).toHaveBeenCalledWith('sck_live_fixture', 'https://config.example.com')
  })

  it('preserves stored credentials when verification fails', async () => {
    get.mockRejectedValue(new ApiRequestError('Invalid token', 401))
    await expect(loginCommand.parseAsync(['node', 'login', '--token', 'sck_live_fixture'])).rejects.toThrow('Token verification failed')
    expect(setCredentials).not.toHaveBeenCalled()
  })

  it('whoami works for viewers without token-management permission', async () => {
    const context = { user: { id: 'u1', role: 'project_viewer' }, organization: { id: 'o1' }, project: { id: 'p1', name: 'Demo' } }
    get.mockResolvedValueOnce({ data: context }).mockRejectedValueOnce(new ApiRequestError('Forbidden', 403))
    await whoamiCommand.parseAsync(['node', 'whoami'])
    expect(JSON.parse(String(output.mock.calls[0][0]))).toMatchObject({ project: context.project, organization: context.organization, role: 'project_viewer', userId: 'u1', tokenName: null })
  })
  it('whoami prints the human context to stdout so it can be piped', async () => {
    outputFormat = 'table'
    const context = { user: { id: 'u1', role: 'project_viewer' }, organization: { id: 'o1', name: 'Org' }, project: { id: 'p1', name: 'Demo' } }
    get.mockResolvedValueOnce({ data: context }).mockRejectedValueOnce(new ApiRequestError('Forbidden', 403))
    await whoamiCommand.parseAsync(['node', 'whoami'])
    const stdout = output.mock.calls.flat().join('\n')
    expect(stdout).toContain('Current Context')
    expect(stdout).toContain('Project: Demo (p1)')
    expect(info.mock.calls.flat().join('\n')).not.toContain('Project:')
  })
  it('whoami prints nothing to stdout in quiet mode', async () => {
    outputFormat = 'quiet'
    const context = { user: { id: 'u1', role: 'project_viewer' }, organization: { id: 'o1' }, project: { id: 'p1', name: 'Demo' } }
    get.mockResolvedValueOnce({ data: context }).mockRejectedValueOnce(new ApiRequestError('Forbidden', 403))
    await whoamiCommand.parseAsync(['node', 'whoami'])
    expect(output).not.toHaveBeenCalled()
  })
  it('whoami adds a re-login hint when the token is rejected with 401', async () => {
    get.mockRejectedValue(new ApiRequestError('Unauthorized', 401))
    await expect(whoamiCommand.parseAsync(['node', 'whoami'])).rejects.toThrow('supercheck login --reauth')
  })
  it('whoami classifies a revoked key, rejected with 401, as TOKEN_INVALID', async () => {
    get.mockRejectedValue(new ApiRequestError('Unauthorized', 401))
    const error = await whoamiCommand.parseAsync(['node', 'whoami']).catch((e: unknown) => e)
    expect(classifyError(error, true)).toMatchObject({ code: 'TOKEN_INVALID' })
  })
  it('identifies a malformed supplied token instead of reporting missing authentication', async () => {
    defaultLoggedIn = false
    process.env.SUPERCHECK_TOKEN = 'not-a-cli-token'
    await expect(whoamiCommand.parseAsync(['node', 'whoami'])).rejects.toMatchObject({
      exitCode: 2, message: expect.stringMatching(/^TOKEN_INVALID:/),
    })
    expect(get).not.toHaveBeenCalled()
  })
  it('rejects invalid URLs before fetching or persisting credentials', async () => {
    await expect(loginCommand.parseAsync(['node', 'login', '--token', 'sck_live_fixture', '--url', 'not-a-url'])).rejects.toMatchObject({ exitCode: 3 })
    expect(get).not.toHaveBeenCalled()
    expect(setCredentials).not.toHaveBeenCalled()
  })

  it('preserves connection diagnostics instead of blaming the token', async () => {
    get.mockRejectedValue(new ApiRequestError('fetch failed (ETIMEDOUT)'))
    await expect(loginCommand.parseAsync(['node', 'login', '--token', 'sck_live_fixture'])).rejects.toMatchObject({ exitCode: 4, message: 'fetch failed (ETIMEDOUT)' })
    expect(setCredentials).not.toHaveBeenCalled()
  })

  it('emits structured login/logout results without copying the token', async () => {
    get.mockResolvedValue({ data: { success: true } })
    await loginCommand.parseAsync(['node', 'login', '--token', 'sck_live_fixture'])
    expect(JSON.parse(String(output.mock.calls[0][0]))).toEqual({ authenticated: true, apiUrl: storedUrl })
    await logoutCommand.parseAsync(['node', 'logout'])
    // `authenticated:false` is the stable part of the contract; the other fields are additive.
    expect(JSON.parse(String(output.mock.calls[1][0]))).toMatchObject({ authenticated: false })
    expect(output.mock.calls.join(' ')).not.toContain('sck_live_fixture')
  })


  describe('logout', () => {
    it('says that keys created with the token are kept', () => {
      expect(logoutCommand.description()).toMatch(/keep working/)
    })
    it('revokes the stored key before removing local credentials', async () => {
      storedToken = 'sck_live_stored'
      await logoutCommand.parseAsync(['node', 'logout'])
      expect(remove).toHaveBeenCalledWith('/api/cli-tokens/current')
      expect(clearAuth).toHaveBeenCalled()
      expect(JSON.parse(String(output.mock.calls[0][0]))).toMatchObject({ authenticated: false, removedStoredCredentials: true, keyRevoked: true })
      expect(warn.mock.calls.flat().join(' ')).not.toMatch(/may still be valid/)
    })
    it('says how many keys created with the token stay active and where to revoke them', async () => {
      storedToken = 'sck_live_stored'
      remove.mockResolvedValue({ data: { success: true, kept: { tokens: 2, triggerKeys: 1 } } })
      await logoutCommand.parseAsync(['node', 'logout'])
      expect(JSON.parse(String(output.mock.calls[0][0]))).toMatchObject({ keyRevoked: true, kept: { tokens: 2, triggerKeys: 1 } })
      expect(info.mock.calls.flat().join(' ')).toMatch(/2 CLI token\(s\) under Organization → CLI Tokens and 1 trigger key\(s\) in each job's CI\/CD settings/)
    })
    it('says nothing about kept keys when none were created', async () => {
      storedToken = 'sck_live_stored'
      remove.mockResolvedValue({ data: { success: true, kept: { tokens: 0, triggerKeys: 0 } } })
      await logoutCommand.parseAsync(['node', 'logout'])
      expect(info.mock.calls.flat().join(' ')).not.toMatch(/Left active/)
      expect(JSON.parse(String(output.mock.calls[0][0]))).toMatchObject({ kept: { tokens: 0, triggerKeys: 0 } })
    })
    it('names only the kinds of key it kept', async () => {
      storedToken = 'sck_live_stored'
      remove.mockResolvedValue({ data: { success: true, kept: { tokens: 2, triggerKeys: 0 } } })
      await logoutCommand.parseAsync(['node', 'logout'])
      const said = info.mock.calls.flat().join(' ')
      expect(said).toMatch(/Left active: 2 CLI token\(s\) under Organization → CLI Tokens\. /)
      expect(said).not.toMatch(/trigger key/)
    })
    it('leaves kept out of the JSON when the server does not report it', async () => {
      storedToken = 'sck_live_stored'
      await logoutCommand.parseAsync(['node', 'logout'])
      expect(JSON.parse(String(output.mock.calls[0][0]))).not.toHaveProperty('kept')
    })
    it('revokes against the persisted URL, ignoring SUPERCHECK_URL', async () => {
      storedToken = 'sck_live_stored'
      process.env.SUPERCHECK_URL = 'https://other.example.com'
      try { await logoutCommand.parseAsync(['node', 'logout']) } finally { delete process.env.SUPERCHECK_URL }
      expect(getClient).toHaveBeenCalledWith({ token: 'sck_live_stored', baseUrl: storedUrl })
    })
    it('still logs out, with a warning, when revocation fails', async () => {
      storedToken = 'sck_live_stored'
      remove.mockRejectedValue(new Error('offline'))
      await logoutCommand.parseAsync(['node', 'logout'])
      expect(clearAuth).toHaveBeenCalled()
      expect(JSON.parse(String(output.mock.calls[0][0]))).toMatchObject({ removedStoredCredentials: true, keyRevoked: false, note: expect.stringMatching(/may still be valid/) })
      expect(warn.mock.calls.flat().join(' ')).toMatch(/may still be valid.*Organization → CLI Tokens/)
    })
    it('--keep-key removes local credentials without asking the server', async () => {
      storedToken = 'sck_live_stored'
      await logoutCommand.parseAsync(['node', 'logout', '--keep-key'])
      expect(remove).not.toHaveBeenCalled()
      expect(clearAuth).toHaveBeenCalled()
      expect(JSON.parse(String(output.mock.calls[0][0]))).toMatchObject({ removedStoredCredentials: true, keyRevoked: false, note: expect.stringMatching(/from this machine only/) })
      expect(info.mock.calls.flat().join(' ')).toMatch(/removed from this machine only.*Organization → CLI Tokens/)
      expect(warn.mock.calls.flat().join(' ')).not.toMatch(/may still be valid/)
    })
    it('does not claim to have removed anything when nothing was stored', async () => {
      await logoutCommand.parseAsync(['node', 'logout'])
      expect(remove).not.toHaveBeenCalled()
      expect(JSON.parse(String(output.mock.calls[0][0]))).toMatchObject({ removedStoredCredentials: false })
      expect(warn.mock.calls.flat().join(' ')).not.toMatch(/may still be valid/)
    })
    it('does not claim to be authenticated because of an unusable SUPERCHECK_TOKEN value', async () => {
      process.env.SUPERCHECK_TOKEN = 'sck_trigger_not_a_cli_token'
      storedToken = 'sck_live_stored'
      await logoutCommand.parseAsync(['node', 'logout'])
      expect(JSON.parse(String(output.mock.calls[0][0]))).toMatchObject({ authenticated: false })
      expect(warn.mock.calls.flat().join(' ')).not.toMatch(/still set/)
      delete process.env.SUPERCHECK_TOKEN
    })
    it('warns when SUPERCHECK_TOKEN keeps the session alive', async () => {
      process.env.SUPERCHECK_TOKEN = 'sck_live_env'
      storedToken = 'sck_live_stored'
      await logoutCommand.parseAsync(['node', 'logout'])
      expect(JSON.parse(String(output.mock.calls[0][0]))).toMatchObject({ authenticated: true })
      expect(warn.mock.calls.flat().join(' ')).toMatch(/SUPERCHECK_TOKEN is still set/)
      delete process.env.SUPERCHECK_TOKEN
    })
  })
})
