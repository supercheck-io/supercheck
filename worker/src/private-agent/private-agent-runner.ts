import { warnDeprecatedEnvOnce } from '../common/deprecated-env';
import * as crypto from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { getServiceVersion } from '../common/version';
import {
  datadogEventFilter,
  elasticsearchAuthHeaders,
  elasticsearchNewestFirst,
  isPartialAnswer,
  sentryWindowQuery,
} from './providers/provider-core';
import { requestPrivateAgentEndpoint } from './private-agent-endpoint';
import {
  cloudWatchSummary,
  readCloudWatchMetricData,
} from './providers/cloudwatch-metrics';
import { expectAnswer, UNEXPECTED_ANSWER } from './providers/provider-core';
import { executeObservabilityProviderJob } from './providers/provider-executor';
import {
  executeMcpJob,
  McpError,
  mcpOperationSchema,
  redactMcpText,
} from './mcp-client';
import { isIP } from 'node:net';
import { executeKnowledgeJob } from './private-agent-knowledge';

const PROTOCOL_VERSION = '2026-06-22';
const DEFAULT_RETRY_INTERVAL_MS = 5_000;
const DEFAULT_LEASE_WAIT_MS = 25_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const MAX_RESULT_ITEMS = 100;

const credentialValueSchema = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
  .nullable()
  .optional();

// Connector types this agent can run. Reported in heartbeats so the app never routes it a type it cannot parse.
export const SUPPORTED_SRE_CONNECTOR_TYPES = [
  'github',
  'prometheus',
  'grafana',
  'kubernetes',
  'sentry',
  'datadog',
  'loki',
  'elasticsearch',
  'tempo',
  'aws_cloudwatch',
  'jaeger',
  'newrelic',
  'splunk',
  'gcp_monitoring',
  'azure_monitor',
  'jira',
  'confluence',
  'mcp',
] as const;

const connectorJobSpecSchema = z.object({
  jobClass: z.literal('sre_connector_query'),
  connectorId: z.string().min(1),
  connectorType: z.enum(SUPPORTED_SRE_CONNECTOR_TYPES),
  endpointUrl: z.string().url().nullable(),
  serviceId: z.string().min(1),
  // Saved queries may be this long; a query typed in the app is capped at 500 there.
  query: z.string().min(1).max(5000),
  timeWindow: z.object({
    start: z.string().datetime(),
    end: z.string().datetime(),
  }),
  budget: z.object({
    maxRows: z.number().int().min(1).max(1000),
    maxBytes: z
      .number()
      .int()
      .min(1024)
      .max(5 * 1024 * 1024),
    maxSeconds: z.number().int().min(1).max(30),
    maxCost: z.number().min(0),
  }),
  filters: z.record(z.string(), z.unknown()).default({}),
  // A generated count: evaluate once at timeWindow.end. Absent from older apps; older agents strip it.
  instant: z.boolean().optional(),
});

const leasedJobSchema = z.object({
  id: z.string().uuid(),
  jobClass: z.literal('sre_connector_query'),
  connectorId: z.string().uuid().nullable(),
  projectId: z.string().uuid(),
  jobSpec: connectorJobSpecSchema,
  jobSpecHash: z.string().regex(/^[a-f0-9]{64,128}$/i),
  leaseExpiresAt: z.string().datetime(),
  credential: z
    .object({
      credentialType: z.string().max(30),
      value: credentialValueSchema,
    })
    .nullable(),
});

const leaseResponseSchema = z.object({
  job: leasedJobSchema.nullable(),
  leaseToken: z.string().optional(),
});

const registrationExchangeResponseSchema = z.object({
  token: z.string().min(20),
  keyId: z.string().min(1),
  agent: z.object({
    id: z.string().uuid(),
    status: z.string(),
    registeredAt: z.string().datetime(),
  }),
});

type ConnectorJobSpec = z.infer<typeof connectorJobSpecSchema>;
type LeasedJob = z.infer<typeof leasedJobSchema>;

export type PrivateAgentConfig = {
  apiUrl: string;
  agentId: string;
  token: string;
  tokenSource: 'env' | 'file';
  registrationToken?: string | null;
  credentialFile: string | null;
  agentVersion: string;
  retryIntervalMs: number;
  leaseWaitMs: number;
  heartbeatIntervalMs: number;
};

type EvidenceSummary = {
  id: string;
  sourceUri: string;
  title: string;
  summary: string;
  evidenceType: string;
  observedAt: string;
  resultHash: string;
};

type ConnectorExecutionResult = {
  evidence: EvidenceSummary[];
  truncated: boolean;
  resultHash: string;
};

