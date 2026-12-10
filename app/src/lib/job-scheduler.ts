import { liveJob, notInPendingOrganization } from "@/lib/deletion/visibility";
import { notInDeletedProject } from "@/lib/middleware/plan-limit-lock";
import { checkedTick } from "@/lib/sentry-lazy";
import type { Job, Queue } from "bullmq";
import { randomUUID } from "crypto";
import type { Redis } from "ioredis";
import { db } from "@/utils/db";
import { jobs } from "@/db/schema";
import { eq, isNotNull, and } from "drizzle-orm";
import { assertExecutionQueueReady, getQueues } from "./queue";
import { getNextRunDate } from "@/lib/cron-utils";
import {
  createDataLifecycleService,
  setDataLifecycleInstance,
  type DataLifecycleService,
} from "./data-lifecycle-service";
import {
  JOB_SCHEDULE_TZ,
  jobSchedulerId,
  processScheduledJob,
  removeLegacyJobRepeatable,
  upsertJobSchedule,
  type ScheduledJobData,
} from "./scheduler/job-scheduler";
import { isLegacyEntry, listSchedulerEntries, lostSchedulerKeys, removeLegacyEntry, removeOrphanDelayedRepeats, type SchedulerEntry } from "./scheduler/scheduler-entries";

interface ScheduleOptions {
  name: string;
  cron: string;
  jobId: string;
  // queue: string; // This is now constant (JOB_EXECUTION_QUEUE)
  retryLimit?: number;
}

const JOB_SCHEDULER_NAME = /^scheduled-job-([0-9a-f-]+)$/;

/**
 * Creates or updates the job's scheduler (an atomic upsert under its deterministic id; no queue scan).
 */
export async function scheduleJob(options: ScheduleOptions): Promise<string> {
  try {
    // Fail fast instead of hanging in the offline queue when Redis is down; callers catch.
    await assertExecutionQueueReady();

    // Get queues from central management
    const { jobSchedulerQueue } = await getQueues();

    const schedulerId = jobSchedulerId(options.jobId);

    // First, get job information to access projectId
    const jobData = await db
      .select()
      .from(jobs)
      .where(eq(jobs.id, options.jobId))
      .limit(1);

    if (jobData.length === 0) {
      throw new Error(`Job ${options.jobId} not found`);
    }

    const job = jobData[0];
    // A job being deleted must never get a schedule back (reconcile and update paths call this).
    if (job.deletingAt) throw new Error(`Job ${options.jobId} is being deleted`);

    // IMPORTANT: Only store identifiers in the scheduler template.
    // Test scripts and variables are fetched at trigger time by processScheduledJob
    // to ensure executions always use the latest test content and variable values.
    // Always UTC: init and repair compare against it, so another zone would be rewritten to UTC on the next sweep.
    const tz = JOB_SCHEDULE_TZ;
    // All schedules go to job-scheduler; the processor branches on the DB jobType.
    await upsertJobSchedule(
      jobSchedulerQueue,
      schedulerId,
      {
        // Minimal identifier payload — scripts/variables are resolved at trigger time
        jobId: options.jobId,
        name: options.name,
        retryLimit: options.retryLimit || 3,
        projectId: job.projectId!,
        organizationId: job.organizationId!,
      },
      options.cron,
      tz
    );
    // A replica of the previous release may still have added the legacy repeatable for this cron (other crons are
    // removed by the repair sweep, and a legacy tick that sees this scheduler removes itself).
    // Best effort: the scheduler is live, so a failure here must not report the schedule as failed.
    await removeLegacyJobRepeatable(jobSchedulerQueue, schedulerId, options.cron, tz)
      .catch((error: unknown) => console.warn('[JobScheduler] Could not remove a legacy repeatable of job %s:', options.jobId, error));

    // Update the job's nextRunAt field in the database
    let nextRunAt = null;
    try {
      if (options.cron) {
        nextRunAt = getNextRunDate(options.cron);
      }
    } catch (error) {
      console.error(`Failed to calculate next run date: ${error}`);
    }

    // Best-effort: the scheduler is live, so a failed display write must not report the schedule as failed.
    if (nextRunAt) {
      await db
        .update(jobs)
        .set({ nextRunAt })
        .where(eq(jobs.id, options.jobId))
        .catch((error) => console.error("Failed to store nextRunAt for job", options.jobId, error));
    }

    return options.jobId;
  } catch (error) {
    console.error(`Failed to schedule job:`, error);
    throw error;
  }
}

