/** Legacy monitor config keys no check evaluates; the server rejects them on write, so pull and diff both ignore them. */
export const UNEVALUATED_MONITOR_CONFIG_KEYS = ['responseBodyJsonPath', 'checkExpiration', 'daysUntilExpirationWarning', 'checkRevocation', 'sslCheckOnStatusChange'] as const

/** Every key a monitor `config` may carry (`MonitorConfig` in the app); anything else is a misspelling the server would store and ignore. */
export const MONITOR_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'method', 'headers', 'body', 'expectedStatusCodes', 'keywordInBody', 'keywordInBodyShouldBePresent', 'auth', 'aiEndpoint', 'heartbeat', 'mcp',
  'port', 'protocol', 'expectClosed', 'enableSslCheck', 'sslDaysUntilExpirationWarning', 'sslCheckFrequencyHours', 'timeoutSeconds', 'regions',
  'locationConfig', 'retryStrategy', 'alertChannels', 'testId', 'testTitle', 'playwrightOptions',
])

/** Top-level monitor `config` keys outside the known set. Nested maps stay extensible and are not checked. */
export function unknownMonitorConfigKeys(config: Record<string, unknown>): string[] {
  return Object.keys(config).filter((key) => !MONITOR_CONFIG_KEYS.has(key))
}

export function unknownMonitorConfigKeyMessage(keys: string[]): string {
  return `Unknown monitor config key${keys.length > 1 ? 's' : ''}: ${keys.join(', ')}`
}
