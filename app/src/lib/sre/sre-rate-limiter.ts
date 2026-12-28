/**
 * SRE Rate Limiter
 *
 * Redis-based sliding window rate limiting for expensive SRE operations.
 * Follows the same pattern as session-security.ts checkRateLimit:
 * sorted-set sliding window with ZREMRANGEBYSCORE → ZCARD → ZADD → EXPIRE.
 *
 * Fails closed on Redis unavailability so expensive SRE operations cannot run
 * unlimited when the shared limiter is unavailable.
 * All keys use the `supercheck:sre:ratelimit:` prefix for consistency.
 */

import crypto from "node:crypto";

import { getRedisConnection } from "@/lib/queue";
import { waitForRedisReady } from "@/lib/redis-ready";
import { withRedisDeadline } from "@/lib/security/redis-deadline";
import { createLogger } from "@/lib/logger/index";

const sreRateLimitLogger = createLogger({ module: "sre-rate-limit" }) as {
  debug: (data: unknown, msg?: string) => void;
  warn: (data: unknown, msg?: string) => void;
  error: (data: unknown, msg?: string) => void;
};

const RATE_LIMIT_KEY_PREFIX = "supercheck:sre:ratelimit";

const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local window_start = tonumber(ARGV[1])
local now = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]
local ttl_ms = tonumber(ARGV[5])

redis.call('ZREMRANGEBYSCORE', key, 0, window_start)
local count = redis.call('ZCARD', key)
local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')

if count >= limit then
  redis.call('PEXPIRE', key, ttl_ms)
  return {0, count, oldest[2] or now}
end

redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, ttl_ms)
return {1, count + 1, oldest[2] or now}
`;

export type SreRateLimitResult = {
  allowed: boolean;
  resetTime?: number;
  remaining: number;
  unavailable?: boolean;
};

type SreRateLimitUnavailableReason =
  | "redis_unavailable"
  | "redis_transaction_failed"
  | "redis_error";

function logSreRateLimiterUnavailable(
  level: "warn" | "error",
  data: { key: string; reason: SreRateLimitUnavailableReason; error?: unknown },
  message: string,
) {
  sreRateLimitLogger[level](
    {
      event: "sre_rate_limiter_unavailable",
      key: data.key,
      reason: data.reason,
      error: data.error,
    },
    message,
  );
}

function unavailableResult(windowMs: number): SreRateLimitResult {
  return {
    allowed: false,
    resetTime: Date.now() + windowMs,
    remaining: 0,
    unavailable: true,
  };
}

/**
 * Core sliding-window rate check.
 * Returns allowed=false if the operation count in the window has reached maxOperations.
 * Fails closed (allowed=false) on Redis errors.
 */
async function checkSreRateLimit(
  key: string,
  maxOperations: number,
  windowMs: number,
): Promise<SreRateLimitResult> {
  try {
    const redis = await getRedisConnection();
    // A short wait rides out a failover or a cold client; an outage still fails fast below.
    if (!redis || !(await waitForRedisReady(redis))) {
      logSreRateLimiterUnavailable(
        "warn",
        { key, reason: "redis_unavailable" },
        "Redis unavailable for SRE rate limiting, denying request",
      );
      return unavailableResult(windowMs);
    }

    const redisKey = `${RATE_LIMIT_KEY_PREFIX}:${key}`;
    const now = Date.now();
    const windowStart = now - windowMs;

    const member = `${now}:${crypto.randomUUID()}`;
    // Bounded: the shared client queues commands offline, so a down Redis would hang the caller.
    const result = (await withRedisDeadline(redis, () =>
      redis.eval(
        SLIDING_WINDOW_LUA,
        1,
        redisKey,
        windowStart,
        now,
        maxOperations,
        member,
        windowMs + 10_000,
      ),
    )) as [number, number, number] | null;

    if (!result) {
      logSreRateLimiterUnavailable(
        "warn",
        { key, reason: "redis_transaction_failed" },
        "Redis transaction failed for SRE rate limiting, denying request",
      );
      return unavailableResult(windowMs);
    }

    const [allowed, currentCount, oldestTimestamp] = result.map(Number) as [
      number,
      number,
      number,
    ];

    if (allowed !== 1) {
      const resetTime = oldestTimestamp + windowMs;

      sreRateLimitLogger.debug(
        { key, count: currentCount, limit: maxOperations },
        "SRE rate limit exceeded",
      );

      return { allowed: false, resetTime, remaining: 0 };
    }

    return { allowed: true, remaining: maxOperations - currentCount };
  } catch (error) {
    logSreRateLimiterUnavailable(
      "error",
      { key, reason: "redis_error", error },
      "SRE rate limiting error, denying request",
    );
    return unavailableResult(windowMs);
  }
}

/**
 * Rate limit connector validation.
 * Per-user, per-connector: max 5 validations per 60 seconds.
 * Prevents SSRF-like amplification through repeated validation calls.
 */
export async function checkSreConnectorValidationRateLimit(
  userId: string,
  connectorId: string,
): Promise<SreRateLimitResult> {
  return checkSreRateLimit(
    `connector-validate:${userId}:${connectorId}`,
    5,
    60 * 1000,
  );
}

/**
 * Rate limit direct connector evidence search.
 * Per-user, per-connector: max 20 searches per 60 seconds.
 * Prevents fan-out amplification through concurrent direct connector calls.
 */
export async function checkSreConnectorSearchRateLimit(
  userId: string,
  connectorId: string,
): Promise<SreRateLimitResult> {
  return checkSreRateLimit(
    `connector-search:${userId}:${connectorId}`,
    20,
    60 * 1000,
  );
}

/**
 * Rate limit evidence brief generation.
 * Per-user, per-incident: max 3 generations per 60 seconds.
 * Each generation involves native evidence collection + an LLM call.
 */
export async function checkSreEvidenceBriefRateLimit(
  userId: string,
  incidentId: string,
): Promise<SreRateLimitResult> {
  return checkSreRateLimit(
    `evidence-brief:${userId}:${incidentId.toLowerCase()}`,
    3,
    60 * 1000,
  );
}

/**
 * Rate limit full incident investigations.
 * Per-user, per-incident: max 3 starts per 5 minutes.
 */
export async function checkSreInvestigationRateLimit(
  userId: string,
  incidentId: string,
): Promise<SreRateLimitResult> {
  return checkSreRateLimit(
    `investigation:${userId}:${incidentId.toLowerCase()}`,
    3,
    5 * 60 * 1000,
  );
}

/**
 * Rate limit stored-evidence triage.
 * Per-user, per-incident: max 10 starts per 5 minutes.
 */
export async function checkSreTriageRateLimit(
  userId: string,
  incidentId: string,
): Promise<SreRateLimitResult> {
  return checkSreRateLimit(
    `triage:${userId}:${incidentId.toLowerCase()}`,
    10,
    5 * 60 * 1000,
  );
}

/**
 * Rate limit SRE chat messages.
 * Per-user: max 30 messages per 60 seconds.
 * Each message may trigger an LLM call and optional connector tool calls.
 */
export async function checkSreChatRateLimit(
  userId: string,
): Promise<SreRateLimitResult> {
  return checkSreRateLimit(`chat:${userId}`, 30, 60 * 1000);
}

/**
 * Rate limit incident lifecycle writes (assign, acknowledge, resolve, update).
 * Per-user, per-incident: max 30 per minute. Unlike the AI limiters this fails
 * OPEN when Redis is unavailable: these are cheap writes an on-call engineer must
 * be able to make during an outage, and the failure is already logged.
 */
export async function checkSreIncidentUpdateRateLimit(
  userId: string,
  incidentId: string,
): Promise<SreRateLimitResult> {
  const result = await checkSreRateLimit(
    `incident-update:${userId}:${incidentId.toLowerCase()}`,
    30,
    60 * 1000,
  );
  return result.unavailable ? { allowed: true, remaining: 1 } : result;
}

/**
 * Rate limit declaring incidents by hand: each one sends real notifications.
 * Max 10 per minute per user and 60 per hour per org. Fails OPEN like the update
 * limiter: declaring an incident must work during an outage that includes Redis.
 */
export async function checkSreIncidentCreateRateLimit(
  organizationId: string,
  userId: string,
): Promise<SreRateLimitResult> {
  const perUser = await checkSreRateLimit(`incident-create:user:${userId}`, 10, 60 * 1000);
  if (!perUser.allowed) return perUser.unavailable ? { allowed: true, remaining: 1 } : perUser;
  const perOrg = await checkSreRateLimit(`incident-create:org:${organizationId}`, 60, 60 * 60 * 1000);
  return perOrg.unavailable ? { allowed: true, remaining: 1 } : perOrg;
}

/** Maintenance window writes: 30 per minute per user. Fails open like the incident writes (they mute paging). */
export async function checkMaintenanceWriteRateLimit(userId: string): Promise<SreRateLimitResult> {
  const result = await checkSreRateLimit(`maintenance-write:${userId}`, 30, 60 * 1000);
  return result.unavailable ? { allowed: true, remaining: 1 } : result;
}

/** On-call changes: 30 per minute per user. Fails open: moving a page on must work while Redis is down. */
export async function checkOnCallWriteRateLimit(userId: string): Promise<SreRateLimitResult> {
  const result = await checkSreRateLimit(`on-call-write:${userId}`, 30, 60 * 1000);
  return result.unavailable ? { allowed: true, remaining: 1 } : result;
}

/** Test pages email real people: 5 per 10 minutes per project. Closed while Redis is down. */
export async function checkOnCallTestRateLimit(projectId: string): Promise<SreRateLimitResult> {
  return checkSreRateLimit(`on-call-test:${projectId}`, 5, 10 * 60 * 1000);
}

/**
 * Rate limit investigation feedback submissions.
 * Per-user, per-investigation run: max 20 per 10 minutes.
 */
export async function checkSreFeedbackRateLimit(
  userId: string,
  investigationRunId: string,
): Promise<SreRateLimitResult> {
  return checkSreRateLimit(
    `investigation-feedback:${userId}:${investigationRunId}`,
    20,
    10 * 60 * 1000,
  );
}

/**
 * Rate limit post-mortem draft generation (one bounded model call each).
 * Per-user, per-incident: max 5 per hour.
 */
export async function checkSrePostmortemRateLimit(
  userId: string,
  incidentId: string,
): Promise<SreRateLimitResult> {
  return checkSreRateLimit(
    `postmortem:${userId}:${incidentId.toLowerCase()}`,
    5,
    60 * 60 * 1000,
  );
}

/**
 * Rate limit AI status update drafts (one bounded model call each).
 * Per-user, per-incident: max 10 per hour.
 */
export async function checkSreStatusDraftRateLimit(
  userId: string,
  incidentId: string,
): Promise<SreRateLimitResult> {
  return checkSreRateLimit(`status-draft:${userId}:${incidentId.toLowerCase()}`, 10, 60 * 60 * 1000);
}

/**
 * Rate limit alert history writes (each accepted row can open or join an incident).
 * Per-user: max 60 per minute.
 */
export async function checkSreAlertHistoryWriteRateLimit(
  userId: string,
): Promise<SreRateLimitResult> {
  return checkSreRateLimit(`alert-history-write:${userId}`, 60, 60 * 1000);
}

/** Neutral name for the shared Redis sliding-window core (fails closed: `unavailable` when Redis is down). */
export { checkSreRateLimit as checkSlidingWindowRateLimit };

/** Project setup (onboarding) limits, per user per minute. Fail closed like the core. */
export const checkSetupReadRateLimit = (userId: string) => checkSreRateLimit(`setup-read:${userId}`, 120, 60 * 1000);
export const checkSetupWriteRateLimit = (userId: string) => checkSreRateLimit(`setup-write:${userId}`, 60, 60 * 1000);
export const checkSetupLockRateLimit = (userId: string) => checkSreRateLimit(`setup-lock:${userId}`, 12, 60 * 1000);
/** Each address check does a DNS lookup. */
export const checkSetupAddressRateLimit = (userId: string) => checkSreRateLimit(`setup-address:${userId}`, 20, 60 * 1000);
/** Release has its own, generous budget so a spent claim budget never leaves a lock stuck. */
export const checkSetupReleaseRateLimit = (userId: string) => checkSreRateLimit(`setup-release:${userId}`, 120, 60 * 1000);
export const checkSetupPersonaRateLimit = (userId: string) => checkSreRateLimit(`setup-persona:${userId}`, 20, 60 * 1000);
/** Deploy recording from CI: 120 a minute per user or CLI token. Fails open, so a Redis outage never fails a deploy job. */
export async function checkSreDeploymentRateLimit(callerId: string): Promise<SreRateLimitResult> {
  const result = await checkSreRateLimit(`deployment-record:${callerId}`, 120, 60 * 1000);
  return result.unavailable ? { allowed: true, remaining: 1 } : result;
}
