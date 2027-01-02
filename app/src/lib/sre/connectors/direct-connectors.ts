import crypto from "node:crypto";
import { describeConnectionError } from "./connection-error";

import { fetchConnectorEndpoint } from "./pinned-fetch";
import { redactConnectorText } from "./output-sanitizer";
import { logFetchRows, withLogFetchFallback } from "./log-compaction";
import {
  ObservabilityProviderConnector,
  isObservabilityProviderType,
} from "./providers/provider-connectors";
import { isValidKubernetesLabelSelector } from "./kubernetes-label-selector";
import {
  datadogEventFilter,
  elasticsearchAuthHeaders,
  elasticsearchNewestFirst,
  isPartialAnswer,
  sentryWindowQuery,
  answerList,
  expectAnswer,
  logTime,
  tempoTraceHasError,
  UNEXPECTED_ANSWER,
} from "./providers/provider-core";
import { ConfluenceConnector } from "./providers/confluence";
import { JiraConnector } from "./providers/jira";
import { NotionConnector } from "./providers/notion";
import {
  cloudWatchStats,
  cloudWatchSummary,
  readCloudWatchMetricData,
} from "./providers/cloudwatch-metrics";
import { ConnectorQueryRejectedError } from "./providers/provider-query-guards";

import {
  DEFAULT_CONNECTOR_OUTPUT_LIMITS,
  hashConnectorPayload,
  type Connector,
  type ConnectorDefinition,
  type ConnectorEvidenceItem,
  type ConnectorMetadata,
  type ConnectorSearchParams,
  type ConnectorType,
  type ConnectorValidationResult,
} from "./connector-base";

type DirectConnectorCredential = {
  secret?: string | null;
  apiKey?: string | null;
  applicationKey?: string | null;
  sessionToken?: string | null;
  region?: string | null;
  email?: string | null;
  // Every stored field, for providers with structured credentials.
  fields?: Record<string, string | number | boolean | null> | null;
};

type DirectConnectorOptions = ConnectorDefinition & {
  endpointUrl?: string | null;
  credential?: DirectConnectorCredential | null;
};

type FetchJsonOptions = {
  url: string;
  secret?: string | null;
  timeoutMs: number;
  headers?: HeadersInit;
};

async function fetchJson({
  url,
  secret,
  timeoutMs,
  headers = {},
}: FetchJsonOptions): Promise<unknown> {
  const response = await fetchConnectorEndpoint(url, {
    method: "GET",
    headers: {
      Accept: "application/json",
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
      ...headers,
    },
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
    redirect: "error",
  });

  // GitHub answers 403, not 429, when a token is over its rate limit.
  if (
    response.status === 403 &&
    (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after"))
  ) {
    throw new Error("rate limit reached (HTTP 403)");
  }

  if (response.status === 401 || response.status === 403) {
    throw new Error(`credentials rejected with HTTP ${response.status}`);
  }

  if (response.status === 404) {
    throw new Error("request failed with HTTP 404: path not found, check the endpoint URL and base path");
  }

  if (response.status === 400 || response.status === 422) {
    // The backend parsed and refused the query: fixable by the agent, not a connector outage.
    throw new ConnectorQueryRejectedError(
      `request rejected with HTTP ${response.status}; check the query syntax for this integration type`,
      response.status,
    );
  }

  if (!response.ok) {
    throw new Error(`request failed with HTTP ${response.status}`);
  }

  return response.json().catch((error: Error) => {
    // A sign-in page or a wrong path answers with HTML.
    if (error.name === "SyntaxError") throw new Error("the endpoint did not answer with JSON; check the endpoint URL");
    throw error;
  });
}

async function fetchOk({
  url,
  secret,
  timeoutMs,
  headers = {},
}: FetchJsonOptions): Promise<void> {
  const response = await fetchConnectorEndpoint(url, {
    method: "GET",
    headers: {
      Accept: "text/plain, application/json",
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
      ...headers,
    },
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
    redirect: "error",
  });

  if (response.status === 401 || response.status === 403) {
    throw new Error(`credentials rejected with HTTP ${response.status}`);
  }

  if (response.status === 404) {
    throw new Error("request failed with HTTP 404: path not found, check the endpoint URL and base path");
  }

  if (!response.ok) {
    throw new Error(`request failed with HTTP ${response.status}`);
  }
}

function safeEndpoint(endpointUrl: string | null | undefined) {
  if (!endpointUrl) return null;
  return endpointUrl.replace(/\/$/, "");
}

// Redact before clipping: a secret cut at the limit would no longer match its pattern.
function clipRedacted(value: string, max: number): string;
function clipRedacted(value: string | undefined, max: number): string | undefined;
function clipRedacted(value: string | undefined, max: number) {
  return value === undefined ? undefined : redactConnectorText(value).slice(0, max);
}

function evidenceId(connectorId: string, sourceUri: string, title: string) {
  return `connector_${hashConnectorPayload({ connectorId, sourceUri, title }).slice(0, 24)}`;
}

function dateFromUnixNs(value: string | number | undefined, fallback: Date) {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;

  // A finite value beyond the Date range (about ±8.64e15 ms) is still invalid.
  const date = new Date(Math.floor(numeric / 1_000_000));
  return Number.isNaN(date.getTime()) ? fallback : date;
}

function dateFromUnixSeconds(value: string | number | undefined, fallback: Date) {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const date = new Date(Number(value) * 1000);
  return Number.isNaN(date.getTime()) ? fallback : date;
}

function dateFromValue(value: unknown, fallback: Date) {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

function isWithinTimeWindow(value: unknown, start: Date, end: Date) {
  if (typeof value !== "string" && typeof value !== "number") return false;
  const timestamp = new Date(value);
  return (
    !Number.isNaN(timestamp.getTime()) && timestamp >= start && timestamp <= end
  );
}

function tokenizeConnectorQuery(query: string) {
  return query.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
}

function unquoteConnectorQueryValue(value: string) {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"')
    ? value.slice(1, -1)
    : value;
}

function requireSecret(secret: string | null, connectorName: string) {
  if (!secret) {
    throw new Error(
      `invalid credentials: ${connectorName} requires a read-only API token`,
    );
  }

  return secret;
}

function severityFromLogLine(value: string) {
  const lowered = value.toLowerCase();
  if (
    lowered.includes("fatal") ||
    lowered.includes("panic") ||
    lowered.includes("critical")
  )
    return "critical";
  if (lowered.includes("error") || lowered.includes("exception"))
    return "error";
  if (lowered.includes("warn")) return "warning";
  if (lowered.includes("info")) return "info";
  return undefined;
}

function sourceString(source: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" || typeof value === "boolean")
      return String(value);

    const nested = key.split(".").reduce<unknown>((current, part) => {
      if (current && typeof current === "object" && !Array.isArray(current)) {
        return (current as Record<string, unknown>)[part];
      }

      return undefined;
    }, source);
    if (typeof nested === "string" && nested.trim()) return nested.trim();
    if (typeof nested === "number" || typeof nested === "boolean")
      return String(nested);
  }

  return null;
}

function awsAmzDate(date = new Date()) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, "");
}

function awsDateStamp(amzDate: string) {
  return amzDate.slice(0, 8);
}

function hmac(key: crypto.BinaryLike | crypto.KeyObject, value: string) {
  return crypto.createHmac("sha256", key).update(value).digest();
}

function sha256Hex(value: string) {
  return crypto.createHash("sha256").update(value).digest("hex");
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
  return match?.[1] ?? "us-east-1";
}

function xmlDecode(value: string | undefined) {
  if (!value) return "";
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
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
  if (state === "ALARM") return "critical";
  if (state === "INSUFFICIENT_DATA") return "warning";
  if (state === "OK") return "info";
  return undefined;
}

function stringValue(value: unknown) {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  return null;
}

function tempoAttributeValue(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const attributeValue = value as Record<string, unknown>;
  return (
    stringValue(attributeValue.stringValue) ??
    stringValue(attributeValue.intValue) ??
    stringValue(attributeValue.doubleValue) ??
    stringValue(attributeValue.boolValue) ??
    stringValue(attributeValue.arrayValue)
  );
}

function durationSummary(durationMs: unknown) {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs))
    return null;
  if (durationMs >= 1000) return `${(durationMs / 1000).toFixed(2)}s`;
  return `${Math.round(durationMs)}ms`;
}

function isTraceQlQuery(query: string) {
  const trimmed = query.trim();
  return (
    trimmed.startsWith("{") ||
    trimmed.includes("&&") ||
    trimmed.includes("||") ||
    trimmed.includes("|")
  );
}

function normalizeTempoSearchQuery(query: string) {
  const trimmed = query.trim();
  if (!trimmed || trimmed === "*") {
    return { tags: "" };
  }

  if (isTraceQlQuery(trimmed)) {
    return { q: trimmed };
  }

  const tags: string[] = [];
  let minDuration: string | undefined;
  let maxDuration: string | undefined;

  for (const token of trimmed.split(/\s+/).filter(Boolean)) {
    const separator = token.indexOf(":");
    if (separator === -1) {
      tags.push(token.includes("=") ? token : `service.name=${token}`);
      continue;
    }

    const key = token.slice(0, separator).trim();
    const value = token.slice(separator + 1).trim();
    if (!key || !value) continue;

    const normalizedKey = key.toLowerCase();
    if (normalizedKey === "minduration") {
      minDuration = value;
    } else if (normalizedKey === "maxduration") {
      maxDuration = value;
    } else if (normalizedKey === "service") {
      tags.push(`service.name=${value}`);
    } else if (normalizedKey === "operation") {
      tags.push(`name=${value}`);
    } else {
      tags.push(`${key}=${value}`);
    }
  }

  return {
    tags: tags.join(" "),
    minDuration,
    maxDuration,
  };
}

