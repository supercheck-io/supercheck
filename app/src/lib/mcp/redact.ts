import { isIPv6 } from "node:net";
import { cutText } from "@/lib/cut-text";
import { redactConnectorText } from "@/lib/sre/connectors/output-sanitizer";

const MAX_FIELD_CHARS = 4 * 1024;


/** Extra patterns the shared connector redactor does not cover. */
const EXTRA_PATTERNS: [RegExp, string][] = [
  [/[a-z0-9+.-]{1,31}:\/\/[^\s/@:]+:[^\s/@]+@/gi, "[REDACTED_URL_CREDENTIALS]@"],
  // Digest parameters are quoted strings that may hold escaped quotes, so the rest of the line is masked.
  [/\b(authorization|proxy-authorization)\s*[:=]\s*digest\s[^\r\n]*/gi, "$1: Digest [REDACTED]"],
  [/\b(authorization|proxy-authorization)\s*[:=]\s*(basic|bearer)\s+(?:"[^"\n]*"|'[^'\n]*'|\S+)/gi, "$1: [REDACTED]"],
];

function redactExtra(value: string): string {
  return EXTRA_PATTERNS.reduce((acc, [re, rep]) => acc.replace(re, rep), value);
}

/** Redacts credentials and bounds length. Everything an agent reads as text passes through here. */
export function safeText(value: string | null | undefined, max = MAX_FIELD_CHARS): string | null {
  if (!value) return null;
  const redacted = redactExtra(redactConnectorText(value));
  return redacted.length > max ? `${cutText(redacted, max)}… [truncated]` : redacted;
}

/**
 * Free-form JSON as redacted text. Each string is redacted before encoding, so the patterns never meet JSON escapes
 * and the result parses unless it is cut at `max`.
 */
// The connector sanitizer's field rule ("clientSecret", "db_password"), applied to keys since values are redacted one by one.
const SECRET_KEY = /(?:token|(?:api|access|private|secret|signing|encryption|master|account|license)[_-]?key|secret|password|passwd|pwd|credentials?|authorization|cookie)$/i;

export function safeJson(value: unknown, max = MAX_FIELD_CHARS): string {
  const redact = (node: unknown): unknown =>
    typeof node === "string" ? redactExtra(redactConnectorText(node))
      : Array.isArray(node) ? node.map(redact)
      : node && typeof node === "object" ? Object.fromEntries(Object.entries(node).map(([k, v]) => [k, SECRET_KEY.test(k) ? "[REDACTED]" : redact(v)]))
      : node;
  const text = JSON.stringify(redact(value));
  return text.length > max ? `${text.slice(0, max)}… [truncated]` : text;
}

/** A view as plain JSON: text people typed is redacted, dates become ISO strings (safeJson alone would drop them). */
export const redactedJson = (value: Record<string, unknown>) =>
  JSON.parse(safeJson(JSON.parse(JSON.stringify(value)), Infinity)) as Record<string, unknown>;

/** A link to an external tracker (Jira, GitHub): origin and path only. Credentials, query and fragment are dropped. */
export function safeExternalUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") return safeText(`${url.protocol}//${url.host}${url.pathname}`, 2048);
  } catch {
    // not a URL
  }
  return null;
}

/**
 * A monitor target reduced to scheme and host. Credentials, path and query are dropped: webhook-style
 * URLs often carry their secret in the path. Anything that is not a plain http(s) URL gets host only.
 */
export function safeTarget(target: string): string {
  try {
    const url = new URL(target);
    if (url.protocol === "http:" || url.protocol === "https:") return `${url.protocol}//${url.host}`;
  } catch {
    // fall through: host[:port] style targets (ping, port checks)
  }
  const hostPort = target.replace(/^.*@/, "").split(/[/?#\s]/)[0];
  // scp-style git remotes (`git@github.com:acme/repo.git`) put the path after a colon: keep the host only.
  const host = hostPort.startsWith("[") || isIPv6(hostPort) ? hostPort : hostPort.replace(/:(?!\d+$).*$/, "");
  return safeText(host, 256) ?? "";
}
