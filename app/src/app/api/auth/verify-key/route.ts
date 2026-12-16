import { isCredentialOwnerActive } from "@/lib/security/credential-owner";
import { getClientIP } from "@/lib/session-security";
import { NextRequest, NextResponse } from "next/server";
import { defaultKeyHasher } from "@better-auth/api-key";
import { db } from "@/utils/db";
import { apikey, user } from "@/db/schema";
import { eq, and, or, isNotNull } from "drizzle-orm";
import { getRedisConnection } from "@/lib/queue";
import { withRedisDeadline } from "@/lib/security/redis-deadline";
import { createLogger } from "@/lib/logger/index";
import { readJsonBody } from "@/lib/http/read-capped-json";
// hashApiKey imported dynamically in handler for indexed lookup

const logger = createLogger({ module: "verify-key" }) as {
  debug: (data: unknown, msg?: string) => void;
  info: (data: unknown, msg?: string) => void;
  warn: (data: unknown, msg?: string) => void;
  error: (data: unknown, msg?: string) => void;
};

// Rate limiting configuration for verify-key endpoint
// These are deliberately restrictive to prevent enumeration attacks
const RATE_LIMIT_WINDOW_SECONDS = 60; // 1 minute window
const RATE_LIMIT_MAX_REQUESTS = 10; // 10 requests per minute per IP
const UNKNOWN_IP_MAX_REQUESTS = 300; // shared ceiling when no trusted client IP is available
const RATE_LIMIT_KEY_PREFIX = "supercheck:verify-key:ratelimit";

const UNAVAILABLE_RETRY_SECONDS = 30;
const unavailable = (limit: number) => ({
  allowed: false, remaining: 0, limit, retryAfter: UNAVAILABLE_RETRY_SECONDS, unavailable: true,
});

/**
 * Check rate limit for the given IP address using Redis sliding window.
 * Fails closed (unavailable) when Redis is down.
 */
async function checkRateLimit(
  ip: string
): Promise<{ allowed: boolean; remaining: number; limit: number; retryAfter?: number; unavailable?: boolean }> {
  // No trustworthy client IP: share one bucket with a much higher ceiling, so DB load stays
  // bounded while a single noisy caller is far less likely to lock everyone out.
  const maxRequests = ip === "unknown" ? UNKNOWN_IP_MAX_REQUESTS : RATE_LIMIT_MAX_REQUESTS;
  try {
    const redis = await getRedisConnection();
    // Not ready (down, reconnecting): refuse at once rather than queue behind a client that retries forever.
    if (!redis || (redis.status && redis.status !== "ready")) {
      logger.error({ ip }, "Redis unavailable for rate limiting, refusing request");
      return unavailable(maxRequests);
    }

    const key = `${RATE_LIMIT_KEY_PREFIX}:${ip}`;
    const now = Date.now();
    const windowStart = now - RATE_LIMIT_WINDOW_SECONDS * 1000;

    // Atomic operation: remove old entries, count current, add new if allowed
    const multi = redis.multi();
    
    // Remove old entries outside the window
    multi.zremrangebyscore(key, 0, windowStart);
    
    // Count entries in current window
    multi.zcard(key);
    
    // Get the oldest entry timestamp for retryAfter calculation
    multi.zrange(key, 0, 0, "WITHSCORES");

    // Record this attempt inside the same MULTI so concurrent requests cannot all read the
    // same count and slip past the limit; refused attempts are removed again below.
    const member = `${now}:${Math.random().toString(36).slice(2)}`;
    multi.zadd(key, now, member);
    multi.expire(key, RATE_LIMIT_WINDOW_SECONDS + 10);
    
    // The ZADD may have run even when EXEC fails or times out; drop it so a refused request never counts.
    const dropAttempt = () => withRedisDeadline(redis, () => redis.zrem(key, member)).catch(() => undefined);
    const results = await withRedisDeadline(redis, () => multi.exec()).catch(async (error) => {
      await dropAttempt();
      throw error;
    });
    
    // A failed command inside the MULTI leaves the counts meaningless: fail closed.
    if (!results || results.some(([err]) => err)) {
      logger.error({ ip }, "Redis transaction failed, refusing request");
      await dropAttempt();
      return unavailable(maxRequests);
    }

    const currentCount = (results[1]?.[1] as number) ?? 0;
    const oldestEntry = results[2]?.[1] as string[] | undefined;
    
    if (currentCount >= maxRequests) {
      await dropAttempt();
      // Calculate retryAfter based on oldest entry
      let retryAfter = RATE_LIMIT_WINDOW_SECONDS;
      if (oldestEntry && oldestEntry.length >= 2) {
        const oldestTimestamp = parseInt(oldestEntry[1], 10);
        const expiresAt = oldestTimestamp + RATE_LIMIT_WINDOW_SECONDS * 1000;
        retryAfter = Math.max(1, Math.ceil((expiresAt - now) / 1000));
      }
      
      logger.warn(
        { ip, count: currentCount, limit: maxRequests },
        "Rate limit exceeded for verify-key endpoint"
      );
      
      return { allowed: false, remaining: 0, limit: maxRequests, retryAfter };
    }

    return {
      allowed: true,
      remaining: Math.max(0, maxRequests - currentCount - 1),
      limit: maxRequests,
    };
  } catch (error) {
    // Fail closed: without the limiter this endpoint would allow unbounded key guessing.
    logger.error({ error, ip }, "Rate limiting error, refusing request");
    return unavailable(maxRequests);
  }
}

