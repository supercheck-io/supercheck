import { LIVE_JOB_TYPES } from "./remove-empty-queue";
import { getExecutionPolicy, assertExecutionWorkload, ExecutionWorkloadError, type ExecutionPolicy } from "./execution/execution-policy";
import Redis from "ioredis";
import { QUEUE_FAILED_MESSAGE, QUEUED_RUN_LOST_MESSAGE, QUEUED_RUN_UNREADABLE_MESSAGE } from "./execution-errors";
import { watchConsumer } from "./consumer-watchdog";
import { checkCapacityLimits } from "./middleware/plan-enforcement";

// =============================================================================
// REDIS KEY PATTERNS
// =============================================================================

/**
 * Redis key patterns for capacity management:
 * - capacity:running:{orgId} - Counter of currently running jobs
 * - capacity:queued:{orgId} - Sorted set of queued job IDs (score = timestamp)
 * - capacity:job:{jobId} - Hash storing job data for queued jobs
 * - capacity:org:{jobId} - String mapping jobId to organizationId
 * - capacity:released:{jobId} - Flag indicating slot was already released (prevents double-decrement)
 * - capacity:reserved:{jobId} - Outcome of a reserveSlot call, so a retried call cannot take a second slot
 * - capacity:queued-orgs - Set of organizations that may have queued jobs (index; replaces a keyspace SCAN)
 */
const KEYS = {
  running: (orgId: string) => `capacity:running:${orgId}`,
  queued: (orgId: string) => `capacity:queued:${orgId}`,
  jobData: (jobId: string) => `capacity:job:${jobId}`,
  jobOrg: (jobId: string) => `capacity:org:${jobId}`,
  released: (jobId: string) => `capacity:released:${jobId}`,
  promoteFailures: (jobId: string) => `capacity:promote-failures:${jobId}`,
  reserved: (jobId: string) => `capacity:reserved:${jobId}`,
  queuedOrgs: 'capacity:queued-orgs',
} as const;

// TTL for Redis keys (24 hours)
const KEY_TTL = 86400;
// TTL for job data (48 hours - longer than max job retention)
const JOB_DATA_TTL = 86400 * 2;
// After this many consecutive failed promotions of the same queued job it is moved behind the others, so one
// job that keeps failing cannot hold the head of its organization's queue and starve everything behind it.
const PROMOTION_ROTATE_AFTER = 3;
// A failure count is forgotten after an hour without a further failure.
const PROMOTION_FAILURE_TTL = 3600;
// A promoted job's payload outlives the promotion by this long. It is deleted once the job is in BullMQ; if the
// app dies in between, it expires instead of keeping the worker's orphan sweep away for JOB_DATA_TTL. It also covers a
// queue.add stalled by a Redis failover (no command timeout), which can flush late. It must stay below the worker's
// 30-minute orphaned-queued bar (ORPHANED_QUEUED_MS), or a lost promotion would hide its run from that sweep.
const PROMOTED_PAYLOAD_GRACE_MS = 15 * 60_000;
// Queue processor interval (5 seconds)
const QUEUE_PROCESSOR_INTERVAL_MS = 5000;
// A reserve outcome is remembered this long: it only has to outlive the in-process retries (RESERVE_SLOT_MAX_RETRIES).
const RESERVE_OUTCOME_TTL = 60;
// shortcut: replicas that predate the queued-organization index never write it, so a keyspace SCAN for
// capacity:queued:* still runs once a minute, and what it finds
// joins the index. Remove the SCAN after the release that ships the index has fully rolled out.
const LEGACY_QUEUED_SCAN_INTERVAL_MS = 60_000;
// A waiting run on a queue that no worker heartbeats for is failed after this long. It must exceed KEDA
// scale-from-zero, node provisioning, image pull and startup, and a rolling deploy gap, by a wide margin.
export const UNSERVED_QUEUE_WAIT_MS = 30 * 60_000;
// Runs failed per queue in one sweep (the sweep runs every reconcile pass, so a larger backlog drains over passes).
const UNSERVED_SWEEP_BATCH = 100;

// =============================================================================
// TYPES
// =============================================================================

/**
 * Result of capacity check
 * - 'immediate': Job can run immediately (running capacity available)
 * - 'queued': Job added to queue (running capacity full, but queue available)
 */
export type CapacityStatus = 'immediate' | 'queued';

/**
 * Data stored for queued jobs
 */
export interface QueuedJobData {
  type: 'playwright' | 'k6';
  jobId: string;
  runId: string;
  organizationId: string;
  projectId: string;
  // The actual task data to pass to BullMQ
  taskData: Record<string, unknown>;
  queuedAt: number;
}

/**
 * Capacity check result
 */
export interface CapacityCheckResult {
  status: CapacityStatus;
  position?: number; // Queue position if status is 'queued'
}

export class CapacityReservationUnavailableError extends Error {
  constructor(public readonly cause?: unknown) {
    super("Unable to verify queue capacity");
    this.name = "CapacityReservationUnavailableError";
  }
}

// =============================================================================
// LOGGER
// =============================================================================

// Simple logger interface to avoid circular dependency with queue.ts
let logger: {
  debug: (data: unknown, msg?: string) => void;
  info: (data: unknown, msg?: string) => void;
  warn: (data: unknown, msg?: string) => void;
  error: (data: unknown, msg?: string) => void;
} = {
  debug: (data, msg) => console.debug(msg, data),
  info: (data, msg) => console.info(msg, data),
  warn: (data, msg) => console.warn(msg, data),
  error: (data, msg) => console.error(msg, data),
};

/**
 * Set the logger instance (called from queue.ts to inject queueLogger)
 */
export function setCapacityLogger(l: typeof logger): void {
  logger = l;
}

// =============================================================================
// TRANSIENT ERROR DETECTION
// =============================================================================

/**
 * Maximum number of retries for transient Redis errors in reserveSlot.
 * Covers typical Sentinel failover windows (~10-30s detection + promotion).
 */
const RESERVE_SLOT_MAX_RETRIES = 3;

/** Base delay between retries (multiplied by attempt number for backoff) */
const RESERVE_SLOT_RETRY_DELAY_MS = 500;

/**
 * Detect transient Redis errors that may resolve after a short retry.
 * These occur during Sentinel failover, network blips, or master promotion.
 */
function isTransientRedisError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const msg = error.message;
  return (
    msg.includes('ECONNREFUSED') ||
    msg.includes('READONLY') ||
    msg.includes('LOADING') ||
    msg.includes('CLUSTERDOWN') ||
    msg.includes('MOVED') ||
    msg.includes('Connection is closed') ||
    msg.includes('connect ETIMEDOUT') ||
    msg.includes("Stream isn't writeable") ||
    msg.includes('ERR EXECABORT')
  );
}

/** A waiting run that fails here never reaches a worker, which would settle its job's status. Never throws: the run is already settled. */
async function settleJobOfRun(runId: string): Promise<void> {
  try {
    const { db } = await import('@/utils/db');
    const { runs } = await import('@/db/schema');
    const { eq } = await import('drizzle-orm');
    const { syncJobStatusFromRuns } = await import('./job-status-sync');
    const [run] = await db.select({ jobId: runs.jobId }).from(runs).where(eq(runs.id, runId)).limit(1);
    if (run?.jobId) await syncJobStatusFromRuns(db, run.jobId);
  } catch (error) {
    logger.error({ err: error, runId }, "Failed to settle the job status of a run that could not start");
  }
}

