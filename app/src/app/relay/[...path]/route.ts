import { getAnalyticsBrowserConfig } from "@/lib/analytics/config";
import { relay } from "@/lib/analytics/posthog-relay";
import { checkAnalyticsRelayRateLimit, getClientIP } from "@/lib/session-security";

export const dynamic = "force-dynamic";

// The shared Redis client queues commands while disconnected; never hold an analytics upload on it. When the
// check is slow, a per-instance cap with the same limit applies instead, so a Redis outage never lifts the limit.
const LIMIT_WAIT_MS = 500;
const FALLBACK_LIMIT = 120;
const FALLBACK_WINDOW_MS = 60_000;
const fallbackCounts = new Map<string, number>();
let fallbackWindowStart = 0;

function withinFallbackLimit(ip: string): boolean {
  const now = Date.now();
  if (now - fallbackWindowStart >= FALLBACK_WINDOW_MS) {
    fallbackCounts.clear();
    fallbackWindowStart = now;
  }
  const count = (fallbackCounts.get(ip) ?? 0) + 1;
  fallbackCounts.set(ip, count);
  return count <= FALLBACK_LIMIT;
}

async function withinLimit(ip: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), LIMIT_WAIT_MS);
  });
  const result = await Promise.race([checkAnalyticsRelayRateLimit(ip).then((r) => r.allowed), timedOut]);
  clearTimeout(timer);
  return result ?? withinFallbackLimit(ip);
}

/** PostHog relay (see posthog-relay). 404 wherever analytics is off: self-hosted, no key, or not the app host. */
async function handle(request: Request): Promise<Response> {
  if (!getAnalyticsBrowserConfig(request.headers).key) return new Response("Not Found", { status: 404 });
  const ip = getClientIP(request.headers);
  if (!(await withinLimit(ip))) return new Response("Too Many Requests", { status: 429 });
  return relay(request, ip === "unknown" ? null : ip);
}

export { handle as GET, handle as POST };
