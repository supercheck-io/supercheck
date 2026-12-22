/**
 * API Key Rate Limiter Service
 *
 * Redis-based sliding window rate limiting for API key requests.
 * Enforces rate limits defined in the apikey table:
 * - rateLimitEnabled: Whether rate limiting is active
 * - rateLimitTimeWindow: Window in seconds (default: 60)
 * - rateLimitMax: Maximum requests per window (default: 100)
 *
 * This service implements:
 * - Sliding window rate limiting algorithm
 * - Per-API-key limits
 * - Fail-closed behavior on Redis errors
 * - Detailed rate limit headers for responses
 */

import { DEADLINE_MS, RedisUnavailableError, withRedisDeadline } from "@/lib/security/redis-deadline";
import { getRedisConnection } from "@/lib/queue";
import { createLogger } from "@/lib/logger/index";
import { randomUUID } from "crypto";

const logger = createLogger({ module: "api-key-rate-limiter" }) as {
  debug: (data: unknown, msg?: string) => void;
  info: (data: unknown, msg?: string) => void;
  warn: (data: unknown, msg?: string) => void;
  error: (data: unknown, msg?: string) => void;
};

// Redis key prefix for API key rate limiting
const KEY_PREFIX = "supercheck:apikey:ratelimit";

/** A Redis outage says nothing about the caller's quota, so ask for a retry soon instead of after a whole window. */
const UNAVAILABLE_RETRY_SECONDS = 5;

/**
 * Rate limit configuration for an API key
 */
export interface ApiKeyRateLimitConfig {
  enabled: boolean;
  timeWindow: number; // Window in seconds
  maxRequests: number; // Max requests per window
}

/**
 * Result of rate limit check
 */
export interface ApiKeyRateLimitResult {
  /** Which of several IDs charged together was over its limit. */
  refusedIndex?: number;
  allowed: boolean;
  remaining: number; // Remaining requests in window
  limit: number; // Maximum requests allowed
  resetAt: Date; // When the window resets
  retryAfter?: number; // Seconds until retry is allowed (only set if rate limited)
  /** The limiter itself failed (Redis down); `allowed` is false but the caller is not over its quota. */
  unavailable?: boolean;
}

/**
 * Parse rate limit configuration from API key database fields
 */
export function parseRateLimitConfig(apiKey: {
  rateLimitEnabled?: boolean | null;
  rateLimitTimeWindow?: string | null;
  rateLimitMax?: string | null;
}): ApiKeyRateLimitConfig {
  const enabled = apiKey.rateLimitEnabled ?? true;
  const timeWindow = parseInt(apiKey.rateLimitTimeWindow ?? "60", 10) || 60;
  const maxRequests = parseInt(apiKey.rateLimitMax ?? "100", 10) || 100;

  // Enforce minimum values for safety
  return {
    enabled,
    timeWindow: Math.max(1, Math.min(timeWindow, 86400)), // 1 second to 1 day
    maxRequests: Math.max(1, Math.min(maxRequests, 100000)), // 1 to 100k
  };
}

/**
 * Get current timestamp in seconds
 */
function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * API Key Rate Limiter class with Redis-based sliding window implementation
 */
export class ApiKeyRateLimiter {
  private static instance: ApiKeyRateLimiter | null = null;

  private constructor() {}

  static getInstance(): ApiKeyRateLimiter {
    if (!ApiKeyRateLimiter.instance) {
      ApiKeyRateLimiter.instance = new ApiKeyRateLimiter();
    }
    return ApiKeyRateLimiter.instance;
  }