// =============================================================================
// CAPACITY MANAGER CLASS
// =============================================================================

/**
 * App-side capacity manager using Redis for atomic operations
 * 
 * Design principles:
 * - All capacity management happens on the app side
 * - Uses Redis Lua scripts for atomic operations
 * - Background processor moves queued jobs to running every 5 seconds
 * - Per-organization isolation for multi-tenant support
 */
export class CapacityManager {
  private redis: Redis;
  private processorInterval: NodeJS.Timeout | null = null;
  private isProcessing = false;
  private legacyQueuedScanAt = 0;

  constructor(redis: Redis) {
    this.redis = redis;
  }

  /**
   * Get the Redis connection, refreshing it if the current one is permanently dead.
   * ioredis handles transient reconnection automatically via retryStrategy,
   * but if the connection reaches "end" state (quit() was called or retries
   * exhausted), we need a fresh connection.
   */
  private async getRedis(): Promise<Redis> {
    if (this.redis.status === 'end') {
      logger.warn({}, "CapacityManager Redis connection is dead, refreshing");
      const { getRedisConnection } = await import('./queue');
      this.redis = await getRedisConnection();
    }
    return this.redis;
  }

  // ===========================================================================
  // MAIN API - Called when run button is clicked
  // ===========================================================================

  /**
   * Check capacity and reserve a slot for a new job
   * 
   * Atomic Lua script ensures no race conditions between concurrent requests.
   * Retries on transient Redis errors (e.g., during Sentinel failover) and
   * fails closed if Redis cannot authoritatively reserve capacity.
   * 
   * @param organizationId - Organization ID for plan-specific limits
   * @returns 0 = queue full (reject), 1 = can run immediately, 2 = must queue
   */
  async reserveSlot(
    organizationId: string = 'global',
    jobId?: string,
    queuedAt: number = Date.now(),
  ): Promise<number> {
    // Atomic Lua script for capacity check
    // Returns: 0 = full, 1 = immediate, 2 = queued
    const luaScript = `
      local runningKey = KEYS[1]
      local queuedKey = KEYS[2]
      local outcomeKey = KEYS[3]
      local orgsKey = KEYS[4]
      local runningCapacity = tonumber(ARGV[1])
      local queuedCapacity = tonumber(ARGV[2])
      local ttl = tonumber(ARGV[3])
      local jobId = ARGV[4]
      local queuedAt = tonumber(ARGV[5])
      local outcomeTtl = tonumber(ARGV[6])
      local orgId = ARGV[7]

      -- A retried call for the same run (reply lost to a failover) must not take a second slot.
      if jobId ~= '' then
        local prior = redis.call('GET', outcomeKey)
        if prior then
          return tonumber(prior)
        end
      end

      local running = tonumber(redis.call('GET', runningKey) or '0')

      -- Free running slots admit even when the queued capacity is 0
      if running < runningCapacity then
        redis.call('INCR', runningKey)
        redis.call('EXPIRE', runningKey, ttl)
        if jobId ~= '' then
          redis.call('SET', outcomeKey, '1', 'EX', outcomeTtl)
          -- A new slot is owned anew: an earlier release's marker must not swallow this slot's release.
          redis.call('DEL', KEYS[5])
        end
        return 1
      end

      -- Check if queue is full
      local queued = redis.call('ZCARD', queuedKey)
      if queued >= queuedCapacity then
        return 0
      end

      -- Must wait in queue
      if jobId == '' then
        return 0
      end
      redis.call('ZADD', queuedKey, 'NX', queuedAt, jobId)
      redis.call('EXPIRE', queuedKey, ttl)
      redis.call('SADD', orgsKey, orgId)
      redis.call('EXPIRE', orgsKey, ttl)
      redis.call('SET', outcomeKey, '2', 'EX', outcomeTtl)
      return 2
    `;

    for (let attempt = 1; attempt <= RESERVE_SLOT_MAX_RETRIES; attempt++) {
      try {
        const redis = await this.getRedis();
        const limits = await checkCapacityLimits(organizationId);
        const runningKey = KEYS.running(organizationId);
        const queuedKey = KEYS.queued(organizationId);

        const result = await redis.eval(
          luaScript,
          5,
          runningKey,
          queuedKey,
          KEYS.reserved(jobId || ''),
          KEYS.queuedOrgs,
          KEYS.released(jobId || ''),
          limits.runningCapacity,
          limits.queuedCapacity,
          KEY_TTL,
          jobId || '',
          queuedAt,
          RESERVE_OUTCOME_TTL,
          organizationId
        ) as number;

        return result;
      } catch (error) {
        if (isTransientRedisError(error) && attempt < RESERVE_SLOT_MAX_RETRIES) {
          logger.warn(
            { err: error, organizationId, attempt, maxRetries: RESERVE_SLOT_MAX_RETRIES },
            "Transient Redis error in reserveSlot, retrying"
          );
          await new Promise(resolve => setTimeout(resolve, RESERVE_SLOT_RETRY_DELAY_MS * attempt));
          continue;
        }

        // Capacity is a billing and isolation boundary. If Redis cannot make
        // the reservation authoritative, reject instead of under-counting.
        if (isTransientRedisError(error)) {
          logger.error(
            { err: error, organizationId, attempt },
            "All retries exhausted for transient Redis error in reserveSlot, failing closed"
          );
          throw new CapacityReservationUnavailableError(error);
        }

        // Non-transient error: fail closed
        logger.error(
          { err: error, organizationId },
          "Failed to reserve capacity slot",
        );
        throw new CapacityReservationUnavailableError(error);
      }
    }

    throw new CapacityReservationUnavailableError(); // Unreachable
  }

  /**
   * Add a job to the queued set (called when reserveSlot returns 2)
   */
  async addToQueue(organizationId: string, jobData: QueuedJobData): Promise<number> {
    try {
      const redis = await this.getRedis();
      const queuedKey = KEYS.queued(organizationId);
      const jobDataKey = KEYS.jobData(jobData.jobId);
      const jobOrgKey = KEYS.jobOrg(jobData.jobId);

      // reserveSlot already inserted the sorted-set member atomically with the
      // capacity decision. This pipeline fills in the durable promotion data.
      const pipeline = redis.pipeline();
      
      // Add to sorted set with timestamp as score (FIFO)
      pipeline.zadd(queuedKey, jobData.queuedAt, jobData.jobId);
      pipeline.expire(queuedKey, KEY_TTL);
      pipeline.sadd(KEYS.queuedOrgs, organizationId);
      pipeline.expire(KEYS.queuedOrgs, KEY_TTL);
      
      // Store job data
      pipeline.set(jobDataKey, JSON.stringify(jobData), 'EX', JOB_DATA_TTL);
      
      // Store org mapping for cleanup
      pipeline.set(jobOrgKey, organizationId, 'EX', JOB_DATA_TTL);
      
      await pipeline.exec();

      // Return queue position
      const position = await redis.zrank(queuedKey, jobData.jobId);
      return (position ?? 0) + 1;
    } catch (error) {
      logger.error({ err: error, jobId: jobData.jobId }, "Failed to add job to queue");
      // Avoid leaking a placeholder reservation if persistence fails.
      await this.removeFromQueuedSet(organizationId, jobData.jobId);
      throw error;
    }
  }