/** Evidence text is redacted before it is clipped, so a secret cannot straddle the cut and survive. */
function clip(
  text: string | undefined,
  max: number,
  secrets: string[] = [],
): string {
  return redactMcpText(text ?? '', secrets).slice(0, max);
}
/** The job's own credential values, so evidence that echoes one is redacted whatever its format. */
function credentialSecrets(job: LeasedJob): string[] {
  return (
    Object.values(job.credential?.value ?? {})
      // Numbers too: credentialString sends a numeric secret as String(value).
      .filter(
        (v): v is string | number =>
          typeof v === 'string' || typeof v === 'number',
      )
      .map(String)
      // Also the trimmed form (credentialString authenticates with it) and the URL-encoded
      // forms (sourceUri values are built with encodeURIComponent).
      .flatMap((v) => {
        const forms = new Set([v, v.trim()]);
        for (const form of [...forms]) {
          try {
            forms.add(encodeURIComponent(form));
          } catch {
            // A lone surrogate can't be URI-encoded; the raw value still applies.
          }
        }
        return [...forms];
      })
  );
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }

  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(
      ([left], [right]) => left.localeCompare(right),
    );
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(',')}}`;
  }

  return JSON.stringify(value);
}

function hashPayload(payload: unknown): string {
  return crypto
    .createHash('sha256')
    .update(stableStringify(payload))
    .digest('hex');
}

function evidenceId(connectorId: string, sourceUri: string, title: string) {
  return `connector_${hashPayload({ connectorId, sourceUri, title }).slice(0, 24)}`;
}

function credentialString(job: LeasedJob, keys: string[]) {
  const value = job.credential?.value;
  if (!value) return null;

  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
    if (typeof candidate === 'number' || typeof candidate === 'boolean') {
      return String(candidate);
    }
  }

  return null;
}

function secretFromCredential(job: LeasedJob) {
  return credentialString(job, ['secret']);
}

function apiKeyFromCredential(job: LeasedJob) {
  return credentialString(job, [
    'apiKey',
    'api_key',
    'accessKeyId',
    'access_key_id',
    'secret',
  ]);
}

function applicationKeyFromCredential(job: LeasedJob) {
  return credentialString(job, [
    'applicationKey',
    'application_key',
    'appKey',
    'app_key',
  ]);
}

function sessionTokenFromCredential(job: LeasedJob) {
  return credentialString(job, [
    'sessionToken',
    'session_token',
    'awsSessionToken',
    'aws_session_token',
    'applicationKey',
    'application_key',
  ]);
}

function regionFromCredential(job: LeasedJob) {
  return credentialString(job, ['region', 'awsRegion', 'aws_region']);
}

function normalizedEndpoint(spec: ConnectorJobSpec) {
  if (spec.connectorType === 'github') {
    return (spec.endpointUrl ?? 'https://api.github.com').replace(/\/$/, '');
  }

  if (spec.connectorType === 'datadog') {
    return (spec.endpointUrl ?? 'https://api.datadoghq.com').replace(/\/$/, '');
  }

  if (spec.connectorType === 'aws_cloudwatch') {
    return (
      spec.endpointUrl ?? 'https://monitoring.us-east-1.amazonaws.com'
    ).replace(/\/$/, '');
  }

  if (!spec.endpointUrl) {
    throw new Error(`${spec.connectorType} connector requires endpointUrl`);
  }

  return spec.endpointUrl.replace(/\/$/, '');
}

function assertAgentEndpointAllowed(url: string) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Connector endpoint must use http or https');
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      'Connector endpoints cannot include credentials in the URL',
    );
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname === '::1' ||
    hostname === '::' ||
    hostname === '0.0.0.0' ||
    hostname === '169.254.169.254' ||
    hostname === 'metadata.google.internal' ||
    hostname === 'metadata.azure.internal'
  ) {
    throw new Error(
      'Private Agent connector endpoints cannot target localhost or cloud metadata endpoints',
    );
  }

  const ipv4Host = ipv4FromPossiblyMappedHostname(hostname);
  const ipv4Parts = ipv4Host.split('.').map((part) => Number(part));
  if (
    ipv4Parts.length === 4 &&
    ipv4Parts.every(
      (part) => Number.isInteger(part) && part >= 0 && part <= 255,
    ) &&
    (ipv4Parts[0] === 127 ||
      ipv4Parts[0] === 0 ||
      (ipv4Parts[0] === 169 &&
        ipv4Parts[1] === 254 &&
        ipv4Parts[2] === 169 &&
        ipv4Parts[3] === 254))
  ) {
    throw new Error(
      'Private Agent connector endpoints cannot target localhost or cloud metadata endpoints',
    );
  }
}

function ipv4FromPossiblyMappedHostname(hostname: string): string {
  if (hostname.startsWith('::ffff:')) {
    const mapped = hostname.slice('::ffff:'.length);
    const hexMapped = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (hexMapped) {
      const high = Number.parseInt(hexMapped[1], 16);
      const low = Number.parseInt(hexMapped[2], 16);
      return [(high >> 8) & 255, high & 255, (low >> 8) & 255, low & 255].join(
        '.',
      );
    }
    return mapped;
  }
  return hostname;
}

/** The app accepts UTC timestamps; providers may send any offset, or a value that is not a date. */
function isoTimestamp(value: unknown, fallback: string) {
  const date = new Date(typeof value === 'string' ? value : NaN);
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
}

function dateFromUnixNs(value: string | number | undefined, fallback: string) {
  if (typeof value !== 'string' && typeof value !== 'number') return fallback;
  const date = new Date(Math.floor(Number(value) / 1_000_000));
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
}

function dateFromUnixSeconds(
  value: string | number | undefined,
  fallback: string,
) {
  if (typeof value !== 'string' && typeof value !== 'number') return fallback;
  const date = new Date(Number(value) * 1000);
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
}

function severityFromLogLine(value: string) {
  const lowered = value.toLowerCase();
  if (
    lowered.includes('fatal') ||
    lowered.includes('panic') ||
    lowered.includes('critical')
  ) {
    return 'critical';
  }
  if (lowered.includes('error') || lowered.includes('exception')) {
    return 'error';
  }
  if (lowered.includes('warn')) return 'warning';
  if (lowered.includes('info')) return 'info';
  return null;
}

function sourceString(source: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' || typeof value === 'boolean') {
      return String(value);
    }

    const nested = key.split('.').reduce<unknown>((current, part) => {
      if (current && typeof current === 'object' && !Array.isArray(current)) {
        return (current as Record<string, unknown>)[part];
      }

      return undefined;
    }, source);
    if (typeof nested === 'string' && nested.trim()) return nested.trim();
    if (typeof nested === 'number' || typeof nested === 'boolean') {
      return String(nested);
    }
  }

  return null;
}

function stringValue(value: unknown) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return null;
}

function tempoAttributeValue(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const attributeValue = value as Record<string, unknown>;
  return (
    stringValue(attributeValue.stringValue) ??
    stringValue(attributeValue.intValue) ??
    stringValue(attributeValue.doubleValue) ??
    stringValue(attributeValue.boolValue) ??
    stringValue(attributeValue.arrayValue)
  );
}

function tempoTraceHasError(trace: unknown) {
  const serialized = JSON.stringify(trace).toLowerCase();
  return serialized.includes('"status"') && serialized.includes('error');
}

function durationSummary(durationMs: unknown) {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs)) {
    return null;
  }
  if (durationMs >= 1000) return `${(durationMs / 1000).toFixed(2)}s`;
  return `${Math.round(durationMs)}ms`;
}

function isTraceQlQuery(query: string) {
  const trimmed = query.trim();
  return (
    trimmed.startsWith('{') ||
    trimmed.includes('&&') ||
    trimmed.includes('||') ||
    trimmed.includes('|')
  );
}

function normalizeTempoSearchQuery(query: string) {
  const trimmed = query.trim();
  if (!trimmed || trimmed === '*') {
    return { tags: '' };
  }

  if (isTraceQlQuery(trimmed)) {
    return { q: trimmed };
  }

  const tags: string[] = [];
  let minDuration: string | undefined;
  let maxDuration: string | undefined;

  for (const token of trimmed.split(/\s+/).filter(Boolean)) {
    const separator = token.indexOf(':');
    if (separator === -1) {
      tags.push(token.includes('=') ? token : `service.name=${token}`);
      continue;
    }

    const key = token.slice(0, separator).trim();
    const value = token.slice(separator + 1).trim();
    if (!key || !value) continue;

    const normalizedKey = key.toLowerCase();
    if (normalizedKey === 'minduration') {
      minDuration = value;
    } else if (normalizedKey === 'maxduration') {
      maxDuration = value;
    } else if (normalizedKey === 'service') {
      tags.push(`service.name=${value}`);
    } else if (normalizedKey === 'operation') {
      tags.push(`name=${value}`);
    } else {
      tags.push(`${key}=${value}`);
    }
  }

  return {
    tags: tags.join(' '),
    minDuration,
    maxDuration,
  };
}

function awsAmzDate(date = new Date()) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

function awsDateStamp(amzDate: string) {
  return amzDate.slice(0, 8);
}

function hmac(key: crypto.BinaryLike | crypto.KeyObject, value: string) {
  return crypto.createHmac('sha256', key).update(value).digest();
}

function sha256Hex(value: string) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function awsEncode(value: string) {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function cloudWatchRegion(
  endpointUrl: string,
  configuredRegion?: string | null,
) {
  if (configuredRegion?.trim()) return configuredRegion.trim();

  const host = new URL(endpointUrl).hostname;
  const match = host.match(/^monitoring(?:-fips)?[.-]([a-z0-9-]+)\./);
  return match?.[1] ?? 'us-east-1';
}

function xmlDecode(value: string | undefined) {
  if (!value) return '';
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

function xmlText(xml: string, tag: string) {
  const match = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return xmlDecode(match?.[1]);
}

function xmlBlocks(xml: string, tag: string) {
  const openTag = `<${tag}>`;
  const closeTag = `</${tag}>`;
  const blocks: string[] = [];
  let cursor = 0;

  while (cursor < xml.length) {
    const start = xml.indexOf(openTag, cursor);
    if (start === -1) break;

    let depth = 1;
    let searchFrom = start + openTag.length;

    while (depth > 0) {
      const nextOpen = xml.indexOf(openTag, searchFrom);
      const nextClose = xml.indexOf(closeTag, searchFrom);
      if (nextClose === -1) break;

      if (nextOpen !== -1 && nextOpen < nextClose) {
        depth += 1;
        searchFrom = nextOpen + openTag.length;
        continue;
      }

      depth -= 1;
      if (depth === 0) {
        blocks.push(xml.slice(start + openTag.length, nextClose));
        cursor = nextClose + closeTag.length;
        break;
      }

      searchFrom = nextClose + closeTag.length;
    }

    if (depth > 0) break;
  }

  return blocks;
}

function cloudWatchSeverity(state: string) {
  if (state === 'ALARM') return 'critical';
  if (state === 'INSUFFICIENT_DATA') return 'warning';
  if (state === 'OK') return 'info';
  return null;
}

type CloudWatchQueryShape = {
  namespace?: string;
  metricName?: string;
  statistic: string;
  periodSeconds: number;
  dimensions: Array<{ name: string; value: string }>;
  alarmPrefix?: string;
  stateValue?: string;
  freeText: string;
};

function tokenizeConnectorQuery(query: string) {
  return query.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
}

function unquoteConnectorQueryValue(value: string) {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"')
    ? value.slice(1, -1)
    : value;
}

function parseCloudWatchQuery(query: string): CloudWatchQueryShape {
  const parsed: CloudWatchQueryShape = {
    statistic: 'Average',
    periodSeconds: 60,
    dimensions: [],
    freeText: '',
  };
  const freeText: string[] = [];

  for (const token of tokenizeConnectorQuery(query)) {
    const separator = token.indexOf(':');
    if (separator === -1) {
      freeText.push(token);
      continue;
    }

    const key = token.slice(0, separator).toLowerCase();
    const value = unquoteConnectorQueryValue(token.slice(separator + 1).trim());
    if (!value) continue;

    if (key === 'namespace' || key === 'ns') parsed.namespace = value;
    else if (key === 'metric' || key === 'metricname') {
      parsed.metricName = value;
    } else if (key === 'stat' || key === 'statistic') {
      parsed.statistic = value;
    } else if (key === 'period' || key === 'periodseconds') {
      parsed.periodSeconds = Math.min(Math.max(Number(value) || 60, 60), 3600);
    } else if (key === 'state') parsed.stateValue = value.toUpperCase();
    else if (key === 'prefix' || key === 'alarmprefix') {
      parsed.alarmPrefix = value;
    } else if (key === 'dimension' || key === 'dim') {
      const equalsAt = value.indexOf('=');
      if (equalsAt > 0) {
        parsed.dimensions.push({
          name: value.slice(0, equalsAt),
          value: value.slice(equalsAt + 1),
        });
      }
    } else {
      freeText.push(token);
    }
  }

  parsed.freeText = freeText.join(' ').trim();
  return parsed;
}

function privateAgentCapabilities() {
  return {
    sreConnectorTypes: [...SUPPORTED_SRE_CONNECTOR_TYPES],
    supportsSreConnectors: true,
    supportsHttpMonitoring: false,
    supportsPlaywright: false,
    supportsK6: false,
    supportsNetworkChecks: false,
  };
}

async function fetchJson(
  url: string,
  secret: string | null,
  timeoutMs: number,
  headers: Record<string, string> = {},
): Promise<unknown> {
  assertAgentEndpointAllowed(url);
  return requestPrivateAgentEndpoint(
    url,
    {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
        ...headers,
      },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    },
    async (response) => {
      if (response.status === 401 || response.status === 403) {
        throw new Error(`credentials rejected with HTTP ${response.status}`);
      }
      if (!response.ok) {
        throw new Error(
          `connector request failed with HTTP ${response.status}`,
        );
      }
      return (await response.json().catch((error: Error) => {
        // A sign-in page or a wrong path answers with HTML.
        if (error.name === 'SyntaxError')
          throw new Error(
            'connector did not answer with JSON; check the endpoint URL',
          );
        throw error;
      })) as unknown;
    },
  );
}

async function cloudWatchRequest(
  job: LeasedJob,
  parameters: Record<string, string>,
  timeoutMs = job.jobSpec.budget.maxSeconds * 1000,
): Promise<string> {
  const spec = job.jobSpec;
  const endpoint = normalizedEndpoint(spec);
  assertAgentEndpointAllowed(endpoint);

  const endpointUrl = new URL(endpoint);
  const accessKeyId = apiKeyFromCredential(job);
  const secretAccessKey = secretFromCredential(job);
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(
      'AWS CloudWatch connector requires apiKey/accessKeyId and secret/secretAccessKey credentials',
    );
  }

  const sessionToken = sessionTokenFromCredential(job);
  const region = cloudWatchRegion(endpoint, regionFromCredential(job));
  const amzDate = awsAmzDate();
  const dateStamp = awsDateStamp(amzDate);
  const body = new URLSearchParams({
    Version: '2010-08-01',
    ...parameters,
  }).toString();
  const payloadHash = sha256Hex(body);
  const canonicalHeaders =
    [
      'content-type:application/x-www-form-urlencoded; charset=utf-8',
      `host:${endpointUrl.host}`,
      `x-amz-date:${amzDate}`,
      ...(sessionToken ? [`x-amz-security-token:${sessionToken}`] : []),
    ].join('\n') + '\n';
  const signedHeaders = [
    'content-type',
    'host',
    'x-amz-date',
    ...(sessionToken ? ['x-amz-security-token'] : []),
  ].join(';');
  const canonicalRequest = [
    'POST',
    endpointUrl.pathname || '/',
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const credentialScope = `${dateStamp}/${region}/monitoring/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${secretAccessKey}`, dateStamp), region), 'monitoring'),
    'aws4_request',
  );
  const signature = crypto
    .createHmac('sha256', signingKey)
    .update(stringToSign)
    .digest('hex');
  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return requestPrivateAgentEndpoint(
    endpoint,
    {
      method: 'POST',
      headers: {
        Accept: 'application/xml',
        Authorization: authorization,
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
        'X-Amz-Date': amzDate,
        ...(sessionToken ? { 'X-Amz-Security-Token': sessionToken } : {}),
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    },
    async (response) => {
      if (response.status === 401 || response.status === 403) {
        throw new Error(`credentials rejected with HTTP ${response.status}`);
      }
      if (!response.ok) {
        throw new Error(
          `connector request failed with HTTP ${response.status}`,
        );
      }
      const xml = await response.text();
      // A sign-in page or proxy also answers 200, and would read as "no alarms".
      if (!xml.includes(`<${parameters.Action}Response`)) {
        throw new Error(UNEXPECTED_ANSWER);
      }
      return xml;
    },
  );
}

/** Rows to keep. Searches ask the provider for one more, so a capped result is known to be capped. */
function rowLimit(spec: ConnectorJobSpec, providerMax = MAX_RESULT_ITEMS) {
  return Math.min(spec.budget.maxRows, providerMax, MAX_RESULT_ITEMS);
}

function bounded(
  items: EvidenceSummary[],
  maxRows: number,
  providerHasMore = false,
): ConnectorExecutionResult {
  const limit = Math.min(maxRows, MAX_RESULT_ITEMS);
  const evidence = items.slice(0, limit);
  const truncated = providerHasMore || items.length > evidence.length;
  return {
    evidence,
    truncated,
    resultHash: hashPayload({ evidence, truncated }),
  };
}

type GitHubCommit = {
  html_url?: string;
  sha?: string;
  commit?: {
    message?: string;
    author?: { date?: string; name?: string };
    committer?: { date?: string };
  };
  repository?: { full_name?: string };
};

async function executeGitHub(
  job: LeasedJob,
): Promise<ConnectorExecutionResult> {
  const spec = job.jobSpec;
  const endpoint = normalizedEndpoint(spec);
  const limit = rowLimit(spec, 20);
  const { start, end } = spec.timeWindow;
  const query = `${spec.query.trim()} committer-date:${start}..${end}`;
  const url = `${endpoint}/search/commits?q=${encodeURIComponent(query)}&per_page=${limit + 1}`;
  const payload = await fetchJson(
    url,
    secretFromCredential(job),
    spec.budget.maxSeconds * 1000,
    {
      Accept: 'application/vnd.github.cloak-preview+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  );
  const items = Array.isArray((payload as { items?: unknown[] }).items)
    ? ((payload as { items: unknown[] }).items as GitHubCommit[])
    : [];
  const committedAt = (item: GitHubCommit) =>
    item.commit?.committer?.date ?? item.commit?.author?.date;
  const inWindow = items.filter((item) => {
    const time = Date.parse(committedAt(item) ?? '');
    return (
      Number.isNaN(time) ||
      (time >= Date.parse(start) && time <= Date.parse(end))
    );
  });

  return bounded(
    inWindow.map((commit) => {
      const title =
        clip(
          commit.commit?.message?.split('\n')[0],
          180,
          credentialSecrets(job),
        ) ||
        commit.sha ||
        'GitHub commit';
      const sourceUri =
        commit.html_url ?? `${endpoint}/search?q=${encodeURIComponent(query)}`;
      return {
        id: evidenceId(spec.connectorId, sourceUri, title),
        sourceUri,
        title,
        summary: [
          commit.repository?.full_name,
          commit.commit?.author?.name,
          commit.sha?.slice(0, 12),
        ]
          .filter(Boolean)
          .join(' - '),
        evidenceType: 'deployment',
        observedAt: committedAt(commit) ?? end,
        resultHash: hashPayload(commit),
      };
    }),
    limit,
    // GitHub sets incomplete_results when its search timed out before finding every match.
    (payload as { incomplete_results?: unknown }).incomplete_results === true ||
      items.length > limit,
  );
}

/** Numbers the model needs to answer "what was the rate": the stored summary is all it sees, so a bare sample count is not evidence. */
function prometheusSeriesSummary(
  query: string,
  metric: Record<string, string> | undefined,
  values: Array<[number, string]> | undefined,
  secrets: string[],
) {
  // A non-conforming server can send any shape; one bad series must not fail the whole search.
  const samples = (Array.isArray(values) ? values : []).map((sample) =>
    Number(Array.isArray(sample) ? sample[1] : NaN),
  );
  const points = samples.filter(Number.isFinite);
  // Redact before cutting, so a secret cut at the limit cannot slip out of its pattern.
  const labels = Object.entries(metric ?? {})
    .filter(([key]) => key !== '__name__')
    .slice(0, 6)
    .map(
      ([key, value]) =>
        `${clip(key, 40, secrets)}=${clip(String(value), 40, secrets)}`,
    )
    .join(', ');
  const skipped = samples.length - points.length;
  const head = `${samples.length} samples returned for ${query}${skipped ? ` (${skipped} non-finite)` : ''}`;
  const labelText = labels ? ` [labels: ${labels}]` : '';
  if (points.length === 0) return head + labelText;
  const round = (n: number) => String(Number(n.toPrecision(6)));
  // The final sample can be NaN (for example an empty histogram window); say so instead of showing an older value as current.
  const finalValue = samples[samples.length - 1];
  const lastText = Number.isFinite(finalValue)
    ? round(finalValue)
    : 'undefined (non-finite)';
  const min = points.reduce((a, b) => Math.min(a, b));
  const max = points.reduce((a, b) => Math.max(a, b));
  const avg = points.reduce((a, b) => a + b, 0) / points.length;
  // Stats come before the untrusted label text so a label cannot pose as the numbers.
  return `${head}; last=${lastText} min=${round(min)} max=${round(max)} avg=${round(avg)}${labelText}`;
}

async function executePrometheus(
  job: LeasedJob,
): Promise<ConnectorExecutionResult> {
  const spec = job.jobSpec;
  const endpoint = normalizedEndpoint(spec);
  const url = new URL(`${endpoint}/api/v1/query_range`);
  url.searchParams.set('query', spec.query);
  url.searchParams.set(
    'start',
    String(Math.floor(new Date(spec.timeWindow.start).getTime() / 1000)),
  );
  url.searchParams.set(
    'end',
    String(Math.floor(new Date(spec.timeWindow.end).getTime() / 1000)),
  );
  url.searchParams.set(
    'step',
    String(
      typeof spec.filters.stepSeconds === 'number'
        ? spec.filters.stepSeconds
        : 60,
    ),
  );
  const payload = await fetchJson(
    url.toString(),
    secretFromCredential(job),
    spec.budget.maxSeconds * 1000,
  );
  expectAnswer('dataResult', payload);
  const result =
    (payload as { data?: { result?: unknown[] } }).data?.result ?? [];

  return bounded(
    result.map((series, index) => {
      const metricSeries = series as {
        metric?: Record<string, string>;
        values?: Array<[number, string]>;
      };
      const metricName = metricSeries.metric?.__name__ ?? spec.query;
      const sourceUri = `${endpoint}/graph?g0.expr=${encodeURIComponent(spec.query)}`;
      return {
        id: evidenceId(spec.connectorId, sourceUri, `${metricName}-${index}`),
        sourceUri,
        title: `Prometheus metric: ${metricName}`,
        summary: prometheusSeriesSummary(
          spec.query,
          metricSeries.metric,
          metricSeries.values,
          credentialSecrets(job),
        ),
        evidenceType: 'metric',
        observedAt: spec.timeWindow.end,
        resultHash: hashPayload(metricSeries),
      };
    }),
    spec.budget.maxRows,
    isPartialAnswer(payload),
  );
}

async function executeGrafana(
  job: LeasedJob,
): Promise<ConnectorExecutionResult> {
  const spec = job.jobSpec;
  const endpoint = normalizedEndpoint(spec);
  const limit = rowLimit(spec, 50);
  const url = new URL(`${endpoint}/api/search`);
  url.searchParams.set('query', spec.query);
  url.searchParams.set('limit', String(limit + 1));
  const payload = await fetchJson(
    url.toString(),
    secretFromCredential(job),
    spec.budget.maxSeconds * 1000,
  );
  expectAnswer('list', payload);
  const dashboards = Array.isArray(payload) ? payload : [];

  return bounded(
    dashboards.map((dashboard) => {
      const item = dashboard as {
        title?: string;
        url?: string;
        uri?: string;
        type?: string;
      };
      const sourceUri = item.url ? `${endpoint}${item.url}` : endpoint;
      const title = item.title ?? item.uri ?? 'Grafana dashboard';
      return {
        id: evidenceId(spec.connectorId, sourceUri, title),
        sourceUri,
        title,
        summary: `Grafana ${item.type ?? 'dashboard'} matched query ${spec.query}`,
        evidenceType: 'document',
        observedAt: spec.timeWindow.end,
        resultHash: hashPayload(item),
      };
    }),
    limit,
  );
}

async function executeKubernetes(
  job: LeasedJob,
): Promise<ConnectorExecutionResult> {
  const spec = job.jobSpec;
  const endpoint = normalizedEndpoint(spec);
  const limit = rowLimit(spec, 50);
  const namespace =
    typeof spec.filters.namespace === 'string' ? spec.filters.namespace : null;
  const basePath = namespace
    ? `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods`
    : '/api/v1/pods';
  const url = new URL(`${endpoint}${basePath}`);
  url.searchParams.set('limit', String(limit + 1));
  if (spec.query.trim() && spec.query.trim() !== '*') {
    url.searchParams.set('labelSelector', spec.query.trim());
  }

  const payload = await fetchJson(
    url.toString(),
    secretFromCredential(job),
    spec.budget.maxSeconds * 1000,
  );
  expectAnswer('kubernetesList', payload);
  const pods = Array.isArray((payload as { items?: unknown[] }).items)
    ? (payload as { items: unknown[] }).items
    : [];

  return bounded(
    pods.map((pod) => {
      const item = pod as {
        metadata?: { name?: string; namespace?: string };
        status?: {
          phase?: string;
          startTime?: string;
          containerStatuses?: Array<{
            name?: string;
            ready?: boolean;
            restartCount?: number;
          }>;
        };
      };
      const podNamespace = item.metadata?.namespace ?? namespace ?? 'default';
      const podName = item.metadata?.name ?? 'unknown-pod';
      const sourceUri = `${endpoint}/api/v1/namespaces/${encodeURIComponent(podNamespace)}/pods/${encodeURIComponent(podName)}`;
      const restarts =
        item.status?.containerStatuses?.reduce(
          (total, container) => total + (container.restartCount ?? 0),
          0,
        ) ?? 0;
      const notReady =
        item.status?.containerStatuses
          ?.filter((container) => container.ready === false)
          .map((container) => container.name)
          .filter(Boolean) ?? [];

      return {
        id: evidenceId(spec.connectorId, sourceUri, podName),
        sourceUri,
        title: `Kubernetes pod: ${podNamespace}/${podName}`,
        summary: [
          `Phase ${item.status?.phase ?? 'unknown'}`,
          `${restarts} restart(s)`,
          notReady.length ? `Not ready: ${notReady.join(', ')}` : null,
        ]
          .filter(Boolean)
          .join(' - '),
        evidenceType: 'topology',
        observedAt: item.status?.startTime ?? spec.timeWindow.end,
        resultHash: hashPayload(item),
      };
    }),
    limit,
    Boolean(
      (payload as { metadata?: { continue?: string } }).metadata?.continue,
    ),
  );
}

async function executeSentry(
  job: LeasedJob,
): Promise<ConnectorExecutionResult> {
  const spec = job.jobSpec;
  const endpoint = normalizedEndpoint(spec);
  const limit = rowLimit(spec, 50);
  const url = new URL(`${endpoint}/issues/`);
  url.searchParams.set(
    'query',
    sentryWindowQuery(
      spec.query,
      new Date(spec.timeWindow.start),
      new Date(spec.timeWindow.end),
    ),
  );
  url.searchParams.set('limit', String(limit + 1));
  const payload = await fetchJson(
    url.toString(),
    secretFromCredential(job),
    spec.budget.maxSeconds * 1000,
  );
  const issues = Array.isArray(payload) ? payload : [];

  return bounded(
    issues.map((issue) => {
      const item = issue as {
        id?: string;
        shortId?: string;
        title?: string;
        culprit?: string;
        permalink?: string;
        level?: string;
        status?: string;
        count?: string | number;
        firstSeen?: string;
        lastSeen?: string;
      };
      const title = item.title ?? item.shortId ?? item.id ?? 'Sentry issue';
      const sourceUri =
        item.permalink ??
        `${endpoint}/issues/${encodeURIComponent(item.id ?? title)}/`;
      const observedAt = item.lastSeen ?? item.firstSeen ?? spec.timeWindow.end;

      return {
        id: evidenceId(spec.connectorId, sourceUri, title),
        sourceUri,
        title: `Sentry issue: ${title}`,
        summary: [
          item.shortId,
          item.culprit,
          item.status,
          item.level,
          item.count ? `${item.count} event(s)` : null,
        ]
          .filter(Boolean)
          .join(' - '),
        evidenceType: 'event',
        observedAt,
        resultHash: hashPayload(item),
      };
    }),
    limit,
  );
}

function datadogHeaders(job: LeasedJob) {
  const apiKey = apiKeyFromCredential(job);
  const applicationKey = applicationKeyFromCredential(job);
  if (!apiKey || !applicationKey) {
    throw new Error(
      'Datadog connector requires apiKey and applicationKey credentials',
    );
  }

  return {
    'DD-API-KEY': apiKey,
    'DD-APPLICATION-KEY': applicationKey,
  };
}

async function executeDatadog(
  job: LeasedJob,
): Promise<ConnectorExecutionResult> {
  const spec = job.jobSpec;
  const endpoint = normalizedEndpoint(spec);
  const url = new URL(`${endpoint}/api/v1/events`);
  url.searchParams.set(
    'start',
    String(Math.floor(new Date(spec.timeWindow.start).getTime() / 1000)),
  );
  url.searchParams.set(
    'end',
    String(Math.floor(new Date(spec.timeWindow.end).getTime() / 1000)),
  );
  url.searchParams.set('unaggregated', 'true');
  for (const [name, value] of Object.entries(datadogEventFilter(spec.query))) {
    url.searchParams.set(name, value);
  }

  const payload = await fetchJson(
    url.toString(),
    null,
    spec.budget.maxSeconds * 1000,
    datadogHeaders(job),
  );
  const events = Array.isArray((payload as { events?: unknown[] }).events)
    ? (payload as { events: unknown[] }).events
    : [];

  return bounded(
    events.map((event) => {
      const item = event as {
        id?: number | string;
        title?: string;
        text?: string;
        date_happened?: number;
        alert_type?: string;
        source?: string;
        host?: string;
        tags?: string[];
        url?: string;
      };
      // Result schema caps title at 500 and sourceUri at 1000; one oversized event must not fail the whole job.
      const title = clip(
        item.title ?? `Datadog event ${item.id ?? 'unknown'}`,
        400,
        credentialSecrets(job),
      );
      const fullUri =
        item.url ??
        `${endpoint}/event/event?id=${encodeURIComponent(String(item.id ?? title))}`;
      const sourceUri = clip(fullUri, 1000, credentialSecrets(job));

      return {
        id: evidenceId(spec.connectorId, fullUri, title),
        sourceUri,
        title: `Datadog event: ${title}`,
        summary: clip(
          [
            item.alert_type,
            item.source,
            item.host,
            // Redact before this cut too, or a secret straddling char 180 keeps its prefix.
            clip(item.text, 180, credentialSecrets(job)),
          ]
            .filter(Boolean)
            .join(' - '),
          2000,
          credentialSecrets(job),
        ),
        evidenceType: 'event',
        observedAt: dateFromUnixSeconds(
          item.date_happened || undefined,
          spec.timeWindow.end,
        ),
        resultHash: hashPayload(item),
      };
    }),
    spec.budget.maxRows,
  );
}

async function executeLoki(job: LeasedJob): Promise<ConnectorExecutionResult> {
  const spec = job.jobSpec;
  const endpoint = normalizedEndpoint(spec);
  const limit = rowLimit(spec);
  const lokiPath = spec.instant ? 'query' : 'query_range';
  const url = new URL(`${endpoint}/loki/api/v1/${lokiPath}`);
  url.searchParams.set('query', spec.query);
  if (spec.instant) {
    // The query's own [Nm] range ends at this time: one value for exactly the window.
    url.searchParams.set(
      'time',
      String(new Date(spec.timeWindow.end).getTime() * 1_000_000),
    );
  } else {
    url.searchParams.set(
      'start',
      String(new Date(spec.timeWindow.start).getTime() * 1_000_000),
    );
    url.searchParams.set(
      'end',
      String(new Date(spec.timeWindow.end).getTime() * 1_000_000),
    );
  }
  url.searchParams.set('limit', String(limit + 1));
  url.searchParams.set('direction', 'backward');

  const payload = await fetchJson(
    url.toString(),
    secretFromCredential(job),
    spec.budget.maxSeconds * 1000,
  );
  expectAnswer('dataResult', payload);
  const streams = Array.isArray(
    (payload as { data?: { result?: unknown[] } }).data?.result,
  )
    ? (payload as { data: { result: unknown[] } }).data.result
    : [];
  // The response type, not the query text, says whether these are metric samples or log lines.
  const resultType = (payload as { data?: { resultType?: unknown } }).data
    ?.resultType;
  const isMetric = resultType === 'matrix' || resultType === 'vector';
  const evidence: EvidenceSummary[] = [];
  const partial = isPartialAnswer(payload);

  for (const stream of streams) {
    const item = stream as {
      stream?: Record<string, string>;
      metric?: Record<string, string>;
      values?: Array<[string, string]>;
      value?: [string, string];
    };
    const labels = item.stream ?? item.metric ?? {};
    const labelSummary = clip(
      Object.entries(labels)
        .map(([key, value]) => `${key}=${value}`)
        .join(', '),
      1000,
      credentialSecrets(job),
    );

    // One row per statistics series, as for Prometheus: a row per sample would let one series fill the row cap.
    if (resultType === 'matrix') {
      const fullUri = `${endpoint}/loki/api/v1/${lokiPath}?query=${encodeURIComponent(spec.query)}`;
      evidence.push({
        id: evidenceId(spec.connectorId, fullUri, JSON.stringify(labels)),
        sourceUri: clip(fullUri, 1000, credentialSecrets(job)),
        title: `Loki statistic: ${clip(labelSummary || spec.query, 160, credentialSecrets(job))}`,
        summary: clip(
          prometheusSeriesSummary(
            spec.query,
            labels,
            item.values as unknown as Array<[number, string]>,
            credentialSecrets(job),
          ),
          2000,
          credentialSecrets(job),
        ),
        evidenceType: 'metric',
        observedAt: dateFromUnixSeconds(
          item.values?.at(-1)?.[0],
          spec.timeWindow.end,
        ),
        resultHash: hashPayload(item),
      });
      continue;
    }

    const samples = item.value ? [item.value] : (item.values ?? []);
    for (const [timestampNs, line] of samples) {
      if (evidence.length > limit) {
        return bounded(evidence, limit);
      }

      const observedAt = isMetric
        ? dateFromUnixSeconds(timestampNs, spec.timeWindow.end)
        : dateFromUnixNs(timestampNs, spec.timeWindow.end);
      const titleLine =
        clip(line.trim(), 160, credentialSecrets(job)) ||
        (isMetric ? 'Loki statistic' : 'Loki log line');
      const fullUri = `${endpoint}/loki/api/v1/${lokiPath}?query=${encodeURIComponent(spec.query)}&ts=${encodeURIComponent(timestampNs)}`;
      const sourceUri = clip(fullUri, 1000, credentialSecrets(job));
      const severity = severityFromLogLine(line);

      evidence.push({
        // Hash the unclipped URI: truncation can drop &ts= and make rows collide. It is never emitted.
        id: evidenceId(spec.connectorId, fullUri, titleLine),
        sourceUri,
        title: `${isMetric ? 'Loki statistic' : 'Loki log'}: ${titleLine}`,
        summary: clip(
          [
            labelSummary ||
              `LogQL ${isMetric ? 'statistic' : 'match'} for ${spec.query}`,
            isMetric ? null : severity,
          ]
            .filter(Boolean)
            .join(' - '),
          2000,
          credentialSecrets(job),
        ),
        evidenceType: isMetric ? 'metric' : 'log',
        observedAt,
        resultHash: hashPayload({ labels, timestampNs, line }),
      });
    }
  }

  return bounded(evidence, limit, partial);
}

// A field name only; anything else could rewrite the time-range clause of the query string.
function elasticsearchTimestampField(value: unknown): string {
  const field = typeof value === 'string' ? value.trim() : '';
  if (!field) return '@timestamp';
  if (!/^[A-Za-z0-9_.@-]{1,128}$/.test(field)) {
    throw new Error(
      'Elasticsearch timestampField must be a field name of letters, digits, _ . @ or -',
    );
  }
  return field;
}

async function executeElasticsearch(
  job: LeasedJob,
): Promise<ConnectorExecutionResult> {
  const spec = job.jobSpec;
  const endpoint = normalizedEndpoint(spec);
  const limit = rowLimit(spec);
  const index =
    typeof spec.filters.index === 'string' && spec.filters.index.trim()
      ? spec.filters.index.trim()
      : null;
  const timestampField = elasticsearchTimestampField(
    spec.filters.timestampField,
  );
  const searchPath = index
    ? `/${encodeURIComponent(index)}/_search`
    : '/_search';
  const url = new URL(`${endpoint}${searchPath}`);
  url.searchParams.set(
    'q',
    `(${spec.query}) AND ${timestampField}:[${spec.timeWindow.start} TO ${spec.timeWindow.end}]`,
  );
  url.searchParams.set('size', String(limit + 1));
  url.searchParams.set('ignore_unavailable', 'true');
  url.searchParams.set('allow_no_indices', 'true');
  for (const [name, value] of Object.entries(
    elasticsearchNewestFirst(timestampField),
  )) {
    url.searchParams.set(name, value);
  }

  const payload = await fetchJson(
    url.toString(),
    null,
    spec.budget.maxSeconds * 1000,
    elasticsearchAuthHeaders(secretFromCredential(job)),
  );
  expectAnswer('elasticsearchHits', payload);
  const hits = Array.isArray(
    (payload as { hits?: { hits?: unknown[] } }).hits?.hits,
  )
    ? (payload as { hits: { hits: unknown[] } }).hits.hits
    : [];

  return bounded(
    hits.map((hit) => {
      const item = hit as {
        _id?: string;
        _index?: string;
        _score?: number;
        _source?: Record<string, unknown>;
      };
      const source = item._source ?? {};
      const message =
        sourceString(source, ['message', 'log', 'event.original', 'body']) ??
        clip(JSON.stringify(source), 500, credentialSecrets(job));
      const service = sourceString(source, [
        'service.name',
        'service',
        'app',
        'application',
      ]);
      const level = sourceString(source, ['log.level', 'level', 'severity']);
      const timestamp = sourceString(source, [
        '@timestamp',
        'timestamp',
        'time',
      ]);
      const observedAt = timestamp
        ? new Date(timestamp)
        : new Date(spec.timeWindow.end);
      const safeObservedAt = Number.isNaN(observedAt.getTime())
        ? spec.timeWindow.end
        : observedAt.toISOString();
      const titleLine =
        clip(message, 160, credentialSecrets(job)) ||
        clip(item._id, 160, credentialSecrets(job)) ||
        'Elasticsearch log document';
      const fullUri = `${endpoint}/${encodeURIComponent(item._index ?? index ?? '_all')}/_doc/${encodeURIComponent(item._id ?? titleLine)}`;
      const sourceUri = clip(fullUri, 1000, credentialSecrets(job));
      const severity = level ?? severityFromLogLine(message);

      return {
        id: evidenceId(spec.connectorId, fullUri, titleLine),
        sourceUri,
        title: `Elasticsearch log: ${titleLine}`,
        summary: clip(
          [
            item._index,
            service,
            severity,
            typeof item._score === 'number'
              ? `score ${item._score.toFixed(2)}`
              : null,
          ]
            .filter(Boolean)
            .join(' - '),
          2000,
          credentialSecrets(job),
        ),
        evidenceType: 'log',
        observedAt: safeObservedAt,
        resultHash: hashPayload(item),
      };
    }),
    limit,
    isPartialAnswer(payload),
  );
}

async function executeTempo(job: LeasedJob): Promise<ConnectorExecutionResult> {
  const spec = job.jobSpec;
  const endpoint = normalizedEndpoint(spec);
  const limit = rowLimit(spec);
  const normalizedQuery = normalizeTempoSearchQuery(spec.query);
  const url = new URL(`${endpoint}/api/search`);
  url.searchParams.set(
    'start',
    String(Math.floor(new Date(spec.timeWindow.start).getTime() / 1000)),
  );
  url.searchParams.set(
    'end',
    String(Math.floor(new Date(spec.timeWindow.end).getTime() / 1000)),
  );
  url.searchParams.set('limit', String(limit + 1));
  if (normalizedQuery.q) {
    url.searchParams.set('q', normalizedQuery.q);
  } else if (normalizedQuery.tags) {
    url.searchParams.set('tags', normalizedQuery.tags);
  }
  if (normalizedQuery.minDuration) {
    url.searchParams.set('minDuration', normalizedQuery.minDuration);
  }
  if (normalizedQuery.maxDuration) {
    url.searchParams.set('maxDuration', normalizedQuery.maxDuration);
  }

  const payload = await fetchJson(
    url.toString(),
    secretFromCredential(job),
    spec.budget.maxSeconds * 1000,
  );
  expectAnswer('tempoSearch', payload);
  const traces = Array.isArray((payload as { traces?: unknown[] }).traces)
    ? (payload as { traces: unknown[] }).traces
    : [];

  return bounded(
    traces.map((trace) => {
      const item = trace as {
        traceID?: string;
        traceId?: string;
        rootServiceName?: string;
        rootTraceName?: string;
        serviceStats?: Record<string, unknown>;
        startTimeUnixNano?: string | number;
        durationMs?: number;
        spanSet?: { spans?: unknown[] };
        spanSets?: Array<{ spans?: unknown[] }>;
      };
      const traceId = item.traceID ?? item.traceId ?? 'unknown-trace';
      const rootService = item.rootServiceName ?? 'unknown-service';
      const rootName = item.rootTraceName ?? 'trace';
      const sourceUri = `${endpoint}/api/traces/${encodeURIComponent(traceId)}`;
      const serviceNames = Object.keys(item.serviceStats ?? {}).slice(0, 10);
      const spans = [
        ...(Array.isArray(item.spanSet?.spans) ? item.spanSet.spans : []),
        ...(item.spanSets ?? []).flatMap((spanSet) =>
          Array.isArray(spanSet.spans) ? spanSet.spans : [],
        ),
      ];
      const spanAttributes = spans
        .flatMap((span) => {
          if (!span || typeof span !== 'object' || Array.isArray(span)) {
            return [];
          }
          const attributes = (span as { attributes?: unknown[] }).attributes;
          if (!Array.isArray(attributes)) return [];
          return attributes
            .map((attribute) => {
              if (
                !attribute ||
                typeof attribute !== 'object' ||
                Array.isArray(attribute)
              ) {
                return null;
              }
              const entry = attribute as { key?: unknown; value?: unknown };
              const key = stringValue(entry.key);
              const value = tempoAttributeValue(entry.value);
              return key && value ? `${key}=${value}` : null;
            })
            .filter((attribute): attribute is string => Boolean(attribute));
        })
        .slice(0, 12);
      const duration = durationSummary(item.durationMs);

      return {
        id: evidenceId(spec.connectorId, sourceUri, traceId),
        sourceUri,
        title: `Tempo trace: ${rootService} ${rootName}`,
        summary: [
          traceId,
          duration ? `duration ${duration}` : null,
          serviceNames.length ? `services ${serviceNames.join(', ')}` : null,
          tempoTraceHasError(trace) ? 'error' : null,
          spanAttributes.length
            ? `attributes ${spanAttributes.join(', ')}`
            : null,
        ]
          .filter(Boolean)
          .join(' - '),
        evidenceType: 'trace',
        observedAt: dateFromUnixNs(item.startTimeUnixNano, spec.timeWindow.end),
        resultHash: hashPayload(trace),
      };
    }),
    limit,
  );
}

async function executeCloudWatchAlarms(
  job: LeasedJob,
  query: CloudWatchQueryShape,
): Promise<ConnectorExecutionResult> {
  const spec = job.jobSpec;
  const endpoint = normalizedEndpoint(spec);
  const limit = rowLimit(spec);
  const body: Record<string, string> = {
    Action: 'DescribeAlarms',
    MaxRecords: String(Math.min(limit + 1, 100)),
  };
  const prefix = query.alarmPrefix ?? query.freeText;
  if (prefix && prefix !== '*') body.AlarmNamePrefix = prefix.slice(0, 255);
  if (
    query.stateValue &&
    ['OK', 'ALARM', 'INSUFFICIENT_DATA'].includes(query.stateValue)
  ) {
    body.StateValue = query.stateValue;
  }

  const xml = await cloudWatchRequest(job, body);
  const alarmsContainer = xmlBlocks(xml, 'MetricAlarms')[0] ?? '';
  const alarms = xmlBlocks(alarmsContainer, 'member');
  const region = cloudWatchRegion(endpoint, regionFromCredential(job));

  return bounded(
    alarms.map((alarm) => {
      const alarmName = xmlText(alarm, 'AlarmName') || 'CloudWatch alarm';
      const alarmArn = xmlText(alarm, 'AlarmArn');
      const stateValue = xmlText(alarm, 'StateValue');
      const metricName = xmlText(alarm, 'MetricName');
      const namespace = xmlText(alarm, 'Namespace');
      const stateUpdatedAt = xmlText(alarm, 'StateUpdatedTimestamp');
      const title = `CloudWatch alarm: ${alarmName}`;
      const sourceUri = `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${awsEncode(region)}#alarmsV2:alarm/${awsEncode(alarmName)}`;
      const severity = cloudWatchSeverity(stateValue);

      return {
        id: evidenceId(spec.connectorId, alarmArn || sourceUri, title),
        sourceUri,
        title,
        summary: [
          stateValue || 'unknown state',
          severity,
          namespace && metricName ? `${namespace}/${metricName}` : null,
          xmlText(alarm, 'StateReason'),
        ]
          .filter(Boolean)
          .join(' - '),
        evidenceType: 'metric',
        observedAt: stateUpdatedAt || spec.timeWindow.end,
        resultHash: hashPayload(alarm),
      };
    }),
    limit,
    Boolean(xmlText(xml, 'NextToken')),
  );
}

