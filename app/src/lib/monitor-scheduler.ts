import { liveMonitor, notInPendingOrganization } from "@/lib/deletion/visibility";
import { db } from "@/utils/db";
import { monitors as monitorSchemaDb, MonitorConfig } from "@/db/schema";
import { eq, isNotNull, and, ne, inArray, gt } from "drizzle-orm";
import { getQueues, MonitorJobData } from "./queue";
import { SYNTHETIC_MIN_FREQUENCY_MINUTES } from "./monitor-write";
import type { Redis } from "ioredis";
import type { Queue } from "bullmq";
import { createHash, randomUUID } from "crypto";
import { checkedTick } from '@/lib/sentry-lazy';
import { isLegacyEntry, listSchedulerEntries, lostSchedulerKeys, removeLegacyEntry, removeOrphanDelayedRepeats, type SchedulerEntry } from "./scheduler/scheduler-entries";

interface ScheduleMonitorOptions {
  monitorId: string;
  frequencyMinutes: number;
  jobData: MonitorJobData;
  retryLimit?: number;
}

/** Job scheduler id (and template job name) of a monitor: one per monitor, so schedule and unschedule are O(1). */
export const monitorSchedulerId = (monitorId: string) => `scheduled-monitor-${monitorId}`;
const MONITOR_SCHEDULER_NAME = /^scheduled-monitor-([0-9a-f-]+)$/;

/** The cadence scheduleMonitor actually registers (synthetic checks have a floor). */
function effectiveFrequencyMinutes(type: string, frequencyMinutes: number): number {
  return type === "synthetic_test" ? Math.max(frequencyMinutes, SYNTHETIC_MIN_FREQUENCY_MINUTES) : frequencyMinutes;
}

/**
 * Stable per-monitor start offset in (0, every) so monitors of one frequency do not all fire on the same second.
 * The job scheduler fires on the k*every+offset series, first at the next slot strictly after now. It only aligns a
 * positive offset (0 would fire at once), so 0 maps to 1 ms. Legacy repeatables used the offset only for their first
 * fire and then fired on epoch boundaries, so migrating one shifts that monitor's checks once (one interval shorter or
 * longer, under two intervals).
 */
export function monitorOffsetMs(monitorId: string, everyMs: number): number {
  return createHash("sha1").update(monitorId).digest().readUInt32BE(0) % everyMs || 1;
}

/** Removes the legacy (pre-job-scheduler) repeatable of a monitor at the given cadence; its key is an md5 of the options. */
function removeLegacyMonitorRepeatable(queue: Queue, monitorId: string, everyMs: number) {
  const name = monitorSchedulerId(monitorId);
  return queue.removeRepeatable(name, { every: everyMs }, name);
}

/**
 * Creates or updates the monitor's job scheduler. Upserting under the deterministic id is atomic and replaces the
 * previous cadence and its next delayed job, so no scan of the queue is needed.
 */
export async function scheduleMonitor(
  options: ScheduleMonitorOptions,
  signal?: AbortSignal,
): Promise<string> {
  try {
    // A monitor being deleted must never get a schedule back (trial restore, reconcile and edit paths call this).
    const [deleting] = await db.select({ id: monitorSchemaDb.id }).from(monitorSchemaDb).where(and(eq(monitorSchemaDb.id, options.monitorId), isNotNull(monitorSchemaDb.deletingAt))).limit(1);
    if (deleting) throw new Error(`Monitor ${options.monitorId} is being deleted`);
    return await upsertMonitorSchedule(options, signal);
  } catch (error) {
    console.error(`Failed to schedule monitor:`, error);
    throw error;
  }
}

