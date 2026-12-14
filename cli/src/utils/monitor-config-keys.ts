/** Legacy monitor config keys no check evaluates; the server rejects them on write, so pull and diff both ignore them. */
export const UNEVALUATED_MONITOR_CONFIG_KEYS = ['responseBodyJsonPath', 'checkExpiration', 'daysUntilExpirationWarning', 'checkRevocation', 'sslCheckOnStatusChange'] as const

/** Every key a monitor `config` may carry (`MonitorConfig` in the app); anything else is a misspelling the server would store and ignore. */
export const MONITOR_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'method', 'headers', 'body', 'expectedStatusCodes', 'keywordInBody', 'keywordInBodyShouldBePresent', 'auth', 'aiEndpoint', 'heartbeat', 'mcp',
  'port', 'protocol', 'expectClosed', 'enableSslCheck', 'sslDaysUntilExpirationWarning', 'sslCheckFrequencyHours', 'timeoutSeconds', 'regions',
  'locationConfig', 'retryStrategy', 'alertChannels', 'testId', 'testTitle', 'playwrightOptions',
])
