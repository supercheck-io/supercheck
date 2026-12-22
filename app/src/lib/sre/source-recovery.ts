import { and, desc, eq, gt, gte, sql } from "drizzle-orm";

import { monitorResults, monitors, runs } from "@/db/schema";
import { liveMonitor, liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { db } from "@/utils/db";

// Written as ${monitors}.column: a single-table select drops the table name of a plain column, which is wrong inside a subquery.
const configuredLocations = sql`${monitors}.config->'locationConfig'->'locations'`;
/**
 * In a query on monitors: mirrors the worker's isMultiLocationEvaluation (several configured locations, or a latest cycle
 * with results from several regions, as the default regions give). Such a monitor's counters live on the monitor itself;
 * a single-location one's live on its latest result row.
 */
export const isMultiLocationMonitor = sql<boolean>`(coalesce(${monitors}.config->'locationConfig'->>'enabled' = 'true'
    and jsonb_typeof(${configuredLocations}) = 'array'
    and (select count(distinct l) from jsonb_array_elements_text(case when jsonb_typeof(${configuredLocations}) = 'array' then ${configuredLocations} else '[]'::jsonb end) l) > 1, false)
    or (select count(distinct g.location) from ${monitorResults} g
      where g.monitor_id = ${monitors}.id
        and g.execution_group_id = (select r.execution_group_id from ${monitorResults} r
          where r.monitor_id = ${monitors}.id order by r.checked_at desc limit 1)) > 1)`;

/**
 * When the source is already back up after this failure fired, the time it recovered.
 * Covers a failure processed after its recovery (a retry, or a queue backlog), and the sweep's lost-signal case.
 * Honours the recovery threshold N like the worker: a job's last N runs since the failure all passed; a monitor is
 * up since the failure with at least N passes in a row (the worker's own counter: the aggregated state for a
 * multi-location monitor, the latest result row otherwise).
 */
export async function sourceRecoveredSince(
  sourceType: "monitor" | "job",
  sourceId: string,
  firedAt: Date,
  recoveryThreshold?: number,
  executor: Pick<typeof db, "select"> = db,
): Promise<Date | null> {
  const needed = Math.max(1, Math.floor(recoveryThreshold ?? 1) || 1);
  // Compared in SQL: these are timestamps without time zone.
  if (sourceType === "monitor") {
    const [row] = await executor
      .select({ at: monitors.lastStatusChangeAt, config: monitors.config, multiLocation: isMultiLocationMonitor })
      .from(monitors)
      .where(and(eq(monitors.id, sourceId), liveMonitor(), eq(monitors.status, "up"), gt(monitors.lastStatusChangeAt, firedAt)))
      .limit(1);
    if (!row?.at || needed === 1) return row?.at ?? null;
    let passes: number;
    if (row.multiLocation) {
      const state = (row.config as { aggregatedAlertState?: { consecutiveSuccessCount?: unknown } } | null)?.aggregatedAlertState;
      // The stored count can predate this recovery (kept across a switch to one location and back), so it counts only
      // up to the check cycles actually run since the monitor came up.
      const [cycles] = await executor
        .select({ count: sql<number>`count(distinct coalesce(${monitorResults.executionGroupId}, ${monitorResults.id}::text))::int` })
        .from(monitorResults)
        .where(and(eq(monitorResults.monitorId, sourceId), gte(monitorResults.checkedAt, row.at)));
      passes = Math.min(typeof state?.consecutiveSuccessCount === "number" ? state.consecutiveSuccessCount : 0, cycles?.count ?? 0);
    } else {
      const [latest] = await executor
        .select({ passes: monitorResults.consecutiveSuccessCount })
        .from(monitorResults)
        .where(and(eq(monitorResults.monitorId, sourceId), gt(monitorResults.checkedAt, firedAt)))
        .orderBy(desc(monitorResults.checkedAt))
        .limit(1);
      passes = latest?.passes ?? 0;
    }
    return passes >= needed ? row.at : null;
  }
  const latest = await executor
    .select({ status: runs.status, at: runs.completedAt })
    .from(runs)
    .where(and(eq(runs.jobId, sourceId), liveRunOfLiveJob(runs.jobId), gt(runs.completedAt, firedAt)))
    .orderBy(desc(runs.completedAt))
    .limit(needed);
  // shortcut: a cancelled run inside the streak blocks this check (the worker skips it); the worker signal still resolves.
  return latest.length === needed && latest.every((run) => run.status === "passed") ? latest[0].at : null;
}