async function executeCloudWatchMetricData(
  job: LeasedJob,
  query: CloudWatchQueryShape,
): Promise<ConnectorExecutionResult> {
  const spec = job.jobSpec;
  if (!query.namespace || !query.metricName) {
    throw new Error(
      'AWS CloudWatch metric queries require namespace and metric',
    );
  }

  const endpoint = normalizedEndpoint(spec);
  const body: Record<string, string> = {
    Action: 'GetMetricData',
    StartTime: spec.timeWindow.start,
    EndTime: spec.timeWindow.end,
    'MetricDataQueries.member.1.Id': 'm1',
    'MetricDataQueries.member.1.ReturnData': 'true',
    'MetricDataQueries.member.1.MetricStat.Metric.Namespace': query.namespace,
    'MetricDataQueries.member.1.MetricStat.Metric.MetricName': query.metricName,
    'MetricDataQueries.member.1.MetricStat.Period': String(query.periodSeconds),
    'MetricDataQueries.member.1.MetricStat.Stat': query.statistic,
  };

  query.dimensions.slice(0, 10).forEach((dimension, index) => {
    const position = index + 1;
    body[
      `MetricDataQueries.member.1.MetricStat.Metric.Dimensions.member.${position}.Name`
    ] = dimension.name;
    body[
      `MetricDataQueries.member.1.MetricStat.Metric.Dimensions.member.${position}.Value`
    ] = dimension.value;
  });

  const { series, incomplete } = await readCloudWatchMetricData({
    request: (parameters, timeoutMs) =>
      cloudWatchRequest(job, parameters, timeoutMs),
    parameters: body,
    budgetMs: spec.budget.maxSeconds * 1000,
    xml: { text: xmlText, blocks: xmlBlocks },
  });
  const region = cloudWatchRegion(endpoint, regionFromCredential(job));

  const evidence = bounded(
    series.map((result) => {
      const label = result.label || `${query.namespace}/${query.metricName}`;
      const latestTimestamp = result.timestamps[0];
      const title = `CloudWatch metric: ${label}`;
      const sourceUri = `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${awsEncode(region)}#metricsV2`;

      return {
        id: evidenceId(spec.connectorId, sourceUri, title),
        sourceUri,
        title,
        summary: [
          ...cloudWatchSummary(result, incomplete),
          query.dimensions.length
            ? query.dimensions
                .map((dimension) => `${dimension.name}=${dimension.value}`)
                .join(', ')
            : null,
        ]
          .filter(Boolean)
          .join(' - '),
        evidenceType: 'metric',
        observedAt: latestTimestamp || spec.timeWindow.end,
        resultHash: hashPayload(result),
      };
    }),
    spec.budget.maxRows,
  );
  return { ...evidence, truncated: evidence.truncated || incomplete };
}

