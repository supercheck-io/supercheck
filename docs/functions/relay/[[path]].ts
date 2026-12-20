/**
 * Cloudflare Pages Function: PostHog relay for the marketing site's funnel analytics (see posthog-relay).
 * CF-Connecting-IP is set by Cloudflare itself here, so it is the visitor's address.
 */
import { relay } from "../../../app/src/lib/analytics/posthog-relay";

export function onRequest({ request }: { request: Request }): Promise<Response> {
  return relay(request, request.headers.get("CF-Connecting-IP"));
}
