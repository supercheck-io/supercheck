import { describe, expect, it } from '@jest/globals'
import { MONITOR_ALERT_DEFAULTS, normalizeAlertConfig, normalizeLocalAlertConfig, warningDefault } from '../alert-config.js'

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

describe('monitor alert defaults agree between plan and deploy', () => {
  it('sending every default compares equal to omitting the fields', () => {
    const omitted = normalizeLocalAlertConfig({ alertOnSuccess: true }, undefined, 'monitor')
    const sent = normalizeLocalAlertConfig({ ...MONITOR_ALERT_DEFAULTS, alertOnSuccess: true }, undefined, 'monitor')
    expect(sent).toEqual(omitted)
    expect(normalizeLocalAlertConfig({ ...MONITOR_ALERT_DEFAULTS }, undefined, 'monitor')).toEqual(normalizeLocalAlertConfig({}, undefined, 'monitor'))
  })

  it('a stored non-default value is not a default', () => {
    expect(normalizeAlertConfig({ enabled: true, failureThreshold: 2, incidentEnabled: true, autoResolveIncident: true })).toEqual({ enabled: true, failureThreshold: 2, incidentEnabled: true, autoResolveIncident: true })
  })
})