abstract class BaseDirectConnector implements Connector {
  id: string;
  type: ConnectorType;
  riskLevel: ConnectorDefinition["riskLevel"];
  permissionLevel: ConnectorDefinition["permissionLevel"];
  sideEffectLevel: ConnectorDefinition["sideEffectLevel"];
  surfaces: ConnectorDefinition["surfaces"];
  evidenceTypes: ConnectorDefinition["evidenceTypes"];
  requires: ConnectorDefinition["requires"];
  status: ConnectorDefinition["status"];
  scopedServiceIds: string[];
  defaultTimeWindowMinutes: number;
  outputLimits: ConnectorDefinition["outputLimits"];
  protected readonly endpointUrl: string | null;
  protected readonly credential: DirectConnectorCredential | null;
  lastSearchTruncated = false;

  constructor(options: DirectConnectorOptions) {
    this.id = options.id;
    this.type = options.type;
    this.riskLevel = options.riskLevel;
    this.permissionLevel = options.permissionLevel;
    this.sideEffectLevel = options.sideEffectLevel;
    this.surfaces = options.surfaces;
    this.evidenceTypes = options.evidenceTypes;
    this.requires = options.requires;
    this.status = options.status;
    this.scopedServiceIds = options.scopedServiceIds;
    this.defaultTimeWindowMinutes = options.defaultTimeWindowMinutes;
    this.outputLimits = options.outputLimits;
    this.endpointUrl = safeEndpoint(options.endpointUrl);
    this.credential = options.credential ?? null;
  }

  abstract search(
    params: ConnectorSearchParams,
  ): Promise<ConnectorEvidenceItem[]>;
  abstract metadata(): ConnectorMetadata;

  async validate(): Promise<ConnectorValidationResult> {
    const startedAt = Date.now();

    try {
      await this.validationRequest();
      return { status: "valid", latencyMs: Date.now() - startedAt };
    } catch (error) {
      // A health check sends no user query, so a 400/422 is a plain failure here.
      const message =
        error instanceof ConnectorQueryRejectedError && error.httpStatus
          ? `request failed with HTTP ${error.httpStatus}`
          : describeConnectionError(error, "Integration validation failed");
      const lowerMessage = message.toLowerCase();
      return {
        status:
          lowerMessage.includes("credentials rejected") ||
          lowerMessage.includes("invalid credentials")
            ? "invalid_credentials"
            : "unreachable",
        message,
        latencyMs: Date.now() - startedAt,
      };
    }
  }

  protected abstract validationRequest(): Promise<unknown>;

  protected timeoutMs(params?: ConnectorSearchParams) {
    const maxSeconds =
      params?.budget.maxSeconds ??
      this.outputLimits.maxSeconds ??
      DEFAULT_CONNECTOR_OUTPUT_LIMITS.maxSeconds;
    return Math.min(maxSeconds * 1000, 30_000);
  }

  /** Keeps `limit` items and records whether any were left out. Ask the provider for one more than `limit` where it takes a limit. */
  protected capped<T>(items: T[], limit: number, providerHasMore = false): T[] {
    this.lastSearchTruncated = providerHasMore || items.length > limit;
    return items.slice(0, limit);
  }

  protected secret() {
    return typeof this.credential?.secret === "string"
      ? this.credential.secret
      : null;
  }

  protected apiKey() {
    return typeof this.credential?.apiKey === "string"
      ? this.credential.apiKey
      : this.secret();
  }

  protected applicationKey() {
    return typeof this.credential?.applicationKey === "string"
      ? this.credential.applicationKey
      : null;
  }

  protected sessionToken() {
    return typeof this.credential?.sessionToken === "string"
      ? this.credential.sessionToken
      : null;
  }

  protected region() {
    return typeof this.credential?.region === "string"
      ? this.credential.region
      : null;
  }
}

export class GitHubConnector extends BaseDirectConnector {
  constructor(
    options: Omit<
      DirectConnectorOptions,
      "type" | "surfaces" | "evidenceTypes" | "requires"
    >,
  ) {
    super({
      ...options,
      type: "github",
      surfaces: ["code", "deploys"],
      evidenceTypes: ["deployment", "document"],
      requires: ["credentials", "service_scope", "time_window"],
      endpointUrl: options.endpointUrl ?? "https://api.github.com",
    });
  }

  metadata(): ConnectorMetadata {
    return {
      id: this.id,
      type: this.type,
      displayName: "GitHub",
      description:
        "Read-only commits, pull requests, and deployment context from GitHub.",
      surfaces: this.surfaces,
      evidenceTypes: this.evidenceTypes,
      requires: this.requires,
    };
  }

  protected validationRequest() {
    return fetchJson({
      url: `${this.endpointUrl}/rate_limit`,
      secret: this.secret(),
      timeoutMs: this.timeoutMs(),
      headers: { "X-GitHub-Api-Version": "2022-11-28" },
    }).then((payload) => expectAnswer("githubRateLimit", payload));
  }

