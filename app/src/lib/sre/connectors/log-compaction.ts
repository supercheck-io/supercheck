import type { ConnectorEvidenceItem } from "./connector-base";
import { PROVIDER_MAX_LOG_ROWS } from "./providers/provider-core";

/**
 * Log evidence compaction. Pure: no I/O.
 *
 * Log searches fetch more raw lines than they keep (logFetchRows). Lines that are the same after masking
 * volatile values (ids, timestamps, IPs, durations) are grouped into one evidence item, so a burst of one
 * repeated error cannot push an older, distinct error out of the kept rows.
 *
 * - A group needs the same connector, severity, tags (stream labels, index, service) and normalized message.
 * - The representative is the newest line of the group (input order breaks ties). Its id, sourceUri and
 *   citation are kept unchanged, so the evidence id and result hash stay stable.
 * - A repeated group's summary starts with "×<count> · first <time> · last <time> UTC".
 * - Groups are ordered by severity (critical, error, warning, other), then by count (rare before repeated),
 *   then by input order. The caller applies its row cap after this.
 * - Singletons and non-log items are returned unchanged.
 */

const LOG_FETCH_FACTOR = 5;
// The old per-connector page size: keeps the over-fetch useful when the tool path asks for 5-10 rows.
const LOG_FETCH_MIN_ROWS = 100;

/** Raw lines a log search fetches for `maxRows` kept items. */
export function logFetchRows(maxRows: number): number {
  return Math.min(Math.max(maxRows * LOG_FETCH_FACTOR, LOG_FETCH_MIN_ROWS), PROVIDER_MAX_LOG_ROWS);
}

// Bounds the normalization work per line; lines equal in their first 4 KiB after masking group together.
const MAX_GROUPING_CHARS = 4096;
const MAX_JSON_PARSE_CHARS = 64 * 1024;
const MESSAGE_FIELDS = ["message", "msg", "log", "error", "body", "textPayload", "event.original"];

const VOLATILE_PATTERNS: Array<[RegExp, string]> = [
  [/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/gi, "<ts>"],
  [/\b\d{4}[-/]\d{2}[-/]\d{2}\b/g, "<date>"],
  [/\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, "<time>"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>"],
  [/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b/g, "<ip>"],
  [/\[[0-9a-f:]{2,39}\](?::\d{1,5})?/gi, "<ip>"],
  [/\blocalhost:\d{1,5}\b/gi, "localhost:<port>"],
  [/\bport[ =:]+\d{1,5}\b/gi, "port <port>"],
  [/\b0x[0-9a-f]+\b/gi, "<hex>"],
  // Epoch seconds and milliseconds, and long ids made of digits.
  [/\b\d{10,}\b/g, "<num>"],
  // Trace and span ids, hashes: 12+ hex characters with at least one digit, so plain words stay readable.
  [/\b(?=[0-9a-f]*\d)[0-9a-f]{12,}\b/gi, "<hex>"],
  [/\b\d+(?:\.\d+)?\s?(?:ns|µs|us|ms|s|sec|secs|seconds|m|min|mins|minutes|h|hrs?|hours|b|bytes|[kmgt]i?b)\b/gi, "<n>"],
  [/\s+/g, " "],
];

const SEVERITY_RANK: Record<string, number> = { critical: 0, fatal: 0, error: 1, warning: 2, warn: 2 };

export function normalizeLogMessage(value: string): string {
  return VOLATILE_PATTERNS.reduce(
    (current, [pattern, replacement]) => current.replace(pattern, replacement),
    value.slice(0, MAX_GROUPING_CHARS),
  ).trim();
}

/** The message a line carries: a JSON line's message field when it has one, else the whole line. */
function groupingText(item: ConnectorEvidenceItem): string {
  const text = item.rawContent ?? item.title;
  if (text.length <= MAX_JSON_PARSE_CHARS && text.trimStart().startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object") {
        const record = parsed as Record<string, unknown>;
        const message = MESSAGE_FIELDS.map((field) => record[field]).find((value) => typeof value === "string");
        if (typeof message === "string" && message.trim()) return message;
      }
    } catch {
      // Not JSON (or cut short): group on the whole line.
    }
  }
  return text;
}

function groupKey(item: ConnectorEvidenceItem): string {
  return JSON.stringify([
    item.source,
    item.citation.connectorId,
    item.metadata.severity ?? "",
    item.metadata.tags ?? [],
    normalizeLogMessage(groupingText(item)),
  ]);
}

function formatSeen(first: Date, last: Date) {
  const sameDay = first.toISOString().slice(0, 10) === last.toISOString().slice(0, 10);
  const format = (date: Date) => date.toISOString().slice(sameDay ? 11 : 0, 19).replace("T", " ");
  return `first ${format(first)} · last ${format(last)} UTC`;
}

type LogGroup = { index: number; items: ConnectorEvidenceItem[] };

/** Groups repeated log lines; see the module comment for the rules. */
export function compactLogEvidence(items: ConnectorEvidenceItem[]): ConnectorEvidenceItem[] {
  if (!items.some((item) => item.evidenceType === "log")) return items;

  const groups = new Map<string, LogGroup>();
  const others: ConnectorEvidenceItem[] = [];
  items.forEach((item, index) => {
    if (item.evidenceType !== "log") {
      others.push(item);
      return;
    }
    const key = groupKey(item);
    const group = groups.get(key);
    if (group) group.items.push(item);
    else groups.set(key, { index, items: [item] });
  });

  const rank = (group: LogGroup) => SEVERITY_RANK[group.items[0].metadata.severity?.toLowerCase() ?? ""] ?? 3;
  const ordered = [...groups.values()].sort(
    (a, b) => rank(a) - rank(b) || a.items.length - b.items.length || a.index - b.index,
  );

  return [...ordered.map(({ items: members }) => compactGroup(members)), ...others];
}

function compactGroup(members: ConnectorEvidenceItem[]): ConnectorEvidenceItem {
  if (members.length === 1) return members[0];
  const time = (item: ConnectorEvidenceItem) => item.metadata.timestamp.getTime();
  const representative = members.reduce((newest, item) => (time(item) > time(newest) ? item : newest));
  const first = members.reduce((oldest, item) => (time(item) < time(oldest) ? item : oldest));
  const occurrence = `×${members.length} · ${formatSeen(first.metadata.timestamp, representative.metadata.timestamp)}`;
  return {
    ...representative,
    summary: representative.summary ? `${occurrence} · ${representative.summary}` : occurrence,
  };
}
