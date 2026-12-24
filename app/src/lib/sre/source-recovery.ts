import { and, desc, eq, gt, sql } from "drizzle-orm";

import { monitorCycles, monitorResults, monitors, runs } from "@/db/schema";
import { liveMonitor, liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { db } from "@/utils/db";

// Written as ${monitors}.column: a single-table select drops the table name of a plain column, which is wrong inside a subquery.
const configuredLocations = sql`${monitors}.config->'locationConfig'->'locations'`;
/**
 * In a query on monitors: mirrors the worker's isMultiLocationEvaluation (several configured locations, or several
 * expected in the check cycle, as the default regions give). The latest closed cycle decides, since the counters date from
 * it and an open one can still miss regions; without cycle records, the regions stored for the latest check do.
 * Such a monitor's counters live on the monitor itself; a single-location one's live on its latest result row.
 */
export const isMultiLocationMonitor = sql<boolean>`(coalesce(${monitors}.config->'locationConfig'->>'enabled' = 'true'
    and jsonb_typeof(${configuredLocations}) = 'array'
    and (select count(distinct l) from jsonb_array_elements_text(case when jsonb_typeof(${configuredLocations}) = 'array' then ${configuredLocations} else '[]'::jsonb end) l) > 1, false)
    or coalesce(
      (select jsonb_array_length(c.expected_locations) from ${monitorCycles} c
        where c.monitor_id = ${monitors}.id and c.status = 'closed' order by c.scheduled_for desc limit 1),
      (select count(distinct g.location) from ${monitorResults} g
        where g.monitor_id = ${monitors}.id
          and g.execution_group_id = (select r.execution_group_id from ${monitorResults} r
            where r.monitor_id = ${monitors}.id order by r.checked_at desc limit 1))) > 1)`;

/** The worker marks a check that never decided the monitor's status, because a newer one was judged first; it carries no valid counters. */
export const notSuperseded = (alias: "r" | "g") => sql.raw(`${alias}.details -> 'superseded' is distinct from 'true'::jsonb`);

/**
 * In a query on monitors that are up: how many times in a row the monitor has passed, by the worker's own counter.
 * A multi-location monitor's stored count can predate this recovery (kept across a switch to one location and back), so
 * it counts only up to the check cycles actually run since the monitor came up.
 */
export const monitorPassCount = sql<number>`(case when ${isMultiLocationMonitor}
    then least(coalesce((${monitors}.config->'aggregatedAlertState'->>'consecutiveSuccessCount')::float, 0),
      (select count(distinct coalesce(g.execution_group_id, g.id::text)) from ${monitorResults} g
        where g.monitor_id = ${monitors}.id and g.checked_at >= ${monitors}.last_status_change_at and ${notSuperseded("g")}))
    else coalesce((select r.consecutive_success_count from ${monitorResults} r
      where r.monitor_id = ${monitors}.id and ${notSuperseded("r")} order by r.checked_at desc limit 1), 0) end)::float`;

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
      .select({ at: monitors.lastStatusChangeAt, passes: monitorPassCount })
      .from(monitors)
      .where(and(eq(monitors.id, sourceId), liveMonitor(), eq(monitors.status, "up"), gt(monitors.lastStatusChangeAt, firedAt)))
      .limit(1);
    // One pass is what set the status to up.
    return row?.at && (needed === 1 || row.passes >= needed) ? row.at : null;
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