async function executeCloudWatch(
  job: LeasedJob,
): Promise<ConnectorExecutionResult> {
  const query = parseCloudWatchQuery(job.jobSpec.query);
  if (query.namespace && query.metricName) {
    return executeCloudWatchMetricData(job, query);
  }

  return executeCloudWatchAlarms(job, query);
}

const KNOWLEDGE_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/** requestPrivateAgentEndpoint does not cap bodies; knowledge pages are third-party sized. */
async function fetchBoundedJson(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<unknown> {
  assertAgentEndpointAllowed(url);
  return requestPrivateAgentEndpoint(
    url,
    {
      method: 'GET',
      headers: { Accept: 'application/json', ...headers },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    },
    async (response) => {
      if (response.status === 401 || response.status === 403) {
        throw new Error(`credentials rejected with HTTP ${response.status}`);
      }
      if (!response.ok) {
        throw new Error(
          `connector request failed with HTTP ${response.status}`,
        );
      }
      const reader = response.body?.getReader();
      if (!reader) return {};
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > KNOWLEDGE_MAX_RESPONSE_BYTES) {
          await reader.cancel();
          throw new Error('connector response too large');
        }
        chunks.push(value);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    },
  );
}

async function executeKnowledge(
  job: LeasedJob,
): Promise<ConnectorExecutionResult> {
  const spec = job.jobSpec;
  if (spec.connectorType !== 'jira' && spec.connectorType !== 'confluence') {
    throw new Error('Unsupported knowledge connector');
  }
  let providerHasMore = false;
  const items = await executeKnowledgeJob(
    {
      connectorType: spec.connectorType,
      connectorId: spec.connectorId,
      endpoint: normalizedEndpoint(spec),
      query: spec.query,
      windowStart: spec.timeWindow.start,
      windowEnd: spec.timeWindow.end,
      maxRows: spec.budget.maxRows,
      timeoutMs: Math.min(spec.budget.maxSeconds, 30) * 1000,
      email: credentialString(job, ['email', 'username']),
      token: apiKeyFromCredential(job),
    },
    {
      getJson: (url, headers, timeoutMs) =>
        fetchBoundedJson(url, headers, timeoutMs),
      evidenceId,
      hash: hashPayload,
      onMoreResults: () => {
        providerHasMore = true;
      },
    },
  );
  return bounded(items, spec.budget.maxRows, providerHasMore);
}

