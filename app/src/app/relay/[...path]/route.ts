import { getAnalyticsBrowserConfig } from "@/lib/analytics/config";
import { relay } from "@/lib/analytics/posthog-relay";
import { checkAnalyticsRelayRateLimit, getClientIP } from "@/lib/session-security";

export const dynamic = "force-dynamic";

// The shared Redis client queues commands while disconnected; never hold an analytics upload on it.
const LIMIT_WAIT_MS = 500;

async function withinLimit(ip: string): Promise<boolean> {
  const timeout = new Promise<boolean>((resolve) => setTimeout(() => resolve(true), LIMIT_WAIT_MS).unref?.());
  return Promise.race([checkAnalyticsRelayRateLimit(ip).then((r) => r.allowed), timeout]);
}

/** PostHog relay (see posthog-relay). 404 wherever analytics is off: self-hosted, no key, or not the app host. */
async function handle(request: Request): Promise<Response> {
  if (!getAnalyticsBrowserConfig(request.headers).key) return new Response("Not Found", { status: 404 });
  const ip = getClientIP(request.headers);
  if (!(await withinLimit(ip))) return new Response("Too Many Requests", { status: 429 });
  return relay(request, ip === "unknown" ? null : ip);
}

export { handle as GET, handle as POST };