  /**
   * Check and increment rate limit for an API key
   *
   * Uses sliding window algorithm:
   * 1. Remove expired entries from the sorted set
   * 2. Count current entries in window
   * 3. If under limit, add new entry
   * 4. Return result
   *
   * @param apiKeyId - The API key ID, or several that are charged together: all of them, or none when one is over its limit
   * @param config - Rate limit configuration
   * @returns Rate limit result; with several IDs, `refusedIndex` names the one over its limit
   */
  async checkAndIncrement(
    apiKeyId: string | string[],
    config: ApiKeyRateLimitConfig,
    cost = 1,
  ): Promise<ApiKeyRateLimitResult> {
    // If rate limiting is disabled, always allow
    if (!config.enabled) {
      return {
        allowed: true,
        remaining: config.maxRequests,
        limit: config.maxRequests,
        resetAt: new Date(),
      };
    }

    const ids = Array.isArray(apiKeyId) ? apiKeyId : [apiKeyId];
    const loggedId = `${ids[0]?.substring(0, 8)}...`;
    const now = nowSeconds();
    const windowStart = now - config.timeWindow;
    try {
      const luaScript = `
        local windowStart = tonumber(ARGV[1])
        local now = tonumber(ARGV[2])
        local maxRequests = tonumber(ARGV[3])
        local ttl = tonumber(ARGV[4])
        local entryId = ARGV[5]
        local cost = tonumber(ARGV[6])

        local highestCount = 0
        local highestOldest = now
        for index, key in ipairs(KEYS) do
          redis.call('ZREMRANGEBYSCORE', key, 0, windowStart)
          local currentCount = redis.call('ZCARD', key)
          -- All or nothing: a request that costs N units is admitted only if all N fit, on every key.
          if currentCount + cost > maxRequests then
            for earlier = 1, index - 1 do
              for unit = 1, cost do
                redis.call('ZREM', KEYS[earlier], entryId .. ':' .. earlier .. ':' .. unit)
              end
            end
            local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
            return {0, currentCount, oldest[2] or now, index}
          end

          for unit = 1, cost do
            redis.call('ZADD', key, now, entryId .. ':' .. index .. ':' .. unit)
          end
          redis.call('EXPIRE', key, ttl)
          if currentCount + cost > highestCount then
            highestCount = currentCount + cost
            highestOldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')[2] or now
          end
        end
        return {1, highestCount, highestOldest}
      `;

      // One deadline for connecting and asking: a cold connection alone can wait longer than the whole bound.
      const deadline = Date.now() + DEADLINE_MS;
      const result = (await withRedisDeadline({}, async () => {
        const redis = await getRedisConnection();
        const remaining = deadline - Date.now();
        // Already answered as unavailable: do not charge for it now.
        if (remaining <= 0) throw new RedisUnavailableError("Redis timed out");
        return withRedisDeadline(redis, () => redis.eval(
          luaScript,
          ids.length,
          ...ids.map((id) => `${KEY_PREFIX}:${id}`),
          windowStart,
          now,
          config.maxRequests,
          config.timeWindow + 60,
          `${now}:${randomUUID()}`,
          Math.max(1, Math.floor(cost)),
        ), remaining);
      })) as [number, number, number, number?];
      const [allowed, currentCount, rawOldestTimestamp, refusedKey] = result;
      const oldestTimestamp = Number(rawOldestTimestamp) || now;
      const resetAt = new Date(
        (oldestTimestamp + config.timeWindow) * 1000,
      );

      if (allowed !== 1) {
        const retryAfter = Math.max(
          1,
          oldestTimestamp + config.timeWindow - now,
        );

        logger.warn(
          {
            apiKeyId: loggedId,
            currentCount,
            limit: config.maxRequests,
            retryAfter,
          },
          "API key rate limit exceeded"
        );

        return {
          allowed: false,
          remaining: 0,
          limit: config.maxRequests,
          resetAt,
          retryAfter,
          ...(ids.length > 1 && refusedKey ? { refusedIndex: refusedKey - 1 } : {}),
        };
      }

      const remaining = Math.max(0, config.maxRequests - currentCount);

      logger.debug(
        {
          apiKeyId: loggedId,
          currentCount,
          remaining,
          limit: config.maxRequests,
        },
        "API key rate limit check passed"
      );

      return {
        allowed: true,
        remaining,
        limit: config.maxRequests,
        resetAt,
      };
    } catch (error) {
      // Rate limits protect a public credential endpoint. Redis uncertainty
      // must not silently disable the configured control.
      logger.error(
        { error, apiKeyId: loggedId },
        "Rate limit check failed, rejecting request"
      );

      const retryAfter = Math.min(UNAVAILABLE_RETRY_SECONDS, config.timeWindow);
      return {
        allowed: false,
        remaining: 0,
        limit: config.maxRequests,
        resetAt: new Date((nowSeconds() + retryAfter) * 1000),
        retryAfter,
        unavailable: true,
      };
    }
  }

