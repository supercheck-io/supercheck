"use client";

/**
 * Funnel analytics on the marketing site (PostHog, cookieless). Off unless NEXT_PUBLIC_POSTHOG_KEY is set at
 * build time. The privacy rules (no cookies, no replay, no autocapture, scrubbed URLs) are shared with the app
 * in app/src/lib/analytics/posthog-privacy.ts.
 */
import { useEffect } from "react";
import type { PostHog } from "posthog-js";
import { posthogConfig, trackingRefused, type FunnelEvent, type FunnelProperties } from "../../../app/src/lib/analytics/posthog-privacy";
import { appLinkTarget, landingTags, withLandingTags } from "../lib/analytics-links";
import { CLOUD_APP_URL } from "../lib/tools-funnel";

const KEY = (process.env.NEXT_PUBLIC_POSTHOG_KEY ?? "").trim();
const HOST = process.env.NEXT_PUBLIC_POSTHOG_HOST;

let client: Promise<PostHog | null> | null = null;
/** Set once posthog-js has loaded, so a click can tell whether its event would be lost to the navigation. */
let ready = false;
/** How long a plain click may wait for posthog-js before the page navigates anyway. */
const CLICK_WAIT_MS = 400;

function start(): Promise<PostHog | null> | null {
  if (!KEY || typeof window === "undefined" || trackingRefused()) return null;
  client ??= import("posthog-js")
    .then(({ default: posthog }) => {
      posthog.init(KEY, posthogConfig(HOST));
      ready = true;
      return posthog;
    })
    .catch(() => null);
  return client;
}

export function trackSite(event: FunnelEvent, properties: FunnelProperties = {}, leaving = false): Promise<void> {
  return (start() ?? Promise.resolve(null))
    .then((posthog) => {
      posthog?.capture(event, { ...properties }, leaving ? { send_instantly: true, transport: "sendBeacon" } : undefined);
    })
    .catch(() => undefined);
}

/** A click that navigates this tab (not a new tab or window), which would unload the page before a late capture. */
const navigatesThisTab = (event: MouseEvent, link: HTMLAnchorElement) =>
  event.type === "click" && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey &&
  (!link.target || link.target === "_self") && !event.defaultPrevented;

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
      if (event.type === "contextmenu") return;
      const sent = trackSite("signup_started", { target }, true);
      // posthog-js still loading: hold this tab's navigation briefly so signup_started is not lost.
      if (KEY && !ready && start() && navigatesThisTab(event, link)) {
        event.preventDefault();
        const href = link.href;
        void Promise.race([sent, new Promise((resolve) => setTimeout(resolve, CLICK_WAIT_MS))]).then(() => window.location.assign(href));
      }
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