  /**
   * Release a running slot when job completes/fails
   * Uses atomic Lua script to prevent double-release:
   * - Checks if jobId already has a 'released' flag
   * - If not, sets the flag and decrements the counter
   * - If already released, does nothing (idempotent)
   */
  async releaseRunningSlot(organizationId: string = 'global', jobId?: string): Promise<void> {
    try {
      const redis = await this.getRedis();
      const runningKey = KEYS.running(organizationId);
      
      // If no jobId provided, just decrement (legacy behavior for edge cases)
      if (!jobId) {
        const result = await redis.decr(runningKey);
        if (result <= 0) {
          await redis.del(runningKey);
        }
        return;
      }
      
      const releasedKey = KEYS.released(jobId);
      
      // Lua script for atomic idempotent release:
      // 1. Check if job was already released (SETNX returns 0 if key exists)
      // 2. If not released (SETNX returns 1), decrement running counter
      // 3. Return 1 if released now, 0 if already released
      const luaScript = `
        local releasedKey = KEYS[1]
        local runningKey = KEYS[2]
        local ttl = tonumber(ARGV[1])

        -- The slot is gone: a later reserve for this id must take a new one.
        redis.call('DEL', KEYS[3])

        -- Try to set the released flag (returns 0 if already exists)
        local wasSet = redis.call('SETNX', releasedKey, '1')
        
        if wasSet == 1 then
          -- Flag was set, this is the first release call
          redis.call('EXPIRE', releasedKey, ttl)
          local result = redis.call('DECR', runningKey)
          if result <= 0 then
            redis.call('DEL', runningKey)
          end
          return 1
        else
          -- Already released, skip decrement
          return 0
        end
      `;
      
      const result = await redis.eval(
        luaScript,
        3,
        releasedKey,
        runningKey,
        KEYS.reserved(jobId),
        KEY_TTL
      ) as number;
      
      if (result === 1) {
        logger.debug({ jobId, organizationId }, "Released running slot (first release)");
      } else {
        logger.debug({ jobId, organizationId }, "Slot already released, skipping decrement");
      }

      // Clean up job data regardless of whether we released
      await this.cleanupJobData(jobId);
    } catch (error) {
      logger.error({ err: error, organizationId, jobId }, "Failed to release running slot");
    }
  }

  /**
   * Remove a job from the queued set (for cancellation)
   * This handles jobs that are waiting to be promoted but haven't started yet.
   * Note: Queued jobs don't consume running capacity - they only consume queued capacity.
   * @returns true if job was found and removed
   * @throws when the queued set cannot be reached, so a failed check is never mistaken for "not queued"
   */
  async removeFromQueuedSet(organizationId: string, jobId: string): Promise<boolean> {
    try {
      const redis = await this.getRedis();
      const queuedKey = KEYS.queued(organizationId);
      const removed = await redis.zrem(queuedKey, jobId);
      if (removed > 0) {
        // Clean up the job data since job is cancelled
        await this.cleanupJobData(jobId);
        logger.info({ jobId, organizationId }, "Removed job from queued set (cancelled before promotion)");
        return true;
      }
      return false;
    } catch (error) {
      logger.error({ err: error, jobId, organizationId }, "Failed to remove job from queued set");
      // Not `false`: that would read as "it was not queued", and a caller deciding whether anything is still
      // waiting (cancellation) must be able to tell "absent" from "could not check".
      throw error;
    }
  }

  /**
   * Get current capacity usage for an organization
   */
  async getCurrentUsage(organizationId: string = 'global'): Promise<{
    running: number;
    queued: number;
    runningCapacity: number;
    queuedCapacity: number;
  }> {
    try {
      const limits = await checkCapacityLimits(organizationId);
      const runningKey = KEYS.running(organizationId);
      const queuedKey = KEYS.queued(organizationId);

      const redis = await this.getRedis();
      const [running, queued] = await Promise.all([
        redis.get(runningKey).then(val => parseInt(val || '0')),
        redis.zcard(queuedKey),
      ]);

      return {
        running,
        queued,
        runningCapacity: limits.runningCapacity,
        queuedCapacity: limits.queuedCapacity,
      };
    } catch (error) {
      logger.error({ err: error, organizationId }, "Failed to get capacity usage");
      const limits = await checkCapacityLimits(organizationId);
      return { running: 0, queued: 0, ...limits };
    }
  }

  // ===========================================================================
  // QUEUE PROCESSOR - Background job that runs every 5 seconds
  // ===========================================================================

  /**
   * Start the background queue processor
   * Checks for queued jobs and moves them to running when capacity is available
   */
  startQueueProcessor(): void {
    if (this.processorInterval) {
      return; // Already running
    }

    logger.info({}, "Starting capacity queue processor");

    this.processorInterval = setInterval(async () => {
      if (this.isProcessing) {
        return; // Skip if previous iteration is still running
      }
      
      try {
        this.isProcessing = true;
        await this.processQueuedJobs();
      } catch (error) {
        logger.error({ err: error }, "Queue processor error");
      } finally {
        this.isProcessing = false;
      }
    }, QUEUE_PROCESSOR_INTERVAL_MS);

    // Ensure cleanup on process exit
    process.once('exit', () => this.stopQueueProcessor());
  }

  /**
   * Stop the background queue processor
   */
  stopQueueProcessor(): void {
    if (this.processorInterval) {
      clearInterval(this.processorInterval);
      this.processorInterval = null;
      logger.info({}, "Stopped capacity queue processor");
    }
  }

  /**
   * Process all organizations with queued jobs
   * Called every 5 seconds by the processor
   */
  async processQueuedJobs(): Promise<void> {
    try {
      const redis = await this.getRedis();
      const orgIds = new Set(await redis.smembers(KEYS.queuedOrgs));
      const sinceScan = Date.now() - this.legacyQueuedScanAt;
      if (sinceScan < 0 || sinceScan >= LEGACY_QUEUED_SCAN_INTERVAL_MS) {
        const found = await this.scanQueuedOrganizations(redis);
        this.legacyQueuedScanAt = Date.now();
        const missing = found.filter((orgId) => !orgIds.has(orgId));
        if (missing.length > 0) {
          await redis.sadd(KEYS.queuedOrgs, ...missing);
          await redis.expire(KEYS.queuedOrgs, KEY_TTL);
          missing.forEach((orgId) => orgIds.add(orgId));
        }
      }

      for (const orgId of orgIds) {
        await this.processOrganizationQueue(orgId);
        // Entries queued longer than their payload lives are failed and dropped even with no free slot, so they never
        // fill the queue or leave their run 'queued'. A failed record keeps the entry for the next pass.
        const expired = await redis.zrangebyscore(KEYS.queued(orgId), '-inf', `(${Date.now() - JOB_DATA_TTL * 1000}`, 'WITHSCORES');
        for (let i = 0; i < expired.length; i += 2) {
          await this.discardUnreadableJob(orgId, expired[i], QUEUED_RUN_LOST_MESSAGE, Number(expired[i + 1]));
        }
        // Atomic with the emptiness check, so a reserve that adds a job right now keeps its entry. A queue that still
        // has jobs keeps its TTL and its index entry, so a long wait never outlives either.
        await redis.eval(
          `if redis.call('ZCARD', KEYS[1]) == 0 then redis.call('SREM', KEYS[2], ARGV[1]) else redis.call('EXPIRE', KEYS[1], ARGV[2]) redis.call('SADD', KEYS[2], ARGV[1]) redis.call('EXPIRE', KEYS[2], ARGV[2]) end return 0`,
          2,
          KEYS.queued(orgId),
          KEYS.queuedOrgs,
          orgId,
          KEY_TTL,
        );
      }
    } catch (error) {
      logger.error({ err: error }, "Failed to process queued jobs");
    }
  }