/**
 * Handles a scheduled job trigger by creating a run record and adding an execution task
 *
 * NOTE: This function is the logic for a BullMQ worker. It is being kept here
 * for reference but should be moved to and executed by your dedicated worker service
 * (e.g., the `runner` application). When a job on the `JOB_SCHEDULER_QUEUE` is
 * processed, this is the code that should run.
 */
export async function handleScheduledJobTrigger(job: Job) {
  // Keep legacy export as a compatibility entrypoint, but delegate all logic
  // to the active scheduler processor to avoid behavior drift.
  await processScheduledJob(job as Job<ScheduledJobData>);
}

/**
 * Deletes a job scheduler (and its next delayed tick). Returns whether one was found.
 */
export async function deleteScheduledJob(
  schedulerId: string,
  options: { throwOnError?: boolean } = {}
): Promise<boolean> {
  try {
    // Fail fast when Redis is down. A skipped removal is caught later: the tick drops a cleared or deleted
    // schedule, and scheduleJob (next save or init sync) replaces a changed one.
    await assertExecutionQueueReady();

    const { jobSchedulerQueue } = await getQueues();
    return await jobSchedulerQueue.removeJobScheduler(jobSchedulerId(schedulerId));
  } catch (error) {
    console.error(`Failed to delete scheduled job:`, error);
    if (options.throwOnError) throw error; // lets a BullMQ worker retry instead of reporting success
    return false;
  }
}

/** Live cron jobs: the ones that should have a scheduler. */
const scheduledJobsWhere = () =>
  and(isNotNull(jobs.cronSchedule), liveJob(), notInPendingOrganization(jobs.organizationId), notInDeletedProject(jobs.projectId));

/** Whether the job's own scheduler already fires on its current cron and is not stuck past due. */
const schedulerIsCurrent = (entry: SchedulerEntry | undefined, cron: string, lost: Set<string>) =>
  !!entry && entry.pattern === cron && (entry.tz ?? JOB_SCHEDULE_TZ) === JOB_SCHEDULE_TZ && !lost.has(entry.key);

type JobScheduleRow = { id: string; name: string; cron: string | null; scheduledJobId: string | null };

/**
 * One pass over the scheduler queue, shared by init (no batch limit, keeps its lock) and the periodic repair:
 * removes orphaned and legacy schedules, then (re)schedules live cron jobs whose scheduler is missing, on a stale
 * cron, unrecorded (scheduledJobId differs) or past due. A job whose scheduler is already current is skipped, so a
 * restart does not rewrite every schedule.
 */