/** scheduleMonitor without the deleting lookup, for the sync, which has just re-read the whole row. */
async function upsertMonitorSchedule(options: ScheduleMonitorOptions, signal?: AbortSignal): Promise<string> {
  {
    const { monitorSchedulerQueue } = await getQueues();
    const schedulerId = monitorSchedulerId(options.monitorId);
    // Backstop: a heartbeat is evaluated by the worker sweep from its pings and must never get a schedule.
    if ((options.jobData.type as string) === "heartbeat") throw new Error(`Monitor ${options.monitorId} is a heartbeat and is not scheduled`);
    // Backstop for the write-path check: concurrent edits (or rows saved before it) must not schedule faster checks.
    const frequencyMinutes = effectiveFrequencyMinutes(options.jobData.type, options.frequencyMinutes);
    const everyMs = frequencyMinutes * 60 * 1000;

    // An aborted (timed-out) caller must not mutate the queue after it gave up: a newer reconcile owns it now.
    signal?.throwIfAborted();
    await monitorSchedulerQueue.upsertJobScheduler(
      schedulerId,
      { every: everyMs, offset: monitorOffsetMs(options.monitorId, everyMs) },
      {
        name: schedulerId,
        data: {
          monitorId: options.monitorId,
          jobData: options.jobData,
          frequencyMinutes,
          retryLimit: options.retryLimit || 3,
        },
        opts: { removeOnComplete: true, removeOnFail: 100 },
      },
    );
    // A replica of the previous release may still have added the legacy repeatable at this cadence (other cadences
    // are removed by the repair sweep, and a legacy tick that sees this scheduler removes itself).
    // Best effort: the scheduler is live, so a failure here must not report the schedule as failed. An aborted caller
    // starts no further mutation (an old replica may have re-added that repeatable since); the repair sweep removes it.
    if (signal?.aborted) return options.monitorId;
    await removeLegacyMonitorRepeatable(monitorSchedulerQueue, options.monitorId, everyMs)
      .catch((error: unknown) => console.warn('[MonitorScheduler] Could not remove a legacy repeatable of monitor %s:', options.monitorId, error));

    return options.monitorId;
  }
}

/**
 * Deletes a monitor scheduler
 */
export async function deleteScheduledMonitor(schedulerId: string): Promise<boolean> {
  try {
    return await removeScheduledMonitor(schedulerId);
  } catch (error) {
    console.error("Failed to delete scheduled monitor %s:", schedulerId, error);
    return false;
  }
}

/**
 * Like deleteScheduledMonitor, but a scheduler failure throws instead of reading as "nothing to delete".
 * Returns whether a schedule was found; an absent one is not an error. Removes the next delayed tick with it.
 */
export async function removeScheduledMonitor(schedulerId: string, signal?: AbortSignal): Promise<boolean> {
  const { monitorSchedulerQueue } = await getQueues();
  signal?.throwIfAborted(); // a timed-out caller must not delete a schedule a later resume re-created
  return monitorSchedulerQueue.removeJobScheduler(monitorSchedulerId(schedulerId));
}

type MonitorRow = typeof monitorSchemaDb.$inferSelect;

/** Schedules a monitor from its row and records the scheduler id. */
async function scheduleFromRow(monitor: MonitorRow): Promise<void> {
  const schedulerId = await upsertMonitorSchedule({
    monitorId: monitor.id,
    frequencyMinutes: monitor.frequencyMinutes!,
    jobData: {
      monitorId: monitor.id,
      projectId: monitor.projectId ?? undefined,
      type: monitor.type as MonitorJobData['type'],
      target: monitor.target,
      config: monitor.config as MonitorConfig,
      frequencyMinutes: monitor.frequencyMinutes!,
    },
    retryLimit: 3,
  });
  await db.update(monitorSchemaDb).set({ scheduledJobId: schedulerId }).where(eq(monitorSchemaDb.id, monitor.id));
}

/** Whether the monitor's own scheduler already fires at its current cadence and is not stuck past due. */
function schedulerIsCurrent(entry: SchedulerEntry | undefined, monitor: { id: string; type: string; frequencyMinutes: number | null }, lost: Set<string>): boolean {
  if (!entry || !monitor.frequencyMinutes) return false;
  const everyMs = effectiveFrequencyMinutes(monitor.type, monitor.frequencyMinutes) * 60_000;
  return !entry.pattern && entry.every === everyMs && entry.offset === monitorOffsetMs(monitor.id, everyMs) && !lost.has(entry.key);
}

/** A monitor that should have a schedule: enabled, not paused or deleting, with a frequency, never a heartbeat. */
const shouldRun = (monitor: Pick<MonitorRow, "enabled" | "status" | "type" | "frequencyMinutes" | "deletingAt"> | undefined) =>
  !!monitor && monitor.enabled && monitor.status !== 'paused' && monitor.type !== 'heartbeat' && !monitor.deletingAt && !!monitor.frequencyMinutes && monitor.frequencyMinutes > 0;

const REPAIR_BATCH = 100;
const REPAIR_INTERVAL_MS = 5 * 60_000;
const REPAIR_BUDGET_MS = 45_000;
let repairCursor = ''; // last id handled, kept in memory so the next sweep starts after it
const REPAIR_LOCK_KEY = 'monitor:scheduler:init:lock'; // shared with init so the two never interleave
const ID_CHUNK = 1000; // keeps one IN list bounded on a large fleet

