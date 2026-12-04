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
 *   For a JSON line the message is its message field plus the fields that tell errors apart (level, status,
 *   code, error); otherwise the whole line. Ports and short hex codes are kept, so failures against
 *   different dependencies or with different error codes stay apart.
 * - The representative is the newest line of the group (input order breaks ties). For JSON lines, where
 *   fields outside the key may differ, it is the oldest line instead (a late line cannot stand in for the
 *   burst), and the summary says other fields may differ. Its id, sourceUri and citation are kept unchanged,
 *   so the evidence id and result hash stay stable.
 * - A repeated group's summary starts with "×<count> · first <time> · last <time> UTC".
 * - Groups are ordered by severity (critical, error, warning, other). Within a severity the most repeated
 *   line comes first (it is usually the symptom being investigated), then the rest from rare to repeated,
 *   then input order. The caller applies its row cap after this.
 * - Singletons and non-log items are returned unchanged.
 */

const LOG_FETCH_FACTOR = 5;
// The old per-connector page size: keeps the over-fetch useful when the tool path asks for 5-10 rows.
const LOG_FETCH_MIN_ROWS = 100;

/** Raw lines a log search fetches for `maxRows` kept items. */
export function logFetchRows(maxRows: number): number {
  return Math.min(Math.max(maxRows * LOG_FETCH_FACTOR, LOG_FETCH_MIN_ROWS), PROVIDER_MAX_LOG_ROWS);
}

const MIN_RETRY_MS = 1000;

/**
 * Runs an over-fetched log search within `budgetMs`. A response over the byte cap (very large entries) is
 * retried once at the plain row limit with the time left, so over-fetching never turns a working search into
 * an error. `run` gets the row count and its timeout.
 */
export async function withLogFetchFallback<T>(
  fetchRows: number,
  maxRows: number,
  budgetMs: number,
  run: (rows: number, timeoutMs: number) => Promise<T>,
): Promise<{ result: T; rows: number }> {
  const startedAt = Date.now();
  try {
    return { result: await run(fetchRows, budgetMs), rows: fetchRows };
  } catch (error) {
    const fallback = Math.min(maxRows, 100);
    const remainingMs = budgetMs - (Date.now() - startedAt);
    // "Connector response exceeded N bytes" (pinned fetch) and "<provider> response exceeded the size budget".
    const tooLarge = error instanceof Error && /response exceeded/i.test(error.message);
    if (fallback >= fetchRows || !tooLarge || remainingMs < MIN_RETRY_MS) throw error;
    return { result: await run(fallback, remainingMs), rows: fallback };
  }
}

// Bounds the normalization work per line; lines equal in their first 4 KiB after masking group together.
const MAX_GROUPING_CHARS = 4096;
const MAX_JSON_PARSE_CHARS = 64 * 1024;
const MESSAGE_FIELDS = ["message", "msg", "log", "error", "body", "textPayload", "event.original"];
// Fields that tell two JSON lines with the same message apart; a dotted name is read flat or nested.
const DISCRIMINATOR_FIELDS = [
  "level", "log.level", "severity", "status", "statusCode", "status_code", "http.response.status_code",
  "code", "error", "err", "error.message", "error.type", "error.code", "err.message", "err.type", "err.code",
  "exception.type", "exception.message",
];