async function executeMcp(job: LeasedJob): Promise<ConnectorExecutionResult> {
  const spec = job.jobSpec;
  const operation = mcpOperationSchema.safeParse(spec.filters.mcp);
  if (!operation.success) throw new McpError('mcp_operation_invalid');
  const credential = job.credential?.value ?? null;
  const result = await executeMcpJob({
    connectorId: spec.connectorId,
    endpointUrl: spec.endpointUrl,
    credential,
    operation: operation.data,
    maxRows: spec.budget.maxRows,
    maxBytes: spec.budget.maxBytes,
    maxSeconds: spec.budget.maxSeconds,
  });
  return {
    evidence: result.evidence,
    truncated: result.truncated,
    resultHash: hashPayload({
      evidence: result.evidence,
      truncated: result.truncated,
    }),
  };
}

/**
 * Every connector's evidence is redacted and clipped to the app's result schema
 * (title 500, sourceUri 1000, summary 2000), so one oversized or credential-echoing
 * field can neither fail the whole result nor leak. Ids were hashed from the unclipped values.
 */
export async function executePrivateAgentConnectorJob(
  job: LeasedJob,
): Promise<ConnectorExecutionResult> {
  const result = await runConnectorJob(job);
  const secrets = credentialSecrets(job);
  const fallbackUri = () => {
    try {
      return clip(normalizedEndpoint(job.jobSpec), 1000, secrets);
    } catch {
      return ''; // connector types that need an endpointUrl and have none
    }
  };
  const evidence = result.evidence.map((item) => {
    const sanitized = {
      sourceUri:
        clip(item.sourceUri, 1000, secrets).trim() ||
        fallbackUri() ||
        job.jobSpec.connectorType,
      title: clip(item.title, 500, secrets).trim() || 'Untitled evidence',
      summary: clip(item.summary, 2000, secrets),
      evidenceType: item.evidenceType,
      observedAt: isoTimestamp(item.observedAt, job.jobSpec.timeWindow.end),
    };
    // Hashed from the sanitized fields only: a hash of the raw payload would let a reader confirm a
    // guess at a redacted secret.
    return { ...item, ...sanitized, resultHash: hashPayload(sanitized) };
  });
  return {
    evidence,
    truncated: result.truncated,
    resultHash: hashPayload({ evidence, truncated: result.truncated }),
  };
}