  async search(
    params: ConnectorSearchParams,
  ): Promise<ConnectorEvidenceItem[]> {
    const query = params.query.trim();
    const boundedQuery = `${query} committer-date:${params.timeWindow.start.toISOString()}..${params.timeWindow.end.toISOString()}`;
    const url = `${this.endpointUrl}/search/commits?q=${encodeURIComponent(boundedQuery)}&per_page=${Math.min(Math.max(params.budget.maxRows * 2, params.budget.maxRows), 100)}`;
    const payload = await fetchJson({
      url,
      secret: this.secret(),
      timeoutMs: this.timeoutMs(params),
      headers: {
        Accept: "application/vnd.github.cloak-preview+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });

    const items = answerList(payload, "items");
    const inWindow = items.filter((item) => {
      const commit = item as {
        commit?: {
          committer?: { date?: string };
          author?: { date?: string };
        };
      };
      return isWithinTimeWindow(
        commit.commit?.committer?.date ?? commit.commit?.author?.date,
        params.timeWindow.start,
        params.timeWindow.end,
      );
    });
    const { incomplete_results: timedOut, total_count: total } = payload as {
      incomplete_results?: boolean;
      total_count?: number;
    };
    // GitHub sets incomplete_results when its search timed out before finding every match.
    const hasMore = timedOut === true || (total ?? 0) > items.length;
    return this.capped(inWindow, params.budget.maxRows, hasMore).map((item) => {
      const commit = item as {
        html_url?: string;
        sha?: string;
        commit?: {
          message?: string;
          author?: { date?: string; name?: string };
          committer?: { date?: string };
        };
        repository?: { full_name?: string };
      };
      const title =
        clipRedacted(commit.commit?.message?.split("\n")[0], 180) ||
        commit.sha ||
        "GitHub commit";
      const sourceUri =
        commit.html_url ??
        `${this.endpointUrl}/search?q=${encodeURIComponent(boundedQuery)}`;
      const commitTimestamp =
        commit.commit?.committer?.date ?? commit.commit?.author?.date;

      return {
        id: evidenceId(this.id, sourceUri, title),
        source: "github",
        sourceUri,
        title,
        summary: [
          commit.repository?.full_name,
          commit.commit?.author?.name,
          commit.sha?.slice(0, 12),
        ]
          .filter(Boolean)
          .join(" · "),
        rawContent: commit.commit?.message,
        evidenceType: "deployment",
        metadata: {
          timestamp: commitTimestamp
            ? new Date(commitTimestamp)
            : params.timeWindow.end,
          tags: ["github", "commit"],
        },
        citation: {
          connectorId: this.id,
          query: boundedQuery,
          resultHash: hashConnectorPayload(commit),
        },
      };
    });
  }
}

export class GitLabConnector extends BaseDirectConnector {
  constructor(
    options: Omit<
      DirectConnectorOptions,
      "type" | "surfaces" | "evidenceTypes" | "requires"
    >,
  ) {
    super({
      ...options,
      type: "gitlab",
      surfaces: ["code", "deploys"],
      evidenceTypes: ["deployment", "document"],
      requires: ["credentials", "service_scope", "time_window"],
      endpointUrl: options.endpointUrl ?? "https://gitlab.com/api/v4",
    });
  }

  metadata(): ConnectorMetadata {
    return {
      id: this.id,
      type: this.type,
      displayName: "GitLab",
      description:
        "Read-only commit and deployment change context from GitLab.",
      surfaces: this.surfaces,
      evidenceTypes: this.evidenceTypes,
      requires: this.requires,
    };
  }

  protected validationRequest() {
    const token = requireSecret(this.secret(), "GitLab");
    return fetchJson({
      url: `${this.endpointUrl}/user`,
      timeoutMs: this.timeoutMs(),
      headers: { "PRIVATE-TOKEN": token },
    }).then((payload) => expectAnswer("gitlabUser", payload));
  }

  async search(
    params: ConnectorSearchParams,
  ): Promise<ConnectorEvidenceItem[]> {
    const token = requireSecret(this.secret(), "GitLab");
    const projectMatch = params.query.match(/(?:^|\s)project:([^\s]+)/i);
    const project = projectMatch?.[1]?.trim();

    if (!projectMatch || !project) {
      throw new ConnectorQueryRejectedError("GitLab queries require project:<project-id-or-path>");
    }

    const search = params.query.replace(projectMatch[0], " ").trim();
    const url = new URL(
      `${this.endpointUrl}/projects/${encodeURIComponent(project)}/repository/commits`,
    );
    url.searchParams.set("since", params.timeWindow.start.toISOString());
    url.searchParams.set("until", params.timeWindow.end.toISOString());
    url.searchParams.set(
      "per_page",
      String(Math.min(params.budget.maxRows + 1, 100)),
    );
    if (search) url.searchParams.set("search", search);

    const payload = await fetchJson({
      url: url.toString(),
      timeoutMs: this.timeoutMs(params),
      headers: { "PRIVATE-TOKEN": token },
    });
    const commits = answerList(payload);

    return this.capped(commits, params.budget.maxRows, commits.length >= 100).map((item) => {
      const commit = item as {
        id?: string;
        short_id?: string;
        title?: string;
        message?: string;
        author_name?: string;
        committed_date?: string;
        created_at?: string;
        web_url?: string;
      };
      const title =
        clipRedacted(commit.title, 180) || commit.short_id || "GitLab commit";
      const sourceUri =
        commit.web_url ??
        `${this.endpointUrl}/projects/${encodeURIComponent(project)}/repository/commits/${commit.id ?? ""}`;

      return {
        id: evidenceId(this.id, sourceUri, title),
        source: "gitlab",
        sourceUri,
        title,
        summary: [project, commit.author_name, commit.short_id]
          .filter(Boolean)
          .join(" · "),
        rawContent: commit.message,
        evidenceType: "deployment",
        metadata: {
          timestamp: dateFromValue(
            commit.committed_date ?? commit.created_at,
            params.timeWindow.end,
          ),
          tags: ["gitlab", "commit", `project:${project}`],
        },
        citation: {
          connectorId: this.id,
          query: params.query,
          resultHash: hashConnectorPayload(commit),
        },
      };
    });
  }
}

export class PagerDutyConnector extends BaseDirectConnector {
  constructor(
    options: Omit<
      DirectConnectorOptions,
      "type" | "surfaces" | "evidenceTypes" | "requires"
    >,
  ) {
    super({
      ...options,
      type: "pagerduty",
      surfaces: ["tickets"],
      evidenceTypes: ["event"],
      requires: ["credentials", "service_scope", "time_window"],
      endpointUrl: options.endpointUrl ?? "https://api.pagerduty.com",
    });
  }

  metadata(): ConnectorMetadata {
    return {
      id: this.id,
      type: this.type,
      displayName: "PagerDuty",
      description:
        "Read-only incident state, urgency, and service context from PagerDuty.",
      surfaces: this.surfaces,
      evidenceTypes: this.evidenceTypes,
      requires: this.requires,
    };
  }

  private headers() {
    const token = requireSecret(this.secret(), "PagerDuty");
    return {
      Accept: "application/vnd.pagerduty+json;version=2",
      Authorization: `Token token=${token}`,
    };
  }

  protected validationRequest() {
    return fetchJson({
      url: `${this.endpointUrl}/incidents?limit=1&total=false`,
      timeoutMs: this.timeoutMs(),
      headers: this.headers(),
    }).then((payload) => answerList(payload, "incidents"));
  }

  async search(
    params: ConnectorSearchParams,
  ): Promise<ConnectorEvidenceItem[]> {
    const url = new URL(`${this.endpointUrl}/incidents`);
    url.searchParams.set("limit", String(Math.min(params.budget.maxRows, 100)));
    url.searchParams.set("total", "false");
    url.searchParams.set("since", params.timeWindow.start.toISOString());
    url.searchParams.set("until", params.timeWindow.end.toISOString());
    url.searchParams.set("sort_by", "created_at:desc");

    const queryTokens = params.query.trim().split(/\s+/).filter(Boolean);
    let hasLocalTerms = false;
    for (const token of queryTokens) {
      const [rawKey, ...rawValueParts] = token.split(":");
      const value = rawValueParts.join(":").trim();
      const key = rawKey.toLowerCase();
      if (key === "status" && value) {
        url.searchParams.append("statuses[]", value.toLowerCase());
      } else if (key === "urgency" && value) {
        url.searchParams.append("urgencies[]", value.toLowerCase());
      } else if (token !== "*") {
        hasLocalTerms = true;
      }
    }
    if (hasLocalTerms) {
      // PagerDuty's incident-list API has no arbitrary free-text parameter.
      // Fetch bounded provider headroom before applying title/service matching.
      url.searchParams.set("limit", "100");
    }

    const payload = await fetchJson({
      url: url.toString(),
      timeoutMs: this.timeoutMs(params),
      headers: this.headers(),
    });
    const incidents = answerList(payload, "incidents");
    const terms = params.query
      .toLowerCase()
      .split(/\s+/)
      // PagerDuty has already applied these, and matches any one of several.
      .filter((term) => !/^(status|urgency):./.test(term))
      .map((term) => term.replace(/^(status|urgency|service):/, ""))
      .filter((term) => term && term !== "*");

    const matches = incidents.filter((item) => {
      if (terms.length === 0) return true;
      const incident = item as Record<string, unknown>;
      const searchable = JSON.stringify({
        title: incident.title,
        incidentNumber: incident.incident_number,
        status: incident.status,
        urgency: incident.urgency,
        service: incident.service,
      }).toLowerCase();
      return terms.every((term) => searchable.includes(term));
    });
    // PagerDuty sets more when incidents remain past this page; with local terms, those were never matched.
    const hasMore = (payload as { more?: unknown }).more === true;
    return this.capped(matches, params.budget.maxRows, hasMore).map((item) => {
      const incident = item as {
        id?: string;
        incident_number?: number;
        title?: string;
        status?: string;
        urgency?: string;
        created_at?: string;
        last_status_change_at?: string;
        html_url?: string;
        service?: { id?: string; summary?: string };
        assignments?: Array<{ assignee?: { summary?: string } }>;
      };
      const title =
        clipRedacted(incident.title, 180) ||
        `PagerDuty incident #${incident.incident_number ?? "unknown"}`;
      const sourceUri =
        incident.html_url ??
        `${this.endpointUrl}/incidents/${incident.id ?? ""}`;

      return {
        id: evidenceId(this.id, sourceUri, title),
        source: "pagerduty",
        sourceUri,
        title,
        summary: [
          incident.status,
          incident.urgency,
          incident.service?.summary,
          incident.assignments?.[0]?.assignee?.summary,
        ]
          .filter(Boolean)
          .join(" · "),
        rawContent: JSON.stringify(incident),
        evidenceType: "event",
        metadata: {
          timestamp: dateFromValue(
            incident.last_status_change_at ?? incident.created_at,
            params.timeWindow.end,
          ),
          severity: incident.urgency === "high" ? "critical" : "warning",
          tags: [
            "pagerduty",
            "incident",
            incident.status,
            incident.urgency,
            incident.service?.summary,
          ].filter((value): value is string => Boolean(value)),
        },
        citation: {
          connectorId: this.id,
          query: params.query,
          resultHash: hashConnectorPayload(incident),
        },
      };
    });
  }
}

/** Numbers the model needs to answer "what was the rate": the stored summary is all it sees, so a bare sample count is not evidence. */
export function prometheusSeriesSummary(
  query: string,
  metric: Record<string, string> | undefined,
  values: Array<[number, string]> | undefined,
) {
  // A non-conforming server can send any shape; one bad series must not fail the whole search.
  const samples = (Array.isArray(values) ? values : []).map((sample) =>
    Number(Array.isArray(sample) ? sample[1] : NaN),
  );
  const points = samples.filter(Number.isFinite);
  // Redact before cutting, so a secret cut at the limit cannot slip out of its pattern.
  const cut = (text: string) => redactConnectorText(text).slice(0, 40);
  const labels = Object.entries(metric ?? {})
    .filter(([key]) => key !== "__name__")
    .slice(0, 6)
    .map(([key, value]) => `${cut(key)}=${cut(String(value))}`)
    .join(", ");
  const skipped = samples.length - points.length;
  const head = `${samples.length} samples returned for ${query}${skipped ? ` (${skipped} non-finite)` : ""}`;
  const labelText = labels ? ` [labels: ${labels}]` : "";
  if (points.length === 0) return head + labelText;
  const round = (n: number) => String(Number(n.toPrecision(6)));
  // The final sample can be NaN (for example an empty histogram window); say so instead of showing an older value as current.
  const finalValue = samples[samples.length - 1];
  const lastText = Number.isFinite(finalValue) ? round(finalValue) : "undefined (non-finite)";
  const min = points.reduce((a, b) => Math.min(a, b));
  const max = points.reduce((a, b) => Math.max(a, b));
  const avg = points.reduce((a, b) => a + b, 0) / points.length;
  // Stats come before the untrusted label text so a label cannot pose as the numbers.
  return `${head}; last=${lastText} min=${round(min)} max=${round(max)} avg=${round(avg)}${labelText}`;
}

export class PrometheusConnector extends BaseDirectConnector {
  constructor(
    options: Omit<
      DirectConnectorOptions,
      "type" | "surfaces" | "evidenceTypes" | "requires"
    >,
  ) {
    super({
      ...options,
      type: "prometheus",
      surfaces: ["metrics"],
      evidenceTypes: ["metric"],
      requires: ["network", "service_scope", "time_window", "allowlist"],
    });
  }

  metadata(): ConnectorMetadata {
    return {
      id: this.id,
      type: this.type,
      displayName: "Prometheus",
      description: "Read-only PromQL metric evidence.",
      surfaces: this.surfaces,
      evidenceTypes: this.evidenceTypes,
      requires: this.requires,
    };
  }

  protected validationRequest() {
    if (!this.endpointUrl)
      throw new Error("Prometheus endpoint URL is required");
    const now = Math.floor(Date.now() / 1000);
    return fetchJson({
      // The API every read uses: Mimir, Thanos and other compatible backends have no Prometheus status pages.
      url: `${this.endpointUrl}/api/v1/query_range?query=${encodeURIComponent("vector(1)")}&start=${now}&end=${now}&step=60`,
      secret: this.secret(),
      timeoutMs: this.timeoutMs(),
    }).then((payload) => expectAnswer("statusSuccess", payload));
  }

  async search(
    params: ConnectorSearchParams,
  ): Promise<ConnectorEvidenceItem[]> {
    if (!this.endpointUrl)
      throw new Error("Prometheus endpoint URL is required");

    const url = new URL(`${this.endpointUrl}/api/v1/query_range`);
    url.searchParams.set("query", params.query);
    url.searchParams.set(
      "start",
      String(Math.floor(params.timeWindow.start.getTime() / 1000)),
    );
    url.searchParams.set(
      "end",
      String(Math.floor(params.timeWindow.end.getTime() / 1000)),
    );
    url.searchParams.set("step", String(params.filters?.stepSeconds ?? 60));

    const payload = await fetchJson({
      url: url.toString(),
      secret: this.secret(),
      timeoutMs: this.timeoutMs(params),
    });
    expectAnswer("dataResult", payload);
    const result =
      (payload as { data?: { result?: unknown[] } }).data?.result ?? [];

    return this.capped(result, params.budget.maxRows, isPartialAnswer(payload)).map((series, index) => {
      const metricSeries = series as {
        metric?: Record<string, string>;
        values?: Array<[number, string]>;
      };
      const metricName = metricSeries.metric?.__name__ ?? params.query;
      const sourceUri = `${this.endpointUrl}/graph?g0.expr=${encodeURIComponent(params.query)}`;

      return {
        id: evidenceId(this.id, sourceUri, `${metricName}-${index}`),
        source: "prometheus",
        sourceUri,
        title: `Prometheus metric: ${metricName}`,
        summary: prometheusSeriesSummary(params.query, metricSeries.metric, metricSeries.values),
        rawContent: JSON.stringify(metricSeries),
        evidenceType: "metric",
        metadata: {
          timestamp: params.timeWindow.end,
          tags: ["prometheus", "metric"],
        },
        citation: {
          connectorId: this.id,
          query: params.query,
          resultHash: hashConnectorPayload(metricSeries),
        },
      };
    });
  }
}

export class GrafanaConnector extends BaseDirectConnector {
  constructor(
    options: Omit<
      DirectConnectorOptions,
      "type" | "surfaces" | "evidenceTypes" | "requires"
    >,
  ) {
    super({
      ...options,
      type: "grafana",
      surfaces: ["metrics", "native"],
      evidenceTypes: ["document", "topology"],
      requires: ["credentials", "network", "service_scope"],
    });
  }

  // Create-time validation accepts apiKey, api_key or secret, so reads must too.
  protected secret() {
    const credential = this.credential;
    for (const value of [credential?.secret, credential?.apiKey, credential?.fields?.api_key]) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return null;
  }

  metadata(): ConnectorMetadata {
    return {
      id: this.id,
      type: this.type,
      displayName: "Grafana",
      description: "Read-only dashboard and panel context from Grafana.",
      surfaces: this.surfaces,
      evidenceTypes: this.evidenceTypes,
      requires: this.requires,
    };
  }

  protected validationRequest() {
    if (!this.endpointUrl) throw new Error("Grafana endpoint URL is required");
    const url = new URL(`${this.endpointUrl}/api/search`);
    url.searchParams.set("limit", "1");
    return fetchJson({
      url: url.toString(),
      secret: this.secret(),
      timeoutMs: this.timeoutMs(),
    }).then((payload) => expectAnswer("list", payload));
  }

  async search(
    params: ConnectorSearchParams,
  ): Promise<ConnectorEvidenceItem[]> {
    if (!this.endpointUrl) throw new Error("Grafana endpoint URL is required");
    const endpointUrl = this.endpointUrl;

    const url = new URL(`${endpointUrl}/api/search`);
    url.searchParams.set("query", params.query);
    const limit = Math.min(params.budget.maxRows, 50);
    url.searchParams.set("limit", String(limit + 1));

    const payload = await fetchJson({
      url: url.toString(),
      secret: this.secret(),
      timeoutMs: this.timeoutMs(params),
    });
    expectAnswer("list", payload);
    const dashboards = Array.isArray(payload) ? payload : [];

    return this.capped(dashboards, limit).map((dashboard) => {
      const item = dashboard as {
        title?: string;
        url?: string;
        uri?: string;
        type?: string;
        tags?: string[];
      };
      const sourceUri = item.url ? `${endpointUrl}${item.url}` : endpointUrl;
      const title = item.title ?? item.uri ?? "Grafana dashboard";

      return {
        id: evidenceId(this.id, sourceUri, title),
        source: "grafana",
        sourceUri,
        title,
        summary: `Grafana ${item.type ?? "dashboard"} matched query ${params.query}`,
        rawContent: JSON.stringify(item),
        evidenceType: "document",
        metadata: {
          timestamp: params.timeWindow.end,
          tags: ["grafana", ...(item.tags ?? [])],
        },
        citation: {
          connectorId: this.id,
          query: params.query,
          resultHash: hashConnectorPayload(item),
        },
      };
    });
  }
}

export class KubernetesConnector extends BaseDirectConnector {
  constructor(
    options: Omit<
      DirectConnectorOptions,
      "type" | "surfaces" | "evidenceTypes" | "requires"
    >,
  ) {
    super({
      ...options,
      type: "kubernetes",
      surfaces: ["infra", "logs"],
      evidenceTypes: ["event", "topology"],
      requires: [
        "credentials",
        "network",
        "service_scope",
        "time_window",
        "allowlist",
      ],
    });
  }

  metadata(): ConnectorMetadata {
    return {
      id: this.id,
      type: this.type,
      displayName: "Kubernetes",
      description: "Read-only state, readiness and restarts of Kubernetes pods from the cluster API.",
      surfaces: this.surfaces,
      evidenceTypes: this.evidenceTypes,
      requires: this.requires,
    };
  }

  protected validationRequest() {
    if (!this.endpointUrl)
      throw new Error("Kubernetes API endpoint URL is required");
    return fetchJson({
      url: `${this.endpointUrl}/version`,
      secret: this.secret(),
      timeoutMs: this.timeoutMs(),
    }).then((payload) => expectAnswer("kubernetesVersion", payload));
  }

  async search(
    params: ConnectorSearchParams,
  ): Promise<ConnectorEvidenceItem[]> {
    if (!this.endpointUrl)
      throw new Error("Kubernetes API endpoint URL is required");
    const endpointUrl = this.endpointUrl;
    const namespace =
      typeof params.filters?.namespace === "string"
        ? params.filters.namespace
        : null;
    if (!namespace) {
      throw new Error(
        "Kubernetes integration searches require an explicit namespace",
      );
    }
    if (!isValidKubernetesLabelSelector(params.query)) {
      throw new Error(
        "Kubernetes integration query must be a valid label selector or *",
      );
    }
    const labelSelector =
      params.query.trim() && params.query.trim() !== "*"
        ? params.query.trim()
        : null;
    const basePath = `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods`;
    const podUrl = new URL(`${endpointUrl}${basePath}`);
    const limit = Math.min(params.budget.maxRows, 50);
    podUrl.searchParams.set("limit", String(limit + 1));
    if (labelSelector) {
      podUrl.searchParams.set("labelSelector", labelSelector);
    }

    const payload = await fetchJson({
      url: podUrl.toString(),
      secret: this.secret(),
      timeoutMs: this.timeoutMs(params),
    });
    expectAnswer("kubernetesList", payload);
    const pods = Array.isArray((payload as { items?: unknown[] }).items)
      ? (payload as { items: unknown[] }).items
      : [];

    const hasMore = Boolean(
      (payload as { metadata?: { continue?: string } }).metadata?.continue,
    );
    return this.capped(pods, limit, hasMore).map((pod) => {
      const item = pod as {
        metadata?: {
          name?: string;
          namespace?: string;
          uid?: string;
          creationTimestamp?: string;
          labels?: Record<string, string>;
          ownerReferences?: unknown[];
        };
        status?: {
          phase?: string;
          podIP?: string;
          startTime?: string;
          containerStatuses?: Array<{
            name?: string;
            ready?: boolean;
            restartCount?: number;
          }>;
        };
        spec?: { nodeName?: string; serviceAccountName?: string };
      };
      const podNamespace = item.metadata?.namespace ?? namespace ?? "default";
      const podName = item.metadata?.name ?? "unknown-pod";
      const sourceUri = `${endpointUrl}/api/v1/namespaces/${encodeURIComponent(podNamespace)}/pods/${encodeURIComponent(podName)}`;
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
        id: evidenceId(this.id, sourceUri, podName),
        source: "kubernetes",
        sourceUri,
        title: `Kubernetes pod: ${podNamespace}/${podName}`,
        summary: [
          `Phase ${item.status?.phase ?? "unknown"}`,
          `${restarts} restart(s)`,
          notReady.length ? `Not ready: ${notReady.join(", ")}` : null,
        ]
          .filter(Boolean)
          .join(" · "),
        rawContent: JSON.stringify({
          // No annotations: "kubectl apply" keeps a copy of the manifest there, with its environment values.
          metadata: {
            name: item.metadata?.name,
            namespace: item.metadata?.namespace,
            uid: item.metadata?.uid,
            creationTimestamp: item.metadata?.creationTimestamp,
            labels: item.metadata?.labels,
            ownerReferences: item.metadata?.ownerReferences,
          },
          status: item.status,
          spec: {
            nodeName: item.spec?.nodeName,
            serviceAccountName: item.spec?.serviceAccountName,
          },
        }),
        evidenceType: "topology",
        metadata: {
          timestamp: item.status?.startTime
            ? new Date(item.status.startTime)
            : params.timeWindow.end,
          severity:
            item.status?.phase === "Running" &&
            restarts === 0 &&
            notReady.length === 0
              ? "info"
              : "warning",
          tags: ["kubernetes", "pod", podNamespace],
        },
        citation: {
          connectorId: this.id,
          query: params.query,
          resultHash: hashConnectorPayload(item),
        },
      };
    });
  }
}

export class SentryConnector extends BaseDirectConnector {
  constructor(
    options: Omit<
      DirectConnectorOptions,
      "type" | "surfaces" | "evidenceTypes" | "requires"
    >,
  ) {
    super({
      ...options,
      type: "sentry",
      surfaces: ["logs", "traces"],
      evidenceTypes: ["event", "log"],
      requires: ["credentials", "network", "service_scope", "time_window"],
    });
  }

  metadata(): ConnectorMetadata {
    return {
      id: this.id,
      type: this.type,
      displayName: "Sentry",
      description:
        "Read-only Sentry issue context for incidents and regressions.",
      surfaces: this.surfaces,
      evidenceTypes: this.evidenceTypes,
      requires: this.requires,
    };
  }

  protected validationRequest() {
    if (!this.endpointUrl)
      throw new Error("Sentry project API endpoint URL is required");
    return fetchJson({
      url: `${this.endpointUrl}/issues/?limit=1`,
      secret: this.secret(),
      timeoutMs: this.timeoutMs(),
    }).then((payload) => answerList(payload));
  }

  async search(
    params: ConnectorSearchParams,
  ): Promise<ConnectorEvidenceItem[]> {
    if (!this.endpointUrl)
      throw new Error("Sentry project API endpoint URL is required");

    const url = new URL(`${this.endpointUrl}/issues/`);
    url.searchParams.set("query", sentryWindowQuery(params.query, params.timeWindow.start, params.timeWindow.end));
    const limit = Math.min(params.budget.maxRows, 50);
    url.searchParams.set("limit", String(limit + 1));

    const payload = await fetchJson({
      url: url.toString(),
      secret: this.secret(),
      timeoutMs: this.timeoutMs(params),
    });
    const issues = answerList(payload);

    return this.capped(issues, limit).map((issue) => {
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
        metadata?: Record<string, unknown>;
      };
      const title = item.title ?? item.shortId ?? item.id ?? "Sentry issue";
      const sourceUri =
        item.permalink ??
        `${this.endpointUrl}/issues/${encodeURIComponent(item.id ?? title)}/`;
      const observedAt = item.lastSeen ?? item.firstSeen;

      return {
        id: evidenceId(this.id, sourceUri, title),
        source: "sentry",
        sourceUri,
        title: `Sentry issue: ${title}`,
        summary: [
          item.shortId,
          item.culprit,
          item.status,
          item.count ? `${item.count} event(s) since first seen` : null,
        ]
          .filter(Boolean)
          .join(" · "),
        rawContent: JSON.stringify({ ...item, metadata: item.metadata ?? {} }),
        evidenceType: "event",
        metadata: {
          timestamp: observedAt ? new Date(observedAt) : params.timeWindow.end,
          severity: item.level ?? undefined,
          tags: ["sentry", "issue", item.status].filter(
            (value): value is string => Boolean(value),
          ),
        },
        citation: {
          connectorId: this.id,
          query: params.query,
          resultHash: hashConnectorPayload(item),
        },
      };
    });
  }
}

export class DatadogConnector extends BaseDirectConnector {
  constructor(
    options: Omit<
      DirectConnectorOptions,
      "type" | "surfaces" | "evidenceTypes" | "requires"
    >,
  ) {
    super({
      ...options,
      type: "datadog",
      surfaces: ["events"],
      evidenceTypes: ["event"],
      requires: ["credentials", "network", "service_scope", "time_window"],
      endpointUrl: options.endpointUrl ?? "https://api.datadoghq.com",
    });
  }

