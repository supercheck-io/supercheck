import {
  DEFAULT_CONNECTOR_OUTPUT_LIMITS,
  hashConnectorPayload,
  type ConnectorEvidenceItem,
  type ConnectorOutputLimits,
} from "./connector-base";
import { safeEvidenceSourceUri } from "@/lib/sre/evidence-source-uri";
import { redactSecrets } from "./providers/redaction";
import { compactLogEvidence, logFetchRows } from "./log-compaction";

// Start-anchored and length-bounded (local part capped at 254, domain at 255) so a long run without "@" is scanned once.
const EMAIL = /(?<![A-Z0-9._%+-])[A-Z0-9._%+-]{1,254}@[A-Z0-9.-]{1,255}\.[A-Z]{2,}\b/gi;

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
  return redactSecrets(bounded.replaceAll("\u0000", "\uFFFD")).replace(EMAIL, "[REDACTED_EMAIL]");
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
