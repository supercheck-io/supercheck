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

async function liveMonitors(scope: Scope): Promise<{ id: string; createdAt: Date | null }[]> {
  return db
    .select({ id: monitors.id, createdAt: monitors.createdAt })
    .from(monitors)
    .where(and(eq(monitors.projectId, scope.projectId), eq(monitors.organizationId, scope.organizationId), liveMonitor()));
}

/**
 * (monitor, UTC day) pairs in [from, until) that no aggregate row covers, from the monitor's creation on. These
 * days are read from raw checks, as the monitor page does, so a missed aggregator run never makes surfaces disagree.
 */
export function missingAggregateDays(
  monitorList: { id: string; createdAt: Date | null }[],
  covered: Set<string>,
  from: Date,
  until: Date,
): { monitorId: string; day: string }[] {
  const pairs: { monitorId: string; day: string }[] = [];
  for (let t = from.getTime(); t < until.getTime(); t += DAY_MS) {
    const day = new Date(t).toISOString().slice(0, 10);
    for (const monitor of monitorList) {
      if (monitor.createdAt && monitor.createdAt.getTime() >= t + DAY_MS) continue;
      if (!covered.has(`${monitor.id}|${day}`)) pairs.push({ monitorId: monitor.id, day });
    }
  }
  return pairs;
}

/** Cycles of the project's monitors in the last 24 hours. */
export async function getLast24hCycleCounts(scope: Scope): Promise<CycleCounts> {
  const ids = (await liveMonitors(scope)).map((monitor) => monitor.id);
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
  const monitorList = await liveMonitors(scope);
  const ids = monitorList.map((monitor) => monitor.id);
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
  const covered = new Set<string>();
  for (const row of aggregated) {
    add(row.day, Number(row.total), Number(row.up));
    covered.add(`${row.monitorId}|${row.day}`);
  }

  // Days with no aggregate row (not written yet, or the aggregator failed) are read from raw checks, only for the
  // (monitor, day) pairs that need it; nothing extra runs while the aggregates are complete.
  const [todayCounts, missing] = await Promise.all([
    monitorAggregationService.getCheckCountsForMonitors(ids, today, scope.now),
    monitorAggregationService.getRawCycleCountsForDays(missingAggregateDays(monitorList, covered, from, today), scope.now),
  ]);
  for (const counts of todayCounts.values()) add(today.toISOString().slice(0, 10), counts.totalChecks, counts.successfulChecks);
  for (const row of missing) add(row.day, row.total, row.up);

  return [...days]
    .filter(([, counts]) => counts.total > 0) // an all-maintenance day has an aggregate with no checks: no data, not 100%
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, counts]) => ({ date, ...counts }));
}
