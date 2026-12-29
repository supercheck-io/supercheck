import {
  DEFAULT_CONNECTOR_OUTPUT_LIMITS,
  hashConnectorPayload,
  type ConnectorEvidenceItem,
  type ConnectorOutputLimits,
} from "./connector-base";
import { safeEvidenceSourceUri } from "@/lib/sre/evidence-source-uri";
import { compactLogEvidence, logFetchRows } from "./log-compaction";

// Rules start with (?:\b|(?<=\\[nrt])): in JSON text the letter of an escaped line break hides the word boundary.
const REDACTION_PATTERNS: Array<[RegExp, string]> = [
  // The password may contain "/" or "@": greedy to the last "@" before whitespace (bounded, so still linear); a port (then / ? # , or space) is not a password; an IPv6 bracket host is not a user.
  // scheme://user:password@host keeps scheme, user and host; must run before the email pattern, which needs a dotted host.
  [/(?:\b|(?<=\\[nrt]))([a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@\[]{0,200}:)(?!\d{1,5}(?:[/?#,\s]|$))[^\s]{1,500}(@)/gi, "$1[REDACTED]$2"],
  // scheme://<token>@host: the whole user part is a credential (ghp_, glpat-, sk-, xox*, or a long opaque string).
  [/(?:\b|(?<=\\[nrt]))([a-z][a-z0-9+.-]{0,30}:\/\/)(?:(?:(?:ghp|gho|ghu|ghs|ghr)_|glpat-|sk-|xox[a-z]-)[A-Za-z0-9_-]+|[A-Za-z0-9_-]{21,200})(@)/gi, "$1[REDACTED]$2"],
  // Provider payloads commonly serialize secrets as quoted JSON fields.
  // Field names ending in a secret word, any case or prefix ("clientSecret", "db_password"), so "tokenizer" or
  // "token_count" stay readable; bounded so the scan stays linear.
  [/("[A-Za-z0-9_-]{0,40}(?:token|api[_-]?key|secret|password|passwd|pwd|credentials?|authorization|cookie)"\s*:\s*)"(?:\\.|[^"\\])*(?:"|\\?$)/gi, '$1"[REDACTED]"'],
  // The same field inside a quoted JSON string, at any depth: the quotes that end the value have as many backslashes as those that open it, after any escaped backslashes that end the value. Line breaks between fields are escaped too, with fewer backslashes than the quotes. A cut-off value runs to the end of the line.
  [/((?<!\\)(\\{1,15})"[A-Za-z0-9_-]{0,40}(?:token|api[_-]?key|secret|password|passwd|pwd|credentials?|authorization|cookie)\2"(?:\s|\\{1,15}[nrt])*:(?:\s|\\{1,15}[nrt])*\2")[^\n]*?(?:(?<!\\)(?:\2\2\\\\)*\2"|(?=\n)|$)/gi, '$1[REDACTED]$2"'],
  // Lists of cookies, as header dumps write them, also inside a quoted JSON string or cut off at the end.
  [/("[A-Za-z0-9_-]{0,40}cookie"\s*:\s*)\[\s*(?:"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)[\s,]*)+\]?/gi, '$1["[REDACTED]"]'],
  [/((?<!\\)(\\{1,15})"[A-Za-z0-9_-]{0,40}cookie\2"(?:\s|\\{1,15}[nrt])*:(?:\s|\\{1,15}[nrt])*)\[(?:\s|\\{1,15}[nrt])*(?:\2"[^\n]*?(?:(?<!\\)(?:\2\2\\\\)*\2"|(?=\n)|$)(?:[\s,]|\\{1,15}[nrt])*)+\]?/gi, '$1[$2"[REDACTED]$2"]'],
  // {"name":"DB_PASSWORD","value":"..."} pairs, as Kubernetes and CI tools list variables; also inside a quoted JSON string or cut off at the end.
  [/("(?:name|key)"\s*:\s*"[A-Za-z0-9_.-]{0,60}(?:token|api[_-]?key|[_-]key|secret|password|passwd|pwd|credentials?)"\s*,\s*"value"\s*:\s*)"(?:\\.|[^"\\])*(?:"|\\?$)/gi, '$1"[REDACTED]"'],
  [/(\\"(?:name|key)\\"(?:\s|\\{1,15}[nrt])*:(?:\s|\\{1,15}[nrt])*\\"[A-Za-z0-9_.-]{0,60}(?:token|api[_-]?key|[_-]key|secret|password|passwd|pwd|credentials?)\\"(?:\s|\\{1,15}[nrt])*,(?:\s|\\{1,15}[nrt])*\\"value\\"(?:\s|\\{1,15}[nrt])*:(?:\s|\\{1,15}[nrt])*)\\"(?:\\\\(?:\\["\\]|[^\\])|[^"\\])*(?:\\"|\\*$)/gi, '$1\\"[REDACTED]\\"'],
  // Query parameters, including presigned storage URL signatures.
  [/([?&](?:token|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|secret|password|x-amz-(?:signature|credential|security-token)|signature|sig)=)[^&#\s]+/gi, "$1[REDACTED]"],
  [/(?:\b|(?<=\\[nrt]))(Authorization:\s*Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]"],
  [/(?:\b|(?<=\\[nrt]))(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]"],
  // Elasticsearch keys are sent encoded, so the stored value may not match. A short value needs a digit, so "ApiKey authentication_error" stays readable.
  [/(?:\b|(?<=\\[nrt]))(ApiKey\s+)(?:[A-Za-z0-9._~+/-]{40,}|(?=[A-Za-z._~+/-]*\d)[A-Za-z0-9._~+/-]{20,})=*/gi, "$1[REDACTED]"],
  // KEY=value whose name ends in a secret word, "_" or "-" separated (DB_PASSWORD, AWS_SECRET_ACCESS_KEY, client_secret).
  // Ending, not containing, so diagnostic names such as token_count or secret_name stay readable.
  [/(?:\b|(?<=\\[nrt]))((?:[A-Za-z0-9]{1,30}[_-]){0,4}(?:token|api[_-]?key|key|secret|password|passwd|pwd|pass))\s*[:=]\s*(?:"[^"\n]{0,500}"|'[^'\n]{0,500}'|[^\s,;"']+)/gi, "$1=[REDACTED]"],
  // camelCase names (clientSecret, apiKey, dbPassword); case-sensitive so "monkey" or "bypass" stay untouched.
  [/(?:\b|(?<=\\[nrt]))([a-z][a-z0-9]{0,30}(?:Token|Secret|Password|Passwd|Pwd|Pass|ApiKey|Key))\s*[:=]\s*(?:"[^"\n]{0,500}"|'[^'\n]{0,500}'|[^\s,;"']+)/g, "$1=[REDACTED]"],
  [/(?:\b|(?<=\\[nrt]))(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GITHUB_TOKEN]"],
  [/(?:\b|(?<=\\[nrt]))xox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED_SLACK_TOKEN]"],
  [/(?:\b|(?<=\\[nrt]))AKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_ACCESS_KEY]"],
  [/(?:\b|(?<=\\[nrt]))AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g, "[REDACTED_API_KEY]"],
  [/(?:\b|(?<=\\[nrt]))(?:github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|sntrys_[A-Za-z0-9_=+/-]{20,}|[rs]k_live_[A-Za-z0-9]{16,})/g, "[REDACTED_API_KEY]"],
  [/(?:\b|(?<=\\[nrt]))(Authorization:\s*Basic\s+)[A-Za-z0-9+/]+=*/gi, "$1[REDACTED]"],
  [/(?:\b|(?<=\\[nrt]))https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/gi, "[REDACTED_SLACK_WEBHOOK]"],
  // Lookarounds (not \b) keep this linear: "-" is a class member, so \b would restart a scan at every "-eyJ".
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g, "[REDACTED_JWT]"],
  [/(?:\b|(?<=\\[nrt]))sk-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_API_KEY]"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[REDACTED_PRIVATE_KEY]"],
  // Chat webhook URLs carry their secret in the path (Discord, Microsoft Teams, Telegram bot token).
  [/(?:\b|(?<=\\[nrt]))https?:\/\/(?:[a-z0-9-]+\.)*discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/[^\s"'<>\\]+/gi, "[REDACTED_WEBHOOK_URL]"],
  [/(?:\b|(?<=\\[nrt]))https?:\/\/[a-z0-9.-]+\.(?:webhook\.office\.com|logic\.azure\.com|powerplatform\.com)(?::\d+)?\/[^\s"'<>\\]+/gi, "[REDACTED_WEBHOOK_URL]"],
  [/(?:\b|(?<=\\[nrt]))bot\d{5,}:[A-Za-z0-9_-]{20,}/g, "bot[REDACTED]"],
  [/(?:\b|(?<=\\[nrt]))https?:\/\/hooks\.slack\.com\/(?:workflows|triggers)\/[^\s"'<>\\]+/gi, "[REDACTED_WEBHOOK_URL]"],
  [/(?:\b|(?<=\\[nrt]))https?:\/\/outlook\.office(?:365)?\.com\/webhook\/[^\s"'<>\\]+/gi, "[REDACTED_WEBHOOK_URL]"],
  // To the end of the line, real or escaped, or of the JSON string that holds it. An escaped line break before the name hides its word boundary.
  [/(?:\b|(?<=\\[nrt]))(set-cookie|cookie)\s*:\s*[^\r\n]+?(?=\\{0,15}"(?:\s|\\{1,15}[nrt])*[,}\]]|\\{1,15}[rn]|[\r\n]|$)/gi, "$1: [REDACTED]"],
  [/(?:\b|(?<=\\[nrt]))(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}/g, "[REDACTED_KEY]"],
  // Supercheck's own credentials: CLI and recorder keys (sck_live_, sck_test_), trigger keys (sck_trigger_), and job keys.
  [/(?:\b|(?<=\\[nrt]))sck_(?:live|test|trigger)_[A-Za-z0-9_-]{8,}/g, "[REDACTED_KEY]"],
  [/(?:\b|(?<=\\[nrt]))job_[a-f0-9]{24,}/gi, "[REDACTED_KEY]"],
  // Heartbeat ping URLs carry their token in the path; strip the path segment and any bare token.
  [/\/api\/heartbeat\/[^\s/?#"'<>\\]+/gi, "/api/heartbeat/[REDACTED]"],
  [/(?:\b|(?<=\\[nrt]))hb_[0-9a-f]{32}\b/gi, "[REDACTED_KEY]"],
  // Start-anchored and length-bounded (local part capped at 254, domain at 255) so a long run without "@" is scanned once.
  [/(?<![A-Z0-9._%+-])[A-Z0-9._%+-]{1,254}@[A-Z0-9.-]{1,255}\.[A-Z]{2,}\b/gi, "[REDACTED_EMAIL]"],
];

export type SanitizedConnectorOutput = {
  items: ConnectorEvidenceItem[];
  truncated: boolean;
  resultHash: string;
  byteLength: number;
  /** Rows the connector returned, before log lines were grouped and capped. */
  rawCount: number;
};

// Redaction is O(n) per pattern; bound n so one oversized log line cannot stall the event loop.
const MAX_REDACTION_INPUT_CHARS = 64 * 1024;

const MAX_EVIDENCE_TITLE_CHARS = 200;

/** Also replaces NUL characters, which provider logs can hold and Postgres cannot store. */
export function redactConnectorText(value: string): string {
  const bounded = value.length > MAX_REDACTION_INPUT_CHARS
      ? `${value.slice(0, MAX_REDACTION_INPUT_CHARS)} [TRUNCATED]`
      : value;
  return REDACTION_PATTERNS.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), bounded.replaceAll("\u0000", "\uFFFD"));
}

/** Saved evidence can hold secrets that the patterns of its day did not know, so it is cleaned again when it is read. */
export function redactStoredEvidence<
  T extends { title: string; summary?: string | null; rawContentExcerpt?: string | null; sourceUri?: string; citationQuery?: string | null },
>(item: T): T {
  return {
    ...item,
    title: redactConnectorText(item.title),
    ...(item.summary && { summary: redactConnectorText(item.summary) }),
    ...(item.rawContentExcerpt && { rawContentExcerpt: redactConnectorText(item.rawContentExcerpt) }),
    ...(item.sourceUri && { sourceUri: redactConnectorText(item.sourceUri) }),
    ...(item.citationQuery && { citationQuery: redactConnectorText(item.citationQuery) }),
  };
}

const MIN_EXACT_SECRET_CHARS = 6;
const MIN_CLIPPED_SECRET_CHARS = 4;

// Credential fields that hold a secret. Identifiers (region, tenant, subscription, header name, user) appear in
// legitimate evidence and links, so they are left to the patterns.
const SECRET_CREDENTIAL_KEY = /secret|token|password|passwd|pwd|apikey|api_key|key$|credential|private/i;

/** Secret values of a connector credential (raw and trimmed), for exact-match redaction of output that echoes them. */
export function connectorCredentialSecrets(credential: Record<string, unknown> | null | undefined): string[] {
  const values = Object.entries(credential ?? {})
    .filter(([key, value]) => typeof value === "string" && SECRET_CREDENTIAL_KEY.test(key))
    .flatMap(([, value]) => [value as string, (value as string).trim()]);
  return [...new Set(values)];
}

/**
 * Replaces every occurrence of the connector's own secrets, which patterns cannot recognise (a short
 * opaque password, a custom header value). Overlapping matches are merged so no fragment is left behind;
 * the same approach as the Private Agent's redactMcpText.
 */
export function redactExactSecrets(value: string, secrets: readonly string[]): string {
  const spans: Array<[number, number]> = [];
  for (const secret of secrets) {
    if (secret.length < MIN_EXACT_SECRET_CHARS) continue;
    for (let i = value.indexOf(secret); i !== -1; i = value.indexOf(secret, i + 1)) spans.push([i, i + secret.length]);
    // Providers clip long text before it gets here, which can cut a secret short: catch its leading part at the end.
    // Some mark the cut with an ellipsis, which can be followed by more text.
    for (const end of [value.length, ...Array.from(value.matchAll(/\.{3}|…/g), (cut) => cut.index)]) {
      for (let len = Math.min(secret.length - 1, end); len >= MIN_CLIPPED_SECRET_CHARS; len--) {
        if (value.startsWith(secret.slice(0, len), end - len)) {
          spans.push([end - len, end]);
          break;
        }
      }
    }
  }
  if (spans.length === 0) return value;
  spans.sort((a, b) => a[0] - b[0]);
  let redacted = "";
  let cursor = 0;
  for (const [start, end] of spans) {
    if (start < cursor) {
      cursor = Math.max(cursor, end);
      continue;
    }
    redacted += `${value.slice(cursor, start)}[REDACTED]`;
    cursor = end;
  }
  return redacted + value.slice(cursor);
}

export function sanitizeConnectorEvidence(
  items: ConnectorEvidenceItem[],
  limits: Partial<ConnectorOutputLimits> = {},
  secrets: readonly string[] = [],
): SanitizedConnectorOutput {
  const effectiveLimits = { ...DEFAULT_CONNECTOR_OUTPUT_LIMITS, ...limits };
  // Group repeated log lines before the cap, so a burst cannot crowd out an older distinct error.
  const compacted = compactLogEvidence(items);
  const rows = compacted.slice(0, effectiveLimits.maxRows).map((item) => redactEvidenceItem(item, secrets));
  const budgetedRows: ConnectorEvidenceItem[] = [];
  let byteLength = 0;
  // A log search that filled its fetch size may have left older lines unread.
  const logFetchFull =
    items.some((item) => item.evidenceType === "log") && items.length >= logFetchRows(effectiveLimits.maxRows);
  let truncated = compacted.length > rows.length || logFetchFull;

  for (const row of rows) {
    const rowBytes = Buffer.byteLength(JSON.stringify(row), "utf8");
    if (byteLength + rowBytes > effectiveLimits.maxBytes) {
      truncated = true;
      break;
    }

    budgetedRows.push(row);
    byteLength += rowBytes;
  }

  return {
    items: budgetedRows,
    truncated,
    resultHash: hashConnectorPayload({ items: budgetedRows, truncated }),
    byteLength,
    rawCount: items.length,
  };
}

function redactEvidenceItem(item: ConnectorEvidenceItem, secrets: readonly string[]): ConnectorEvidenceItem {
  // Exact secrets first: a pattern rewrite could split a secret and hide it from the exact match.
  const redact = (value: string) => redactConnectorText(redactExactSecrets(value, secrets));
  const rawContent = item.rawContent ? redact(item.rawContent) : undefined;

  return {
    ...item,
    sourceUri: safeEvidenceSourceUri(redact(item.sourceUri)),
    // Clip after redacting so a secret cut at the limit cannot escape its pattern.
    title: redact(item.title).slice(0, MAX_EVIDENCE_TITLE_CHARS),
    summary: redact(item.summary),
    rawContent,
    citation: {
      ...item.citation,
      query: redact(item.citation.query),
    },
    metadata: {
      ...item.metadata,
      severity: item.metadata.severity && evidenceSeverity(item.metadata.severity),
      tags: item.metadata.tags?.map(redact),
    },
  };
}

/** Log levels are free text ("Information", "NOTICE_LEVEL_7"); the evidence table keeps at most 10 characters. */
function evidenceSeverity(value: string) {
  return /^info/i.test(value) ? "info" : value.replaceAll("\u0000", "").slice(0, 10);
}
