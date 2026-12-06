import { and, eq, gte, sql } from "drizzle-orm";
import { db } from "@/utils/db";
import { monitorResults } from "@/db/schema";
import { excludeSupersededSyntheticResults } from "@/lib/monitor-result-filters";

export interface WindowStats {
  avgResponseMs: number | null;
  p95ResponseMs: number | null;
  successRate: number | null;
  checkCount: number;
}

const HOUR_MS = 3_600_000;

/** One window's aggregates, computed in the database so no result rows (or their `details` jsonb) are loaded. */
const windowColumns = (since: Date) => {
  const inWindow = sql`${monitorResults.checkedAt} >= ${since.toISOString()}::timestamptz`;
  const responseTimes = sql`array_agg(${monitorResults.responseTimeMs} ORDER BY ${monitorResults.responseTimeMs}) FILTER (WHERE ${inWindow} AND ${monitorResults.responseTimeMs} IS NOT NULL)`;
  return {
    count: sql<number>`count(*) FILTER (WHERE ${inWindow})::int`,
    up: sql<number>`count(*) FILTER (WHERE ${inWindow} AND ${monitorResults.status} = 'up')::int`,
    avg: sql<number | null>`(avg(${monitorResults.responseTimeMs}) FILTER (WHERE ${inWindow}))::float8`,
    // Sorted array indexed at floor(n * 0.95): the same p95 rule as before, from the response times alone.
    // A p95 of 0 falls back to the window's max, as the old `percentile || max` did.
    p95: sql<number | null>`COALESCE(NULLIF((${responseTimes})[floor(count(${monitorResults.responseTimeMs}) FILTER (WHERE ${inWindow}) * 0.95)::int + 1], 0), max(${monitorResults.responseTimeMs}) FILTER (WHERE ${inWindow}))`,
  };
};

const toStats = (count: number, up: number, avg: number | null, p95: number | null): WindowStats =>
  count === 0
    ? { avgResponseMs: null, p95ResponseMs: null, successRate: null, checkCount: 0 }
    : { avgResponseMs: avg, p95ResponseMs: p95, successRate: (up / count) * 100, checkCount: count };

/** Aggregates for the last 24 hours and 7 days of a monitor, in one pass over the 7-day rows. */
export async function getMonitorWindowStats(monitorId: string, now = new Date()) {
  const since24h = new Date(now.getTime() - 24 * HOUR_MS);
  const since7d = new Date(now.getTime() - 7 * 24 * HOUR_MS);
  const day = windowColumns(since24h);
  const week = windowColumns(since7d);
  const [row] = await db
    .select({
      dayCount: day.count, dayUp: day.up, dayAvg: day.avg, dayP95: day.p95,
      weekCount: week.count, weekUp: week.up, weekAvg: week.avg, weekP95: week.p95,
    })
    .from(monitorResults)
    .where(and(eq(monitorResults.monitorId, monitorId), gte(monitorResults.checkedAt, since7d), excludeSupersededSyntheticResults));
  return {
    stats24h: toStats(row?.dayCount ?? 0, row?.dayUp ?? 0, row?.dayAvg ?? null, row?.dayP95 ?? null),
    stats7d: toStats(row?.weekCount ?? 0, row?.weekUp ?? 0, row?.weekAvg ?? null, row?.weekP95 ?? null),
  };
}