const VOLATILE_PATTERNS: Array<[RegExp, string]> = [
  [/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/gi, "<ts>"],
  [/\b\d{4}[-/]\d{2}[-/]\d{2}\b/g, "<date>"],
  [/\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, "<time>"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>"],
  // Addresses, not ports: 10.0.0.1:5432 and 10.0.0.2:6379 are different dependencies.
  [/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<ip>"],
  [/\[[0-9a-f:]{2,39}\]/gi, "<ip>"],
  // Memory addresses; 8 or fewer hex digits are usually error codes (0xC0000005) and stay.
  [/\b0x[0-9a-f]{9,}\b/gi, "<hex>"],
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

function field(record: Record<string, unknown>, path: string): unknown {
  if (path in record) return record[path];
  return path.split(".").reduce<unknown>(
    (value, key) => (value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined),
    record,
  );
}

/**
 * What a line says: a JSON line's message and discriminating fields when it has a message (partial: other
 * fields are not compared), else the whole line.
 */
function groupingText(item: ConnectorEvidenceItem): { text: string; partial: boolean } {
  const text = item.rawContent ?? item.title;
  if (text.length <= MAX_JSON_PARSE_CHARS && text.trimStart().startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object") {
        const record = parsed as Record<string, unknown>;
        const message = MESSAGE_FIELDS.map((name) => field(record, name)).find((value) => typeof value === "string");
        if (typeof message === "string" && message.trim()) {
          const details = DISCRIMINATOR_FIELDS.flatMap((name) => {
            const value = field(record, name);
            return typeof value === "string" || typeof value === "number" ? [`${name}=${value}`] : [];
          });
          return { text: [message, ...details].join(" "), partial: true };
        }
      }
    } catch {
      // Not JSON (or cut short): group on the whole line.
    }
  }
  return { text, partial: false };
}

function groupKey(item: ConnectorEvidenceItem): { key: string; partial: boolean } {
  const { text, partial } = groupingText(item);
  const key = JSON.stringify([
    item.source,
    item.citation.connectorId,
    item.metadata.severity ?? "",
    item.metadata.tags ?? [],
    partial,
    normalizeLogMessage(text),
  ]);
  return { key, partial };
}

export function formatSeen(first: Date, last: Date) {
  const iso = (date: Date) => (Number.isNaN(date.getTime()) ? null : date.toISOString());
  const [from, to] = [iso(first), iso(last)];
  const sameDay = Boolean(from && to && from.slice(0, 10) === to.slice(0, 10));
  const format = (value: string | null) => (value ? value.slice(sameDay ? 11 : 0, 19).replace("T", " ") : "unknown");
  return `first ${format(from)} · last ${format(to)} UTC`;
}

type LogGroup = { index: number; partial: boolean; items: ConnectorEvidenceItem[] };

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
    const { key, partial } = groupKey(item);
    const group = groups.get(key);
    if (group) group.items.push(item);
    else groups.set(key, { index, partial, items: [item] });
  });

  const rank = (group: LogGroup) => SEVERITY_RANK[group.items[0].metadata.severity?.toLowerCase() ?? ""] ?? 3;
  // The largest repeated group of each severity leads it, so a cap after many singletons still keeps the burst.
  const leaders = new Map<number, LogGroup>();
  for (const group of groups.values()) {
    const leader = leaders.get(rank(group));
    if (group.items.length > 1 && (!leader || group.items.length > leader.items.length)) leaders.set(rank(group), group);
  }
  const isLeader = (group: LogGroup) => leaders.get(rank(group)) === group;
  const ordered = [...groups.values()].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      Number(isLeader(b)) - Number(isLeader(a)) ||
      a.items.length - b.items.length ||
      a.index - b.index,
  );

  return [...ordered.map((group) => compactGroup(group)), ...others];
}

function compactGroup({ items: members, partial }: LogGroup): ConnectorEvidenceItem {
  if (members.length === 1) return members[0];
  // An invalid timestamp counts as the epoch so ordering stays total.
  const time = (item: ConnectorEvidenceItem) => item.metadata.timestamp.getTime() || 0;
  const newest = members.reduce((latest, item) => (time(item) > time(latest) ? item : latest));
  const first = members.reduce((oldest, item) => (time(item) < time(oldest) ? item : oldest));
  const representative = partial ? first : newest;
  const occurrence = `×${members.length} · ${formatSeen(first.metadata.timestamp, newest.metadata.timestamp)}${
    partial ? " · other fields may differ" : ""
  }`;
  return {
    ...representative,
    summary: representative.summary ? `${occurrence} · ${representative.summary}` : occurrence,
  };
}
