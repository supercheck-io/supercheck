import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

let resources: Record<string, unknown> = {}
const messages: string[] = []
const log = (message: string) => messages.push(message)
jest.unstable_mockModule('../../api/authenticated-client.js', () => ({
  createAuthenticatedClient: () => ({
    getBaseUrl: () => 'https://app.supercheck.io',
    get: async (path: string) => ({ data: path === '/api/context'
      ? { organization: { id: 'org' }, project: { id: 'project' } }
      : resources[path] ?? [] }),
  }),
}))
jest.unstable_mockModule('../../utils/resources.js', () => ({
  fetchOnCallSchedules: async () => resources['/api/on-call/schedules'] ?? [],
  fetchEscalationPolicies: async () => resources['/api/on-call/policies'] ?? [],
  onCallScheduleToDefinition: (item: unknown) => item,
  escalationPolicyToDefinition: (item: unknown) => item,
  fetchAllPages: async (_client: unknown, path: string) => resources[path] ?? [],
  fetchRemoteRequirements: async () => resources['/api/requirements'] ?? [],
  fetchStatusPagesWithComponents: async () => resources['/api/status-pages'] ?? [],
}))
jest.unstable_mockModule('../../utils/spinner.js', () => ({
  withSpinner: async (_text: string, fn: () => Promise<unknown>) => fn(),
}))
jest.unstable_mockModule('../../utils/prompt.js', () => ({ confirmPrompt: async () => undefined }))
jest.unstable_mockModule('../../utils/package-manager.js', () => ({
  detectPackageManager: () => 'npm', ensurePackageJson: jest.fn(), installDependencies: jest.fn(),
}))
jest.unstable_mockModule('../../utils/logger.js', () => ({
  logger: { info: log, warn: log, success: log, error: log, header: log, output: log, debug: jest.fn(), newline: jest.fn() },
}))
const { pullCommand } = await import('../pull.js')
const { loadConfig } = await import('../../config/loader.js')
const formatter = await import('../../output/formatter.js')
const { monitorDefinitionSchema } = await import('../../config/schema.js')

const UNKNOWN_ID = '019a0000-0000-7000-8000-0000000000a1'
const KNOWN_ID = '019a0000-0000-7000-8000-0000000000a2'
let cwd: string
let cwdSpy: ReturnType<typeof jest.spyOn>
const output = () => messages.join('\n')

beforeEach(() => {
  cwd = mkdtempSync(resolve(tmpdir(), 'supercheck-pull-unsupported-'))
  cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(cwd)
  writeFileSync(resolve(cwd, 'package.json'), '{}')
  // The generated config imports defineConfig from @supercheck/cli; the CLI is not installed in the temp project.
  const shim = resolve(cwd, 'node_modules/@supercheck/cli')
  mkdirSync(shim, { recursive: true })
  writeFileSync(resolve(shim, 'package.json'), JSON.stringify({ name: '@supercheck/cli', version: '0.0.0', type: 'module', main: 'index.js' }))
  writeFileSync(resolve(shim, 'index.js'), 'export const defineConfig = (config) => config\n')
  resources = {}
  messages.length = 0
  for (const option of ['force', 'testsOnly', 'configOnly', 'dryRun']) pullCommand.setOptionValue(option, false)
})
afterEach(() => {
  cwdSpy.mockRestore()
  rmSync(cwd, { recursive: true, force: true })
})

