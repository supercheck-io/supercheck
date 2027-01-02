import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../loader.js'
import { unknownAlertConfigKeys } from '../schema.js'
import { logger } from '../../utils/logger.js'
import { jest } from '@jest/globals'

let dir: string
let saved: string | undefined
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sc-loader-'))
  saved = process.env.SUPERCHECK_URL
})
afterEach(() => {
  if (saved === undefined) delete process.env.SUPERCHECK_URL
  else process.env.SUPERCHECK_URL = saved
  rmSync(dir, { recursive: true, force: true })
})

const writeConfig = () => writeFileSync(join(dir, 'supercheck.config.mjs'), `export default {
  schemaVersion: '1.0',
  api: { baseUrl: process.env.SUPERCHECK_URL ?? 'https://self.example.com' },
  project: { organization: 'o', project: 'p' },
}\n`)

describe('loadConfig SUPERCHECK_URL', () => {
  it('treats a blank value (unset CI variable) as unset', async () => {
    writeConfig()
    process.env.SUPERCHECK_URL = '  '
    const { config } = await loadConfig({ cwd: dir })
    expect(config.api?.baseUrl).toBe('https://self.example.com')
  })

  it('still lets a real value override the config', async () => {
    writeConfig()
    process.env.SUPERCHECK_URL = 'https://other.example.com'
    const { config } = await loadConfig({ cwd: dir })
    expect(config.api?.baseUrl).toBe('https://other.example.com')
  })
})

describe('unknown alertConfig keys', () => {
  it('lists them by resource', () => {
    expect(unknownAlertConfigKeys({
      monitors: [{ name: 'M', alertConfig: { enabled: true, alertOnFailur: true } }],
      jobs: [{ name: 'J', alertConfig: { enabled: true } }, { name: 'K', alertConfig: { extra: 1 } }],
    })).toEqual(['monitor "M": alertConfig.alertOnFailur', 'job "K": alertConfig.extra'])
  })

  it('warns naming them but still loads the config', async () => {
    writeFileSync(join(dir, 'supercheck.config.mjs'), `export default {
  schemaVersion: '1.0',
  project: { organization: 'o', project: 'p' },
  monitors: [{ name: 'M', type: 'website', target: 'https://example.com', alertConfig: { enabled: true, legacyKey: 1 } }],
}\n`)
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {})
    const { config, warnings } = await loadConfig({ cwd: dir })
    expect(config.monitors?.[0].alertConfig).toMatchObject({ enabled: true, legacyKey: 1 })
    expect(warnings).toEqual([expect.stringContaining('monitor "M": alertConfig.legacyKey')])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('monitor "M": alertConfig.legacyKey'))
    warn.mockRestore()
  })

  it('warns once when the same config is loaded twice in one process', async () => {
    writeFileSync(join(dir, 'supercheck.config.mjs'), `export default {
  schemaVersion: '1.0',
  project: { organization: 'o', project: 'p' },
  monitors: [{ name: 'M', type: 'website', target: 'https://example.com', alertConfig: { enabled: true, legacyKey: 1 } }],
}\n`)
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      const first = await loadConfig({ cwd: dir })
      const second = await loadConfig({ cwd: dir })
      expect(first.warnings).toEqual([expect.stringContaining('alertConfig.legacyKey')])
      expect(second.warnings).toEqual(first.warnings)
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })
})

describe('the defaults section', () => {
  it('still loads, with a warning that it has no effect', async () => {
    writeFileSync(join(dir, 'supercheck.config.mjs'), `export default {
  schemaVersion: '1.0',
  project: { organization: 'o', project: 'p' },
  defaults: { runLocation: 'eu-central', timeout: 30 },
}\n`)
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {})
    const { config, warnings } = await loadConfig({ cwd: dir })
    warn.mockRestore()
    expect(config.defaults).toEqual({ runLocation: 'eu-central', timeout: 30 })
    expect(warnings).toEqual([expect.stringContaining('defaults (runLocation, timeout) has no effect')])
  })
})