  /** Legacy discovery of organizations with queued jobs by keyspace SCAN (non-blocking); see LEGACY_QUEUED_SCAN_INTERVAL_MS. */
  private async scanQueuedOrganizations(redis: Redis): Promise<string[]> {
    const orgIds: string[] = [];
    let cursor = '0';
    do {
      const [nextCursor, batch] = await redis.scan(
        cursor, 'MATCH', 'capacity:queued:*', 'COUNT', 100
      );
      cursor = nextCursor;
      orgIds.push(...batch.map((key) => key.replace('capacity:queued:', '')));
    } while (cursor !== '0');
    return orgIds;
  }

  /** Puts a queued entry back, and its organization with it, after a failed bookkeeping write. */
  private async requeue(redis: Redis, organizationId: string, score: number, jobId: string): Promise<void> {
    await redis.pipeline()
      .zadd(KEYS.queued(organizationId), score, jobId)
      .sadd(KEYS.queuedOrgs, organizationId)
      .exec();
  }

  /**
   * Process queued jobs for a specific organization
   */
  private async processOrganizationQueue(organizationId: string): Promise<void> {
    try {
      const redis = await this.getRedis();
      const limits = await checkCapacityLimits(organizationId);
      const runningKey = KEYS.running(organizationId);
      const queuedKey = KEYS.queued(organizationId);

      // Get current running count
      const running = parseInt(await redis.get(runningKey) || '0');
      const availableSlots = limits.runningCapacity - running;

      if (availableSlots <= 0) {
        return; // No capacity available
      }

      // Get jobs to promote (oldest first)
      const jobIds = await redis.zrange(queuedKey, 0, availableSlots - 1);

      for (const jobId of jobIds) {
        await this.promoteJob(organizationId, jobId);
      }
    } catch (error) {
      if (error instanceof ExecutionWorkloadError) {
        // The entitlement lapsed while runs were queued. They can never be
        // admitted, so fail them instead of retrying every cycle indefinitely.
        await this.failQueuedJobs(organizationId, error.message);
        return;
      }
      logger.error({ err: error, organizationId }, "Failed to process organization queue");
    }
  }

  /**
   * Remove every queued job of an organization and mark its run failed.
   * Used when the organization is no longer entitled to execute.
   */
  private async failQueuedJobs(organizationId: string, reason: string): Promise<void> {
    try {
      const redis = await this.getRedis();
      const jobIds = await redis.zrange(KEYS.queued(organizationId), 0, -1);
      for (const jobId of jobIds) {
        try {
          // Only the caller that removes the entry owns the cleanup.
          if ((await redis.zrem(KEYS.queued(organizationId), jobId)) === 0) continue;
          const raw = await redis.get(KEYS.jobData(jobId));
          let runId = jobId;
          if (raw) {
            try {
              runId = (JSON.parse(raw) as QueuedJobData).runId ?? jobId;
            } catch {
              logger.warn({ jobId }, "Unreadable queued job data; failing the run by job id");
            }
          }
          const { db } = await import('@/utils/db');
          const { runs } = await import('@/db/schema');
          const { and, eq, inArray } = await import('drizzle-orm');
          try {
            // The run first: if this fails, put the entry back so the next pass retries it, instead of
            // leaving a run that stays queued with no job behind it.
            await db.update(runs).set({ status: 'failed', completedAt: new Date(), errorDetails: reason })
              .where(and(eq(runs.id, runId), inArray(runs.status, ['queued'])));
          } catch (dbError) {
            await this.requeue(redis, organizationId, Date.now(), jobId);
            throw dbError;
          }
          await settleJobOfRun(runId);
          await this.cleanupJobData(jobId);
        } catch (jobError) {
          logger.error({ err: jobError, jobId, organizationId }, "Failed to fail a queued run after entitlement ended");
        }
      }
      logger.warn({ organizationId, failed: jobIds.length, reason }, "Failed queued runs: execution entitlement ended");
    } catch (error) {
      logger.error({ err: error, organizationId }, "Failed to clear queued runs after entitlement ended");
    }
  }

  /**
   * Promote a job from queued to running state
   */
  private async promoteJob(organizationId: string, jobId: string): Promise<boolean> {
    const runningKey = KEYS.running(organizationId);
    const queuedKey = KEYS.queued(organizationId);
    const jobDataKey = KEYS.jobData(jobId);

    // Use Lua script for atomic promotion
    const luaScript = `
      local runningKey = KEYS[1]
      local queuedKey = KEYS[2]
      local jobId = ARGV[1]
      local runningCapacity = tonumber(ARGV[2])
      local ttl = tonumber(ARGV[3])
      local payloadGraceMs = tonumber(ARGV[4])
      
      local running = tonumber(redis.call('GET', runningKey) or '0')
      
      -- Double-check capacity (race condition prevention)
      if running >= runningCapacity then
        return 0
      end
      
      -- Remove from queued set
      local removed = redis.call('ZREM', queuedKey, jobId)
      if removed == 0 then
        return 0  -- Already removed
      end
      
      -- A new promotion owns a new slot, even after an earlier attempt released one.
      redis.call('DEL', KEYS[3])

      -- The job is promoted: its payload no longer vouches for a queued run.
      redis.call('PEXPIRE', KEYS[4], payloadGraceMs)

      -- Increment running counter
      redis.call('INCR', runningKey)
      redis.call('EXPIRE', runningKey, ttl)
      
      return 1
    `;

    let jobData: QueuedJobData | undefined;
    let promoted = false;
    try {
      const redis = await this.getRedis();
      const limits = await checkCapacityLimits(organizationId);
      const raw = await redis.get(jobDataKey);
      if (!raw) {
        // addToQueue writes the payload just after the atomic reservation adds the member: a fresh entry is
        // not lost yet.
        const queuedAt = Number(await redis.zscore(queuedKey, jobId));
        if (Number.isFinite(queuedAt) && Date.now() - queuedAt < 60_000) return false;
        // The payload expired or was lost: leaving the run 'queued' would block its schedule forever.
        await this.discardUnreadableJob(organizationId, jobId, QUEUED_RUN_LOST_MESSAGE);
        return false;
      }
      try {
        jobData = JSON.parse(raw) as QueuedJobData;
      } catch (parseError) {
        // A payload that cannot be read will never become readable: retrying it every pass would hold the head
        // of the queue for good. Fail its run and drop it.
        logger.error({ err: parseError, jobId, organizationId }, "Queued job payload is unreadable; discarding the job");
        await this.discardUnreadableJob(organizationId, jobId);
        return false;
      }
      const policy = await getExecutionPolicy(jobData.organizationId);
      await assertExecutionWorkload(jobData.organizationId, policy, jobData.type);
      const result = await redis.eval(
        luaScript,
        4,
        runningKey,
        queuedKey,
        KEYS.released(jobId),
        jobDataKey,
        jobId,
        limits.runningCapacity,
        KEY_TTL,
        PROMOTED_PAYLOAD_GRACE_MS
      ) as number;

      if (result === 1) {
        promoted = true;
        await this.addJobToBullMQ(jobData, policy);
        await redis.del(KEYS.promoteFailures(jobId)).catch(() => undefined);
        logger.info({ jobId, organizationId }, "Promoted queued job to running");
        return true;
      }
      return false;
    } catch (error) {
      if (!promoted && jobData && error instanceof ExecutionWorkloadError && error.status !== 503 && !error.inFlightOnly) {
        try {
          const { db } = await import('@/utils/db');
          const { runs } = await import('@/db/schema');
          const { and, eq } = await import('drizzle-orm');
          const redis = await this.getRedis();
          // Only the caller that removes the queued entry may reject it; a racing promotion may own it.
          if ((await redis.zrem(queuedKey, jobId)) > 0) {
            try {
              await db.update(runs).set({ status: 'failed', completedAt: new Date(), errorDetails: error.message })
                .where(and(eq(runs.id, jobData.runId), eq(runs.status, 'queued')));
            } catch (recordError) {
              await this.requeue(redis, organizationId, jobData.queuedAt, jobId);
              throw recordError;
            }
            await settleJobOfRun(jobData.runId);
            await this.cleanupJobData(jobId);
          }
        } catch (recordError) {
          logger.error({ err: recordError, jobId }, "Could not record rejected queued workload; retaining it for retry");
        }
      }
      if (error instanceof ExecutionWorkloadError && error.inFlightOnly) {
        logger.info({ jobId, organizationId }, "Queued job waits for in-flight runs to release allowance");
      } else {
        logger.error({ err: error, jobId, organizationId }, "Failed to promote job");
      }
      // A failure that was neither a permanent rejection (handled above) nor after the job was handed to BullMQ
      // leaves the job at the head of the queue; count it so a job that keeps failing steps aside.
      // An in-flight-only shortfall may clear when another run settles: defer it (rotates behind others) instead of failing it.
      const permanentlyRejected = jobData && error instanceof ExecutionWorkloadError && error.status !== 503 && !error.inFlightOnly;
      if (!promoted && !permanentlyRejected) await this.deferFailingJob(organizationId, jobId);
      return false;
    }
  }

