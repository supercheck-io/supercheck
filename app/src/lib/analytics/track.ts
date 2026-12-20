/**
 * Browser funnel analytics (PostHog), Supercheck Cloud only. Nothing loads until `startAnalytics` gets a
 * config with a key, which the server gives only to the cloud app host with POSTHOG_KEY set; until then and
 * on self-hosted installs `track` does nothing. See ./posthog-privacy for what may be sent.
 */
import type { PostHog } from "posthog-js";
import { posthogConfig, trackingRefused, type FunnelEvent, type FunnelProperties } from "./posthog-privacy";
import type { AnalyticsBrowserConfig } from "./config";

let client: Promise<PostHog | null> | null = null;

export function startAnalytics(config: AnalyticsBrowserConfig): void {
  if (client || !config.key || typeof window === "undefined" || trackingRefused()) return;
  const key = config.key;
  client = import("posthog-js")
    .then(({ default: posthog }) => {
      posthog.init(key, posthogConfig());
      return posthog;
    })
    .catch(() => null);
}

/** Whether funnel analytics started on this page (a key was configured and the visitor did not refuse tracking). */
export function isTracking(): boolean {
  return client !== null;
}

/**
 * Sends one funnel event. Best effort: never throws and never waits on the network. `leaving` sends it at once
 * by beacon, for an event fired just before the page navigates away; await the result (bounded) before navigating
 * so the capture runs even while posthog-js is still loading. Resolves to whether PostHog took the event.
 */
export function track(event: FunnelEvent, properties: FunnelProperties = {}, leaving = false): Promise<boolean> {
  return (client ?? Promise.resolve(null))
    .then((posthog) => {
      // capture returns undefined when it drops the event (not loaded, client rate limit).
      return Boolean(posthog?.capture(event, { ...properties }, leaving ? { send_instantly: true, transport: "sendBeacon" } : undefined));
    })
    .catch(() => false);
}

/** Tests only. */
export function resetAnalyticsForTest(): void {
  client = null;
}
