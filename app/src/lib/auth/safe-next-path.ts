import { attributionFromQuery, attributionQuery } from "../attribution";

/**
 * Post-authentication continuation targets are restricted to an explicit
 * allowlist of local paths, so a crafted `?next=` can never become an open
 * redirect. Only the device-approval page, an invitation, the organization admin page (re-sign-in before deleting an
 * organization), organization switching, project setup, account deletion, the main pages of the app, the pages our emails and alerts link to, mobile app sign-in and the pre-filled monitor form may be resumed.
 */
const DEVICE_PATH = /^\/(?:device(?:\?code=[A-Za-z0-9-]{1,16})?|invite\/[0-9a-fA-F-]{36}|org-admin(?:\?tab=[a-z-]{1,30})?|on-call|subscribe|incidents(?:\/[0-9a-fA-F-]{36}|\?tab=alerts)?|monitors|tests|jobs|runs|create|copilot(?:\?incident=[0-9a-fA-F-]{36})?|services|status-pages|notifications|variables|requirements|(?:monitors|jobs|runs|services|status-pages|on-call\/schedules)\/[0-9a-fA-F-]{36}|switch-organization\?org=[0-9a-fA-F-]{36}(?:&tab=members)?|setup(?:\/welcome|\?project=[0-9a-fA-F-]{36})?|account\/delete|(?:notification-|report\/)run\/[0-9a-fA-F-]{36}|(?:notification-|report\/)monitor\/[0-9a-fA-F-]{36}(?:\?report=[0-9a-fA-F-]{36})?|mobile\/authorize\?code_challenge=[A-Za-z0-9_-]{43}&state=[A-Za-z0-9_-]{16,32})$/;

/**
 * "Monitor this" from the free tools on supercheck.io: a pre-filled monitor form. Values stay
 * percent-encoded: only what encodeURIComponent leaves as-is (unreserved plus !*'()) and `%`,
 * so the path can't gain a parameter, a fragment or another route.
 */
// `+` is a space as URLSearchParams writes it (the create wizard rewrites its own query).
const MONITOR_CREATE_PATH =
  /^\/monitors\/create\?type=(?:website|http_request)(?:&url=[A-Za-z0-9%._~!*'()+-]{1,6200}(?:&name=[A-Za-z0-9%._~!*'()+-]{1,300})?(?:&method=(?:GET|HEAD))?)?$/;
const MAX_MONITOR_CREATE_PATH = 6600;

/** `/setup` carrying campaign tags: only the utm_* keys and `ref`, rebuilt from the sanitized values. */
const MAX_ATTRIBUTION_PATH = 1000;

/** Pages of an existing workspace. Someone who creates an account instead goes through setup, not to one of these. */
export function isMemberPage(path: string | null | undefined): boolean {
  return /^\/(?:incidents|on-call|monitors(?!\/create)|tests|jobs|runs|create|copilot|services|status-pages|notifications|variables|requirements|org-admin|subscribe|switch-organization|(?:notification-|report\/)(?:run|monitor))(?:[/?]|$)/.test(path ?? "");
}

export function sanitizeNextPath(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  if (raw.startsWith("/setup?utm_") || raw.startsWith("/setup?ref=")) {
    if (raw.length > MAX_ATTRIBUTION_PATH) return null;
    const tags = attributionFromQuery(new URLSearchParams(raw.slice("/setup?".length)));
    return tags ? `/setup?${attributionQuery(tags)}` : null;
  }
  // Callers pass searchParams.get("next"), already decoded once: match it as-is, before any decoding.
  if (raw.length <= MAX_MONITOR_CREATE_PATH && MONITOR_CREATE_PATH.test(raw)) return raw;
  if (raw.length > 128) return null;
  let value: string;
  try {
    value = decodeURIComponent(raw);
  } catch {
    return null;
  }
  // Reject anything that is not a plain, single-slash local path.
  if (!value.startsWith("/") || value.startsWith("//") || /[\\\u0000-\u001f]/.test(value)) {
    return null;
  }
  return DEVICE_PATH.test(value) ? value : null;
}

/** Where a new account continues: like `sanitizeNextPath`, but never a page of an existing workspace. */
export function signUpNextPath(raw: string | null | undefined): string | null {
  const next = sanitizeNextPath(raw);
  return isMemberPage(next) ? null : next;
}

/** The sanitized `next` of the current page, read in the browser only (event handlers and effects). */
export function currentNextPath(): string | null {
  if (typeof window === "undefined") return null;
  return sanitizeNextPath(new URLSearchParams(window.location.search).get("next"));
}

/** Appends `next` to a local path when it is a valid continuation. */
export function withNextPath(path: string, next: string | null | undefined): string {
  // A page with a query that is not allowed, such as one that opens a dialog, still returns to the page.
  const page = next?.split("?")[0] ?? null;
  const safe = sanitizeNextPath(next) ?? (isMemberPage(page) ? sanitizeNextPath(page) : null);
  return safe ? `${path}${path.includes("?") ? "&" : "?"}next=${encodeURIComponent(safe)}` : path;
}

export function buildDeviceReturnPath(code: string | null | undefined): string {
  return code && /^[A-Za-z0-9-]{1,16}$/.test(code)
    ? `/device?code=${code}`
    : "/device";
}

/** The only OAuth endpoint a sign-in may resume into. */
export const OAUTH_AUTHORIZE_PATH = "/api/auth/oauth2/authorize";

const MAX_OAUTH_RESUME_QUERY = 4096;

/**
 * An MCP client that sends an unauthenticated user to authorize is redirected
 * to /sign-in carrying the original authorization request plus the signed
 * continuation parameters (`exp`, `sig`). After any sign-in method, replaying
 * that query against the authorize endpoint resumes the flow at consent.
 *
 * The target path is a constant, so this cannot become an open redirect; the
 * authorize endpoint validates the signature and the client's registered
 * redirect URI itself.
 */
export function buildOAuthResumePath(
  searchParams: Pick<URLSearchParams, "get" | "has" | "toString"> | null | undefined,
): string | null {
  if (!searchParams) return null;
  if (
    searchParams.get("response_type") !== "code" ||
    !searchParams.get("client_id") ||
    !searchParams.has("sig") ||
    !searchParams.has("exp")
  ) {
    return null;
  }
  const query = searchParams.toString();
  if (query.length === 0 || query.length > MAX_OAUTH_RESUME_QUERY) return null;
  return `${OAUTH_AUTHORIZE_PATH}?${query}`;
}

export function isOAuthResumePath(path: string | null | undefined): boolean {
  return typeof path === "string" && path.startsWith(`${OAUTH_AUTHORIZE_PATH}?`);
}

/**
 * Where the two-factor challenge continues after GitHub/Google sign-in: any allowlisted path, or the OAuth resume
 * path the social button was given. The resume target is the constant authorize endpoint, which checks its own
 * signature, so carrying it in `next` cannot become an open redirect.
 */
export function sanitizeChallengeNext(raw: string | null | undefined): string | null {
  if (isOAuthResumePath(raw) && (raw as string).length <= OAUTH_AUTHORIZE_PATH.length + 1 + MAX_OAUTH_RESUME_QUERY) {
    return /[\\\u0000-\u001f#]/.test(raw as string) ? null : (raw as string);
  }
  return sanitizeNextPath(raw);
}
