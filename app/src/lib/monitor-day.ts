import { and, eq, inArray } from "drizzle-orm";

import { monitors } from "@/db/schema";
import { liveMonitor } from "@/lib/deletion/visibility";
import { listMaintenanceSpansOfMonitors, type MaintenanceSpan } from "@/lib/maintenance/monitor-spans";
import { monitorAggregationService } from "@/lib/monitor-aggregation-service";
import { db } from "@/utils/db";

const HOUR_MS = 3_600_000;
const HOURS = 24;

/** `partial`: some checks of the hour failed, not all. Only with the `partial` option. */
export type DayBar = "up" | "partial" | "down" | "maintenance" | "none";
export type MonitorDay = {
  id: string;
  /** Percent of the last 24 hours, counted as on the monitor's own page. Null without a check. */
  uptime: number | null;
  checks: number;
  failed: number;
  avgResponseMs: number | null;
  /** One per hour, oldest first; the last one is the hour now. */
  bars: DayBar[];
};

/**
 * The last 24 hours of several monitors, for the small bars in a list. A fixed number of queries for all of them. Counts
 * follow the monitor page (one check per cycle, maintenance left out). Monitors outside the project are left out.
 * An hour with any failed check is `down`; with `partial`, only an hour in which every check failed is.
 */
export async function getMonitorDays(scope: { organizationId: string; projectId: string }, monitorIds: string[], now = new Date(), options: { partial?: boolean } = {}): Promise<MonitorDay[]> {
  if (!monitorIds.length) return [];
  const rows = await db
    .select({ id: monitors.id })
    .from(monitors)
    .where(and(inArray(monitors.id, monitorIds), eq(monitors.projectId, scope.projectId), eq(monitors.organizationId, scope.organizationId), liveMonitor()));
  const ids = rows.map((row) => row.id);
  const from = now.getTime() - HOURS * HOUR_MS;
  const [counts, maintenance] = await Promise.all([
    monitorAggregationService.getHourlyCheckCountsForMonitors(ids, new Date(from), now),
    // Without them the bars still show what was checked.
    listMaintenanceSpansOfMonitors({ ...scope, monitorIds: ids }, from, now.getTime()).catch((error: unknown) => {
      console.error("Could not read maintenance of the monitor list:", error instanceof Error ? error.name : "Unknown error");
      return new Map<string, MaintenanceSpan[]>();
    }),
  ]);
  // Clock hours, so an hour is one stored row. The 24 hours touch 25 of them: the oldest bar also holds what is left of the first.
  const first = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS - (HOURS - 1) * HOUR_MS;
  return ids.map((id) => {
    const { hours, avgResponseMs } = counts.get(id)!;
    const spans = maintenance.get(id) ?? [];
    let checks = 0;
    let up = 0;
    const totals = Array.from({ length: HOURS }, () => ({ total: 0, up: 0 }));
    for (const [hour, count] of hours) {
      checks += count.total;
      up += count.up;
      const bar = totals[Math.max(0, (hour - first) / HOUR_MS)]!;
      bar.total += count.total;
      bar.up += count.up;
    }
    const bars = totals.map((count, index): DayBar => {
      const start = first + index * HOUR_MS;
      // A failed check first: checks during maintenance are not counted, so this one failed outside it.
      if (count.up < count.total) return options.partial && count.up > 0 ? "partial" : "down";
      // Checked outside the maintenance and never failed: up, as on the monitor's page.
      if (count.total) return "up";
      if (spans.some((span) => span.start < start + HOUR_MS && span.end > (index ? start : from))) return "maintenance";
      return "none";
    });
    return { id, uptime: checks ? (up / checks) * 100 : null, checks, failed: checks - up, avgResponseMs, bars };
  });
}
