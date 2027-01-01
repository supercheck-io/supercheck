import { db } from "@/utils/db";
import {
  statusPageComponentMonitors,
  monitorAggregates,
  monitors,
} from "@/db/schema";
import {
  and,
  eq,
  gte,
  inArray,
  lt,
  sql,
} from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import {
  combineMonitorDay,
  type MonitorDayCounts,
} from "@/lib/status-page-uptime";
import { monitorAggregationService } from "@/lib/monitor-aggregation-service";
import { liveMonitor } from "@/lib/deletion/visibility";
import { missingAggregateDays } from "@/lib/monitor-availability";

type ComponentForMetrics = {
  id: string;
  aggregationMethod: string;
  failureThreshold: number;
};

/**
 * Adds 90 days of combined uptime to each component, shared by the public page and the in-app preview.
 * Linked monitor names/ids/status are internal; only the aggregated metrics are returned.
 */
export async function withDailyMetrics<T extends ComponentForMetrics>(
  components: T[],
) {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const from = new Date(today);
  from.setUTCDate(from.getUTCDate() - 89);
  const componentIds = components.map((component) => component.id);
  const links =
    componentIds.length === 0
      ? []
      : await db
          .select({
            componentId: statusPageComponentMonitors.componentId,
            monitorId: statusPageComponentMonitors.monitorId,
            weight: statusPageComponentMonitors.weight,
          })
          .from(statusPageComponentMonitors)
          .where(inArray(statusPageComponentMonitors.componentId, componentIds));
  const linkedIds = [...new Set(links.map((link) => link.monitorId))];
  // A day's combined row, or its per-location rows when there is none. One grouped read: looking up the combined row
  // for each per-location row was slow, and two reads could straddle the nightly aggregation.
  const combinedOrAll = (column: PgColumn) =>
    sql<number>`coalesce(sum(${column}) filter (where ${monitorAggregates.location} is null), sum(${column}))::integer`;
  const stored = linkedIds.length
    ? await db
        .select({
          monitorId: monitorAggregates.monitorId,
          date: sql<string>`to_char(${monitorAggregates.periodStart} at time zone 'UTC', 'YYYY-MM-DD')`,
          totalChecks: combinedOrAll(monitorAggregates.totalChecks),
          successfulChecks: combinedOrAll(monitorAggregates.successfulChecks),
        })
        .from(monitorAggregates)
        .where(
          and(
            inArray(monitorAggregates.monitorId, linkedIds),
            eq(monitorAggregates.periodType, "daily"),
            gte(monitorAggregates.periodStart, from),
            lt(monitorAggregates.periodStart, today),
          ),
        )
        .groupBy(monitorAggregates.monitorId, monitorAggregates.periodStart)
        // A fixed order: monitors with the same uptime but another number of checks tie, and the first one is shown.
        .orderBy(monitorAggregates.monitorId, monitorAggregates.periodStart)
    : [];
  const covered = new Set(stored.map((row) => `${row.monitorId}|${row.date}`));
  const historical = stored.flatMap((row) =>
    links.filter((link) => link.monitorId === row.monitorId).map((link) => ({ ...link, ...row })),
  );
  // Today is not aggregated yet. Read it through the same check (cycle) counting as the aggregates, so a
  // 3-region monitor with one region down does not read 67% today and 100% on every earlier day.
  const now = new Date();
  // Completed hours come from the hourly aggregates; the rest is summarised in SQL. A constant number of
  // queries however many monitors the page links.
  const todayByMonitor = await monitorAggregationService.getCheckCountsForMonitors(
    linkedIds,
    today,
    now,
  );
  const todayKey = today.toISOString().slice(0, 10);
  const current = links.flatMap((link) => {
    const metrics = todayByMonitor.get(link.monitorId);
    return metrics && metrics.totalChecks > 0
      ? [{ ...link, date: todayKey, totalChecks: metrics.totalChecks, successfulChecks: metrics.successfulChecks }]
      : [];
  });
  // A day with no aggregate row (yesterday's is written after midnight, or the aggregator missed it) is read from
  // raw checks for just those (monitor, day) pairs, the way the monitor page fills a gap.
  const created = linkedIds.length
    ? await db.select({ id: monitors.id, createdAt: monitors.createdAt }).from(monitors).where(and(inArray(monitors.id, linkedIds), liveMonitor()))
    : [];
  const rawDays = await monitorAggregationService.getRawCycleCountsForDays(
    missingAggregateDays(created, covered, from, today),
    now,
  );
  const rawByMonitorDay = new Map(rawDays.map((row) => [`${row.monitorId}|${row.day}`, row]));
  const previous = links.flatMap((link) =>
    [...rawByMonitorDay.values()]
      .filter((row) => row.monitorId === link.monitorId && row.total > 0)
      .map((row) => ({ ...link, date: row.day, totalChecks: row.total, successfulChecks: row.up })),
  );
  const dailyMetrics = [...historical, ...previous, ...current];

  // Linked monitor names/ids/status are internal; only the aggregated metrics are public.
  const publicComponents = components.map(
    ({ aggregationMethod, failureThreshold, ...component }) => {
      const byDate = new Map<string, MonitorDayCounts[]>();
      for (const metric of dailyMetrics) {
        if (metric.componentId !== component.id) continue;
        const day = byDate.get(metric.date) ?? [];
        day.push(metric);
        byDate.set(metric.date, day);
      }
      return {
        ...component,
        // Linked monitors set this component's status and bars; without any, bars come from status updates.
        monitored: links.some((link) => link.componentId === component.id),
        dailyMetrics: [...byDate].map(([date, monitors]) => ({
          date,
          ...combineMonitorDay(monitors, aggregationMethod, failureThreshold),
        })),
      };
    },
  );
  return publicComponents;
}