  /**
   * Counts a failed promotion of a queued job and, every PROMOTION_ROTATE_AFTER failures, moves it behind the
   * others. It never fails the run: an outage of the database, DNS or Redis fails every job at once, and
   * failing queued runs because of it would be far worse than waiting.
   */
  private async deferFailingJob(organizationId: string, jobId: string): Promise<void> {
    try {
      const redis = await this.getRedis();
      const failures = await redis.incr(KEYS.promoteFailures(jobId));
      await redis.expire(KEYS.promoteFailures(jobId), PROMOTION_FAILURE_TTL);
      if (failures % PROMOTION_ROTATE_AFTER === 0) {
        // XX: only move a job that is still queued; never re-add one another promoter just removed.
        await redis.zadd(KEYS.queued(organizationId), 'XX', Date.now(), jobId);
        logger.warn({ jobId, organizationId, failures }, "Queued job keeps failing to promote; moved behind the others");
      }
    } catch (error) {
      logger.warn({ err: error, jobId, organizationId }, "Could not record a failed promotion");
    }
  }

  /** Fails the run of a queued job whose stored payload cannot be parsed, and removes the job. */
  private async discardUnreadableJob(
    organizationId: string,
    jobId: string,
    reason = QUEUED_RUN_UNREADABLE_MESSAGE,
    /** Score to requeue with if recording fails; the original one keeps an expired entry due for the next sweep. */
    score = Date.now(),
  ): Promise<void> {
    try {
      const redis = await this.getRedis();
      // Only the caller that removes the entry owns the cleanup.
      if ((await redis.zrem(KEYS.queued(organizationId), jobId)) === 0) return;
      const { db } = await import('@/utils/db');
      const { runs } = await import('@/db/schema');
      const { and, eq } = await import('drizzle-orm');
      try {
        const { withOwedJobAlert } = await import('./owed-job-alert');
        // Job ids are run ids, and the payload that would say otherwise is the unreadable part.
        await db.update(runs).set({ status: 'failed', completedAt: new Date(), errorDetails: reason, metadata: withOwedJobAlert() })
          .where(and(eq(runs.id, jobId), eq(runs.status, 'queued')));
      } catch (recordError) {
        await this.requeue(redis, organizationId, score, jobId);
        throw recordError;
      }
      await settleJobOfRun(jobId);
      await this.cleanupJobData(jobId);
    } catch (error) {
      logger.error({ err: error, jobId, organizationId }, "Could not discard an unreadable queued job; retaining it for retry");
    }
  }

  /**
   * Add a promoted job to BullMQ
   * This is called when a job moves from queued to running
   */
  private async addJobToBullMQ(jobData: QueuedJobData, policy: ExecutionPolicy): Promise<void> {
    // Track if job was successfully added to prevent double capacity release
    // If queue.add succeeds, the job will trigger completed/failed events which release the slot
    let jobAddedToBullMQ = false;
    
    try {
      const queueModule = await import('./queue');
      const queues = await queueModule.getQueues();

      if (jobData.type === 'playwright') {
        const queue = queues.playwrightQueues['global'];
        await queue.add(jobData.runId, {
          ...jobData.taskData,
          _executionTier: policy.tier,
          _capacityStatus: 'promoted', // Mark as promoted from queue
        }, { jobId: jobData.runId, priority: policy.priority });
      } else {
        const location = (jobData.taskData.location as string) || 'global';
        // Capability may have been revoked while the job waited in the capacity queue.
        // Fail through the same path as a disappeared queue; never run elsewhere.
        if (location !== 'global') {
          const { isLocationCapable } = await import('./location-registry');
          let capable = true;
          try {
            capable = await isLocationCapable(location, 'k6');
          } catch (capabilityError) {
            // A transient lookup failure must not kill a queued run. The worker
            // re-checks capability per job (and retries on DB errors), so this
            // early check is best-effort.
            logger.warn(
              { err: capabilityError, location, runId: jobData.runId },
              'Could not verify k6 capability during promotion; deferring to worker check'
            );
          }
          if (!capable) {
            throw new Error(
              `Location "${location}" no longer supports k6 execution; job cannot be promoted`
            );
          }
        }
        const queue = queues.k6Queues[location];
        if (!queue) {
          const available = Object.keys(queues.k6Queues).join(', ');
          throw new Error(
            `No K6 queue found for location "${location}". Available queues: [${available}]`
          );
        }
        await queue.add(jobData.runId, {
          ...jobData.taskData,
          _executionTier: policy.tier,
          _capacityStatus: 'promoted',
        }, { jobId: jobData.runId, priority: policy.priority });
      }
      
      // Mark job as added - any subsequent failures should NOT release slot
      // The job will complete/fail in BullMQ and trigger event handlers
      jobAddedToBullMQ = true;

      // Update database run status from 'queued' to 'running'
      try {
        const { db } = await import('@/utils/db');
        const { runs } = await import('@/db/schema');
        const { and, eq, inArray } = await import('drizzle-orm');
        await db.update(runs).set({ status: 'running' }).where(and(eq(runs.id, jobData.runId), eq(runs.status, 'queued')));
        logger.info({ runId: jobData.runId }, "Updated run status from queued to running");
      } catch (dbError) {
        logger.warn({ err: dbError, runId: jobData.runId }, "Failed to update run status in database");
        // Continue - job is already in BullMQ, DB status is secondary
      }

      // Clean up job data after adding to BullMQ
      await this.cleanupJobData(jobData.jobId);
    } catch (error) {
      logger.error({ err: error, jobId: jobData.jobId }, "Failed to add promoted job to BullMQ");
      
      // CRITICAL: Only release slot if job was NEVER added to BullMQ
      // If job was added, it will release slot via completed/failed events
      if (!jobAddedToBullMQ) {
        await this.releaseRunningSlot(jobData.organizationId, jobData.jobId);

        // Mark the run as failed so it doesn't stay in 'queued' status forever.
        // This can happen when a location queue disappears between enqueue and promotion
        // (e.g., admin disables/removes a location while jobs are queued for it).
        try {
          const { db } = await import('@/utils/db');
          const { runs } = await import('@/db/schema');
          const { and, eq, inArray, sql } = await import('drizzle-orm');
          const { withOwedJobAlert } = await import('./owed-job-alert');
          await db.update(runs).set({
            status: 'failed',
            completedAt: new Date(),
            // Kept if already set: a cancellation is told by it.
            errorDetails: sql`coalesce(${runs.errorDetails}, ${QUEUE_FAILED_MESSAGE})`,
            metadata: withOwedJobAlert(),
          }).where(and(eq(runs.id, jobData.runId), inArray(runs.status, ['queued', 'running'])));
          await settleJobOfRun(jobData.runId);
          logger.warn({ runId: jobData.runId }, "Marked orphaned run as failed after promotion failure");
        } catch (dbError) {
          logger.error({ err: dbError, runId: jobData.runId }, "Failed to mark run as failed after promotion error");
        }
      }
      throw error;
    }
  }