  metadata(): ConnectorMetadata {
    return {
      id: this.id,
      type: this.type,
      displayName: "Datadog",
      description:
        "Read-only Datadog event context for incident investigations.",
      surfaces: this.surfaces,
      evidenceTypes: this.evidenceTypes,
      requires: this.requires,
    };
  }

  private datadogHeaders() {
    const apiKey = this.apiKey();
    const applicationKey = this.applicationKey();
    if (!apiKey || !applicationKey) {
      throw new Error(
        "credentials rejected: Datadog integration requires apiKey and applicationKey credentials",
      );
    }

    return {
      "DD-API-KEY": apiKey,
      "DD-APPLICATION-KEY": applicationKey,
    };
  }

  private async datadogFetch(url: string, timeoutMs: number) {
    try {
      return await fetchJson({ url, timeoutMs, headers: this.datadogHeaders() });
    } catch (error) {
      if (error instanceof Error && error.message.includes("credentials rejected with HTTP 403")) {
        throw new Error(
          "credentials rejected with HTTP 403: check the API and application keys, and that the endpoint matches your Datadog site (api.datadoghq.com for US, api.datadoghq.eu for EU)",
        );
      }
      throw error;
    }
  }

  protected async validationRequest() {
    if (!this.endpointUrl) throw new Error("Datadog endpoint URL is required");
    // /api/v1/validate checks only the API key; the events read used by search needs both keys.
    const end = Math.floor(Date.now() / 1000);
    return answerList(
      await this.datadogFetch(
        `${this.endpointUrl}/api/v1/events?start=${end - 60}&end=${end}`,
        this.timeoutMs(),
      ),
      "events",
    );
  }