/**
 * One pass over the scheduler queue, shared by init (no batch limit, renews its lock) and the periodic repair: removes
 * orphaned and legacy schedules, then (re)schedules active monitors whose scheduler is missing, at a stale cadence,
 * unrecorded (scheduledJobId null) or past due. A monitor whose scheduler is already current is skipped, so a restart
 * does not rewrite every schedule.
 */
async function syncMonitorSchedules(
  queue: Queue,
  options: { batch?: number; budgetMs?: number; keepLock?: () => Promise<boolean> },
): Promise<{ scheduled: number; failed: number; lockLost: boolean }> {
  // On a failed scan every active monitor is upserted, which is idempotent (what each start did before).
  let entries: SchedulerEntry[] = [];
  let lost = new Set<string>();
  try {
    entries = await listSchedulerEntries(queue);
    lost = await lostSchedulerKeys(queue, entries).catch(() => new Set<string>());
    entries = await removeOrphanedMonitorSchedules(queue, entries, lost);
  } catch (cleanupError) {
    console.error('[MonitorScheduler] Failed to clean up orphaned monitor schedules:', cleanupError);
  }
  const current = new Map<string, SchedulerEntry>();
  const legacyByMonitor = new Map<string, SchedulerEntry[]>();
  for (const entry of entries) {
    const monitorId = entry.name?.match(MONITOR_SCHEDULER_NAME)?.[1];
    if (!monitorId) continue;
    if (isLegacyEntry(entry)) legacyByMonitor.set(monitorId, [...(legacyByMonitor.get(monitorId) ?? []), entry]);
    else current.set(monitorId, entry);
  }
  const active = await db
    .select({ id: monitorSchemaDb.id, scheduledJobId: monitorSchemaDb.scheduledJobId, type: monitorSchemaDb.type, frequencyMinutes: monitorSchemaDb.frequencyMinutes })
    .from(monitorSchemaDb)
    .where(and(gt(monitorSchemaDb.frequencyMinutes, 0), eq(monitorSchemaDb.enabled, true), ne(monitorSchemaDb.status, 'paused'), ne(monitorSchemaDb.type, 'heartbeat'), liveMonitor(monitorSchemaDb), notInPendingOrganization(monitorSchemaDb.organizationId)))
    .orderBy(monitorSchemaDb.id);
  const needsRepair = active.filter((row) => row.scheduledJobId == null || legacyByMonitor.has(row.id) || !schedulerIsCurrent(current.get(row.id), row, lost));
  // Never-scheduled monitors first; within each group continue after the last id of the previous sweep,
  // so rows that keep failing cannot starve the rest of the batch.
  const rotate = (rows: typeof needsRepair) => {
    const at = rows.findIndex((row) => row.id > repairCursor);
    return at < 0 ? rows : [...rows.slice(at), ...rows.slice(0, at)];
  };
  const todo = [
    ...rotate(needsRepair.filter((row) => row.scheduledJobId == null)),
    ...rotate(needsRepair.filter((row) => row.scheduledJobId != null)),
  ].slice(0, options.batch ?? needsRepair.length);
  let scheduled = 0;
  let failed = 0;
  let processed = 0;
  const startedAt = Date.now();
  for (const { id } of todo) {
    if (options.budgetMs && Date.now() - startedAt >= options.budgetMs) break; // the repair lock TTL is 60s: stop well inside it
    if (options.keepLock && !(await options.keepLock())) {
      const unprocessed = todo.length - processed;
      console.error(`[MonitorScheduler] Init lock lost mid-sync; stopping with ${unprocessed} monitor(s) unscheduled so a newer sync owns the queue`);
      return { scheduled, failed: failed + unprocessed, lockLost: true };
    }
    processed++;
    repairCursor = id;
    try {
      // Re-read: an edit, pause or delete since the list must win.
      const [monitor] = await db.select().from(monitorSchemaDb).where(eq(monitorSchemaDb.id, id));
      if (!shouldRun(monitor)) continue;
      await scheduleFromRow(monitor);
      // Migrated: the legacy repeatables of this monitor (any cadence) go now that its scheduler exists.
      // Best effort: the scheduler is live; a failed removal is retried by the next sweep.
      await Promise.all((legacyByMonitor.get(id) ?? []).map((entry) => removeLegacyEntry(queue, entry)))
        .catch((error: unknown) => console.warn('[MonitorScheduler] Could not remove a legacy repeatable of monitor %s:', id, error));
      scheduled++;
    } catch (error) {
      console.error('[MonitorScheduler] Failed to schedule monitor %s:', id, error);
      failed++;
    }
  }
  const left = needsRepair.length - processed;
  if (left > 0) console.warn(`[MonitorScheduler] Sync stopped with ${left} monitor(s) left for the next sweep`);
  try {
    const orphans = await removeOrphanDelayedRepeats(queue);
    if (orphans > 0) console.log(`[MonitorScheduler] Removed ${orphans} delayed tick(s) of removed schedules`);
  } catch (error) {
    console.error('[MonitorScheduler] Failed to remove orphaned delayed ticks:', error);
  }
  return { scheduled, failed, lockLost: false };
}

