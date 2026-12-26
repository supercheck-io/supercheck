/**
 * PostHog privacy rules shared by the app and the marketing site (docs/ imports this file relatively, so it
 * imports nothing but ../attribution; the posthog-js types are restated structurally).
 *
 * PostHog is for funnel counts only. It runs cookieless (no cookie or browser storage, no person profiles,
 * no identify), sends only the named events below plus page views, and every event passes `scrubEvent`:
 * URLs lose their query and fragment and ids in paths become `:id`, campaign tags go through the same
 * sanitizer as the signup attribution, and any property we did not name is dropped. Check content,
 * results, URLs under test, variables, headers, logs and screenshots are never passed to `track`.
 */
import { RELAY_PATH } from "./posthog-relay";
import { sanitizeAttribution, type Attribution } from "../attribution";

/** The part of posthog-js's CaptureResult that `before_send` reads and returns. */
export interface CaptureResult {
  uuid: string;
  event: string;
  properties: Record<string, unknown>;
  $set?: Record<string, unknown>;
  $set_once?: Record<string, unknown>;
  timestamp?: Date;
}

/** The funnel, in order. Landing is a `$pageview` of the site's home page. */
export const FUNNEL_EVENTS = [
  "pricing_viewed",
  "signup_started",
  "signup_finished",
  "heard_about_answered",
  "check_created",
  // The first check of a new project ended. Its result stays out: the privacy page says we do not send results.
  "first_result_seen",
  "checkout_started",
] as const;
export type FunnelEvent = (typeof FUNNEL_EVENTS)[number];

/** Properties our own events may carry. Values are short labels from code, never user input. */
export interface FunnelProperties {
  /** signup_started: the app page the link opens (sign-in, sign-up, monitors). */
  target?: string;
  /** signup_finished: creator (made an organization) or member (joined one). */
  role?: "creator" | "member";
  /** signup_finished: the outside site that referred the signup link (the attribution `ref` tag). */
  referrer_host?: string;
  /** heard_about_answered: one of HEARD_ABOUT_VALUES. */
  answer?: string;
  /** check_created: what was created. */
  kind?: "monitor" | "test" | "job";
  /** checkout_started: plan id from the plan catalog. */
  plan?: string;
}

const CUSTOM_KEYS = new Set<string>(["target", "role", "referrer_host", "answer", "kind", "plan"]);
/** Campaign tags as PostHog names them, mapped to the attribution fields they are sanitized as. */
const CAMPAIGN_KEYS: Record<string, keyof Attribution> = {
  utm_source: "source",
  utm_medium: "medium",
  utm_campaign: "campaign",
  utm_content: "content",
  utm_term: "term",
};
/** Non-$ keys PostHog itself needs on every event. */
const SDK_KEYS = new Set<string>(["token", "distinct_id"]);
const ALLOWED_EVENTS = new Set<string>(["$pageview", ...FUNNEL_EVENTS]);
/**
 * The only PostHog ($-prefixed) properties forwarded: SDK bookkeeping, cookieless markers and coarse device
 * details. Everything else, including any property a later posthog-js adds, is dropped.
 */
const SDK_DOLLAR_KEYS = new Set<string>([
  "$lib", "$lib_version", "$insert_id", "$time", "$cookieless_mode", "$process_person_profile", "$is_identified",
  "$session_id", "$window_id", "$pageview_id", "$device_id", "$configured_session_timeout_ms",
  "$host", "$referring_domain", "$raw_user_agent", "$os", "$os_version", "$browser", "$browser_version", "$device", "$device_type",
  "$screen_height", "$screen_width", "$viewport_height", "$viewport_width",
  "$timezone", "$timezone_offset", "$browser_language", "$browser_language_prefix",
]);

