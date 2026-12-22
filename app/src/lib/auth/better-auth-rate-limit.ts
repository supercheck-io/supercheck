import { createHash } from "node:crypto";
import type { BetterAuthOptions } from "better-auth";
import { getRedisConnection } from "@/lib/queue";
import { withRedisDeadline } from "@/lib/security/redis-deadline";
import { getClientIP, UNKNOWN_CLIENT_IP } from "@/lib/session-security";
import { requestWithHeaders } from "@/lib/mcp/request-policy";

/** Request header carrying the client IP resolved with the app's proxy-trust rules; Better Auth reads only this. */
export const AUTH_CLIENT_IP_HEADER = "x-supercheck-client-ip";

/**
 * Rebuilds the request so Better Auth sees the trusted client IP. Any client-sent copy of the header is dropped,
 * and without a trustworthy IP the header is absent (Better Auth then uses one shared bucket per path).
 */
export function withAuthClientIp(request: Request): Request {
  const headers = new Headers(request.headers);
  headers.delete(AUTH_CLIENT_IP_HEADER);
  const ip = getClientIP(request.headers);
  if (ip !== UNKNOWN_CLIENT_IP) headers.set(AUTH_CLIENT_IP_HEADER, ip);
  return requestWithHeaders(request, headers);
}

/**
 * Per-IP rules for the shared bucket. Brute force is bounded elsewhere (progressive login lockout on IP and
 * email+IP, Turnstile), so the sign-in rule only stops floods and tolerates an office NAT or a CI runner that
 * signs in many users from one address. Sign-up has no lockout (and no captcha when self-hosted), so it stays tight. get-session is a cheap read polled by every tab and skips the limiter.
 */
export const betterAuthRateLimitRules: NonNullable<NonNullable<BetterAuthOptions["rateLimit"]>["customRules"]> = {
  "/get-session": false,
  // Signed by the billing provider; a renewal-day burst must not get 429s, which count toward disabling the endpoint.
  "/polar/webhooks": false,
  "/sign-in/*": { window: 10, max: 30 },
  "/sign-up/*": { window: 60, max: 10 },
  // Better Auth's 3 per minute per IP would stop the fourth teammate behind one NAT; each address keeps its own limit of 3.
  "/send-verification-email": { window: 60, max: 10 },
  "/request-password-reset": { window: 60, max: 10 },
  // Only the sign-in checks: the plugin's 3 per 10 s per IP would block the fourth person behind one NAT. The signed-in
  // endpoints (enable, disable, new backup codes) check the password, so they keep the plugin's tight limit.
  "/two-factor/verify-totp": { window: 10, max: 10 },
  "/two-factor/verify-backup-code": { window: 10, max: 10 },
};

type RateLimitStorage = NonNullable<NonNullable<BetterAuthOptions["rateLimit"]>["customStorage"]>;

/** Better Auth's key prefix when it could not resolve a client IP (better-auth/dist/api/rate-limiter). */
const NO_TRUSTED_IP_KEY = "no-trusted-ip";

const INCREMENT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return {count, redis.call('TTL', KEYS[1])}
`;

/**
 * Fixed-window store shared by all replicas (the default in-memory store multiplies every limit by the replica
 * count). Fails open: these rules front every /api/auth call, including get-session, and the credential endpoints
 * keep their own fail-closed Redis lockout and Turnstile.
 */
export const betterAuthRateLimitStorage: RateLimitStorage = {
  async consume(key, rule) {
    // Without a trusted client IP Better Auth uses one bucket for everyone, so a few requests would lock all
    // users out of sign-in. Skip it; the login lockout and Turnstile still apply (they handle a missing IP).
    if (key.startsWith(`${NO_TRUSTED_IP_KEY}|`)) return { allowed: true, retryAfter: null };
    try {
      const redis = await getRedisConnection();
      // Keys carry the client IP; hash them so addresses never appear in Redis.
      const redisKey = `supercheck:auth-rl:${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
      const [count, ttl] = (await withRedisDeadline(redis, () =>
        redis.eval(INCREMENT, 1, redisKey, rule.window),
      )) as [number, number];
      if (count <= rule.max) return { allowed: true, retryAfter: null };
      return { allowed: false, retryAfter: ttl > 0 ? ttl : rule.window };
    } catch (error) {
      console.warn("Auth rate limit unavailable; allowing request:", error instanceof Error ? error.message : error);
      return { allowed: true, retryAfter: null };
    }
  },
};