/**
 * Periodic repair: schedules enabled, non-paused monitors with a frequency whose schedule is lost (a failed reconcile
 * nulled scheduledJobId, the scheduler vanished or its next tick is past due), removes orphaned and legacy schedules,
 * and handles at most REPAIR_BATCH monitors per sweep. Init only runs at startup, so without this a lost schedule stays
 * lost until the next restart. Takes the init lock, so the two never interleave.
 */
export async function repairMonitorSchedules(): Promise<{ repaired: number; failed: number; skipped?: boolean }> {
  const { monitorSchedulerQueue } = await getQueues();
  const redisClient = (await monitorSchedulerQueue.client) as unknown as Redis;
  const lockToken = `${process.pid}:${randomUUID()}`;
  if (!(await redisClient.set(REPAIR_LOCK_KEY, lockToken, 'EX', 60, 'NX'))) return { repaired: 0, failed: 0, skipped: true };
  try {
    const { scheduled, failed } = await syncMonitorSchedules(monitorSchedulerQueue, { batch: REPAIR_BATCH, budgetMs: REPAIR_BUDGET_MS });
    if (scheduled > 0 || failed > 0) console.log(`[MonitorScheduler] Repair sweep rescheduled ${scheduled} monitor(s), ${failed} failed`);
    return { repaired: scheduled, failed };
  } finally {
    await redisClient
      .eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, REPAIR_LOCK_KEY, lockToken)
      .catch((unlockError: unknown) => console.error('[MonitorScheduler] Failed to release repair lock:', unlockError));
  }
}

/** Starts the repair sweep once per process (survives hot reload). */
export function startMonitorScheduleRepair(): void {
  const state = globalThis as { __monitorRepairTimer?: ReturnType<typeof setInterval> };
  if (state.__monitorRepairTimer) return;
  state.__monitorRepairTimer = setInterval(() => {
    checkedTick('monitor-schedule-repair', { type: 'interval', value: 5, unit: 'minute' }, repairMonitorSchedules, (r) => (r.skipped ? false : r.failed > 0 ? 'error' : true)).catch((error) => console.error('[MonitorScheduler] Repair sweep failed:', error));
  }, REPAIR_INTERVAL_MS);
  state.__monitorRepairTimer.unref?.();
}

/**
 * Initializes monitor schedulers for all monitors with frequency: migrates legacy repeatables to job schedulers and
 * adds what is missing. Called on application startup.
 * Uses a distributed lock to prevent race conditions in clustered environments.
 */