  // ===========================================================================
  // UTILITY METHODS
  // ===========================================================================

  /**
   * Clean up job data from Redis
   */
  private async cleanupJobData(jobId: string): Promise<void> {
    try {
      const redis = await this.getRedis();
      const pipeline = redis.pipeline();
      pipeline.del(KEYS.jobData(jobId));
      pipeline.del(KEYS.jobOrg(jobId));
      pipeline.del(KEYS.promoteFailures(jobId));
      await pipeline.exec();
    } catch (error) {
      logger.error({ err: error, jobId }, "Failed to cleanup job data");
    }
  }

  /**
   * Track job-to-organization mapping (for job completion handling)
   */
  async trackJobOrganization(jobId: string, organizationId: string = 'global'): Promise<void> {
    try {
      const redis = await this.getRedis();
      await redis.set(KEYS.jobOrg(jobId), organizationId, 'EX', JOB_DATA_TTL);
    } catch (error) {
      logger.error({ err: error, jobId, organizationId }, "Failed to track job organization");
    }
  }

  /**
   * Get organization ID for a job
   */
  async getJobOrganization(jobId: string): Promise<string | undefined> {
    try {
      const redis = await this.getRedis();
      const orgId = await redis.get(KEYS.jobOrg(jobId));
      return orgId || undefined;
    } catch (error) {
      logger.error({ err: error, jobId }, "Failed to get job organization");
      return undefined;
    }
  }

  /**
   * Set running counter to specific value (for drift correction)
   */
  async setRunningCounter(value: number, organizationId: string = 'global', expected?: number): Promise<'applied' | 'changed' | 'failed'> {
    try {
      const redis = await this.getRedis();
      const key = KEYS.running(organizationId);
      if (expected !== undefined) {
        // Compare-and-set: an INCR/DECR that landed since `expected` was read must not be overwritten.
        const written = await redis.eval(
          `local current = tonumber(redis.call('GET', KEYS[1]) or '0')
           if current ~= tonumber(ARGV[1]) then return 0 end
           if tonumber(ARGV[2]) <= 0 then redis.call('DEL', KEYS[1])
           else redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3]) end
           return 1`,
          1, key, expected, value, KEY_TTL,
        ) as number;
        return written === 1 ? 'applied' : 'changed';
      }
      if (value <= 0) {
        await redis.del(key);
      } else {
        await redis.set(key, value.toString(), 'EX', KEY_TTL);
      }
      return 'applied';
    } catch (error) {
      logger.error({ err: error, organizationId, value }, "Failed to set running counter");
      return 'failed';
    }
  }

  /**
   * Reset all capacity counters for an organization
   */
  async resetCounters(organizationId?: string): Promise<void> {
    try {
      const redis = await this.getRedis();
      const pattern = organizationId ? `capacity:*:${organizationId}` : 'capacity:*';
      
      // Use SCAN for non-blocking key discovery
      const keys: string[] = [];
      let cursor = '0';
      do {
        const [nextCursor, batch] = await redis.scan(
          cursor, 'MATCH', pattern, 'COUNT', 100
        );
        cursor = nextCursor;
        keys.push(...batch);
      } while (cursor !== '0');
      
      if (keys.length > 0) {
        await redis.del(...keys);
        logger.info({ organizationId, deletedKeys: keys.length }, "Reset capacity counters");
      }
    } catch (error) {
      logger.error({ err: error, organizationId }, "Failed to reset counters");
    }
  }
}

// =============================================================================
// SINGLETON INSTANCE
// =============================================================================

let capacityManager: CapacityManager | null = null;

/**
 * Get the capacity manager singleton
 */
export async function getCapacityManager(): Promise<CapacityManager> {
  if (!capacityManager) {
    const { getRedisConnection } = await import('./queue');
    const redis = await getRedisConnection();
    capacityManager = new CapacityManager(redis);
  }
  return capacityManager;
}

/**
 * Stop the queue processor and reset the singleton.
 * Called during graceful shutdown to prevent the background processor
 * from running against closed/stale Redis connections.
 */
export function resetCapacityManager(): void {
  if (capacityManager) {
    capacityManager.stopQueueProcessor();
  }
  capacityManager = null;
}

// =============================================================================
// SIMPLIFIED QUEUE EVENT SETUP
// =============================================================================

/**
 * Interface for queue parameters (minimal, for job completion handling only)
 */
export interface QueueParameters {
  playwrightQueues: Record<string, import('bullmq').Queue>;
  k6Queues: Record<string, import('bullmq').Queue>;
}

/**
 * Interface for queue events parameters
 */
export interface QueueEventsParameters {
  playwrightEvents: Record<string, import('bullmq').QueueEvents>;
  k6Events: Record<string, import('bullmq').QueueEvents>;
}

/**
 * Setup capacity management - simplified version
 * 
 * Only handles:
 * 1. Job completion events (to release running slots)
 * 2. Starting the queue processor
 * 
 * No complex state transitions - the app handles everything.
 */
