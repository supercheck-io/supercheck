import { getAnalyticsBrowserConfig } from "@/lib/analytics/config";
import { relay } from "@/lib/analytics/posthog-relay";
import { checkAnalyticsRelayRateLimit, getClientIP } from "@/lib/session-security";

export const dynamic = "force-dynamic";

/** PostHog relay (see posthog-relay). 404 wherever analytics is off: self-hosted, no key, or not the app host. */
async function handle(request: Request): Promise<Response> {
  if (!getAnalyticsBrowserConfig(request.headers).key) return new Response("Not Found", { status: 404 });
  const ip = getClientIP(request.headers);
  if (!(await checkAnalyticsRelayRateLimit(ip)).allowed) return new Response("Too Many Requests", { status: 429 });
  return relay(request, ip === "unknown" ? null : ip);
}

export { handle as GET, handle as POST };
