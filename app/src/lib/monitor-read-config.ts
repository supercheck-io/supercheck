import type { MonitorConfig } from "@/db/schema";
import { runReportPath } from "@/lib/run-report-url";

/** Declared MonitorConfig keys, without its `[key: string]: unknown` index signature. */
type DeclaredConfigKey = keyof {
  [K in keyof MonitorConfig as string extends K ? never : number extends K ? never : K]: MonitorConfig[K];
};

/** Keys whose values are credentials or request payloads; handled separately below. */
type ProtectedConfigKey = "headers" | "body" | "auth" | "aiEndpoint" | "mcp";

/**
 * Keys visible to read-only users. This is an allowlist: a field added to
 * MonitorConfig will not compile until it is classified here, and undeclared
 * keys stored in legacy rows are never exposed to viewers.
 */
const VIEWER_VISIBLE_KEYS: Record<Exclude<DeclaredConfigKey, ProtectedConfigKey>, true> = {
  method: true,
  expectedStatusCodes: true,
  keywordInBody: true,
  keywordInBodyShouldBePresent: true,
  port: true,
  protocol: true,
  expectClosed: true,
  enableSslCheck: true,
  sslDaysUntilExpirationWarning: true,
  sslCheckFrequencyHours: true,
  sslLastCheckedAt: true,
  sslCertificate: true,
  sslProbeFailure: true,
  timeoutSeconds: true,
  regions: true,
  locationConfig: true,
  retryStrategy: true,
  alertChannels: true,
  testId: true,
  testTitle: true,
  playwrightOptions: true,
  aiEndpointState: true,
  mcpState: true,
  staleLocations: true,
  heartbeat: true,
};

/** Request credentials and payloads are available only to monitor updaters. */
export function monitorConfigForRead(
  config: MonitorConfig | null,
  canUpdate: boolean,
): MonitorConfig | null {
  if (!config || canUpdate) return config;
  const visible: MonitorConfig = {};
  for (const key of Object.keys(VIEWER_VISIBLE_KEYS)) {
    if (key in config) visible[key] = config[key];
  }
  if (config.auth && typeof config.auth === "object") {
    visible.auth = { type: config.auth.type };
  }
  // Viewers see the model and limits, never the prompt or the secret name.
  if (config.aiEndpoint && typeof config.aiEndpoint === "object") {
    const { prompt: _prompt, secretKey: _secretKey, ...rest } = config.aiEndpoint;
    visible.aiEndpoint = rest;
  }
  // Viewers see the MCP login type, protocol, required tool names and tool-call name, never the call arguments, header name or secret name.
  if (config.mcp && typeof config.mcp === "object") {
    const { auth, toolCall, ...rest } = config.mcp;
    visible.mcp = {
      ...rest,
      auth: { type: auth?.type ?? "none" },
      ...(toolCall ? { toolCall: { name: toolCall.name, ...(toolCall.expectText !== undefined ? { expectText: toolCall.expectText } : {}) } } : {}),
    };
  }
  return visible;
}

// A number under a measurement or limit name ("first_token_ms=800", "max_tokens=64") is not a credential.
const MEASUREMENT_QUERY_PARAM = /(?:^|[-_.])(?:ms|seconds|count|limit|max|min|timeout|len|length|size)$|^max[-_]?tokens?$/i;
const SENSITIVE_QUERY_PARAM = /token|secret|passw|pwd|^pass$|api[-_]?key|app[-_]?key|access[-_]?key|private[-_]?key|client[-_]?key|[-_]key$|^key$|auth(?!or\b|ors\b|ority)|signature|^sig$|credential|session|jwt|^otp$|^sid$|ticket|^hash$|^code$|^pw$|^sk$/i;

/**
 * Credentials embedded in a monitor URL (user:pass@host, ?api_key=..., an
 * OAuth-style #fragment) are shown only to monitor updaters. Targets without
 * such parts, including non-URL targets (hostnames, ids), are returned
 * byte-for-byte unchanged.
 */
export function monitorTargetForRead(target: string, canUpdate: boolean): string;
export function monitorTargetForRead(target: string | null | undefined, canUpdate: boolean): string | null | undefined;
export function monitorTargetForRead(target: string | null | undefined, canUpdate: boolean) {
  if (!target || canUpdate) return target;
  let parsed: URL;
  try {
    // Parse rather than prefix-match: WHATWG parsing accepts forms such as
    // " https://u:p@h" and "https:/u:p@h" that carry userinfo.
    parsed = new URL(target.trim());
  } catch {
    return target;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return target;
  const sensitiveParams = [...new Set(parsed.searchParams.keys())].filter(
    (name) =>
      SENSITIVE_QUERY_PARAM.test(name) &&
      !(MEASUREMENT_QUERY_PARAM.test(name) && parsed.searchParams.getAll(name).every((value) => /^\d+(?:\.\d+)?$/.test(value))),
  );
  const sensitiveFragment = parsed.hash.includes("=");
  if (!parsed.username && !parsed.password && sensitiveParams.length === 0 && !sensitiveFragment) return target;
  // Keep a marker so a masked target is recognizable (the CLI warns on it)
  if (parsed.username || parsed.password) parsed.username = "REDACTED";
  parsed.password = "";
  for (const name of sensitiveParams) parsed.searchParams.set(name, "REDACTED");
  if (sensitiveFragment) parsed.hash = "REDACTED";
  return parsed.toString();
}

const SENSITIVE_RESPONSE_HEADER = /^(set-)?cookie2?$|^proxy-authorization$|authorization|authentication-info|^x-auth|token|secret|api[-_]?key|session|csrf|xsrf|jwt|signature|passw|^x-key$|^x-sid$/i;

/**
 * Stored response headers can carry session material issued to the monitor
 * (Set-Cookie, tokens). The field stays in the response, with those values
 * replaced, so API consumers keep the documented shape.
 */
export function monitorResultDetailsForRead<T extends object | null | undefined>(details: T): T {
  const headers = (details as { responseHeaders?: unknown } | null | undefined)?.responseHeaders;
  if (!details || !headers || typeof headers !== "object" || Array.isArray(headers)) return details;
  const redacted: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    redacted[name] = SENSITIVE_RESPONSE_HEADER.test(name)
      ? "[REDACTED]"
      : // Results stored before the worker did this: a login redirect carries its code in the query or fragment.
        /^(?:location|refresh)$/i.test(name) ? String(value).replace(/\/\/[^/?#\s]*@/, "//").replace(/([?#])[^]*$/, "$1[REDACTED]") : value;
  }
  return { ...details, responseHeaders: redacted };
}

/**
 * A monitor result as API and page readers see it: redacted details, and the
 * stored report location (an internal storage URL) replaced by the app report route.
 */
export function monitorResultForRead<
  T extends { details: object | null; testExecutionId: string | null; testReportS3Url: string | null },
>(result: T): T {
  const reportPath = (stored: unknown) =>
    result.testExecutionId && typeof stored === "string" ? runReportPath(result.testExecutionId, stored) : null;
  const details = monitorResultDetailsForRead(result.details);
  return {
    ...result,
    details: details && "reportUrl" in details ? { ...details, reportUrl: reportPath(details.reportUrl) } : details,
    testReportS3Url: reportPath(result.testReportS3Url),
  };
}
