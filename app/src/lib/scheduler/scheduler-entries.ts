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

/**
 * Keys of schedulers that are past due and whose next tick job is gone (lost). A past-due tick still waiting or active
 * only means the scheduler worker is behind; re-upserting would replace that waiting tick and drop a cron run.
 */
export async function lostSchedulerKeys(queue: Queue, entries: SchedulerEntry[]): Promise<Set<string>> {
  const pastDue = entries.filter((entry) => !isLegacyEntry(entry) && isPastDue(entry));
  if (pastDue.length === 0) return new Set();
  const client = (await queue.client) as unknown as Redis;
  const lost = new Set<string>();
  for (const entry of pastDue) {
    if (!(await client.exists(queue.toKey(`repeat:${entry.key}:${entry.next}`)))) lost.add(entry.key);
  }
  return lost;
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
    for (const id of ids) {
      if (!id.startsWith("repeat:")) continue;
      // The job's own repeat key: a very old repeatable's tick id hashes its key, so the id alone cannot be trusted.
      const key = (await client.hget(queue.toKey(id), "rjk")) ?? id.slice("repeat:".length, id.lastIndexOf(":"));
      if (!key || (await client.zscore(queue.keys.repeat, key)) !== null) continue;
      if (await queue.remove(id)) {
        removed++;
        start--; // the set shrank: stay on the same index range
      }
    }
    if (ids.length < DELAYED_PAGE) break;
  }
  return removed;
}