/** Allowlisted keys whose values normally contain a slash (Mozilla/5.0, Europe/London). */
const FREE_TEXT_KEYS = new Set<string>(["$raw_user_agent", "$timezone"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Path segments whose next segment is a secret or customer value (same list as the Sentry scrubber). */
const SECRET_PARENTS = new Set(["invite", "unsubscribe", "verify", "custom-domain", "reset-password", "token", "tokens", "heartbeat"]);
// A single lowercase word over 19 letters is not a route name, so it goes through the id rule below.
const ROUTE_NAME = /^(?:[a-z][a-z0-9]*(?:-[a-z0-9]+)+|[a-z]+(?:[A-Z][a-z]+)+|[a-z]{1,19})$/;
/** A path segment that reads as an id, token or personal value. */
const looksLikeId = (segment: string) =>
  UUID.test(segment) ||
  /^\d+$/.test(segment) ||
  segment.includes("@") ||
  segment.includes(":") ||
  // Route names stay: kebab-case (scheduled-k6-load-tests) and camelCase API slugs (listNotificationProviders).
  (!ROUTE_NAME.test(segment) &&
    ((segment.length >= 16 && /\d/.test(segment) && /[a-z]/i.test(segment)) || segment.length >= 20));

/** The path with ids, tokens and email addresses replaced by `:id`. */
export function scrubPath(pathname: string): string {
  const segments = pathname.split("/");
  return segments
    .map((segment, i) => {
      if (!segment) return segment;
      if (SECRET_PARENTS.has(segments[i - 1]?.toLowerCase() ?? "")) return ":id";
      let decoded: string;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        return ":id";
      }
      return looksLikeId(decoded) ? ":id" : segment;
    })
    .join("/");
}

/** Origin and scrubbed path only: no query, fragment or credentials. Unparsable input becomes undefined. */
export function scrubUrl(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${scrubPath(parsed.pathname)}`;
  } catch {
    return undefined;
  }
}

/** Returns the event with only the properties we allow, or null to drop it. */
export function scrubEvent(event: CaptureResult | null): CaptureResult | null {
  if (!event || !ALLOWED_EVENTS.has(event.event)) return null;
  const input = event.properties ?? {};
  const properties: Record<string, unknown> = {};
  const tags = sanitizeAttribution(
    Object.fromEntries(Object.entries(CAMPAIGN_KEYS).map(([name, key]) => [key, input[name]])),
  );
  for (const [key, value] of Object.entries(input)) {
    if (key.startsWith("$")) {
      if (key === "$current_url") {
        const url = scrubUrl(value);
        if (url) properties[key] = url;
      } else if (key === "$pathname") {
        if (typeof value === "string") properties[key] = scrubPath(value);
      } else if (SDK_DOLLAR_KEYS.has(key) && (typeof value !== "string" || FREE_TEXT_KEYS.has(key) || !/[/@?]/.test(value))) {
        properties[key] = value;
      }
    } else if (SDK_KEYS.has(key) || (CUSTOM_KEYS.has(key) && typeof value === "string" && value.length <= 100)) {
      properties[key] = value;
    }
  }
  for (const [name, key] of Object.entries(CAMPAIGN_KEYS)) if (tags?.[key]) properties[name] = tags[key];
  return { uuid: event.uuid, event: event.event, properties, timestamp: event.timestamp };
}

/**
 * True when the browser asks not to be tracked (Do Not Track or Global Privacy Control). posthog-js ignores
 * `respect_dnt` in cookieless "always" mode, so both surfaces check this before loading PostHog at all.
 */
export function trackingRefused(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { msDoNotTrack?: string; globalPrivacyControl?: boolean };
  const win = (typeof window === "undefined" ? {} : window) as { doNotTrack?: string };
  const dnt = nav.doNotTrack ?? win.doNotTrack ?? nav.msDoNotTrack;
  return dnt === "1" || dnt === "yes" || nav.globalPrivacyControl === true;
}

/**
 * The one PostHog configuration both surfaces use. Cookieless mode also needs "Cookieless tracking" turned
 * on in the PostHog project (Settings > Web analytics), or PostHog discards the events.
 */
export function posthogConfig() {
  return {
    // Same-origin relay to PostHog EU (./posthog-relay); ui_host keeps toolbar and links on PostHog itself.
    api_host: RELAY_PATH,
    ui_host: "https://eu.posthog.com",
    defaults: "2026-08-30",
    cookieless_mode: "always",
    person_profiles: "never",
    persistence: "memory",
    respect_dnt: true,
    capture_pageview: "history_change",
    capture_pageleave: false,
    autocapture: false,
    rageclick: false,
    capture_dead_clicks: false,
    capture_heatmaps: false,
    capture_exceptions: false,
    capture_performance: false,
    disable_session_recording: true,
    disable_surveys: true,
    disable_web_experiments: true,
    disable_product_tours: true,
    disable_conversations: true,
    advanced_disable_flags: true,
    disable_external_dependency_loading: true,
    mask_all_text: true,
    mask_all_element_attributes: true,
    mask_personal_data_properties: true,
    before_send: scrubEvent,
  } as const;
}