export async function initializeMonitorSchedulers(): Promise<{ success: boolean; scheduled: number; failed: number }> {
  const maxRetries = 3;
  const baseRetryDelay = 2000; // 2 seconds, doubles each attempt
  const LOCK_KEY = 'monitor:scheduler:init:lock';
  const LOCK_TTL_SECONDS = 120; // 2 minutes - enough time to initialize all schedulers
  const RENEW_EVERY_MS = 30_000;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      // Test Redis connection first
      const { monitorSchedulerQueue } = await getQueues();
      const redisClient = (await monitorSchedulerQueue.client) as unknown as Redis;
      await redisClient.ping();

      // Acquire distributed lock to prevent multiple instances from initializing simultaneously
      // This is critical in clustered deployments where multiple Next.js instances start together
      const lockToken = `${process.pid}:${randomUUID()}`;
      const lockAcquired = await redisClient.set(LOCK_KEY, lockToken, 'EX', LOCK_TTL_SECONDS, 'NX');

      if (!lockAcquired) {
        console.log('[MonitorScheduler] Another instance is initializing schedulers, skipping...');
        return { success: true, scheduled: 0, failed: 0 };
      }

      console.log('[MonitorScheduler] Lock acquired, initializing schedulers...');

      try {
        // The 120s lock outlives a normal sync, but a large fleet can exceed it: extend it while
        // still the owner, and stop if another replica has taken over.
        let lastRenewal = Date.now();
        const keepLock = async () => {
          if (Date.now() - lastRenewal < RENEW_EVERY_MS) return true;
          const renewed = await redisClient.eval(
            "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('expire', KEYS[1], ARGV[2]) else return 0 end",
            1, LOCK_KEY, lockToken, LOCK_TTL_SECONDS,
          );
          lastRenewal = Date.now();
          return !!renewed;
        };
        const { scheduled, failed, lockLost } = await syncMonitorSchedules(monitorSchedulerQueue, { keepLock });
        // Successful if at least some monitors were scheduled, or nothing failed.
        const success = !lockLost && (scheduled > 0 || failed === 0);
        return { success, scheduled, failed };
      } finally {
        // Compare-and-delete: the TTL may have expired and another instance taken over.
        await redisClient
          .eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, LOCK_KEY, lockToken)
          .catch((unlockError: unknown) => console.error('[MonitorScheduler] Failed to release lock:', unlockError));
      }
    } catch (error) {
      console.error(`Failed to initialize monitor schedulers (attempt ${attempt}/${maxRetries}):`, error);

      if (attempt === maxRetries) {
        return { success: false, scheduled: 0, failed: 0 };
      }

      // Wait before retrying with exponential backoff
      await new Promise(resolve => setTimeout(resolve, baseRetryDelay * Math.pow(2, attempt - 1)));
    }
  }

  // This should never be reached, but just in case
  return { success: false, scheduled: 0, failed: 0 };
}

/**
 * Removes schedules whose monitor is missing, deleting, disabled, paused, a heartbeat or scheduled under a different
 * id, and legacy repeatables of a monitor that already has its scheduler. A legacy repeatable of a monitor without a
 * scheduler stays until the sync has scheduled it (a monitor created by a replica of the previous release mid-rollout
 * must not be left unscheduled). Runs under the init lock. Returns the entries that remain.
 * A paused monitor resumed concurrently is not lost: resume commits its status before upserting, and the sync reads
 * active monitors only after these removals and re-schedules them.
 */
async function removeOrphanedMonitorSchedules(queue: Queue, entries: SchedulerEntry[], lost = new Set<string>()): Promise<SchedulerEntry[]> {
  const monitorIdOf = (entry: SchedulerEntry) => entry.name?.match(MONITOR_SCHEDULER_NAME)?.[1];
  const monitorIds = [...new Set(entries.map(monitorIdOf).filter((id): id is string => !!id))];
  if (monitorIds.length === 0) return entries;

  const monitorsById = new Map<string, Pick<MonitorRow, "id" | "enabled" | "status" | "scheduledJobId" | "type" | "frequencyMinutes" | "deletingAt">>();
  for (let i = 0; i < monitorIds.length; i += ID_CHUNK) {
    const rows = await db
      .select({ id: monitorSchemaDb.id, enabled: monitorSchemaDb.enabled, status: monitorSchemaDb.status, scheduledJobId: monitorSchemaDb.scheduledJobId, type: monitorSchemaDb.type, frequencyMinutes: monitorSchemaDb.frequencyMinutes, deletingAt: monitorSchemaDb.deletingAt })
      .from(monitorSchemaDb)
      .where(inArray(monitorSchemaDb.id, monitorIds.slice(i, i + ID_CHUNK)));
    for (const row of rows) monitorsById.set(row.id, row);
  }
  // A scheduler that lost its tick cannot fire: its legacy repeatable stays until the sync re-upserts it.
  const hasScheduler = new Set(entries.filter((entry) => !isLegacyEntry(entry) && !lost.has(entry.key)).map(monitorIdOf));

  const orphaned = entries.filter((entry) => {
    const monitorId = monitorIdOf(entry);
    if (!monitorId) return false;
    const monitor = monitorsById.get(monitorId);
    if (!shouldRun(monitor) || (monitor!.scheduledJobId != null && monitor!.scheduledJobId !== monitorId)) return true;
    return isLegacyEntry(entry) && hasScheduler.has(monitorId);
  });
  await Promise.all(orphaned.map((entry) => (isLegacyEntry(entry) ? removeLegacyEntry(queue, entry) : queue.removeJobScheduler(entry.key))));
  return entries.filter((entry) => !orphaned.includes(entry));
}
