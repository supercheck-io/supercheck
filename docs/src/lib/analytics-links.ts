/**
 * Links from the site to the app, for funnel analytics and for signup attribution. A visitor who lands on the
 * site from a campaign link keeps its tags only in memory (no cookie or browser storage); when they then open
 * the app's sign-in or sign-up page, the link carries those tags, so the app's signup attribution sees them.
 */
import {
  attributionFromQuery,
  attributionQuery,
  externalReferrerHost,
  sanitizeAttribution,
  type Attribution,
} from "../../../app/src/lib/attribution";

const AUTH_PATHS = new Set(["/sign-in", "/sign-up"]);

/** The campaign tags of the landing page (utm_* and the outside referrer), sanitized; null when it has no utm_source. */
export function landingTags(search: string, referrer: string, ownHost: string): Attribution | null {
  const tags = attributionFromQuery(new URLSearchParams(search));
  if (!tags?.source) return null;
  return sanitizeAttribution({ ...tags, referrerHost: tags.referrerHost ?? externalReferrerHost(referrer, ownHost) }) ?? tags;
}

/** The first path segment of an app link (sign-in, monitors), or null when the link is not to the app. */
export function appLinkTarget(href: string, appOrigin: string): string | null {
  try {
    const url = new URL(href);
    if (url.origin !== new URL(appOrigin).origin) return null;
    return url.pathname.split("/")[1] || "home";
  } catch {
    return null;
  }
}

/** An app sign-in or sign-up link with the landing tags added, unless it already has a utm_source. */
export function withLandingTags(href: string, tags: Attribution | null, appOrigin: string): string {
  if (!tags?.source) return href;
  try {
    const url = new URL(href);
    if (url.origin !== new URL(appOrigin).origin || !AUTH_PATHS.has(url.pathname) || url.searchParams.has("utm_source")) {
      return href;
    }
    for (const [name, value] of new URLSearchParams(attributionQuery(tags))) url.searchParams.set(name, value);
    return url.toString();
  } catch {
    return href;
  }
}
