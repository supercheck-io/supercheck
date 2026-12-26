import { describe, expect, it } from '@jest/globals'
import { monitorAlertDefaults, normalizeAlertConfig, normalizeLocalAlertConfig, warningDefault } from '../alert-config.js'

describe('warning toggles round-trip relative to each kind default', () => {
  it('knows which kinds are on when unset', () => {
    expect(warningDefault('heartbeat_late')).toBe(false)
    for (const kind of ['mcp_tools_changed', 'mcp_slow', 'ai_slow_first_token', 'ai_model_changed', 'ai_tokens_high', 'agent_run_failed']) {
      expect(warningDefault(kind)).toBe(true)
    }
  })

  it('keeps only toggles that differ from the default', () => {
    expect(normalizeAlertConfig({ enabled: true, warnings: { mcp_tools_changed: false, mcp_slow: true, heartbeat_late: true } }))
      .toEqual({ enabled: true, warnings: { mcp_tools_changed: false, heartbeat_late: true } })
    expect(normalizeAlertConfig({ enabled: true, warnings: { mcp_tools_changed: true, heartbeat_late: false } })).toEqual({ enabled: true })
  })
})

describe('alert flags keep values that differ from the server default', () => {
  it('keeps failure and recovery alerts turned off and strips them when on', () => {
    expect(normalizeAlertConfig({ enabled: true, alertOnFailure: false, alertOnRecovery: false })).toEqual({ enabled: true, alertOnFailure: false, alertOnRecovery: false })
    expect(normalizeAlertConfig({ enabled: true, alertOnFailure: true, alertOnRecovery: true, alertOnSslExpiration: false })).toEqual({ enabled: true })
    expect(normalizeAlertConfig({ enabled: true, alertOnSslExpiration: true, alertOnSuccess: true })).toEqual({ enabled: true, alertOnSslExpiration: true, alertOnSuccess: true })
  })
})

describe('runbook link in config as code', () => {
  it('ignores spaces around the link, which the server trims', () => {
    const stored = { enabled: true, runbookUrl: 'https://wiki.example.com/fix' }
    expect(normalizeLocalAlertConfig({ enabled: true, runbookUrl: ' https://wiki.example.com/fix ' }, stored, 'monitor', 'http_request')).toEqual(normalizeAlertConfig(stored, 'http_request'))
  })

  const stored = { enabled: true, runbookUrl: 'https://wiki.example.com/fix' }
  it('keeps the stored link when the config omits it, for monitors and jobs', () => {
    for (const type of ['monitor', 'job']) {
      expect(normalizeLocalAlertConfig({ enabled: true }, stored, type, 'http_request')).toHaveProperty('runbookUrl', stored.runbookUrl)
    }
  })
  it('an empty link differs from a stored one, and equals none', () => {
    expect(normalizeLocalAlertConfig({ enabled: true, runbookUrl: '' }, stored, 'monitor', 'http_request')).not.toHaveProperty('runbookUrl')
    expect(normalizeAlertConfig({ enabled: true, runbookUrl: '' })).toEqual({ enabled: true })
  })
})

describe('monitor alert defaults agree between plan and deploy', () => {
  it('sending every default compares equal to omitting the fields', () => {
    const defaults = monitorAlertDefaults('http_request')
    expect(normalizeLocalAlertConfig({ ...defaults, alertOnSuccess: true }, undefined, 'monitor', 'http_request')).toEqual(normalizeLocalAlertConfig({ alertOnSuccess: true }, undefined, 'monitor', 'http_request'))
    expect(normalizeLocalAlertConfig({ ...defaults }, undefined, 'monitor', 'http_request')).toEqual(normalizeLocalAlertConfig({}, undefined, 'monitor', 'http_request'))
  })

  it('omitted channels and incident fields keep the stored value, and an explicit opt-out survives', () => {
    const remote = { enabled: true, notificationProviders: ['a'], incidentEnabled: true, autoResolveIncident: true, incidentSeverity: 'sev3' }
    expect(normalizeLocalAlertConfig({ enabled: true }, remote, 'monitor', 'http_request')).toEqual(normalizeAlertConfig(remote))
    expect(normalizeAlertConfig({ enabled: true, incidentEnabled: false, autoResolveIncident: false })).toEqual({ enabled: true, incidentEnabled: false, autoResolveIncident: false })
  })
})

describe('MCP monitor failure threshold round-trips', () => {
  it('keeps a stored 1 (not the MCP default) so pull, plan and deploy agree', () => {
    const pulled = normalizeAlertConfig({ enabled: true, failureThreshold: 1 }, 'mcp_server')
    expect(pulled).toEqual({ enabled: true, failureThreshold: 1 })
    // Plan: local keeps 1, remote keeps 1.
    expect(normalizeLocalAlertConfig(pulled!, { enabled: true, failureThreshold: 1 }, 'monitor', 'mcp_server')).toEqual(normalizeAlertConfig({ enabled: true, failureThreshold: 1 }, 'mcp_server'))
    // Deploy sends the explicit 1 over the default 2.
    expect({ ...monitorAlertDefaults('mcp_server'), ...pulled }.failureThreshold).toBe(1)
  })

  it('pulls a stored 2 without the key and plans it as equal', () => {
    const pulled = normalizeAlertConfig({ enabled: true, failureThreshold: 2 }, 'mcp_server')
    expect(pulled).toEqual({ enabled: true })
    expect(normalizeLocalAlertConfig(pulled!, { enabled: true, failureThreshold: 2 }, 'monitor', 'mcp_server')).toEqual(normalizeAlertConfig({ enabled: true, failureThreshold: 2 }, 'mcp_server'))
  })
})
