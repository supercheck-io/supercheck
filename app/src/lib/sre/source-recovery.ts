import { and, eq, gt, sql, type SQL } from "drizzle-orm";

import { jobs, monitorCycles, monitorResults, monitors, runs } from "@/db/schema";
import { liveJob, liveMonitor } from "@/lib/deletion/visibility";
import { runSaysNothingSql } from "@/lib/run-status-filter";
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

// A routine pass must never move the recovery into a later, manually reopened period.
// The alert itself establishes a failure even if its run is no longer retained.
export const jobRecoveryAt = (firedAt: SQL, needed: SQL | number) => sql<string | null>`(
  select p.completed_at from ${runs} p
  where p.job_id = ${jobs}.id and p.status = 'passed'
    and p.completed_at > greatest(${firedAt}, (
      select max(completed_at) from ${runs}
      where job_id = ${jobs}.id and status in ('failed', 'error')
        and completed_at > ${firedAt} and not ${runSaysNothingSql()}
    ))
    -- A run that started before a newer one failed says nothing about that failure, however late it passes.
    and not exists (
      select 1 from ${runs}
      where job_id = ${jobs}.id and status in ('failed', 'error')
        and created_at > p.created_at and completed_at <= p.completed_at and not ${runSaysNothingSql()}
    )
  order by p.completed_at, p.id offset (${needed}::int - 1) limit 1
)`;

// One pass sets the status to up. For larger thresholds use the worker's pass counter,
// counting a regional group only once on older monitors without cycle evaluations.
export const monitorRecoveryAt = (needed: SQL | number) => sql<string | null>`(case
  when ${needed}::int = 1 then ${monitors}.last_status_change_at
  when ${isMultiLocationMonitor} then coalesce(
    (select (c.evaluation->>'observedAt')::timestamptz from ${monitorCycles} c
      where c.monitor_id = ${monitors}.id and c.status = 'closed'
        and (c.evaluation->>'observedAt')::timestamptz >= ${monitors}.last_status_change_at
        and (c.evaluation->'alertState'->>'consecutiveSuccessCount')::int = ${needed}
      order by c.scheduled_for limit 1),
    (select max(g.checked_at) from ${monitorResults} g
      left join ${monitorCycles} c on c.id = g.execution_group_id and c.monitor_id = g.monitor_id
      where g.monitor_id = ${monitors}.id and g.checked_at >= ${monitors}.last_status_change_at
        and ${notSuperseded("g")} and (c.id is null or c.status = 'closed')
      group by coalesce(g.execution_group_id, g.id::text)
      order by max(g.checked_at) offset (${needed}::int - 1) limit 1))
  else (select min(r.checked_at) from ${monitorResults} r
    where r.monitor_id = ${monitors}.id and r.checked_at >= ${monitors}.last_status_change_at
      and ${notSuperseded("r")} and r.consecutive_success_count = ${needed})
  end)`;

/** Recover a delayed failure or lost recovery signal only while the current streak still qualifies. */
export async function sourceRecoveredSince(
  sourceType: "monitor" | "job",
  sourceId: string,
  firedAt: Date,
  recoveryThreshold?: number,
  executor: Pick<typeof db, "select"> = db,
): Promise<Date | null> {
  const needed = Math.max(1, Math.floor(recoveryThreshold ?? 1) || 1);
  if (sourceType === "monitor") {
    const [row] = await executor
      .select({ at: monitorRecoveryAt(needed), passes: monitorPassCount })
      .from(monitors)
      .where(and(eq(monitors.id, sourceId), liveMonitor(), eq(monitors.status, "up"), gt(monitors.lastStatusChangeAt, firedAt)))
      .limit(1);
    return row?.at && (needed === 1 || row.passes >= needed) ? new Date(row.at) : null;
  }
  const [row] = await executor
    .select({ at: jobRecoveryAt(sql`${firedAt.toISOString()}::timestamptz`, needed) })
    .from(jobs)
    .where(and(eq(jobs.id, sourceId), liveJob()))
    .limit(1);
  return row?.at ? new Date(row.at) : null;
}
