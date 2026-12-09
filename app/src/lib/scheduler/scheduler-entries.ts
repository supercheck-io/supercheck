/**
 * Shared helpers for the job and monitor scheduler queues. Schedules are BullMQ job schedulers keyed by a deterministic
 * id (`scheduled-job-<id>`, `scheduled-monitor-<id>`), which is also the template job name. The previous release used
 * legacy repeatables with the same job name and an md5 key; both live in the queue's `repeat` sorted set. Only init and
 * the periodic repair read the whole set; schedule and unschedule touch one id.
 */
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";

export interface SchedulerEntry {
  key: string;
  name: string;
  every?: number;
  offset?: number;
  pattern?: string;
  tz?: string;
  next?: number;
}

/** A next fire this far in the past means the tick was lost (or the scheduler stalled): repair treats it as missing. */
export const PAST_DUE_MS = 5 * 60_000;

export const isPastDue = (entry: Pick<SchedulerEntry, "next">, now = Date.now()) =>
  entry.next != null && entry.next < now - PAST_DUE_MS;

/** States in which a scheduler's next tick is still going to run (or is running). */
const PENDING_TICK_STATES = new Set(["delayed", "waiting", "prioritized", "active", "waiting-children"]);

/**
 * Keys of schedulers that are past due and whose next tick will never run (missing, or kept as completed/failed after
 * the worker failed to create the following tick). A past-due tick still waiting or active only means the scheduler
 * worker is behind; re-upserting would replace that waiting tick and drop a cron run.
 */
export async function lostSchedulerKeys(queue: Queue, entries: SchedulerEntry[]): Promise<Set<string>> {
  const lost = new Set<string>();
  for (const entry of entries.filter((e) => !isLegacyEntry(e) && isPastDue(e))) {
    if (!PENDING_TICK_STATES.has(await queue.getJobState(`repeat:${entry.key}:${entry.next}`))) lost.add(entry.key);
  }
  return lost;
}

/**
 * Whether a legacy repeatable's tick duplicates the entity's job scheduler (mid-rollout an old replica can add one next
 * to it). A scheduler that has fired already, or whose next fire is not after this tick's slot, covers it. A scheduler
 * created after the tick's slot (the tick waited behind a backlog) does not: that tick still runs, once.
 */
export async function legacyTickIsDuplicate(queue: Queue, schedulerId: string, tick: { timestamp: number; delay?: number; opts?: { delay?: number } }): Promise<boolean> {
  const scheduler = await queue.getJobScheduler(schedulerId);
  if (!scheduler) return false;
  const tickFireAt = tick.timestamp + (tick.opts?.delay ?? tick.delay ?? 0);
  return (scheduler.iterationCount ?? 1) > 1 || (scheduler.next ?? Infinity) <= tickFireAt;
}

/** A legacy repeatable: its key is an md5 of the repeat options, not the job name. */
export const isLegacyEntry = (entry: Pick<SchedulerEntry, "key" | "name">) => entry.key !== entry.name;

/** Every scheduler and legacy repeatable of the queue (one scan; init and repair only). */
export async function listSchedulerEntries(queue: Queue): Promise<SchedulerEntry[]> {
  const entries = await queue.getJobSchedulers(0, -1, true);
  return entries.filter((entry): entry is NonNullable<typeof entry> => !!entry?.key).map((entry) => ({
    key: entry.key,
    name: entry.name,
    every: entry.every != null ? Number(entry.every) : undefined,
    offset: entry.offset != null ? Number(entry.offset) : undefined,
    pattern: entry.pattern ?? undefined,
    tz: entry.tz ?? undefined,
    next: entry.next ?? undefined,
  }));
}

/** Removes a legacy repeatable by its key (also its next delayed job). */
export const removeLegacyEntry = (queue: Queue, entry: Pick<SchedulerEntry, "key">) => queue.removeRepeatableByKey(entry.key);

const DELAYED_PAGE = 1000;

/**
 * Removes delayed scheduler ticks (`repeat:<key>:<millis>`) whose schedule no longer exists: left by a repeatable
 * removed while its tick was being created, they would otherwise fire once each and, with legacy repeatables, could
 * restart the chain. A retry of a live schedule's tick shares the prefix and is kept, because its key is still present.
 * Paged so a large queue is never read in one reply. Returns how many were removed.
 */
export async function removeOrphanDelayedRepeats(queue: Queue): Promise<number> {
  const client = (await queue.client) as unknown as Redis;
  let removed = 0;
  for (let start = 0; ; start += DELAYED_PAGE) {
    const ids = await client.zrange(queue.keys.delayed, start, start + DELAYED_PAGE - 1);
    if (ids.length === 0) break;
    const ticks = ids.filter((id) => id.startsWith("repeat:"));
    // The job's own repeat key: a very old repeatable's tick id hashes its key, so the id alone cannot be trusted.
    // Sent together, so one page costs two round trips on the connection, not two per tick.
    const rjks = await Promise.all(ticks.map((id) => client.hget(queue.toKey(id), "rjk")));
    const keys = ticks.map((id, i) => rjks[i] ?? id.slice("repeat:".length, id.lastIndexOf(":")));
    const scores = await Promise.all(keys.map((key) => (key ? client.zscore(queue.keys.repeat, key) : Promise.resolve("keep"))));
    for (const [i, id] of ticks.entries()) {
      if (scores[i] !== null) continue;
      try {
        if (await queue.remove(id)) {
          removed++;
          start--; // the set shrank: stay on the same index range
        }
      } catch (error) {
        // BullMQ refuses (-8) a tick that became a live scheduler's current one since the read: keep it, go on.
        console.warn('[Scheduler] Kept delayed tick %s:', id, error instanceof Error ? error.message : error);
      }
    }
    if (ids.length < DELAYED_PAGE) break;
  }
  return removed;
}