async function syncJobSchedules(
  queue: Queue,
  options: { batch?: number; budgetMs?: number; keepLock?: () => boolean; cursor?: string },
): Promise<{ initialized: number; failed: number; lockLost: boolean; cursor: string }> {
  // Scan first, then read the rows: a schedule in the scan was added after its row committed, so the read sees it.
  // On a failed scan every live job is upserted, which is idempotent (what each start did before).
  let entries = await listSchedulerEntries(queue).catch((error: unknown) => {
    console.error("[JobScheduler] Failed to read job schedules:", error);
    return [] as SchedulerEntry[];
  });
  const candidates: JobScheduleRow[] = await db
    .select({ id: jobs.id, name: jobs.name, cron: jobs.cronSchedule, scheduledJobId: jobs.scheduledJobId })
    .from(jobs)
    .where(scheduledJobsWhere())
    .orderBy(jobs.id);
  const lost = await lostSchedulerKeys(queue, entries).catch(() => new Set<string>());
  try {
    entries = await removeOrphanedJobSchedules(queue, entries, new Set(candidates.map((job) => job.id)), lost);
  } catch (cleanupError) {
    console.error("[JobScheduler] Failed to clean up orphaned job schedules:", cleanupError);
  }
  const current = new Map<string, SchedulerEntry>();
  const legacyByJob = new Map<string, SchedulerEntry[]>();
  for (const entry of entries) {
    const jobId = entry.name?.match(JOB_SCHEDULER_NAME)?.[1];
    if (!jobId) continue;
    if (isLegacyEntry(entry)) legacyByJob.set(jobId, [...(legacyByJob.get(jobId) ?? []), entry]);
    else current.set(jobId, entry);
  }

  const needsRepair = candidates.filter((job) => !!job.cron && (job.scheduledJobId !== job.id || legacyByJob.has(job.id) || !schedulerIsCurrent(current.get(job.id), job.cron, lost)));
  const cursor = options.cursor ?? "";
  const at = needsRepair.findIndex((job) => job.id > cursor);
  const todo = (at < 0 ? needsRepair : [...needsRepair.slice(at), ...needsRepair.slice(0, at)]).slice(0, options.batch ?? needsRepair.length);

  let initialized = 0;
  let failed = 0;
  let lastId = cursor;
  const startedAt = Date.now();
  for (const [index, job] of todo.entries()) {
    if (options.budgetMs && Date.now() - startedAt >= options.budgetMs) break; // the repair lock TTL is 60s: stop well inside it
    if (options.keepLock && !options.keepLock()) {
      const unprocessed = todo.length - index;
      console.error(`[JobScheduler] Init lock lost mid-sync; stopping with ${unprocessed} job(s) unscheduled so a newer sync owns the queue`);
      return { initialized, failed: failed + unprocessed, lockLost: true, cursor: lastId };
    }
    lastId = job.id;
    try {
      // Re-read the row: an edit since the snapshot already scheduled its own cron, and must win.
      const [fresh] = await db.select({ cron: jobs.cronSchedule, deletingAt: jobs.deletingAt }).from(jobs).where(eq(jobs.id, job.id));
      if (!fresh?.cron || fresh.cron !== job.cron || fresh.deletingAt) continue;
      const schedulerId = await scheduleJob({ name: job.name, cron: fresh.cron, jobId: job.id, retryLimit: 3 });
      // Migrated: the legacy repeatables of this job (any cron) go now that its scheduler exists.
      // Best effort: the scheduler is live; a failed removal is retried by the next sweep.
      await Promise.all((legacyByJob.get(job.id) ?? []).map((entry) => removeLegacyEntry(queue, entry)))
        .catch((error: unknown) => console.warn('[JobScheduler] Could not remove a legacy repeatable of job %s:', job.id, error));
      await db.update(jobs).set({ scheduledJobId: schedulerId, nextRunAt: getNextRunDate(fresh.cron) }).where(eq(jobs.id, job.id));
      initialized++;
    } catch (error) {
      console.error('[JobScheduler] Failed to schedule job %s:', job.id, error);
      failed++;
    }
  }
  try {
    const orphans = await removeOrphanDelayedRepeats(queue);
    if (orphans > 0) console.log(`[JobScheduler] Removed ${orphans} delayed tick(s) of removed schedules`);
  } catch (error) {
    console.error("[JobScheduler] Failed to remove orphaned delayed ticks:", error);
  }
  return { initialized, failed, lockLost: false, cursor: lastId };
}

/**
 * Removes schedules of jobs that are not live cron jobs, and legacy repeatables of a job that already has its
 * scheduler or should not run. A legacy repeatable of a live job without a scheduler stays until the sync has
 * scheduled it (a job scheduled by a replica of the previous release mid-rollout must not be left unscheduled).
 * `entries` must be scanned before `live` is read. Returns the entries that remain.
 */
async function removeOrphanedJobSchedules(queue: Queue, entries: SchedulerEntry[], live: Set<string>, lost = new Set<string>()): Promise<SchedulerEntry[]> {
  // A scheduler that lost its tick cannot fire: its legacy repeatable stays until the sync re-upserts it.
  const hasScheduler = new Set(entries.filter((entry) => !isLegacyEntry(entry) && !lost.has(entry.key)).map((entry) => entry.name?.match(JOB_SCHEDULER_NAME)?.[1]));
  const orphaned = entries.filter((entry) => {
    const jobId = entry.name?.match(JOB_SCHEDULER_NAME)?.[1];
    if (!jobId || !live.has(jobId)) return true;
    return isLegacyEntry(entry) && hasScheduler.has(jobId);
  });
  await Promise.all(orphaned.map((entry) => (isLegacyEntry(entry) ? removeLegacyEntry(queue, entry) : queue.removeJobScheduler(entry.key))));
  return entries.filter((entry) => !orphaned.includes(entry));
}

