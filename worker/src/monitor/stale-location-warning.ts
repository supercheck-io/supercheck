import { Logger } from '@nestjs/common';
import { and, asc, count, eq, gt, inArray, max, ne, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import * as schema from '../db/schema';
import { liveMonitor } from '../db/deletion-visibility';
import {
  dispatchMonitorWarning,
  type WarningSender,
} from './monitor-warning-dispatch';
import { warningEpisodeUuid } from './services/monitor-alert.service';

const logger = new Logger('StaleLocationWarning');

/** Silent for this many intervals = stale; back within RECOVER_INTERVALS = reporting again (hysteresis, no flapping). */
export const STALE_INTERVALS = 3;
export const RECOVER_INTERVALS = 2;
const LOOKBACK_INTERVALS = 10;

/**
 * Pure transition. `previous` is the stored stale set (code -> last result time, ISO). A location with
 * no last-seen time is never stale (nothing to compare with).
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
 * When each expected location last became expected, from the cycles' own expected sets: the first
 * cycle after the newest one that lacked it. A location added (or re-added) recently has no history to
 * compare with, and one that never reports is silent since then.
 */
export function expectedSinceByLocation(
  cycles: { scheduledFor: Date; expectedLocations: string[] }[],
  expected: string[],
): Map<string, Date> {
  const since = new Map<string, Date>();
  for (const cycle of cycles) {
    for (const code of expected) {
      if (!cycle.expectedLocations.includes(code)) since.delete(code);
      else if (!since.has(code)) since.set(code, cycle.scheduledFor);
    }
  }
  return since;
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
        updatedAt: schema.monitors.updatedAt,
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
    const newestPerLocation = (locations: string[], since: Date) =>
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
            gt(schema.monitorResults.checkedAt, since),
            // Synthetic rows are the closure's placeholders for a missing region, not a result.
            sql`coalesce(${schema.monitorResults.details}->>'synthetic', 'false') <> 'true'`,
          ),
        )
        .groupBy(schema.monitorResults.location);
    // Bounded lookback: a longer silence was flagged when it crossed 3 intervals.
    const lookbackStart = new Date(
      Date.now() - LOOKBACK_INTERVALS * intervalMs,
    );
    const rows = expected.length
      ? await newestPerLocation(expected, lookbackStart)
      : [];
    const lastSeen = new Map<string, Date>();
    for (const r of rows)
      if (r.location && r.lastSeen) lastSeen.set(r.location, r.lastSeen);
    // Silence counts from when a location became expected, never from a result that predates it: a
    // re-added location gets a fresh start, and one that never reports is flagged after 3 intervals.
    const cycles = expected.length
      ? await db
          .select({
            scheduledFor: schema.monitorCycles.scheduledFor,
            expectedLocations: schema.monitorCycles.expectedLocations,
          })
          .from(schema.monitorCycles)
          .where(
            and(
              eq(schema.monitorCycles.monitorId, monitorId),
              gt(schema.monitorCycles.scheduledFor, lookbackStart),
            ),
          )
          .orderBy(asc(schema.monitorCycles.scheduledFor))
      : [];
    const sinceByLocation = expectedSinceByLocation(cycles, expected);
    // Saved after the newest cycle was created: a location missing from every cycle may have just been
    // added, and its old result says nothing. A region left out of cycles with no worker stays flaggable.
    const newestCycle = cycles[cycles.length - 1]?.scheduledFor;
    const savedSinceCycle =
      !!newestCycle && !!monitor.updatedAt && monitor.updatedAt > newestCycle;
    for (const code of expected) {
      // A flagged location recovers on a real result only.
      if (previous[code]) continue;
      const since = sinceByLocation.get(code);
      const seen = lastSeen.get(code);
      if (since) {
        if (!seen || seen < since) lastSeen.set(code, since);
      } else if (savedSinceCycle) lastSeen.delete(code);
    }

    const classified = classifyStaleLocations(
      expected,
      lastSeen,
      previous,
      intervalMs,
      Date.now(),
    );
    const { stale, recovered } = classified;
    // Wall-clock silence alone also fits a resume or a lowered frequency, whose cycles close on the
    // first arrival: confirm that other locations delivered 3 results meanwhile, counted only inside
    // the current interval (results from before a frequency change or a pause prove nothing).
    const confirmFrom = Date.now() - (STALE_INTERVALS + 1) * intervalMs;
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
            gt(
              schema.monitorResults.checkedAt,
              new Date(Math.max(Date.parse(stale[code]), confirmFrom)),
            ),
            sql`coalesce(${schema.monitorResults.details}->>'synthetic', 'false') <> 'true'`,
          ),
        )
        .groupBy(schema.monitorResults.location);
      const n = Math.max(0, ...others.map((o) => o.n));
      if (n >= STALE_INTERVALS) newlyStale.push(code);
      else delete stale[code];
    }
    // A recovery follows a delivered stale notice only: not one held back by maintenance or alert settings.
    const recoveredToNotify: string[] = [];
    for (const code of recovered) {
      const [{ n }] = await db
        .select({ n: count() })
        .from(schema.alertHistory)
        .where(
          and(
            eq(schema.alertHistory.monitorId, monitorId),
            eq(
              schema.alertHistory.outageKey,
              warningEpisodeUuid(
                `location_stale:${code}:${Date.parse(previous[code])}`,
              ),
            ),
            eq(schema.alertHistory.status, 'sent'),
          ),
        );
      if (n > 0) recoveredToNotify.push(code);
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
    for (const code of recoveredToNotify)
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