export async function setupCapacityManagement(
  queues: QueueParameters,
  queueEvents: QueueEventsParameters
): Promise<void> {
  const manager = await getCapacityManager();

  // Inject the queue logger
  try {
    const { queueLogger } = await import('./queue');
    setCapacityLogger(queueLogger);
  } catch {
    // Keep default logger
  }

  // Get all execution queue events
  const allEvents = [
    queueEvents.playwrightEvents['global'],
    ...Object.values(queueEvents.k6Events),
  ].filter(Boolean);

  // A QueueEvents whose connection ended stops releasing slots; the watchdog revives it.
  allEvents.forEach(watchConsumer);

  // Helper to get org ID for a job
  // Returns null if org cannot be determined (reconciliation will fix any drift)
  async function getOrgId(jobId: string, queues: QueueParameters): Promise<string | null> {
    // Try to get from our mapping first (most reliable)
    const mappedOrg = await manager.getJobOrganization(jobId);
    if (mappedOrg) return mappedOrg;

    // Try to find in queues (fallback for edge cases)
    const allQueues = [
      queues.playwrightQueues['global'],
      ...Object.values(queues.k6Queues),
    ].filter(Boolean);

    for (const queue of allQueues) {
      try {
        const job = await queue.getJob(jobId);
        if (job?.data?.organizationId) {
          return job.data.organizationId as string;
        }
      } catch {
        // Job not in this queue, continue
      }
    }

    // IMPORTANT: Do NOT fall back to 'global' - this corrupts multi-tenant isolation
    // If we can't determine the org, let reconciliation fix it later
    logger.warn({ jobId }, "Could not determine organization for job - reconciliation will fix any drift");
    return null;
  }

  async function getExecutionJob(jobId: string) {
    const allQueues = [
      queues.playwrightQueues['global'],
      ...Object.values(queues.k6Queues),
    ].filter(Boolean);

    for (const queue of allQueues) {
      const job = await queue.getJob(jobId);
      if (job) return job;
    }
    return null;
  }

  // Setup minimal event listeners for job completion
  for (const queueEvent of allEvents) {
    // Release running slot on completion
    queueEvent.on('completed', async ({ jobId }) => {
      try {
        const orgId = await getOrgId(jobId, queues);
        if (orgId) {
          await manager.releaseRunningSlot(orgId, jobId);
        } else {
          // Skip release - reconciliation will detect and fix the drift
          logger.warn({ jobId }, "Skipping slot release on completion - org unknown, reconciliation will fix");
        }
      } catch (error) {
        logger.error({ err: error, jobId }, "Failed to release slot on completion");
        // Do NOT fallback to 'global' - let reconciliation handle it
      }
    });

    // Release running slot on failure
    queueEvent.on('failed', async ({ jobId }) => {
      try {
        const job = await getExecutionJob(jobId);
        // Unrecoverable errors and exhausted stalled recovery can be terminal
        // before attemptsMade reaches attempts. Use authoritative queue state.
        if (job && (await job.getState()) !== 'failed') {
          logger.debug(
            { jobId, attemptsMade: job.attemptsMade },
            "Keeping capacity reserved for retryable failure",
          );
          return;
        }

        const orgId = await getOrgId(jobId, queues);
        if (orgId) {
          await manager.releaseRunningSlot(orgId, jobId);
        } else {
          logger.warn({ jobId }, "Skipping slot release on failure - org unknown, reconciliation will fix");
        }
      } catch (error) {
        logger.error({ err: error, jobId }, "Failed to release slot on failure");
        // Do NOT fallback to 'global' - let reconciliation handle it
      }
    });

    // Note: We DO NOT release slot on 'stalled' event because BullMQ moves stalled jobs
    // back to the wait queue to be retried (up to maxStalledCount).
    // If we released the slot here, the job would run again consuming capacity we just released,
    // allowing another job to start and exceeding the limit.
    // If the job reaches maxStalledCount, it will fail and trigger the 'failed' event above.

    // Track job organization when it becomes active
    queueEvent.on('active', async ({ jobId }) => {
      try {
        const orgId = await getOrgId(jobId, queues);
        if (orgId) {
          await manager.trackJobOrganization(jobId, orgId);
        }
      } catch (error) {
        logger.error({ err: error, jobId }, "Failed to track job on active");
      }
    });
  }

  // Start the background queue processor
  manager.startQueueProcessor();

  logger.info({ queueCount: allEvents.length }, "Capacity management initialized");
}

// =============================================================================
// CAPACITY RECONCILIATION
// =============================================================================

/**
 * Reconcile capacity counters with actual BullMQ state.
 * Called periodically (every 5 minutes) to detect and fix drift between
 * Redis counters and actual queue state.
 * 
 * This handles scenarios like:
 * - Worker crashes that don't release slots
 * - Network issues causing missed events
 * - Counter corruption
 */
// A drift is corrected only when the previous pass saw the same one: a single pass compares a BullMQ
// snapshot with a later Redis read, so a job admitted or finished in between would look like drift.
const pendingDrift = new Map<string, string>();

export async function reconcileCapacityCounters(
  queues?: QueueParameters,
  autoCorrect: boolean = true,
  sweepUnservedQueues: boolean = autoCorrect
): Promise<void> {
  try {
    const manager = await getCapacityManager();

    if (!queues) {
      const queueModule = await import('./queue');
      const q = await queueModule.getCapacityQueues();
      queues = {
        playwrightQueues: q.playwrightQueues,
        k6Queues: q.k6Queues,
      };
    }

    // Get all execution queues
    const executionQueues = [
      queues.playwrightQueues['global'],
      ...Object.values(queues.k6Queues),
    ].filter(Boolean);

    // 1. Read the Redis counters first. The BullMQ pass below is the slow one; a counter read after it could
    // include a job admitted meanwhile and, with the compare-and-set below, wrongly lower the counter.
    const { getRedisConnection } = await import('./queue');
    const redis = await getRedisConnection();

    const redisRunningByOrg: Record<string, number> = {};
    let cursor = '0';

    // SCAN is non-blocking and iterates incrementally
    do {
      const [nextCursor, batch] = await redis.scan(
        cursor,
        'MATCH', 'capacity:running:*',
        'COUNT', 100
      );
      cursor = nextCursor;

      // Fetch values for this batch in parallel
      if (batch.length > 0) {
        const values = await Promise.all(
          batch.map(key => redis.get(key))
        );

        batch.forEach((key, i) => {
          const orgId = key.replace('capacity:running:', '');
          redisRunningByOrg[orgId] = parseInt(values[i] || '0', 10);
        });
      }
    } while (cursor !== '0');

    // 2. Count actual jobs that have consumed running slots per organization from BullMQ
    // Every admitted unfinished execution retains its slot, including retries
    // in backoff and work waiting on a disabled or paused region.
    // Only ids are read; the organization comes from the capacity:org mapping, and a job without one
    // (promoted ones lose it until they go active) is loaded individually.
    const actualRunningByOrg: Record<string, number> = {};

    for (const queue of executionQueues) {
      const seen = new Set<string>();
      for (let offset = 0; ; offset += 250) {
        const ids = await queue.getRanges(LIVE_JOB_TYPES, offset, offset + 249);
        const fresh = ids.filter((id) => !seen.has(id));
        fresh.forEach((id) => seen.add(id));
        const mapped = fresh.length > 0 ? await redis.mget(fresh.map((id) => KEYS.jobOrg(id))) : [];
        for (let i = 0; i < fresh.length; i++) {
          let orgId: string | null | undefined = mapped[i];
          if (!orgId) {
            const job = await queue.getJob(fresh[i]);
            if (!job) continue; // finished or removed since the id was read
            orgId = (job.data?.organizationId as string | undefined) || 'global';
          }
          actualRunningByOrg[orgId] = (actualRunningByOrg[orgId] || 0) + 1;
        }
        if (ids.length < 250) break;
      }
    }

    // 3. Compare and fix drift for all organizations
    const allOrgIds = new Set([
      ...Object.keys(actualRunningByOrg),
      ...Object.keys(redisRunningByOrg)
    ]);

    for (const orgId of allOrgIds) {
      const actual = actualRunningByOrg[orgId] || 0;
      const stored = redisRunningByOrg[orgId] || 0;
      const drift = stored - actual;

      if (drift === 0) {
        pendingDrift.delete(orgId);
        continue;
      }
      // The sign, not the exact values: counters move between passes, a leaked slot does not.
      const seen = drift > 0 ? 'over' : 'under';
      if (autoCorrect && pendingDrift.get(orgId) !== seen) {
        pendingDrift.set(orgId, seen);
        continue;
      }
      pendingDrift.delete(orgId);

      if (autoCorrect) {
        logger.warn({ 
          organizationId: orgId,
          redis: stored, 
          actual,
          drift 
        }, "Capacity drift detected, auto-correcting");
        
        // 'failed' is already logged by setRunningCounter; only a refused compare-and-set means the counter moved.
        if ((await manager.setRunningCounter(actual, orgId, stored)) === 'changed') {
          // Keep the drift confirmed so the next pass retries at once, not after two more passes: a busy
          // organization's counter rarely holds still, which is exactly when a leaked slot matters.
          pendingDrift.set(orgId, seen);
          logger.warn({ organizationId: orgId, expected: stored }, "Running counter changed during reconciliation; correction skipped, retrying next pass");
        }
      }
    }
    
    logger.info({ 
      checkedOrgs: allOrgIds.size, 
      activeJobsTotal: Object.values(actualRunningByOrg).reduce((a, b) => a + b, 0) 
    }, "Capacity reconciliation completed");

    if (sweepUnservedQueues) {
      await failRunsOnUnservedQueues(executionQueues).catch((error) =>
        logger.error({ err: error }, "Unserved-queue sweep failed")
      );
    }

  } catch (error) {
    logger.error({ err: error }, "Capacity reconciliation failed");
  }
}