/**
 * Initializes job schedulers for all jobs with cron schedules: migrates legacy repeatables to job schedulers and
 * adds what is missing. Called on application startup.
 * Uses a distributed lock to prevent race conditions in clustered environments.
 */
export async function initializeJobSchedulers() {
  const maxRetries = 3;
  const baseRetryDelay = 2000; // 2 seconds, doubles each attempt
  const LOCK_KEY = JOB_INIT_LOCK_KEY;
  const LOCK_TTL_SECONDS = 120; // 2 minutes, extended by the heartbeat below while the sync runs
  const LOCK_RENEW_MS = 30_000;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      // Test Redis connection first
      const { jobSchedulerQueue } = await getQueues();
      const redisClient = (await jobSchedulerQueue.client) as unknown as Redis;
      await redisClient.ping();

      // Acquire distributed lock to prevent multiple instances from initializing simultaneously
      // This is critical in clustered deployments where multiple Next.js instances start together
      const lockToken = `${process.pid}:${randomUUID()}`;
      const lockResult = await redisClient.set(LOCK_KEY, lockToken, 'EX', LOCK_TTL_SECONDS, 'NX');
      const lockAcquired = !!lockResult;

      if (!lockAcquired) {
        console.log('[JobScheduler] Another instance is initializing schedulers, skipping...');
        return { success: true, initialized: 0, failed: 0 };
      }

      console.log('[JobScheduler] Lock acquired, initializing schedulers...');

      // Heartbeat: keep the lease alive for the whole sync (cleanup, migration, scheduling, writes),
      // and note when another replica has taken it so the loop stops.
      let lockLost = false;
      const heartbeat = setInterval(() => {
        redisClient
          .eval(
            "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('expire', KEYS[1], ARGV[2]) else return 0 end",
            1, LOCK_KEY, lockToken, LOCK_TTL_SECONDS,
          )
          .then((renewed) => { if (!renewed) lockLost = true; })
          .catch((error) => console.error('[JobScheduler] Init lock renewal failed:', error));
      }, LOCK_RENEW_MS);
      heartbeat.unref?.();

      // Use try-finally to ensure lock is always released
      try {
        // Orphan cleanup runs inside the sync, under the lock, so concurrent instances cannot remove each other's fresh schedules.
        const result = await syncJobSchedules(jobSchedulerQueue, { keepLock: () => !lockLost });
        // Successful if at least some jobs were scheduled, or nothing failed.
        const success = !result.lockLost && (result.initialized > 0 || result.failed === 0);
        return { success, initialized: result.initialized, failed: result.failed };
      } finally {
        clearInterval(heartbeat);
        // Always release the lock after we're done (success or error)
        try {
          // Delete only if we still own it; the TTL may have expired and another instance taken over.
          await redisClient.eval(
            "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
            1,
            LOCK_KEY,
            lockToken,
          );
          console.log('[JobScheduler] Lock released');
        } catch (unlockError) {
          console.error('[JobScheduler] Failed to release lock:', unlockError);
        }
      }
    } catch (error) {
      console.error(`Failed to initialize job schedulers (attempt ${attempt}/${maxRetries}):`, error);

      if (attempt === maxRetries) {
        return { success: false, initialized: 0, failed: 0, error };
      }

      // Wait before retrying with exponential backoff
      await new Promise(resolve => setTimeout(resolve, baseRetryDelay * Math.pow(2, attempt - 1)));
    }
  }

  // This should never be reached, but just in case
  return { success: false, initialized: 0, failed: 0 };
}


/**
 * Removes orphaned job schedules (jobs no longer live cron jobs) and migrated legacy repeatables.
 * Init does this itself; kept for callers that only want the cleanup. Returns false on an unexpected failure.
 */
export async function cleanupJobScheduler() {
  try {
    const { jobSchedulerQueue } = await getQueues();
    const entries = await listSchedulerEntries(jobSchedulerQueue);
    const live = await db.select({ id: jobs.id }).from(jobs).where(scheduledJobsWhere());
    await removeOrphanedJobSchedules(jobSchedulerQueue, entries, new Set(live.map((job) => job.id)));
    return true;
  } catch (error) {
    console.error("Failed to cleanup job scheduler:", error);
    return false;
  }
}