  async search(
    params: ConnectorSearchParams,
  ): Promise<ConnectorEvidenceItem[]> {
    if (!this.endpointUrl) throw new Error("Datadog endpoint URL is required");

    const url = new URL(`${this.endpointUrl}/api/v1/events`);
    url.searchParams.set(
      "start",
      String(Math.floor(params.timeWindow.start.getTime() / 1000)),
    );
    url.searchParams.set(
      "end",
      String(Math.floor(params.timeWindow.end.getTime() / 1000)),
    );
    url.searchParams.set("unaggregated", "true");
    let filter: Record<string, string>;
    try {
      filter = datadogEventFilter(params.query);
    } catch (error) {
      throw new ConnectorQueryRejectedError((error as Error).message);
    }
    for (const [name, value] of Object.entries(filter)) {
      url.searchParams.set(name, value);
    }

    const payload = await this.datadogFetch(url.toString(), this.timeoutMs(params));
    const events = answerList(payload, "events");

    return this.capped(events, params.budget.maxRows).map((event) => {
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
      const title = item.title ?? `Datadog event ${item.id ?? "unknown"}`;
      const sourceUri =
        item.url ??
        `${this.endpointUrl}/event/event?id=${encodeURIComponent(String(item.id ?? title))}`;

      return {
        id: evidenceId(this.id, sourceUri, title),
        source: "datadog",
        sourceUri,
        title: `Datadog event: ${title}`,
        summary: [
          item.alert_type,
          item.source,
          item.host,
          clipRedacted(item.text, 180),
        ]
          .filter(Boolean)
          .join(" · "),
        rawContent: JSON.stringify(item),
        evidenceType: "event",
        metadata: {
          timestamp: dateFromUnixSeconds(item.date_happened || undefined, params.timeWindow.end),
          severity: item.alert_type ?? undefined,
          tags: ["datadog", ...(item.tags ?? [])],
        },
        citation: {
          connectorId: this.id,
          query: params.query,
          resultHash: hashConnectorPayload(item),
        },
      };
    });
  }
}

export class LokiConnector extends BaseDirectConnector {
  constructor(
    options: Omit<
      DirectConnectorOptions,
      "type" | "surfaces" | "evidenceTypes" | "requires"
    >,
  ) {
    super({
      ...options,
      type: "loki",
      surfaces: ["logs"],
      evidenceTypes: ["log"],
      requires: ["network", "service_scope", "time_window", "allowlist"],
    });
  }

  metadata(): ConnectorMetadata {
    return {
      id: this.id,
      type: this.type,
      displayName: "Loki",
      description: "Read-only LogQL log evidence from Grafana Loki.",
      surfaces: this.surfaces,
      evidenceTypes: this.evidenceTypes,
      requires: this.requires,
    };
  }

  protected validationRequest() {
    if (!this.endpointUrl) throw new Error("Loki endpoint URL is required");
    return fetchJson({
      url: `${this.endpointUrl}/loki/api/v1/labels`,
      secret: this.secret(),
      timeoutMs: this.timeoutMs(),
    }).then((payload) => expectAnswer("statusSuccess", payload));
  }

