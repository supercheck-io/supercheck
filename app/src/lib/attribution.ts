/**
 * First-touch signup attribution. The sign-in and sign-up pages store the campaign tags of the link
 * in a short-lived cookie so they survive the OAuth redirect; the user-create hook reads it back.
 * Everything here is untrusted input: keys are allowlisted, values are length-capped and charset-limited.
 */

export const ATTRIBUTION_COOKIE = "sc_attr";
export const ATTRIBUTION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
const MAX_VALUE_LENGTH = 100;
const MAX_COOKIE_LENGTH = 1024;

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
const VALUE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~+-]*$/;
/** Sign-in providers: coming back from one (a cancelled OAuth step) says nothing about where the person found us. */
const PROVIDER_HOSTS = new Set(["github.com", "accounts.google.com"]);
const HOST_PATTERN = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

function cleanValue(value: unknown, key: (typeof KEYS)[number]): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().slice(0, MAX_VALUE_LENGTH);
  if (!trimmed) return undefined;
  if (key === "referrerHost") {
    const host = trimmed.toLowerCase();
    return HOST_PATTERN.test(host) ? host : undefined;
  }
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

/** Reads the campaign tags and the referrer host of a page view. `ownHost` is excluded from referrers. */
export function attributionFromPage(search: string, referrer: string, ownHost: string): Attribution | null {
  const params = new URLSearchParams(search);
  let referrerHost: string | undefined;
  try {
    const host = referrer ? new URL(referrer).hostname : "";
    if (host && host !== ownHost && !PROVIDER_HOSTS.has(host)) referrerHost = host;
  } catch {
    // An unparsable referrer is ignored.
  }
  return sanitizeAttribution({
    source: params.get("utm_source"),
    medium: params.get("utm_medium"),
    campaign: params.get("utm_campaign"),
    content: params.get("utm_content"),
    term: params.get("utm_term"),
    referrerHost,
  });
}

export function serializeAttribution(attribution: Attribution): string {
  return encodeURIComponent(JSON.stringify(attribution));
}

/** Parses the attribution cookie out of a `Cookie` request header, validating it again. */
export function parseAttributionCookie(cookieHeader: string | null | undefined): Attribution | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name !== ATTRIBUTION_COOKIE) continue;
    const raw = rest.join("=");
    if (!raw || raw.length > MAX_COOKIE_LENGTH) return null;
    try {
      return sanitizeAttribution(JSON.parse(decodeURIComponent(raw)));
    } catch {
      return null;
    }
  }
  return null;
}

/** Stores the first touch; an existing cookie is never overwritten. Browser only. */
export function captureAttribution(): void {
  try {
    if (document.cookie.split(";").some((c) => c.trim().startsWith(`${ATTRIBUTION_COOKIE}=`))) return;
    const attribution = attributionFromPage(window.location.search, document.referrer, window.location.hostname);
    if (!attribution) return;
    const secure = window.location.protocol === "https:" ? "; Secure" : "";
    document.cookie = `${ATTRIBUTION_COOKIE}=${serializeAttribution(attribution)}; Max-Age=${ATTRIBUTION_MAX_AGE_SECONDS}; Path=/; SameSite=Lax${secure}`;
  } catch {
    // Attribution must never break sign-in.
  }
}
