import { liveMonitor } from "@/lib/deletion/visibility";
import { and, eq, gte, isNull, lt, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/utils/db";
import { monitorAggregates, monitors } from "@/db/schema";
import { monitorAggregationService } from "@/lib/monitor-aggregation-service";

/**
 * Dashboard availability, counted exactly like the monitor page and the status pages: one check per cycle,
 * judged up or down by the monitor's own region rule (threshold, strategy), maintenance left out. Never one
 * count per region row, so a 3-region monitor with one region down reads the same on every surface.
 */
export type CycleCounts = { total: number; up: number };
export type DayCounts = CycleCounts & { date: string };
type Scope = { organizationId: string; projectId: string; now: Date };

const DAY_MS = 86_400_000;

async function liveMonitorIds(scope: Scope): Promise<string[]> {
  const rows = await db
    .select({ id: monitors.id })
    .from(monitors)
    .where(and(eq(monitors.projectId, scope.projectId), eq(monitors.organizationId, scope.organizationId), liveMonitor()));
  return rows.map((row) => row.id);
}

/** Cycles of the project's monitors in the last 24 hours. */
export async function getLast24hCycleCounts(scope: Scope): Promise<CycleCounts> {
  const ids = await liveMonitorIds(scope);
  const byMonitor = await monitorAggregationService.getCheckCountsForMonitors(ids, new Date(scope.now.getTime() - DAY_MS), scope.now);
  let total = 0;
  let up = 0;
  for (const counts of byMonitor.values()) {
    total += counts.totalChecks;
    up += counts.successfulChecks;
  }
  return { total, up };
}

/**
 * Cycles per UTC day for the last 30 days (today included), days without checks left out. Completed days come
 * from the daily aggregates (combined row per monitor); today, and yesterday until its aggregate is written, are
 * read through the same cycle counting as the monitor page.
 */
export async function getDailyCycleCounts(scope: Scope): Promise<DayCounts[]> {
  const today = new Date(scope.now);
  today.setUTCHours(0, 0, 0, 0);
  const from = new Date(today.getTime() - 29 * DAY_MS);
  const yesterday = new Date(today.getTime() - DAY_MS);
  const ids = await liveMonitorIds(scope);
  if (ids.length === 0) return [];

  const combined = alias(monitorAggregates, "combined_aggregate");
  const aggregated = await db
    .select({
      monitorId: monitorAggregates.monitorId,
      day: sql<string>`to_char(${monitorAggregates.periodStart} at time zone 'UTC', 'YYYY-MM-DD')`,
      total: sql<number>`sum(${monitorAggregates.totalChecks})::int`,
      up: sql<number>`sum(${monitorAggregates.successfulChecks})::int`,
    })
    .from(monitorAggregates)
    .innerJoin(monitors, eq(monitorAggregates.monitorId, monitors.id))
    .where(
      and(
        eq(monitors.projectId, scope.projectId),
        eq(monitors.organizationId, scope.organizationId),
        liveMonitor(),
        eq(monitorAggregates.periodType, "daily"),
        gte(monitorAggregates.periodStart, from),
        lt(monitorAggregates.periodStart, today),
        // The combined row holds the cycle counts; located rows are only read when a day has no combined row.
        or(
          isNull(monitorAggregates.location),
          notExists(
            db.select({ id: combined.id }).from(combined).where(
              and(
                eq(combined.monitorId, monitorAggregates.monitorId),
                eq(combined.periodType, monitorAggregates.periodType),
                eq(combined.periodStart, monitorAggregates.periodStart),
                isNull(combined.location),
              ),
            ),
          ),
        ),
      ),
    )
    .groupBy(monitorAggregates.monitorId, sql`2`);

  const days = new Map<string, CycleCounts>();
  const add = (day: string, total: number, up: number) => {
    const entry = days.get(day) ?? { total: 0, up: 0 };
    entry.total += total;
    entry.up += up;
    days.set(day, entry);
  };
  const yesterdayKey = yesterday.toISOString().slice(0, 10);
  const haveYesterday = new Set<string>();
  for (const row of aggregated) {
    add(row.day, Number(row.total), Number(row.up));
    if (row.day === yesterdayKey) haveYesterday.add(row.monitorId);
  }

  const missingYesterday = ids.filter((id) => !haveYesterday.has(id));
  const [todayCounts, yesterdayCounts] = await Promise.all([
    monitorAggregationService.getCheckCountsForMonitors(ids, today, scope.now),
    missingYesterday.length
      ? monitorAggregationService.getCheckCountsForMonitors(missingYesterday, yesterday, scope.now, today)
      : new Map<string, { totalChecks: number; successfulChecks: number }>(),
  ]);
  for (const counts of todayCounts.values()) add(today.toISOString().slice(0, 10), counts.totalChecks, counts.successfulChecks);
  for (const counts of yesterdayCounts.values()) add(yesterdayKey, counts.totalChecks, counts.successfulChecks);

  return [...days]
    .filter(([, counts]) => counts.total > 0) // an all-maintenance day has an aggregate with no checks: no data, not 100%
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, counts]) => ({ date, ...counts }));
}