  async search(
    params: ConnectorSearchParams,
  ): Promise<ConnectorEvidenceItem[]> {
    if (!this.endpointUrl) throw new Error("Loki endpoint URL is required");

    const url = new URL(`${this.endpointUrl}/loki/api/v1/${params.instant ? "query" : "query_range"}`);
    const isMetricQuery =
      /\b(?:[a-z_]+_over_time|rate|rate_counter|bytes_rate)\s*\(/i.test(
        params.query,
      );
    url.searchParams.set("query", params.query);
    if (params.instant) {
      // One value for exactly the window: the query's own [Nm] range ends at this time.
      url.searchParams.set("time", String(params.timeWindow.end.getTime() * 1_000_000));
    } else {
      url.searchParams.set(
        "start",
        String(params.timeWindow.start.getTime() * 1_000_000),
      );
      url.searchParams.set(
        "end",
        String(params.timeWindow.end.getTime() * 1_000_000),
      );
    }
    url.searchParams.set("direction", "backward");
    // Log queries over-fetch; sanitizeConnectorEvidence compacts repeats and applies maxRows.
    const { result: payload, rows: rowCap } = await withLogFetchFallback(
      isMetricQuery ? Math.min(params.budget.maxRows, 100) : logFetchRows(params.budget.maxRows),
      params.budget.maxRows,
      this.timeoutMs(params),
      (rows, timeoutMs) => {
        url.searchParams.set("limit", String(rows));
        return fetchJson({ url: url.toString(), secret: this.secret(), timeoutMs });
      },
    );
    expectAnswer("dataResult", payload);
    const streams = Array.isArray(
      (payload as { data?: { result?: unknown[] } }).data?.result,
    )
      ? (payload as { data: { result: unknown[] } }).data.result
      : [];
    const entries: ConnectorEvidenceItem[] = [];
    // The response type, not the query text, says whether these are metric samples or log lines.
    const resultType = (payload as { data?: { resultType?: unknown } }).data?.resultType;
    const isMetricResult = resultType === "matrix" || resultType === "vector";

    for (const stream of streams) {
      const item = stream as {
        stream?: Record<string, string>;
        metric?: Record<string, string>;
        values?: Array<[string, string]>;
        value?: [string, string];
      };
      const labels = item.stream ?? item.metric ?? {};
      const labelSummary = Object.entries(labels)
        .map(([key, value]) => `${key}=${value}`)
        .join(", ");

      // One row per statistics series, as for Prometheus: a row per sample would let one series fill the row cap.
      if (resultType === "matrix") {
        if (entries.length >= rowCap) {
          this.lastSearchTruncated = true;
          return entries;
        }
        const sourceUri = `${this.endpointUrl}/loki/api/v1/query_range?query=${encodeURIComponent(params.query)}`;
        entries.push({
          id: evidenceId(this.id, sourceUri, JSON.stringify(labels)),
          source: "loki",
          sourceUri,
          title: `Loki statistic: ${clipRedacted(labelSummary || params.query, 160)}`,
          summary: prometheusSeriesSummary(params.query, labels, item.values as unknown as Array<[number, string]>),
          rawContent: JSON.stringify(item),
          evidenceType: "metric",
          metadata: {
            timestamp: dateFromUnixSeconds(item.values?.at(-1)?.[0], params.timeWindow.end),
            tags: ["loki", ...Object.entries(labels).map(([key, value]) => `${key}:${value}`)],
          },
          citation: { connectorId: this.id, query: params.query, resultHash: hashConnectorPayload(item) },
        });
        continue;
      }

      // Log lines are newest-first in nanoseconds; an instant (vector) result is one [time, value] pair per series.
      const values = item.value ? [item.value] : item.values ?? [];
      for (const [timestampNs, line] of values) {
        if (entries.length >= rowCap) {
          this.lastSearchTruncated = true;
          return entries;
        }

        const observedAt = isMetricResult
          ? dateFromUnixSeconds(timestampNs, params.timeWindow.end)
          : dateFromUnixNs(timestampNs, params.timeWindow.end);
        const titleLine = clipRedacted(line.trim(), 160) || "Loki log line";
        const sourceUri = `${this.endpointUrl}/loki/api/v1/${params.instant ? "query" : "query_range"}?query=${encodeURIComponent(params.query)}&ts=${encodeURIComponent(timestampNs)}`;

        entries.push({
          id: evidenceId(this.id, sourceUri, titleLine),
          source: "loki",
          sourceUri,
          title: isMetricResult
            ? `Loki statistic: ${titleLine}`
            : `Loki log: ${titleLine}`,
          summary:
            labelSummary ||
            `LogQL ${isMetricResult ? "statistic" : "match"} for ${params.query}`,
          rawContent: line,
          evidenceType: isMetricResult ? "metric" : "log",
          metadata: {
            timestamp: observedAt,
            severity: severityFromLogLine(line),
            tags: [
              "loki",
              ...Object.entries(labels).map(
                ([key, value]) => `${key}:${value}`,
              ),
            ],
          },
          citation: {
            connectorId: this.id,
            query: params.query,
            resultHash: hashConnectorPayload({ labels, timestampNs, line }),
          },
        });
      }
    }

    // A full page of log lines may have left older ones unread.
    this.lastSearchTruncated = (!isMetricResult && entries.length >= rowCap) || isPartialAnswer(payload);
    return entries;
  }
}

export class ElasticsearchConnector extends BaseDirectConnector {
  constructor(
    options: Omit<
      DirectConnectorOptions,
      "type" | "surfaces" | "evidenceTypes" | "requires"
    >,
  ) {
    super({
      ...options,
      type: "elasticsearch",
      surfaces: ["logs"],
      evidenceTypes: ["log"],
      requires: ["network", "service_scope", "time_window", "allowlist"],
    });
  }

  metadata(): ConnectorMetadata {
    return {
      id: this.id,
      type: this.type,
      displayName: "Elasticsearch/OpenSearch",
      description:
        "Read-only log evidence from Elasticsearch-compatible search APIs.",
      surfaces: this.surfaces,
      evidenceTypes: this.evidenceTypes,
      requires: this.requires,
    };
  }

  protected validationRequest() {
    if (!this.endpointUrl)
      throw new Error("Elasticsearch endpoint URL is required");
    return fetchJson({
      url: `${this.endpointUrl}/_cluster/health`,
      headers: elasticsearchAuthHeaders(this.secret()),
      timeoutMs: this.timeoutMs(),
    }).then((payload) => expectAnswer("elasticsearchHealth", payload));
  }

  async search(
    params: ConnectorSearchParams,
  ): Promise<ConnectorEvidenceItem[]> {
    if (!this.endpointUrl)
      throw new Error("Elasticsearch endpoint URL is required");

    const index =
      typeof params.filters?.index === "string" && params.filters.index.trim()
        ? params.filters.index.trim()
        : null;
    // A field name only; anything else could rewrite the time-range clause of the query string.
    const requestedField =
      typeof params.filters?.timestampField === "string" ? params.filters.timestampField.trim() : "";
    if (requestedField && !/^[A-Za-z0-9_.@-]{1,128}$/.test(requestedField)) {
      throw new Error("Elasticsearch timestampField must be a field name of letters, digits, _ . @ or -");
    }
    const timestampField = requestedField || "@timestamp";
    const searchPath = index
      ? `/${encodeURIComponent(index)}/_search`
      : "/_search";
    const url = new URL(`${this.endpointUrl}${searchPath}`);
    url.searchParams.set(
      "q",
      `(${params.query}) AND ${timestampField}:[${params.timeWindow.start.toISOString()} TO ${params.timeWindow.end.toISOString()}]`,
    );
    url.searchParams.set("ignore_unavailable", "true");
    url.searchParams.set("allow_no_indices", "true");
    for (const [name, value] of Object.entries(elasticsearchNewestFirst(timestampField))) {
      url.searchParams.set(name, value);
    }
    // Over-fetch; sanitizeConnectorEvidence compacts repeats and applies maxRows.
    const { result: payload, rows: fetchRows } = await withLogFetchFallback(
      logFetchRows(params.budget.maxRows),
      params.budget.maxRows,
      this.timeoutMs(params),
      (rows, timeoutMs) => {
        url.searchParams.set("size", String(rows));
        return fetchJson({ url: url.toString(), headers: elasticsearchAuthHeaders(this.secret()), timeoutMs });
      },
    );
    expectAnswer("elasticsearchHits", payload);
    const hits = Array.isArray(
      (payload as { hits?: { hits?: unknown[] } }).hits?.hits,
    )
      ? (payload as { hits: { hits: unknown[] } }).hits.hits
      : [];

    // A full page may have left older lines unread.
    return this.capped(hits, fetchRows, hits.length >= fetchRows || isPartialAnswer(payload)).map((hit) => {
      const item = hit as {
        _id?: string;
        _index?: string;
        _score?: number;
        _source?: Record<string, unknown>;
      };
      const source = item._source ?? {};
      const message =
        sourceString(source, ["message", "log", "event.original", "body"]) ??
        clipRedacted(JSON.stringify(source), 500);
      const service = sourceString(source, [
        "service.name",
        "service",
        "app",
        "application",
      ]);
      const level = sourceString(source, ["log.level", "level", "severity"]);
      const observedAt = logTime(
        sourceString(source, [
          timestampField,
          "@timestamp",
          "timestamp",
          "time",
        ]),
        params.timeWindow.end,
      );
      const titleLine =
        clipRedacted(message, 160) || item._id || "Elasticsearch log document";
      const sourceUri = `${this.endpointUrl}/${encodeURIComponent(item._index ?? index ?? "_all")}/_doc/${encodeURIComponent(item._id ?? titleLine)}`;

      return {
        id: evidenceId(this.id, sourceUri, titleLine),
        source: "elasticsearch",
        sourceUri,
        title: `Elasticsearch log: ${titleLine}`,
        summary: [
          item._index,
          service,
          level,
          typeof item._score === "number"
            ? `score ${item._score.toFixed(2)}`
            : null,
        ]
          .filter(Boolean)
          .join(" · "),
        rawContent: JSON.stringify(source),
        evidenceType: "log",
        metadata: {
          timestamp: observedAt,
          severity: level ?? severityFromLogLine(message),
          tags: ["elasticsearch", item._index, service].filter(
            (value): value is string => Boolean(value),
          ),
        },
        citation: {
          connectorId: this.id,
          query: params.query,
          resultHash: hashConnectorPayload(item),
        },
      };
    });
  }
}

export class TempoConnector extends BaseDirectConnector {
  constructor(
    options: Omit<
      DirectConnectorOptions,
      "type" | "surfaces" | "evidenceTypes" | "requires"
    >,
  ) {
    super({
      ...options,
      type: "tempo",
      surfaces: ["traces"],
      evidenceTypes: ["trace"],
      requires: ["network", "service_scope", "time_window", "allowlist"],
    });
  }