export async function POST(request: NextRequest) {
  // Trusted-proxy aware: the first X-Forwarded-For entry is client-controlled.
  const clientIp = getClientIP(request.headers);
  
  // Check rate limit first
  const rateLimitResult = await checkRateLimit(clientIp);
  if (rateLimitResult.unavailable) {
    return NextResponse.json(
      { error: "Service unavailable", message: "Key verification is temporarily unavailable. Please try again shortly." },
      { status: 503, headers: { "Retry-After": String(rateLimitResult.retryAfter) } }
    );
  }
  if (!rateLimitResult.allowed) {
    return NextResponse.json(
      {
        error: "Rate limit exceeded",
        message: "Too many verification attempts. Please try again later.",
      },
      {
        status: 429,
        headers: {
          "Retry-After": String(rateLimitResult.retryAfter ?? 60),
          "X-RateLimit-Limit": String(rateLimitResult.limit),
          "X-RateLimit-Remaining": "0",
        },
      }
    );
  }
  
  try {
    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const rawBody: unknown = read.body;
    const { apiKey, jobId } = (rawBody ?? {}) as Record<string, any>;

    if (!apiKey || typeof apiKey !== "string") {
      return NextResponse.json(
        {
          error: "API key required",
          message: "API key is required for verification",
        },
        { status: 400 }
      );
    }

    // Basic API key format validation
    if (!apiKey.trim() || apiKey.length < 10) {
      return NextResponse.json(
        {
          error: "Invalid API key format",
          message: "API key must be at least 10 characters long",
        },
        { status: 400 }
      );
    }

    // SECURITY: Verify the API key using indexed hash lookup.
    // Support both legacy SHA-256 hashes and Better Auth v1.6 api-key hashes
    // so existing job/CLI keys and newer plugin-managed keys keep working.
    const { hashApiKey } = await import("@/lib/security/api-key-hash");
    const trimmedApiKey = apiKey.trim();
    const legacyInputHash = hashApiKey(trimmedApiKey);
    const pluginInputHash = await defaultKeyHasher(trimmedApiKey);
    const hashConditions = Array.from(
      new Set([legacyInputHash, pluginInputHash])
    ).map((inputHash) => eq(apikey.key, inputHash));
    
    const matchingKeys = await db
      .select({
        id: apikey.id,
        key: apikey.key,
        enabled: apikey.enabled,
        expiresAt: apikey.expiresAt,
        jobId: apikey.jobId,
        userId: apikey.referenceId,
        banned: user.banned,
        banExpires: user.banExpires,
        name: apikey.name,
      })
      .from(apikey)
      .innerJoin(user, eq(user.id, apikey.referenceId))
      .where(
        and(
          eq(apikey.enabled, true),
          // Only job trigger keys: CLI and recorder keys must not be testable through this public endpoint.
          isNotNull(apikey.jobId),
          hashConditions.length === 1 ? hashConditions[0] : or(...hashConditions)
        )
      )
      .limit(1);

    const matchedKey = matchingKeys.length > 0 ? matchingKeys[0] : null;

    if (!isCredentialOwnerActive(matchedKey)) {
      logger.warn(
        { keyPrefix: trimmedApiKey.substring(0, 8), ip: clientIp },
        "Invalid API key attempted"
      );
      return NextResponse.json(
        {
          error: "Invalid API key",
          message: "The provided API key is not valid",
        },
        { status: 401 }
      );
    }

    const key = matchedKey;

    // Check if API key is enabled (defense in depth - we already filter for enabled=true)
    if (!key.enabled) {
      logger.warn(
        { keyName: key.name, keyId: key.id, ip: clientIp },
        "Disabled API key attempted"
      );
      return NextResponse.json(
        {
          error: "API key disabled",
          message: "This API key has been disabled",
        },
        { status: 401 }
      );
    }

    // Check if API key has expired
    if (key.expiresAt && new Date() > key.expiresAt) {
      logger.warn(
        { keyName: key.name, keyId: key.id, ip: clientIp },
        "Expired API key attempted"
      );
      return NextResponse.json(
        {
          error: "API key expired",
          message: "This API key has expired",
        },
        { status: 401 }
      );
    }

    // If jobId is provided, validate that the API key is authorized for this specific job
    if (jobId && key.jobId !== jobId) {
      logger.warn(
        {
          keyName: key.name,
          attemptedJobId: jobId,
          authorizedJobId: key.jobId,
          ip: clientIp,
        },
        "API key unauthorized for job"
      );
      return NextResponse.json(
        {
          error: "Unauthorized",
          message: "This API key is not authorized for the requested job",
        },
        { status: 403 }
      );
    }

    // Update last request timestamp
    await db
      .update(apikey)
      .set({ lastRequest: new Date() })
      .where(eq(apikey.id, key.id));

    // API key is valid
    return NextResponse.json({
      valid: true,
      keyId: key.id,
      jobId: key.jobId,
    });
  } catch (error) {
    logger.error({ error, ip: clientIp }, "Error verifying API key");

    // Check if this is a database connection error
    const isDbError =
      error instanceof Error &&
      (error.message.includes("connection") ||
        error.message.includes("timeout") ||
        error.message.includes("ECONNREFUSED"));

    return NextResponse.json(
      {
        error: "Authentication error",
        message: isDbError
          ? "Database connection issue. Please try again in a moment."
          : "Unable to verify API key at this time",
      },
      { status: isDbError ? 503 : 500 }
    );
  }
}
