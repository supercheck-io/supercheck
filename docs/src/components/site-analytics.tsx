"use client";

/**
 * Funnel analytics on the marketing site (PostHog, cookieless). Off unless NEXT_PUBLIC_POSTHOG_KEY is set at
 * build time. The privacy rules (no cookies, no replay, no autocapture, scrubbed URLs) are shared with the app
 * in app/src/lib/analytics/posthog-privacy.ts.
 */
import { useEffect } from "react";
import type { PostHog } from "posthog-js";
import { posthogConfig, type FunnelEvent, type FunnelProperties } from "../../../app/src/lib/analytics/posthog-privacy";
import { appLinkTarget, landingTags, withLandingTags } from "../lib/analytics-links";
import { CLOUD_APP_URL } from "../lib/tools-funnel";

const KEY = (process.env.NEXT_PUBLIC_POSTHOG_KEY ?? "").trim();
const HOST = process.env.NEXT_PUBLIC_POSTHOG_HOST;

let client: Promise<PostHog | null> | null = null;

function start(): Promise<PostHog | null> | null {
  if (!KEY || typeof window === "undefined") return null;
  client ??= import("posthog-js")
    .then(({ default: posthog }) => {
      posthog.init(KEY, posthogConfig(HOST));
      return posthog;
    })
    .catch(() => null);
  return client;
}

export function trackSite(event: FunnelEvent, properties: FunnelProperties = {}, leaving = false): void {
  void start()
    ?.then((posthog) =>
      posthog?.capture(event, { ...properties }, leaving ? { send_instantly: true, transport: "sendBeacon" } : undefined),
    )
    .catch(() => undefined);
}

/** Mounted once in the root layout. */
export function SiteAnalytics() {
  useEffect(() => {
    // Campaign tags of the page the visitor landed on, kept in memory for this tab only.
    const tags = landingTags(window.location.search, document.referrer, window.location.hostname);
    if (!KEY && !tags) return;
    start();
    // click covers left clicks and keyboard; auxclick covers middle-click; contextmenu tags the link
    // before "Open in new tab". Only real opens count as signup_started.
    const onClick = (event: MouseEvent) => {
      if (event.type === "auxclick" && event.button !== 1) return;
      const link = (event.target as Element | null)?.closest?.("a[href]");
      if (!(link instanceof HTMLAnchorElement)) return;
      const target = appLinkTarget(link.href, CLOUD_APP_URL);
      if (!target) return;
      // Attribution works without analytics: the tags ride on the link either way.
      const tagged = withLandingTags(link.href, tags, CLOUD_APP_URL);
      if (tagged !== link.href) link.href = tagged;
      if (event.type !== "contextmenu") trackSite("signup_started", { target }, true);
    };
    const events = ["click", "auxclick", "contextmenu"] as const;
    for (const name of events) document.addEventListener(name, onClick, true);
    return () => {
      for (const name of events) document.removeEventListener(name, onClick, true);
    };
  }, []);
  return null;
}

/** Sends one event when the page mounts (pricing_viewed). */
export function TrackOnMount({ event }: { event: FunnelEvent }) {
  useEffect(() => {
    trackSite(event);
  }, [event]);
  return null;
}