  /** Gives back one charge for work that did not happen: the newest entry, as all entries count the same. Best effort. */
  async refund(id: string): Promise<void> {
    try {
      await withRedisDeadline({}, async () => {
        const redis = await getRedisConnection();
        return withRedisDeadline(redis, () => redis.zpopmax(`${KEY_PREFIX}:${id}`));
      });
    } catch (error) {
      logger.warn({ error }, "Could not give back a rate limit charge");
    }
  }

  /**
   * Get current rate limit status without incrementing
   * Useful for checking status before making a request
   */
  async getStatus(
    apiKeyId: string,
    config: ApiKeyRateLimitConfig
  ): Promise<ApiKeyRateLimitResult> {
    if (!config.enabled) {
      return {
        allowed: true,
        remaining: config.maxRequests,
        limit: config.maxRequests,
        resetAt: new Date(),
      };
    }

    const key = `${KEY_PREFIX}:${apiKeyId}`;
    const now = nowSeconds();
    const windowStart = now - config.timeWindow;

    try {
      const redis = await getRedisConnection();

      // Clean up old entries and get count
      await redis.zremrangebyscore(key, 0, windowStart);
      const [currentCount, oldest] = await Promise.all([
        redis.zcard(key),
        redis.zrange(key, 0, 0, 'WITHSCORES'),
      ]);

      const remaining = Math.max(0, config.maxRequests - currentCount);
      const allowed = remaining > 0;
      const oldestTimestamp = Number(oldest[1]) || now;
      const retryAfter = Math.max(
        1,
        oldestTimestamp + config.timeWindow - now,
      );

      return {
        allowed,
        remaining,
        limit: config.maxRequests,
        resetAt: new Date(
          (oldestTimestamp + config.timeWindow) * 1000,
        ),
        retryAfter: allowed ? undefined : retryAfter,
      };
    } catch (error) {
      logger.error({ error, apiKeyId }, "Failed to get rate limit status");
      return {
        allowed: true,
        remaining: config.maxRequests,
        limit: config.maxRequests,
        resetAt: new Date((now + config.timeWindow) * 1000),
      };
    }
  }

  /**
   * Reset rate limit counter for an API key
   * Useful for admin operations or testing
   */
  async reset(apiKeyId: string): Promise<boolean> {
    const key = `${KEY_PREFIX}:${apiKeyId}`;

    try {
      const redis = await getRedisConnection();
      await redis.del(key);
      logger.info({ apiKeyId }, "Rate limit counter reset");
      return true;
    } catch (error) {
      logger.error({ error, apiKeyId }, "Failed to reset rate limit");
      return false;
    }
  }
}

// Export singleton instance
export const apiKeyRateLimiter = ApiKeyRateLimiter.getInstance();

/**
 * Create rate limit headers for HTTP response
 */
export function createRateLimitHeaders(
  result: ApiKeyRateLimitResult
): Record<string, string> {
  const headers: Record<string, string> = {
    "X-RateLimit-Limit": result.limit.toString(),
    "X-RateLimit-Remaining": result.remaining.toString(),
    "X-RateLimit-Reset": Math.floor(result.resetAt.getTime() / 1000).toString(),
  };

  if (result.retryAfter !== undefined) {
    headers["Retry-After"] = result.retryAfter.toString();
  }

  return headers;
}
