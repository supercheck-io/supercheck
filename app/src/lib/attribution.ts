/**
 * First-touch signup attribution without cookies or browser storage. The sign-in and sign-up pages carry the
 * campaign tags of the link in the query of the page the person lands on after signing in (/setup?utm_source=...),
 * and the welcome step sends them once. Everything here is untrusted input: keys are allowlisted, values are
 * lowercased, length-capped and charset-limited, and the server sanitizes again.
 */

const MAX_VALUE_LENGTH = 100;

export const HEARD_ABOUT_OPTIONS = [
  { value: "search", label: "Search engine" },
  { value: "x", label: "X (Twitter)" },
  { value: "linkedin", label: "LinkedIn" },
  { value: "bluesky", label: "Bluesky" },
  { value: "reddit", label: "Reddit" },
  { value: "hacker_news", label: "Hacker News" },
  { value: "github", label: "GitHub" },
  { value: "youtube", label: "YouTube" },
  { value: "friend", label: "A friend or colleague" },
  { value: "ai_assistant", label: "An AI assistant" },
  { value: "other", label: "Other" },
] as const;
export const HEARD_ABOUT_VALUES = HEARD_ABOUT_OPTIONS.map((o) => o.value) as [string, ...string[]];

export interface Attribution {
  source?: string;
  medium?: string;
  campaign?: string;
  content?: string;
  term?: string;
  referrerHost?: string;
}

const KEYS = ["source", "medium", "campaign", "content", "term", "referrerHost"] as const;
/** Campaign tags are slugs, not free text; a space or symbol is more likely an injection attempt than a tag. */
const VALUE_PATTERN = /^[a-z0-9][a-z0-9._~+-]*$/;
const HOST_PATTERN = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

function cleanValue(value: unknown, key: (typeof KEYS)[number]): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  // Over-length values are rejected, not cut: a prefix of something that is not a slug is not a slug.
  if (!trimmed || trimmed.length > MAX_VALUE_LENGTH) return undefined;
  if (key === "referrerHost") return HOST_PATTERN.test(trimmed) ? trimmed : undefined;
  return VALUE_PATTERN.test(trimmed) ? trimmed : undefined;
}

/** Keeps only the allowlisted, well-formed fields; null when nothing valid is left. */
export function sanitizeAttribution(input: unknown): Attribution | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  const out: Attribution = {};
  for (const key of KEYS) {
    const value = cleanValue(record[key], key);
    if (value) out[key] = value;
  }
  return Object.keys(out).length ? out : null;
}

/** Our own marketing site and app are not a channel. */
const isOwnSite = (host: string) => host === "supercheck.io" || host.endsWith(".supercheck.io");

/** The host of a referrer URL when it is an outside site (not `ownHost`, not our own sites). */
export function externalReferrerHost(referrer: string, ownHost: string): string | undefined {
  try {
    const host = referrer ? new URL(referrer).hostname : "";
    return host && host !== ownHost && !isOwnSite(host) ? host : undefined;
  } catch {
    return undefined; // An unparsable referrer is ignored.
  }
}

const QUERY_KEYS = [
  ["source", "utm_source"],
  ["medium", "utm_medium"],
  ["campaign", "utm_campaign"],
  ["content", "utm_content"],
  ["term", "utm_term"],
  ["referrerHost", "ref"],
] as const;

/** The tags in a URL query (utm_* and `ref`), sanitized; null when none is valid. */
export function attributionFromQuery(params: URLSearchParams): Attribution | null {
  return sanitizeAttribution(Object.fromEntries(QUERY_KEYS.map(([key, name]) => [key, params.get(name)])));
}

export function attributionQuery(attribution: Attribution): string {
  const params = new URLSearchParams();
  for (const [key, name] of QUERY_KEYS) if (attribution[key]) params.set(name, attribution[key]);
  return params.toString();
}

/**
 * Where to continue after sign-in so the tags reach the welcome step: /setup with the tags. Only a link that
 * carries a utm_source counts; a plain visit (or a referrer alone) keeps the normal landing page.
 */
export function attributionNextPath(search: string, referrerHost?: string | null): string | null {
  const params = new URLSearchParams(search);
  // Referrer-only data is not a campaign: without a source the link keeps its normal landing page.
  const tags = attributionFromQuery(params);
  if (!tags?.source) return null;
  const withReferrer = sanitizeAttribution({ ...tags, referrerHost: tags.referrerHost ?? referrerHost });
  return `/setup?${attributionQuery(withReferrer ?? tags)}`;
}