describe('pull skips resources the config schema rejects', () => {
  it('skips an unknown monitor type, warns with its name, id and type, and writes a config diff/deploy accept', async () => {
    resources['/api/monitors'] = [
      { id: UNKNOWN_ID, name: 'Time machine', type: 'time_machine' },
      { id: KNOWN_ID, name: 'Website', type: 'website' },
    ]
    await pullCommand.parseAsync(['node', 'pull', '--config-only', '--force'])

    const text = readFileSync(resolve(cwd, 'supercheck.config.ts'), 'utf-8')
    expect(text).not.toContain('time_machine')
    expect(text).toContain('Website')
    expect(output()).toContain('Time machine')
    expect(output()).toContain(UNKNOWN_ID)
    expect(output()).toContain('time_machine')
    expect(output()).toContain('deploy --delete')

    // The same schema diff and deploy load the config through.
    const { config } = await loadConfig({ cwd })
    expect(config.monitors?.map((monitor) => monitor.name)).toEqual(['Website'])
  })

  it('previews on --dry-run only what a real pull writes, and names the skipped resource', async () => {
    resources['/api/monitors'] = [
      { id: UNKNOWN_ID, name: 'Time machine', type: 'time_machine' },
      { id: KNOWN_ID, name: 'Website', type: 'website' },
    ]
    pullCommand.setOptionValue('dryRun', true)
    await pullCommand.parseAsync(['node', 'pull', '--config-only', '--dry-run'])
    const preview = output().slice(output().indexOf('Resources that would be pulled'))
    expect(preview).toContain('Monitors (1)')
    expect(preview).toContain('Website')
    expect(preview).not.toContain('Time machine (time_machine')
    expect(output()).toContain('Skipped monitor "Time machine"')
  })

  it('skips a monitor whose other enum field (alert severity) this CLI does not know', async () => {
    resources['/api/monitors'] = [
      { id: UNKNOWN_ID, name: 'Sev five', type: 'website', alertConfig: { enabled: true, incidentSeverity: 'sev5' } },
      { id: KNOWN_ID, name: 'Website', type: 'website' },
    ]
    await pullCommand.parseAsync(['node', 'pull', '--config-only', '--force'])
    expect(output()).toContain('Skipped monitor "Sev five"')
    expect(output()).toContain('alertConfig.incidentSeverity "sev5"')
    const { config } = await loadConfig({ cwd })
    expect(config.monitors?.map((monitor) => monitor.name)).toEqual(['Website'])
  })

  it('skips an unknown notification provider type', async () => {
    resources['/api/notification-providers'] = [
      { id: UNKNOWN_ID, name: 'Carrier pigeon', type: 'carrier_pigeon', config: {} },
      { id: KNOWN_ID, name: 'Slack', type: 'slack', config: {} },
    ]
    await pullCommand.parseAsync(['node', 'pull', '--config-only', '--force'])

    expect(output()).toContain('Carrier pigeon')
    expect(output()).toContain('carrier_pigeon')
    const { config } = await loadConfig({ cwd })
    expect(config.notificationProviders?.map((provider) => provider.type)).toEqual(['slack'])
  })

  it('lists skipped resources in --json output and does not fail', async () => {
    const { setOutputFormat } = await import('../../output/formatter.js')
    resources['/api/monitors'] = [{ id: UNKNOWN_ID, name: 'Time machine', type: 'time_machine' }]
    setOutputFormat('json')
    try {
      await pullCommand.parseAsync(['node', 'pull', '--config-only', '--force'])
    } finally {
      setOutputFormat('table')
    }
    const result = JSON.parse(messages.find((message) => message.startsWith('{"status"'))!) as {
      status: string
      skippedResources: Array<{ kind: string; id: string; name: string; field: string; value: string; reason: string }>
    }
    expect(result.status).toBe('success')
    expect(result.skippedResources).toEqual([{
      kind: 'monitor', id: UNKNOWN_ID, name: 'Time machine', field: 'type', value: 'time_machine',
      reason: 'type "time_machine" is not supported by this CLI version',
    }])
  })

  it.each([['a pull', []], ['a dry run', ['--dry-run']]])('lists a file variable in --json output of %s', async (_name, flags) => {
    const { setOutputFormat } = await import('../../output/formatter.js')
    resources['/api/variables'] = [{ id: UNKNOWN_ID, key: 'UPLOAD', type: 'file', value: 'file-content' }]
    setOutputFormat('json')
    try {
      await pullCommand.parseAsync(['node', 'pull', '--config-only', '--force', ...flags])
    } finally {
      setOutputFormat('table')
      pullCommand.setOptionValue('dryRun', undefined)
    }
    const result = JSON.parse(messages.find((message) => message.startsWith('{"status"'))!) as { skippedResources: unknown[] }
    expect(result.skippedResources).toEqual([expect.objectContaining({ kind: 'variable', id: UNKNOWN_ID, name: 'UPLOAD', field: 'type', value: 'file' })])
    expect(output()).not.toContain('file-content')
  })

  it('round-trips every monitor type the config schema supports', async () => {
    const types = monitorDefinitionSchema.shape.type.options
    resources['/api/monitors'] = types.map((type, index) => ({
      id: `019a0000-0000-7000-8000-${String(index + 1).padStart(12, '0')}`,
      name: `Monitor ${type}`,
      type,
    }))
    await pullCommand.parseAsync(['node', 'pull', '--config-only', '--force'])

    const text = readFileSync(resolve(cwd, 'supercheck.config.ts'), 'utf-8')
    const { config } = await loadConfig({ cwd })
    expect(config.monitors?.map((monitor) => monitor.type)).toEqual(types)
    expect(text).toContain('mcp_server')
  })
})

describe('pull --json warnings', () => {
  afterEach(() => formatter.setOutputFormat('table'))

  it.each([['pull', ['--force']], ['dry run', ['--dry-run']]])('lists what the text output warns about: %s', async (_name, flags) => {
    resources = {
      '/api/monitors': [{ id: KNOWN_ID, name: 'Shop', type: 'http_request', target: 'https://shop.example.com/?token=abc123', frequencyMinutes: 5 }],
      '/api/jobs': [{ id: UNKNOWN_ID, name: 'Every second', cronSchedule: '* * * * * *', tests: [] }],
      '/api/variables': [{ id: KNOWN_ID, key: 'AWS_SECRET_ACCESS_KEY', type: 'secret', isSecret: true }],
      '/api/notification-providers': [{ id: KNOWN_ID, name: 'Pager', type: 'webhook', config: { name: 'Pager', url: 'https://events.pagerduty.com/v2/enqueue', bodyTemplate: '{"routing_key":"abc123abc123abc123abc123abc123ab"}' } }],
    }
    formatter.setOutputFormat('json')
    await pullCommand.parseAsync(['node', 'pull', '--config-only', ...flags])
    const result = JSON.parse(messages.find((line) => line.startsWith('{'))!)
    expect(result.warnings).toEqual([
      expect.stringContaining('Monitor "Shop" credentials were redacted'),
      expect.stringContaining('Every second'),
      expect.stringContaining('Secret variable "AWS_SECRET_ACCESS_KEY" cannot be linked'),
      expect.stringContaining('Left the body template of Pager out of the config'),
    ])
    expect(JSON.stringify(result)).not.toContain('abc123')
  })

  it('has an empty list when there is nothing to warn about', async () => {
    resources = { '/api/monitors': [{ id: KNOWN_ID, name: 'Shop', type: 'website', target: 'https://shop.example.com', frequencyMinutes: 5 }] }
    formatter.setOutputFormat('json')
    await pullCommand.parseAsync(['node', 'pull', '--config-only', '--force'])
    expect(JSON.parse(messages.find((line) => line.startsWith('{'))!).warnings).toEqual([])
  })
})