  metadata(): ConnectorMetadata {
    return {
      id: this.id,
      type: this.type,
      displayName: "Grafana Tempo",
      description:
        "Read-only distributed trace search evidence from Grafana Tempo.",
      surfaces: this.surfaces,
      evidenceTypes: this.evidenceTypes,
      requires: this.requires,
    };
  }

  protected validationRequest() {
    if (!this.endpointUrl) throw new Error("Tempo endpoint URL is required");
    return fetchJson({
      // The search API that reads use: a gateway or hosted Tempo often does not expose /ready.
      url: `${this.endpointUrl}/api/search?limit=1`,
      secret: this.secret(),
      timeoutMs: this.timeoutMs(),
    }).then((payload) => expectAnswer("tempoSearch", payload));
  }

  async search(
    params: ConnectorSearchParams,
  ): Promise<ConnectorEvidenceItem[]> {
    if (!this.endpointUrl) throw new Error("Tempo endpoint URL is required");

    const normalizedQuery = normalizeTempoSearchQuery(params.query);
    const url = new URL(`${this.endpointUrl}/api/search`);
    url.searchParams.set(
      "start",
      String(Math.floor(params.timeWindow.start.getTime() / 1000)),
    );
    url.searchParams.set(
      "end",
      String(Math.floor(params.timeWindow.end.getTime() / 1000)),
    );
    const limit = Math.min(params.budget.maxRows, 100);
    url.searchParams.set("limit", String(limit + 1));

    if (normalizedQuery.q) {
      url.searchParams.set("q", normalizedQuery.q);
    } else if (normalizedQuery.tags) {
      url.searchParams.set("tags", normalizedQuery.tags);
    }

    if (normalizedQuery.minDuration) {
      url.searchParams.set("minDuration", normalizedQuery.minDuration);
    }

    if (normalizedQuery.maxDuration) {
      url.searchParams.set("maxDuration", normalizedQuery.maxDuration);
    }

    const payload = await fetchJson({
      url: url.toString(),
      secret: this.secret(),
      timeoutMs: this.timeoutMs(params),
    });
    expectAnswer("tempoSearch", payload);
    const traces = Array.isArray((payload as { traces?: unknown[] }).traces)
      ? (payload as { traces: unknown[] }).traces
      : [];

    return this.capped(traces, limit).map((trace) => {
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
      const traceId = item.traceID ?? item.traceId ?? "unknown-trace";
      const rootService = item.rootServiceName ?? "unknown-service";
      const rootName = item.rootTraceName ?? "trace";
      const sourceUri = `${this.endpointUrl}/api/traces/${encodeURIComponent(traceId)}`;
      const serviceNames = Object.keys(item.serviceStats ?? {}).slice(0, 10);
      const spans = [
        ...(Array.isArray(item.spanSet?.spans) ? item.spanSet.spans : []),
        ...(item.spanSets ?? []).flatMap((spanSet) =>
          Array.isArray(spanSet.spans) ? spanSet.spans : [],
        ),
      ];
      const allAttributes = spans
        .flatMap((span) => {
          if (!span || typeof span !== "object" || Array.isArray(span))
            return [];
          const attributes = (span as { attributes?: unknown[] }).attributes;
          if (!Array.isArray(attributes)) return [];
          return attributes
            .map((attribute) => {
              if (
                !attribute ||
                typeof attribute !== "object" ||
                Array.isArray(attribute)
              )
                return null;
              const entry = attribute as { key?: unknown; value?: unknown };
              const key = stringValue(entry.key);
              const value = tempoAttributeValue(entry.value);
              return key && value ? `${key}=${value}` : null;
            })
            .filter((attribute): attribute is string => Boolean(attribute));
        });
      const spanAttributes = allAttributes.slice(0, 12);
      const hasError = tempoTraceHasError(trace, allAttributes);
      const duration = durationSummary(item.durationMs);

      return {
        id: evidenceId(this.id, sourceUri, traceId),
        source: "tempo",
        sourceUri,
        title: `Tempo trace: ${rootService} ${rootName}`,
        summary: [
          traceId,
          duration ? `duration ${duration}` : null,
          serviceNames.length ? `services ${serviceNames.join(", ")}` : null,
          hasError ? "error" : null,
          spanAttributes.length
            ? `attributes ${spanAttributes.join(", ")}`
            : null,
        ]
          .filter(Boolean)
          .join(" · "),
        rawContent: JSON.stringify({
          traceID: traceId,
          rootServiceName: item.rootServiceName,
          rootTraceName: item.rootTraceName,
          durationMs: item.durationMs,
          startTimeUnixNano: item.startTimeUnixNano,
          serviceStats: item.serviceStats,
          spanAttributes,
        }),
        evidenceType: "trace",
        metadata: {
          timestamp: dateFromUnixNs(
            item.startTimeUnixNano,
            params.timeWindow.end,
          ),
          severity: hasError ? "error" : undefined,
          tags: [
            "tempo",
            "trace",
            rootService,
            ...serviceNames.map((service) => `service:${service}`),
            ...spanAttributes,
          ],
        },
        citation: {
          connectorId: this.id,
          query: params.query,
          resultHash: hashConnectorPayload(trace),
        },
      };
    });
  }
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

export class AwsCloudWatchConnector extends BaseDirectConnector {

  constructor(
    options: Omit<
      DirectConnectorOptions,
      "type" | "surfaces" | "evidenceTypes" | "requires"
    >,
  ) {
    super({
      ...options,
      type: "aws_cloudwatch",
      surfaces: ["metrics", "infra"],
      evidenceTypes: ["metric", "event"],
      requires: [
        "credentials",
        "network",
        "service_scope",
        "time_window",
        "allowlist",
      ],
      endpointUrl:
        options.endpointUrl ?? "https://monitoring.us-east-1.amazonaws.com",
    });
  }

  metadata(): ConnectorMetadata {
    return {
      id: this.id,
      type: this.type,
      displayName: "AWS CloudWatch",
      description:
        "Read-only CloudWatch alarm and metric evidence for AWS-backed services.",
      surfaces: this.surfaces,
      evidenceTypes: this.evidenceTypes,
      requires: this.requires,
    };
  }

  protected validationRequest() {
    return this.cloudWatchRequest({
      Action: "DescribeAlarms",
      MaxRecords: "1",
    });
  }

  async search(
    params: ConnectorSearchParams,
  ): Promise<ConnectorEvidenceItem[]> {
    const query = this.parseQuery(params.query);

    if (query.namespace && query.metricName) {
      return this.searchMetricData(params, query);
    }

    return this.searchAlarms(params, query);
  }

  private awsCredentials() {
    const accessKeyId = this.apiKey();
    const secretAccessKey = this.secret();
    if (!accessKeyId || !secretAccessKey) {
      throw new Error(
        "AWS CloudWatch integration requires apiKey/accessKeyId and secret/secretAccessKey credentials",
      );
    }

    return {
      accessKeyId,
      secretAccessKey,
      sessionToken: this.sessionToken() ?? this.applicationKey(),
    };
  }