// =============================================================================
// RUNS ON QUEUES NO WORKER SERVES
// =============================================================================

// Queues seen without a live consumer by the previous pass; a queue is acted on only when two passes in a row agree.
let unservedLastPass = new Set<string>();

/**
 * Fails runs that have waited UNSERVED_QUEUE_WAIT_MS in an execution queue no worker heartbeats for, and releases
 * their capacity slots, so an organization is not held at its limit by work nothing will consume (a location with
 * no deployment, a worker outage). Only never-started jobs are touched. The consumer check reads the worker
 * registry, which unions the maintained heartbeat index with the legacy heartbeat keys, so workers that predate the
 * index (a rolling deploy) still count as present. Enqueue is deliberately not rejected: a queue's consumers may be
 * at zero replicas (autoscaling) or not started yet, and the job is what makes them start.
 * @returns number of runs failed
 */
export async function failRunsOnUnservedQueues(
  executionQueues: import('bullmq').Queue[]
): Promise<number> {
  const { getActiveWorkerQueueNames } = await import('./worker-registry');
  let served: Set<string>;
  try {
    served = await getActiveWorkerQueueNames(true); // fresh: acting on a queue's absence
  } catch (error) {
    // Cannot tell: never fail work on a guess.
    logger.warn({ err: error }, "Could not read worker heartbeats; skipping unserved-queue sweep");
    return 0;
  }

  const unservedNow = new Set<string>();
  const confirmed: import('bullmq').Queue[] = [];
  for (const queue of executionQueues) {
    if (served.has(queue.name)) continue;
    unservedNow.add(queue.name);
    if (unservedLastPass.has(queue.name)) confirmed.push(queue);
  }
  unservedLastPass = unservedNow;
  if (confirmed.length === 0) return 0;

  const manager = await getCapacityManager();
  const { db } = await import('@/utils/db');
  const { runs } = await import('@/db/schema');
  const { and, eq, inArray, isNull, ne, or, sql } = await import('drizzle-orm');
  const { RUN_CANCELLATION_MARKER } = await import('./run-cancellation-marker');
  const { UNSERVED_QUEUE_RUN_MESSAGE } = await import('./execution-errors');
  const { withOwedJobAlert } = await import('./owed-job-alert');

  let failedRuns = 0;
  for (const queue of confirmed) {
    const ids = await queue.getRanges(['waiting', 'prioritized'], 0, UNSERVED_SWEEP_BATCH - 1, true);
    for (const id of ids) {
      try {
        const job = await queue.getJob(id);
        if (!job || job.attemptsStarted > 0) continue; // gone, or a worker already started it
        if (Date.now() - job.timestamp < UNSERVED_QUEUE_WAIT_MS) continue;
        // A paused queue is waiting on purpose (reconcile keeps those slots too).
        if (await queue.isPaused()) break;
        // Never guessed as 'global': with no known organization the slot is left to reconciliation, as the completion
        // handler does. The job is still removed and its run failed, so it cannot block later ticks.
        const orgId = (job.data?.organizationId as string | undefined) || (await manager.getJobOrganization(id));
        // Removing first guarantees no worker can pick it up while its run is marked failed; a job that went
        // active in the meantime is locked and cannot be removed.
        await job.remove();
        // The job is gone either way, so its slot is released whether or not the run update succeeds (idempotent).
        try {
          const updated = await db.update(runs).set({
            status: 'failed',
            durationMs: 0,
            completedAt: new Date(),
            errorDetails: UNSERVED_QUEUE_RUN_MESSAGE,
            metadata: withOwedJobAlert(),
          }).where(and(
            eq(runs.id, (job.data?.runId as string | undefined) ?? id),
            inArray(runs.status, ['queued', 'running']),
            or(isNull(runs.errorDetails), ne(runs.errorDetails, RUN_CANCELLATION_MARKER)),
            sql`${runs.metadata}->>'executionClaimedAt' IS NULL`,
          )).returning({ id: runs.id, jobId: runs.jobId });
          if (updated?.length) {
            failedRuns++;
            // The parent job shows running until its status is recomputed (a worker outage means no repair runs).
            const { syncJobStatusFromRuns } = await import('./job-status-sync');
            if (updated[0].jobId) await syncJobStatusFromRuns(db, updated[0].jobId);
          }
        } catch (error) {
          logger.error({ err: error, jobId: id, queue: queue.name }, "Removed a job from an unserved queue but could not finish failing its run");
        } finally {
          if (orgId) await manager.releaseRunningSlot(orgId, id);
          else logger.warn({ jobId: id, queue: queue.name }, "Failed a job on an unserved queue whose organization is unknown; left its slot to reconciliation");
        }
      } catch (error) {
        // Most likely the job went active (locked) between the read and the removal.
        logger.debug({ err: error, jobId: id, queue: queue.name }, "Skipped a job on an unserved queue");
      }
    }
  }
  if (failedRuns > 0) logger.warn({ failedRuns, queues: confirmed.map((q) => q.name) }, "Failed runs waiting on queues with no live worker");
  return failedRuns;
}
