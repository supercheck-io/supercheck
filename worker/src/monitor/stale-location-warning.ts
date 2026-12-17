import { Logger } from '@nestjs/common';
import { and, count, eq, gt, inArray, max, ne, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import * as schema from '../db/schema';
import { liveMonitor } from '../db/deletion-visibility';
import {
  dispatchMonitorWarning,
  type WarningSender,
} from './monitor-warning-dispatch';

const logger = new Logger('StaleLocationWarning');

/** Silent for this many intervals = stale; back within RECOVER_INTERVALS = reporting again (hysteresis, no flapping). */
export const STALE_INTERVALS = 3;
export const RECOVER_INTERVALS = 2;
const LOOKBACK_INTERVALS = 10;

/**
 * Pure transition. `previous` is the stored stale set (code -> last result time, ISO). A location with
 * no real result at all is never stale (a location just added has nothing to compare with).
 */
export function classifyStaleLocations(
  expected: string[],
  lastSeen: Map<string, Date>,
  previous: Record<string, string>,
  intervalMs: number,
  now: number,
): {
  stale: Record<string, string>;
  newlyStale: string[];
  recovered: string[];
} {
  const stale: Record<string, string> = {};
  const newlyStale: string[] = [];
  const recovered: string[] = [];
  for (const code of expected) {
    const seen = lastSeen.get(code);
    // No row in the lookback: a flagged location stays flagged (it is not reporting), anything else is new.
    if (!seen) {
      if (previous[code]) stale[code] = previous[code];
      continue;
    }
    const age = now - seen.getTime();
    if (previous[code]) {
      if (age <= RECOVER_INTERVALS * intervalMs) recovered.push(code);
      else stale[code] = previous[code];
    } else if (age > STALE_INTERVALS * intervalMs) {
      stale[code] = seen.toISOString();
      newlyStale.push(code);
    }
  }
  return { stale, newlyStale, recovered };
}

/**
 * A multi-location monitor stays green while one location is silent, so nothing else shows it.
 * Runs on every evaluated cycle: derives silence from the newest real `monitor_results` row per
 * expected location, keeps the stale set in `config.staleLocations` (shown on the monitor page) and
 * sends `location_stale` once per silent stretch and once when the location reports again.
 * State moves first (at most once, like the other warnings); logs and swallows its own failures.
 */
export async function evaluateStaleLocations(
  db: PostgresJsDatabase<typeof schema>,
  alerts: WarningSender,
  monitorId: string,
): Promise<void> {
  try {
    const [monitor] = await db
      .select({
        type: schema.monitors.type,
        frequencyMinutes: schema.monitors.frequencyMinutes,
        config: schema.monitors.config,
      })
      .from(schema.monitors)
      .where(and(eq(schema.monitors.id, monitorId), liveMonitor()))
      .limit(1);
    if (!monitor) return;
    const locationConfig = monitor.config?.locationConfig;
    const expected =
      locationConfig?.enabled && locationConfig.locations.length > 1
        ? [...new Set(locationConfig.locations)]
        : [];
    const previous = monitor.config?.staleLocations ?? {};
    if (expected.length === 0 && Object.keys(previous).length === 0) return;

    // Synthetic monitors run at most every 5 minutes whatever their frequency says.
    const intervalMs =
      Math.max(
        monitor.frequencyMinutes ?? 1,
        monitor.type === 'synthetic_test' ? 5 : 1,
      ) * 60_000;
    const newestPerLocation = (locations: string[], since?: Date) =>
      db
        .select({
          location: schema.monitorResults.location,
          lastSeen: max(schema.monitorResults.checkedAt),
        })
        .from(schema.monitorResults)
        .where(
          and(
            eq(schema.monitorResults.monitorId, monitorId),
            inArray(schema.monitorResults.location, locations),
            since ? gt(schema.monitorResults.checkedAt, since) : undefined,
            // Synthetic rows are the closure's placeholders for a missing region, not a result.
            sql`coalesce(${schema.monitorResults.details}->>'synthetic', 'false') <> 'true'`,
          ),
        )
        .groupBy(schema.monitorResults.location);
    // Bounded lookback: a longer silence was flagged when it crossed 3 intervals.
    const rows = expected.length
      ? await newestPerLocation(
          expected,
          new Date(Date.now() - LOOKBACK_INTERVALS * intervalMs),
        )
      : [];
    const lastSeen = new Map<string, Date>();
    for (const r of rows)
      if (r.location && r.lastSeen) lastSeen.set(r.location, r.lastSeen);
    // shortcut: this fallback re-runs each cycle for a never-reporting location, fine until retention is long.
    // An unflagged location silent for longer than the lookback (already so at release time) still
    // has an older result: use it. One with no result ever stays unflagged (just added).
    const unseen = expected.filter((c) => !lastSeen.has(c) && !previous[c]);
    if (unseen.length)
      for (const r of await newestPerLocation(unseen)) {
        if (!r.location || !r.lastSeen) continue;
        // Only if a cycle already wrote a placeholder for it since: a location re-added after a long
        // absence has none, and its old result says nothing about now.
        const [{ n }] = await db
          .select({ n: count() })
          .from(schema.monitorResults)
          .where(
            and(
              eq(schema.monitorResults.monitorId, monitorId),
              eq(schema.monitorResults.location, r.location),
              gt(schema.monitorResults.checkedAt, r.lastSeen),
              sql`${schema.monitorResults.details}->>'synthetic' = 'true'`,
            ),
          );
        if (n > 0) lastSeen.set(r.location, r.lastSeen);
      }

    const classified = classifyStaleLocations(
      expected,
      lastSeen,
      previous,
      intervalMs,
      Date.now(),
    );
    const { stale, recovered } = classified;
    // Wall-clock silence alone also fits a resume, a lowered frequency or a re-added location, whose
    // cycles close on the first arrival: confirm that other locations delivered 3 results meanwhile.
    const newlyStale: string[] = [];
    for (const code of classified.newlyStale) {
      // Per-location counts, best one wins: after a resume the fast locations have one result each,
      // which is one check, not three.
      const others = await db
        .select({ n: count() })
        .from(schema.monitorResults)
        .where(
          and(
            eq(schema.monitorResults.monitorId, monitorId),
            ne(schema.monitorResults.location, code),
            inArray(schema.monitorResults.location, expected),
            gt(schema.monitorResults.checkedAt, new Date(stale[code])),
            sql`coalesce(${schema.monitorResults.details}->>'synthetic', 'false') <> 'true'`,
          ),
        )
        .groupBy(schema.monitorResults.location);
      const n = Math.max(0, ...others.map((o) => o.n));
      if (n >= STALE_INTERVALS) newlyStale.push(code);
      else delete stale[code];
    }
    const droppedExpected = Object.keys(previous).filter(
      (c) => !expected.includes(c),
    );
    if (
      newlyStale.length === 0 &&
      recovered.length === 0 &&
      droppedExpected.length === 0
    )
      return;

    await db
      .update(schema.monitors)
      .set({
        config: Object.keys(stale).length
          ? sql`jsonb_set(coalesce(${schema.monitors.config}, '{}'::jsonb), '{staleLocations}', ${JSON.stringify(stale)}::jsonb)`
          : sql`coalesce(${schema.monitors.config}, '{}'::jsonb) - 'staleLocations'`,
      })
      .where(and(eq(schema.monitors.id, monitorId), liveMonitor()));

    // The episode is the location's last result time, so a redelivered cycle re-claims the same alert.
    for (const code of newlyStale)
      await dispatchMonitorWarning(
        db,
        alerts,
        monitorId,
        'location_stale',
        `No result from ${code} for over ${STALE_INTERVALS} check intervals; other locations are still reporting.`,
        `location_stale:${code}:${Date.parse(stale[code])}`,
      );
    for (const code of recovered)
      await dispatchMonitorWarning(
        db,
        alerts,
        monitorId,
        'location_stale',
        `${code} is reporting results again.`,
        `location_stale:${code}:${Date.parse(previous[code])}:recovered`,
      );
  } catch (error) {
    logger.warn(
      `Stale location check for monitor ${monitorId} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
