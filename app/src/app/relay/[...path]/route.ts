import { getAnalyticsBrowserConfig } from "@/lib/analytics/config";
import { relay } from "@/lib/analytics/posthog-relay";
import { getClientIP } from "@/lib/session-security";

export const dynamic = "force-dynamic";

// Per-instance, per-IP cap: posthog-js batches events every few seconds, so a real visitor stays far below it.
// In memory on purpose, so the relay never waits on Redis and an outage never lifts the cap. Visitors without a
// trusted IP share one bucket, so it is roomier.
const LIMIT = 120;
const SHARED_LIMIT = 3000;
const WINDOW_MS = 60_000;
// Bounds memory when many addresses (for example one IPv6 /64) arrive in one window: new ones wait for the next window.
const MAX_TRACKED_IPS = 20_000;
const counts = new Map<string, number>();
let windowStart = 0;

function withinLimit(ip: string): boolean {
  const now = Date.now();
  if (now - windowStart >= WINDOW_MS) {
    counts.clear();
    windowStart = now;
  }
  if (!counts.has(ip) && counts.size >= MAX_TRACKED_IPS) return false;
  const count = (counts.get(ip) ?? 0) + 1;
  counts.set(ip, count);
  return count <= (ip === "unknown" ? SHARED_LIMIT : LIMIT);
}

/** PostHog relay (see posthog-relay). 404 wherever analytics is off: self-hosted, no key, or not the app host. */
async function handle(request: Request): Promise<Response> {
  if (!getAnalyticsBrowserConfig(request.headers).key) return new Response("Not Found", { status: 404 });
  const ip = getClientIP(request.headers);
  if (!withinLimit(ip)) return new Response("Too Many Requests", { status: 429 });
  return relay(request, ip === "unknown" ? null : ip);
}

export { handle as GET, handle as POST };
