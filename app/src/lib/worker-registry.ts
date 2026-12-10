/**
 * Worker Registry — App-side module to read worker heartbeat data from Redis.
 *
 * Workers send periodic heartbeats to Redis keys with TTL.
 * This module scans those keys to determine which locations have active workers.
 */
import type Redis from "ioredis";
import { getRedisConnection } from "@/lib/queue";
import {
  LOCAL_LOCATION_CODE,
  shouldExcludeLocal,
} from "@/lib/location-registry";

const HEARTBEAT_PREFIX = "supercheck:worker-heartbeat:";
// ZSET id -> expiry ms, written by workers on every heartbeat (worker/src/common/heartbeat/heartbeat.service.ts).
const HEARTBEAT_INDEX_KEY = "supercheck:worker-heartbeat-index";
// shortcut: workers that predate the index never write it, so a keyspace SCAN for
// heartbeat keys still runs once a minute (and on every refresh while the index is
// empty) and its ids are unioned with the index. Remove the SCAN after the release
// that ships the index has fully rolled out. The index scores come from the worker clock and are read with
// this process's clock: when the SCAN goes, tolerate skew (for example by padding the cutoff) first.
const LEGACY_SCAN_INTERVAL_MS = 60_000;
let legacyScan: { at: number; ids: string[] } | null = null;

export interface ActiveWorker {
  id: string;
  location: string;
  hostname: string;
  startedAt: string;
  lastHeartbeat: string;
  queues: string[];
  pid: number;
  /** Features the worker image supports, e.g. `agent-test`. Older workers send none. */
  capabilities: string[];
}

// Short cache so scheduler ticks and manual runs share one keyspace SCAN. Heartbeat keys live 60s, so 5s staleness is harmless.
const ACTIVE_WORKERS_CACHE_TTL_MS = 5_000;
let cachedWorkers: { at: number; workers: ActiveWorker[] } | null = null;
let inflightScan: Promise<ActiveWorker[]> | null = null;

/**
 * Get all active workers from Redis heartbeat keys.
 * Keys auto-expire after 60s, so only live workers appear.
 * Results are cached for 5s and concurrent callers share one scan; errors are never cached.
 */
export async function getActiveWorkers(): Promise<ActiveWorker[]> {
  // age >= 0: a wall-clock step backwards must expire the snapshot, not extend it.
  const age = cachedWorkers ? Date.now() - cachedWorkers.at : -1;
  if (cachedWorkers && age >= 0 && age < ACTIVE_WORKERS_CACHE_TTL_MS) {
    return cachedWorkers.workers;
  }
  inflightScan ??= scanActiveWorkers()
    .then((workers) => {
      cachedWorkers = { at: Date.now(), workers };
      return workers;
    })
    .finally(() => {
      inflightScan = null;
    });
  return inflightScan;
}

async function listHeartbeatIds(redis: Redis, forceLegacy = false): Promise<string[]> {
  const now = Date.now();
  const indexed = await redis.zrangebyscore(HEARTBEAT_INDEX_KEY, now, "+inf");
  await redis.zremrangebyscore(HEARTBEAT_INDEX_KEY, "-inf", `(${now}`);

  const legacyAge = legacyScan ? now - legacyScan.at : -1;
  if (forceLegacy || indexed.length === 0 || legacyAge < 0 || legacyAge >= LEGACY_SCAN_INTERVAL_MS) {
    const ids: string[] = [];
    let cursor = "0";
    do {
      const [nextCursor, keys] = await redis.scan(
        cursor,
        "MATCH",
        `${HEARTBEAT_PREFIX}*`,
        "COUNT",
        100
      );
      cursor = nextCursor;
      for (const key of keys) ids.push(key.slice(HEARTBEAT_PREFIX.length));
    } while (cursor !== "0");
    legacyScan = { at: now, ids };
  }
  return [...new Set([...indexed, ...(legacyScan?.ids ?? [])])];
}

async function scanActiveWorkers(forceLegacy = false): Promise<ActiveWorker[]> {
  const redis = await getRedisConnection();
  const workers: ActiveWorker[] = [];

  const ids = await listHeartbeatIds(redis, forceLegacy);
  if (ids.length === 0) return workers;

  // A listed id whose key already expired reads null and is skipped.
  const values = await redis.mget(ids.map((id) => `${HEARTBEAT_PREFIX}${id}`));
  values.forEach((value, i) => {
    if (!value) return;
    try {
      const data = JSON.parse(value);
      workers.push({
        id: ids[i],
        location: data.location,
        hostname: data.hostname,
        startedAt: data.startedAt,
        lastHeartbeat: data.lastHeartbeat,
        queues: data.queues || [],
        pid: data.pid,
        capabilities: Array.isArray(data.capabilities) ? data.capabilities : [],
      });
    } catch {
      // Skip malformed entries
    }
  });

  return workers;
}

/** `fresh` skips the cache and rescans legacy heartbeat keys, for decisions made on a queue's absence. */
export async function getActiveWorkerQueueNames(fresh = false): Promise<Set<string>> {
  const workers = fresh ? await scanActiveWorkers(true) : await getActiveWorkers();
  const queueNames = new Set<string>();

  for (const worker of workers) {
    for (const queueName of worker.queues || []) {
      if (queueName) {
        queueNames.add(queueName);
      }
    }
  }

  return queueNames;
}

/**
 * Queues that cannot run a feature yet: at least one live consumer lacks the capability (a mixed rollout could
 * hand the job to the old one). No consumer at all is fine: the job waits for a worker, which scales up on the new image.
 */
export async function queuesMissingCapability(
  queueNames: readonly string[],
  capability: string
): Promise<string[]> {
  // Uncached with a fresh legacy SCAN: an old worker that has not written the index must never be missed here
  // (it lacks the capability). Only agent-test enqueues call this, so the extra SCAN is rare.
  const workers = await scanActiveWorkers(true);
  return queueNames.filter((queue) => {
    const consumers = workers.filter((w) => w.queues.includes(queue));
    return consumers.some((w) => !w.capabilities.includes(capability));
  });
}

/**
 * Aggregate worker count by location code.
 */
export async function getWorkerCountByLocation(): Promise<
  Record<string, number>
> {
  const workers = await getActiveWorkers();
  const counts: Record<string, number> = {};
  for (const w of workers) {
    counts[w.location] = (counts[w.location] || 0) + 1;
  }
  return counts;
}

export function shouldReportUnregisteredWorkerLocation(
  location: string,
  knownCodes: Set<string>
): boolean {
  if (knownCodes.has(location)) {
    return false;
  }

  if (location !== LOCAL_LOCATION_CODE) {
    return true;
  }

  return shouldExcludeLocal();
}

/**
 * Get location codes that have active workers but are NOT in the DB.
 * Used for "unregistered worker" alerts in Super Admin.
 */
export async function getUnregisteredWorkerLocations(
  knownCodes: Set<string>
): Promise<string[]> {
  const workers = await getActiveWorkers();
  const unregistered = new Set<string>();
  for (const w of workers) {
    if (shouldReportUnregisteredWorkerLocation(w.location, knownCodes)) {
      unregistered.add(w.location);
    }
  }
  return Array.from(unregistered);
}