async function runConnectorJob(
  job: LeasedJob,
): Promise<ConnectorExecutionResult> {
  switch (job.jobSpec.connectorType) {
    case 'github':
      return executeGitHub(job);
    case 'prometheus':
      return executePrometheus(job);
    case 'grafana':
      return executeGrafana(job);
    case 'kubernetes':
      return executeKubernetes(job);
    case 'sentry':
      return executeSentry(job);
    case 'datadog':
      return executeDatadog(job);
    case 'loki':
      return executeLoki(job);
    case 'elasticsearch':
      return executeElasticsearch(job);
    case 'tempo':
      return executeTempo(job);
    case 'aws_cloudwatch':
      return executeCloudWatch(job);
    case 'jaeger':
    case 'newrelic':
    case 'splunk':
    case 'gcp_monitoring':
    case 'azure_monitor':
      return executeObservabilityProviderJob({
        connectorId: job.jobSpec.connectorId,
        connectorType: job.jobSpec.connectorType,
        endpointUrl: job.jobSpec.endpointUrl,
        query: job.jobSpec.query,
        timeWindow: job.jobSpec.timeWindow,
        budget: job.jobSpec.budget,
        credential: job.credential?.value ?? null,
      });
    case 'jira':
    case 'confluence':
      return executeKnowledge(job);
    case 'mcp':
      return executeMcp(job);
  }
}