const JOB_REPAIR_INTERVAL_MS = 5 * 60_000;
const JOB_REPAIR_BATCH = 100;
const JOB_REPAIR_BUDGET_MS = 45_000;
const JOB_REPAIR_LOCK_KEY = 'job:scheduler:repair:lock';
const JOB_INIT_LOCK_KEY = 'job:scheduler:init:lock'; // the repair backs off while init (and its orphan cleanup) runs; init never backs off for the repair
let jobRepairCursor = ''; // last id handled, kept in memory so rows that keep failing cannot starve the rest

/**
 * Periodic repair: schedules live cron jobs whose scheduler is missing, stale or past due (a restore or a cancelled
 * organization deletion that failed to reschedule, a cleanup that raced a cancel, a lost tick), and removes orphaned
 * and legacy schedules. Init only runs at startup, so without this a lost schedule stays lost until the next restart.
 * At most JOB_REPAIR_BATCH jobs per sweep.
 */
export async function repairJobSchedules(): Promise<{ repaired: number; failed: number; skipped?: boolean }> {
  const { jobSchedulerQueue } = await getQueues();
  const redisClient = (await jobSchedulerQueue.client) as unknown as Redis;
  const lockToken = `${process.pid}:${randomUUID()}`;
  if (await redisClient.exists(JOB_INIT_LOCK_KEY)) return { repaired: 0, failed: 0, skipped: true };
  if (!(await redisClient.set(JOB_REPAIR_LOCK_KEY, lockToken, 'EX', 60, 'NX'))) return { repaired: 0, failed: 0, skipped: true };
  try {
    const result = await syncJobSchedules(jobSchedulerQueue, { batch: JOB_REPAIR_BATCH, budgetMs: JOB_REPAIR_BUDGET_MS, cursor: jobRepairCursor });
    jobRepairCursor = result.cursor;
    if (result.initialized > 0 || result.failed > 0) console.log(`[JobScheduler] Repair sweep rescheduled ${result.initialized} job(s), ${result.failed} failed`);
    return { repaired: result.initialized, failed: result.failed };
  } finally {
    await redisClient
      .eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, JOB_REPAIR_LOCK_KEY, lockToken)
      .catch((unlockError: unknown) => console.error('[JobScheduler] Failed to release repair lock:', unlockError));
  }
}

/** Starts the repair sweep once per process (survives hot reload). */
export function startJobScheduleRepair(): void {
  const state = globalThis as { __jobRepairTimer?: ReturnType<typeof setInterval> };
  if (state.__jobRepairTimer) return;
  state.__jobRepairTimer = setInterval(() => {
    checkedTick('job-schedule-repair', { type: 'interval', value: 5, unit: 'minute' }, repairJobSchedules, (r) => (r.skipped ? false : r.failed > 0 ? 'error' : true)).catch((error) => console.error('[JobScheduler] Repair sweep failed:', error));
  }, JOB_REPAIR_INTERVAL_MS);
  state.__jobRepairTimer.unref?.();
}

/**
 * Initialize unified data lifecycle service (RECOMMENDED)
 * This replaces individual cleanup services with a unified approach
 * Called on application startup
 */
export async function initializeDataLifecycleService(): Promise<DataLifecycleService | null> {
  try {
    // Create the unified data lifecycle service
    const lifecycleService = createDataLifecycleService();

    // Get Redis connection from existing queue system and initialize
    const { redisConnection } = await getQueues();
    await lifecycleService.initialize(redisConnection);

    // Set the global instance for access throughout the app
    setDataLifecycleInstance(lifecycleService);

    return lifecycleService;
  } catch (error) {
    console.error("[DATA_LIFECYCLE] ❌ Failed to initialize:", error);
    // Don't fail the entire initialization
    return null;
  }
}

/**
 * Cleanup unified data lifecycle service
 * Should be called when shutting down the application
 */
export async function cleanupDataLifecycleService(): Promise<void> {
  try {
    console.log("[DATA_LIFECYCLE] Shutting down...");

    const { getDataLifecycleService } = await import(
      "./data-lifecycle-service"
    );
    const lifecycleService = getDataLifecycleService();

    if (lifecycleService) {
      await lifecycleService.shutdown();
      console.log("[DATA_LIFECYCLE] Shutdown complete");
    } else {
      console.log("[DATA_LIFECYCLE] No service instance to shutdown");
    }
  } catch (error) {
    console.error("[DATA_LIFECYCLE] Failed to shutdown:", error);
    // Don't fail the entire cleanup process
  }
}