  private async cloudWatchRequest(
    parameters: Record<string, string>,
    params?: ConnectorSearchParams,
    timeoutMs = this.timeoutMs(params),
  ) {
    if (!this.endpointUrl)
      throw new Error("AWS CloudWatch endpoint URL is required");

    const endpoint = new URL(this.endpointUrl);
    const region = cloudWatchRegion(this.endpointUrl, this.region());
    const credentials = this.awsCredentials();
    const amzDate = awsAmzDate();
    const dateStamp = awsDateStamp(amzDate);
    const body = new URLSearchParams({
      Version: "2010-08-01",
      ...parameters,
    }).toString();
    const payloadHash = sha256Hex(body);
    const canonicalHeaders =
      [
        "content-type:application/x-www-form-urlencoded; charset=utf-8",
        `host:${endpoint.host}`,
        `x-amz-date:${amzDate}`,
        ...(credentials.sessionToken
          ? [`x-amz-security-token:${credentials.sessionToken}`]
          : []),
      ].join("\n") + "\n";
    const signedHeaders = [
      "content-type",
      "host",
      "x-amz-date",
      ...(credentials.sessionToken ? ["x-amz-security-token"] : []),
    ].join(";");
    const canonicalRequest = [
      "POST",
      endpoint.pathname || "/",
      "",
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");
    const credentialScope = `${dateStamp}/${region}/monitoring/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join("\n");
    const signingKey = hmac(
      hmac(
        hmac(hmac(`AWS4${credentials.secretAccessKey}`, dateStamp), region),
        "monitoring",
      ),
      "aws4_request",
    );
    const signature = crypto
      .createHmac("sha256", signingKey)
      .update(stringToSign)
      .digest("hex");
    const authorization = `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const response = await fetchConnectorEndpoint(this.endpointUrl, {
      method: "POST",
      headers: {
        Accept: "application/xml",
        Authorization: authorization,
        "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
        "X-Amz-Date": amzDate,
        ...(credentials.sessionToken
          ? { "X-Amz-Security-Token": credentials.sessionToken }
          : {}),
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
      redirect: "error",
    });

    if (response.status === 401 || response.status === 403) {
      throw new Error(`credentials rejected with HTTP ${response.status}`);
    }

    if (!response.ok) {
      throw new Error(`request failed with HTTP ${response.status}`);
    }

    const xml = await response.text();
    // A sign-in page or proxy also answers 200, and would read as "no alarms".
    if (!xml.includes(`<${parameters.Action}Response`)) {
      throw new Error(UNEXPECTED_ANSWER);
    }
    return xml;
  }

  private parseQuery(query: string): CloudWatchQueryShape {
    const parsed: CloudWatchQueryShape = {
      statistic: "Average",
      periodSeconds: 60,
      dimensions: [],
      freeText: "",
    };
    const freeText: string[] = [];

    for (const token of tokenizeConnectorQuery(query)) {
      const separator = token.indexOf(":");
      if (separator === -1) {
        freeText.push(token);
        continue;
      }

      const key = token.slice(0, separator).toLowerCase();
      const value = unquoteConnectorQueryValue(
        token.slice(separator + 1).trim(),
      );
      if (!value) continue;

      if (key === "namespace" || key === "ns") parsed.namespace = value;
      else if (key === "metric" || key === "metricname")
        parsed.metricName = value;
      else if (key === "stat" || key === "statistic") parsed.statistic = value;
      else if (key === "period" || key === "periodseconds")
        parsed.periodSeconds = Math.min(
          Math.max(Number(value) || 60, 60),
          3600,
        );
      else if (key === "state") parsed.stateValue = value.toUpperCase();
      else if (key === "prefix" || key === "alarmprefix")
        parsed.alarmPrefix = value;
      else if (key === "dimension" || key === "dim") {
        const equalsAt = value.indexOf("=");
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

    parsed.freeText = freeText.join(" ").trim();
    return parsed;
  }

  private async searchAlarms(
    params: ConnectorSearchParams,
    query: CloudWatchQueryShape,
  ): Promise<ConnectorEvidenceItem[]> {
    if (!this.endpointUrl)
      throw new Error("AWS CloudWatch endpoint URL is required");

    const body: Record<string, string> = {
      Action: "DescribeAlarms",
      MaxRecords: String(Math.min(params.budget.maxRows + 1, 100)),
    };
    const prefix = query.alarmPrefix ?? query.freeText;
    if (prefix && prefix !== "*") body.AlarmNamePrefix = prefix.slice(0, 255);
    if (
      query.stateValue &&
      ["OK", "ALARM", "INSUFFICIENT_DATA"].includes(query.stateValue)
    ) {
      body.StateValue = query.stateValue;
    }

    const xml = await this.cloudWatchRequest(body, params);
    const alarmsContainer = xmlBlocks(xml, "MetricAlarms")[0] ?? "";
    const alarms = xmlBlocks(alarmsContainer, "member");

    return this.capped(alarms, params.budget.maxRows, Boolean(xmlText(xml, "NextToken"))).map((alarm) => {
      const alarmName = xmlText(alarm, "AlarmName") || "CloudWatch alarm";
      const alarmArn = xmlText(alarm, "AlarmArn");
      const stateValue = xmlText(alarm, "StateValue");
      const metricName = xmlText(alarm, "MetricName");
      const namespace = xmlText(alarm, "Namespace");
      const stateUpdatedAt = xmlText(alarm, "StateUpdatedTimestamp");
      const title = `CloudWatch alarm: ${alarmName}`;
      const region = cloudWatchRegion(this.endpointUrl!, this.region());
      const sourceUri = `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${awsEncode(region)}#alarmsV2:alarm/${awsEncode(alarmName)}`;

      return {
        id: evidenceId(this.id, alarmArn || sourceUri, title),
        source: "aws_cloudwatch",
        sourceUri,
        title,
        summary: [
          stateValue || "unknown state",
          namespace && metricName ? `${namespace}/${metricName}` : null,
          xmlText(alarm, "StateReason"),
        ]
          .filter(Boolean)
          .join(" · "),
        rawContent: JSON.stringify({
          alarmName,
          alarmArn,
          alarmDescription: xmlText(alarm, "AlarmDescription"),
          stateValue,
          stateReason: xmlText(alarm, "StateReason"),
          namespace,
          metricName,
          statistic:
            xmlText(alarm, "Statistic") || xmlText(alarm, "ExtendedStatistic"),
          threshold: xmlText(alarm, "Threshold"),
          comparisonOperator: xmlText(alarm, "ComparisonOperator"),
        }),
        evidenceType: "metric",
        metadata: {
          timestamp: stateUpdatedAt
            ? new Date(stateUpdatedAt)
            : params.timeWindow.end,
          severity: cloudWatchSeverity(stateValue),
          tags: [
            "aws",
            "cloudwatch",
            "alarm",
            stateValue,
            namespace,
            metricName,
          ].filter((value): value is string => Boolean(value)),
        },
        citation: {
          connectorId: this.id,
          query: params.query,
          resultHash: hashConnectorPayload(alarm),
        },
      };
    });
  }

  private async searchMetricData(
    params: ConnectorSearchParams,
    query: CloudWatchQueryShape,
  ): Promise<ConnectorEvidenceItem[]> {
    if (!this.endpointUrl || !query.namespace || !query.metricName) {
      throw new Error(
        "AWS CloudWatch metric queries require namespace and metric",
      );
    }

    const body: Record<string, string> = {
      Action: "GetMetricData",
      StartTime: params.timeWindow.start.toISOString(),
      EndTime: params.timeWindow.end.toISOString(),
      "MetricDataQueries.member.1.Id": "m1",
      "MetricDataQueries.member.1.ReturnData": "true",
      "MetricDataQueries.member.1.MetricStat.Metric.Namespace": query.namespace,
      "MetricDataQueries.member.1.MetricStat.Metric.MetricName":
        query.metricName,
      "MetricDataQueries.member.1.MetricStat.Period": String(
        query.periodSeconds,
      ),
      "MetricDataQueries.member.1.MetricStat.Stat": query.statistic,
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
        this.cloudWatchRequest(parameters, params, timeoutMs),
      parameters: body,
      budgetMs: this.timeoutMs(params),
      xml: { text: xmlText, blocks: xmlBlocks },
    });
    const region = cloudWatchRegion(this.endpointUrl, this.region());

    return this.capped(series, params.budget.maxRows, incomplete).map((result) => {
      const label = result.label || `${query.namespace}/${query.metricName}`;
      const latestTimestamp = result.timestamps[0];
      const title = `CloudWatch metric: ${label}`;
      const sourceUri = `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${awsEncode(region)}#metricsV2`;

      return {
        id: evidenceId(this.id, sourceUri, title),
        source: "aws_cloudwatch",
        sourceUri,
        title,
        summary: [
          ...cloudWatchSummary(result, incomplete),
          query.dimensions.length
            ? query.dimensions
                .map((dimension) => `${dimension.name}=${dimension.value}`)
                .join(", ")
            : null,
        ]
          .filter(Boolean)
          .join(" · "),
        rawContent: JSON.stringify({
          namespace: query.namespace,
          metricName: query.metricName,
          statistic: query.statistic,
          periodSeconds: query.periodSeconds,
          dimensions: query.dimensions,
          statusCode: result.statusCode,
          incomplete,
          stats: cloudWatchStats(result),
          // The newest points only; stats cover all of them.
          values: result.values.slice(0, params.budget.maxRows),
          timestamps: result.timestamps.slice(0, params.budget.maxRows),
        }),
        evidenceType: "metric",
        metadata: {
          timestamp: latestTimestamp
            ? new Date(latestTimestamp)
            : params.timeWindow.end,
          tags: [
            "aws",
            "cloudwatch",
            "metric",
            query.namespace,
            query.metricName,
            ...query.dimensions.map(
              (dimension) => `${dimension.name}:${dimension.value}`,
            ),
          ].filter((value): value is string => Boolean(value)),
        },
        citation: {
          connectorId: this.id,
          query: params.query,
          resultHash: hashConnectorPayload(result),
        },
      };
    });
  }
}

export function createDirectConnector(
  options: DirectConnectorOptions,
): Connector {
  switch (options.type) {
    case "github":
      return new GitHubConnector(options);
    case "gitlab":
      return new GitLabConnector(options);
    case "pagerduty":
      return new PagerDutyConnector(options);
    case "prometheus":
      return new PrometheusConnector(options);
    case "grafana":
      return new GrafanaConnector(options);
    case "kubernetes":
      return new KubernetesConnector(options);
    case "sentry":
      return new SentryConnector(options);
    case "datadog":
      return new DatadogConnector(options);
    case "loki":
      return new LokiConnector(options);
    case "elasticsearch":
      return new ElasticsearchConnector(options);
    case "tempo":
      return new TempoConnector(options);
    case "aws_cloudwatch":
      return new AwsCloudWatchConnector(options);
    case "jira":
      return new JiraConnector(options);
    case "confluence":
      return new ConfluenceConnector(options);
    case "notion":
      return new NotionConnector(options);
    default:
      if (isObservabilityProviderType(options.type)) {
        return new ObservabilityProviderConnector({
          ...options,
          type: options.type,
        });
      }
      throw new Error(
        `Direct integration search is not implemented for ${options.type}`,
      );
  }
}