/** The agent sends a bearer token, so plain HTTP is only allowed for local/private-network control planes. */
export function assertSecureApiUrl(apiUrl: string): void {
  const url = new URL(apiUrl);
  if (url.protocol === 'https:') return;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const family = isIP(host);
  const isLocal =
    url.protocol === 'http:' &&
    (host === 'localhost' ||
      host.endsWith('.localhost') ||
      // Single-label names (e.g. the Compose service "app"); never applies to IP literals.
      (family === 0 && !host.includes('.')) ||
      // Reserved private-network suffixes (Kubernetes services, mDNS, RFC 8375, internal zones).
      (family === 0 &&
        /\.(local|internal|lan|svc|cluster\.local|home\.arpa)$/.test(host)) ||
      // Only literal IPs: a DNS name such as "10.evil.com" is attacker-controlled, not private.
      (family === 4 &&
        /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(
          host,
        )) ||
      // Loopback, unique-local (fc00::/7) and link-local (fe80::/10) only.
      (family === 6 &&
        (host === '::1' ||
          /^(f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(host))));
  if (!isLocal) {
    throw new Error(
      'SUPERCHECK_API_URL must use https:// (http:// is only allowed for localhost or private-network hosts)',
    );
  }
}

/** PRIVATE_AGENT_POLL_INTERVAL_MS is a deprecated alias of PRIVATE_AGENT_RETRY_INTERVAL_MS. */
export function resolveRetryIntervalMs(
  env: Record<string, string | undefined> = process.env,
): number {
  if (
    env.PRIVATE_AGENT_RETRY_INTERVAL_MS === undefined &&
    env.PRIVATE_AGENT_POLL_INTERVAL_MS !== undefined
  ) {
    warnDeprecatedEnvOnce(
      'PRIVATE_AGENT_POLL_INTERVAL_MS',
      'PRIVATE_AGENT_RETRY_INTERVAL_MS',
    );
  }
  return Number(
    env.PRIVATE_AGENT_RETRY_INTERVAL_MS ??
      env.PRIVATE_AGENT_POLL_INTERVAL_MS ??
      DEFAULT_RETRY_INTERVAL_MS,
  );
}

function readConfig(): PrivateAgentConfig {
  const apiUrl = process.env.SUPERCHECK_API_URL?.replace(/\/$/, '');
  const agentId = process.env.PRIVATE_AGENT_ID;
  const credentialFile =
    process.env.PRIVATE_AGENT_CREDENTIAL_FILE?.trim() || null;
  const persistedToken = credentialFile
    ? readCredentialFile(credentialFile)
    : null;
  const token = persistedToken ?? process.env.PRIVATE_AGENT_TOKEN;

  if (!apiUrl || !agentId || !token) {
    throw new Error(
      'Private Agent mode requires SUPERCHECK_API_URL, PRIVATE_AGENT_ID, and PRIVATE_AGENT_TOKEN',
    );
  }

  assertSecureApiUrl(apiUrl);

  return {
    apiUrl,
    agentId,
    token,
    tokenSource: persistedToken ? 'file' : 'env',
    registrationToken: persistedToken
      ? (process.env.PRIVATE_AGENT_TOKEN ?? null)
      : null,
    credentialFile,
    agentVersion:
      process.env.PRIVATE_AGENT_VERSION?.trim() || getServiceVersion(),
    retryIntervalMs: resolveRetryIntervalMs(),
    leaseWaitMs: Number(
      process.env.PRIVATE_AGENT_LEASE_WAIT_MS ?? DEFAULT_LEASE_WAIT_MS,
    ),
    heartbeatIntervalMs: Number(
      process.env.PRIVATE_AGENT_HEARTBEAT_INTERVAL_MS ??
        DEFAULT_HEARTBEAT_INTERVAL_MS,
    ),
  };
}

function readCredentialFile(filePath: string) {
  if (!existsSync(filePath)) {
    return null;
  }

  const token = readFileSync(filePath, 'utf8').trim();
  return token.length > 0 ? token : null;
}

// The registration token is single use, so prove the credential path is writable before spending it.
function assertCredentialFileWritable(filePath: string) {
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    accessSync(
      existsSync(filePath) ? filePath : dirname(filePath),
      fsConstants.W_OK,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
    throw new Error(
      `PRIVATE_AGENT_CREDENTIAL_FILE ${filePath} is not writable (${code}); fix the volume ownership before registering`,
    );
  }
}

function writeCredentialFile(filePath: string, token: string) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  writeFileSync(filePath, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
}

class PrivateAgentHttpError extends Error {
  constructor(
    path: string,
    public readonly status: number,
  ) {
    super(`${path} failed with HTTP ${status}`);
  }
}

async function postJson(
  config: PrivateAgentConfig,
  path: string,
  body: unknown,
  timeoutMs = 30_000,
): Promise<unknown> {
  const response = await fetch(`${config.apiUrl}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  });

  if (!response.ok) {
    throw new PrivateAgentHttpError(path, response.status);
  }

  return response.json();
}

/** A revoked credential or disabled agent answers 401 forever; the agent exits once that has lasted this long. */
export const MIN_AUTH_FAILURE_COUNT = 3;
export const MIN_AUTH_FAILURE_SPAN_MS = 60_000;

export type AuthFailureState = { count: number; firstAt: number | null };

/** Tracks consecutive 401s; any other outcome (error or success) resets it. `exit` needs 3+ spanning 60s+. */
export function trackAuthFailure(
  previous: AuthFailureState,
  error: unknown,
  now: number,
): AuthFailureState & { exit: boolean } {
  if (!(error instanceof PrivateAgentHttpError && error.status === 401)) {
    return { count: 0, firstAt: null, exit: false };
  }
  const firstAt = previous.firstAt ?? now;
  const count = previous.count + 1;
  return {
    count,
    firstAt,
    exit:
      count >= MIN_AUTH_FAILURE_COUNT &&
      now - firstAt >= MIN_AUTH_FAILURE_SPAN_MS,
  };
}

class RegistrationExchangeHttpError extends Error {
  constructor(public readonly status: number) {
    super(
      `/api/private-agents/registration/exchange failed with HTTP ${status}`,
    );
  }
}

function isRegistrationToken(token: string) {
  return token.startsWith('scpa_') && !token.startsWith('scpac_');
}

async function requestRegistrationExchange(
  config: PrivateAgentConfig,
  token: string,
) {
  const response = await fetch(
    `${config.apiUrl}/api/private-agents/registration/exchange`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        agentId: config.agentId,
        protocolVersion: PROTOCOL_VERSION,
        agentVersion: config.agentVersion,
        capabilities: privateAgentCapabilities(),
      }),
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
    },
  );

  if (response.status === 401) {
    return null;
  }

  if (!response.ok) {
    throw new RegistrationExchangeHttpError(response.status);
  }

  return registrationExchangeResponseSchema.parse(await response.json());
}

function persistExchangedCredential(
  config: PrivateAgentConfig,
  token: string,
): PrivateAgentConfig {
  if (config.credentialFile) {
    writeCredentialFile(config.credentialFile, token);
  }

  return {
    ...config,
    token,
    tokenSource: config.credentialFile ? 'file' : 'env',
  };
}

export async function exchangeRegistrationToken(
  config: PrivateAgentConfig,
): Promise<PrivateAgentConfig> {
  const fallbackRegistrationToken = config.registrationToken?.trim();
  const canUseFallbackRegistrationToken = Boolean(
    fallbackRegistrationToken &&
    fallbackRegistrationToken !== config.token &&
    isRegistrationToken(fallbackRegistrationToken),
  );
  if (
    config.credentialFile &&
    (isRegistrationToken(config.token) || canUseFallbackRegistrationToken)
  ) {
    assertCredentialFileWritable(config.credentialFile);
  }

  if (!isRegistrationToken(config.token)) {
    if (canUseFallbackRegistrationToken) {
      const exchanged = await requestRegistrationExchange(
        config,
        fallbackRegistrationToken!,
      );
      return exchanged
        ? persistExchangedCredential(config, exchanged.token)
        : config;
    }

    return config;
  }

  try {
    const exchanged = await requestRegistrationExchange(config, config.token);
    return exchanged
      ? persistExchangedCredential(config, exchanged.token)
      : config;
  } catch (error) {
    if (
      canUseFallbackRegistrationToken &&
      error instanceof RegistrationExchangeHttpError &&
      [403, 410].includes(error.status)
    ) {
      const exchanged = await requestRegistrationExchange(
        config,
        fallbackRegistrationToken!,
      );
      return exchanged
        ? persistExchangedCredential(config, exchanged.token)
        : config;
    }

    throw error;
  }
}

/** The app stops sending searches to an unhealthy agent, so one failed request must not count as that. */
const MIN_UNHEALTHY_FAILURES = 3;

export function heartbeatState(
  consecutiveFailures: number,
  lastError?: string,
): { status: 'connected' | 'unhealthy'; errorCode?: string } {
  return consecutiveFailures < MIN_UNHEALTHY_FAILURES
    ? { status: 'connected' }
    : { status: 'unhealthy', errorCode: lastError };
}

async function sendHeartbeat(
  config: PrivateAgentConfig,
  status: 'connected' | 'unhealthy',
  activeJobCount: number,
  errorCode?: string,
) {
  const startedAt = Date.now();
  await postJson(config, '/api/private-agents/heartbeat', {
    agentId: config.agentId,
    status,
    protocolVersion: PROTOCOL_VERSION,
    agentVersion: config.agentVersion,
    activeJobCount,
    latencyMs: Date.now() - startedAt,
    errorCode,
    capabilities: {
      ...privateAgentCapabilities(),
    },
  });
}

/**
 * A leased job this agent cannot run: an unknown connector type or a spec it cannot parse.
 * Returns what is needed to fail it, or null when the response is a runnable job (or no job).
 */
export function unrunnableLeasedJob(
  raw: unknown,
): { jobId: string; leaseToken: string; errorCode: string } | null {
  const ids = z
    .object({
      job: z.object({ id: z.string().uuid() }),
      leaseToken: z.string(),
    })
    .safeParse(raw);
  if (!ids.success) return null;
  const type = z
    .object({
      job: z.object({ jobSpec: z.object({ connectorType: z.string() }) }),
    })
    .safeParse(raw);
  const errorCode =
    type.success &&
    !(SUPPORTED_SRE_CONNECTOR_TYPES as readonly string[]).includes(
      type.data.job.jobSpec.connectorType,
    )
      ? 'unsupported_connector_type'
      : leaseResponseSchema.safeParse(raw).success
        ? null
        : 'invalid_job_spec';
  return errorCode
    ? { jobId: ids.data.job.id, leaseToken: ids.data.leaseToken, errorCode }
    : null;
}

export async function leaseJob(
  config: PrivateAgentConfig,
): Promise<{ job: LeasedJob; leaseToken: string } | null> {
  const raw = await postJson(config, '/api/private-agents/jobs/lease', {
    waitMs: config.leaseWaitMs,
  });
  const unrunnable = unrunnableLeasedJob(raw);
  if (unrunnable) {
    // Fail the job instead of throwing: a parse error would re-lease it forever and jam the queue.
    const { errorCode, ...lease } = unrunnable;
    try {
      await postJson(config, '/api/private-agents/jobs/result', {
        ...lease,
        status: 'failed',
        evidence: [],
        truncated: false,
        errorCode,
      });
    } catch (error) {
      // The lease expires and the job is retried later; keep the agent loop running.
      console.warn(
        `[private-agent] Could not report ${errorCode} for job ${lease.jobId}:`,
        error,
      );
    }
    return null;
  }
  const payload = leaseResponseSchema.parse(raw);
  if (!payload.job) return null;
  if (!payload.leaseToken)
    throw new Error('Lease response omitted lease token');
  return { job: payload.job, leaseToken: payload.leaseToken };
}

/** Waits before each new attempt to deliver a result: long enough for the app to restart. */
const RESULT_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];
/** The lease keeps this much time for reporting; later the app has given the job to someone else. */
const RESULT_REPORT_MS = 45_000;

/** The app accepts the same result twice, so a lost answer or a server error is safe to retry. */
async function postResult(config: PrivateAgentConfig, payload: unknown) {
  const deadline = Date.now() + RESULT_REPORT_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await postJson(
        config,
        '/api/private-agents/jobs/result',
        payload,
        Math.min(30_000, deadline - Date.now()),
      );
    } catch (error) {
      const refused =
        error instanceof PrivateAgentHttpError && error.status < 500;
      const delay = RESULT_RETRY_DELAYS_MS[attempt];
      if (refused || !delay || Date.now() + delay >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

async function submitResult(
  config: PrivateAgentConfig,
  leased: { job: LeasedJob; leaseToken: string },
  status: 'completed' | 'failed',
  result?: ConnectorExecutionResult,
  errorCode?: string,
) {
  const payload = {
    jobId: leased.job.id,
    leaseToken: leased.leaseToken,
    status,
    resultHash: result?.resultHash,
    evidence: result?.evidence ?? [],
    truncated: result?.truncated ?? false,
    errorCode,
  };
  try {
    await postResult(config, payload);
  } catch (error) {
    // 413 is terminal: re-leasing would re-run the same oversized result forever.
    if (
      error instanceof PrivateAgentHttpError &&
      error.status === 413 &&
      status === 'completed'
    ) {
      await postResult(config, {
        jobId: leased.job.id,
        leaseToken: leased.leaseToken,
        status: 'failed',
        evidence: [],
        truncated: false,
        errorCode: 'result_too_large',
      });
      return;
    }
    throw error;
  }
}

const NETWORK_ERROR_CODE =
  /^E(?:AI_AGAIN|NOTFOUND|TIMEDOUT|HOSTUNREACH|NETUNREACH|CONN[A-Z]+)$/;

/** fetch only says "fetch failed": the reason (refused, unknown host, bad certificate) is a code on its cause. */
function failureText(error: Error): string {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    // The error itself can also be a local one, such as a file that cannot be read.
    const pattern =
      current === error ? NETWORK_ERROR_CODE : /^[A-Z][A-Z0-9_]+$/;
    if (typeof code === 'string' && pattern.test(code)) {
      return `Connection to the endpoint failed (${code})`;
    }
    current = current.cause;
  }
  return error.message;
}

export async function processLeasedJob(
  config: PrivateAgentConfig,
  leased: { job: LeasedJob; leaseToken: string },
): Promise<void> {
  let result: ConnectorExecutionResult;
  try {
    result = await executePrivateAgentConnectorJob(leased.job);
  } catch (error) {
    const errorCode =
      error instanceof Error
        ? clip(failureText(error), 100, credentialSecrets(leased.job))
        : 'private_agent_job_error';
    await submitResult(config, leased, 'failed', undefined, errorCode);
    console.warn(`Private Agent job failed: ${errorCode}`);
    return;
  }
  await submitResult(config, leased, 'completed', result);
}

export async function startPrivateAgentRunner(): Promise<void> {
  const config = await exchangeRegistrationToken(readConfig());
  let activeJobCount = 0;
  let consecutiveFailures = 0;
  let lastError: string | undefined;

  console.log(
    `Private Agent mode started for ${config.agentId}; long-polling ${config.apiUrl}`,
  );
  await sendHeartbeat(config, 'connected', activeJobCount);
  setInterval(() => {
    const { status, errorCode } = heartbeatState(
      consecutiveFailures,
      lastError,
    );
    void sendHeartbeat(config, status, activeJobCount, errorCode).catch(
      (error) => {
        console.warn(
          `Private Agent heartbeat failed: ${redactMcpText(error instanceof Error ? error.message : String(error))}`,
        );
      },
    );
  }, config.heartbeatIntervalMs);

  let authState: AuthFailureState = { count: 0, firstAt: null };
  for (;;) {
    try {
      const leased = await leaseJob(config);
      // A successful long-poll proves the control-plane connection recovered,
      // even when there is no queued job to execute.
      consecutiveFailures = 0;
      authState = { count: 0, firstAt: null };
      if (!leased) {
        if (config.leaseWaitMs <= 0) {
          await new Promise((resolve) =>
            setTimeout(resolve, config.retryIntervalMs),
          );
        }
        continue;
      }

      activeJobCount = 1;
      await processLeasedJob(config, leased);
      activeJobCount = 0;
    } catch (error) {
      activeJobCount = 0;
      consecutiveFailures += 1;
      lastError =
        error instanceof Error
          ? redactMcpText(error.message).slice(0, 100)
          : 'private_agent_error';
      console.warn(`Private Agent job loop failed: ${lastError}`);
      const tracked = trackAuthFailure(authState, error, Date.now());
      authState = tracked;
      if (tracked.exit) {
        console.error(
          `Private Agent credential revoked or agent disabled (HTTP 401 ${tracked.count} times over at least ${MIN_AUTH_FAILURE_SPAN_MS / 1000}s). Exiting; re-enable the agent or issue a new registration token, then restart it.`,
        );
        process.exit(1);
      }
      await new Promise((resolve) =>
        setTimeout(resolve, config.retryIntervalMs),
      );
    }
  }
}
