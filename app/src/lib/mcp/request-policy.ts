import { createHash } from "node:crypto";
import { apiKeyRateLimiter } from "@/lib/api-key-rate-limiter";
import { getClientIP } from "@/lib/session-security";

/**
 * Copies a request with new headers. `new Request(request, init)` throws a private-field error on the request
 * objects Next.js hands to route handlers, so the parts are copied instead.
 */
export function requestWithHeaders(request: Request, headers: Headers): Request {
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  return new Request(request.url, {
    method: request.method,
    headers,
    signal: request.signal,
    ...(hasBody ? { body: request.body, duplex: "half" } : {}),
  } as RequestInit);
}

const LIMITS: Record<string, number> = {
  "/api/auth/oauth2/register": 5,
  "/api/auth/oauth2/authorize": 30,
  "/api/auth/oauth2/token": 60,
  "/api/auth/oauth2/revoke": 30,
};

export async function prepareMcpOAuthRequest(request: Request): Promise<Request | Response> {
  const path = decodeURIComponent(new URL(request.url).pathname).replace(/\/+$/, "");
  const maxRequests = LIMITS[path];
  if (!maxRequests) return request;

  // Next.js fills X-Forwarded-For from the socket when a request arrives without one. TRUSTED_PROXY_HOPS
  // counts trusted proxies beyond the nearest one (0 for no proxy or a single proxy, as in the bundled
  // setup), so setting it to the full proxy count makes the address unreadable and this returns 503.
  const ip = getClientIP(request.headers);
  if (ip === "unknown") {
    return Response.json({ error: "Client address unavailable" }, { status: 503 });
  }
  const client = createHash("sha256").update(ip).digest("hex");
  const limit = await apiKeyRateLimiter.checkAndIncrement(`mcp:${path}:${client}`, {
    enabled: true, timeWindow: 60, maxRequests,
  });
  if (!limit.allowed) {
    // Redis down is a service outage, not the caller's rate.
    if (limit.unavailable) {
      return Response.json({ error: "Rate limiter unavailable" }, {
        status: 503,
        headers: { "Retry-After": String(limit.retryAfter ?? 60) },
      });
    }
    return Response.json({ error: "Too many requests" }, {
      status: 429,
      headers: { "Retry-After": String(limit.retryAfter ?? 60) },
    });
  }

  // Headers stay as received: withAuthClientIp resolves the same trusted address from the full chain for
  // Better Auth's own limiter (rewriting the chain here would make it unreadable when TRUSTED_PROXY_HOPS > 0).
  return request;
}
