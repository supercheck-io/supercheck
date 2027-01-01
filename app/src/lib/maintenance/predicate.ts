import { sql, type SQL } from "drizzle-orm";

import { maintenanceWindows } from "@/db/schema";
import { liveJob, liveMonitor } from "@/lib/deletion/visibility";
import { db } from "@/utils/db";

type Executor = Pick<typeof db, "execute">;

/**
 * The new version for any write to a window: strictly later than the stored one even within the same
 * millisecond, so the updated_at guard in unchanged() (windows.ts) always rejects a read taken before the write.
 */
export const nextVersion = sql`greatest(now(), date_trunc('milliseconds', ${maintenanceWindows.updatedAt}) + interval '1 millisecond')`;

/**
 * SQL that is true while a maintenance window, or a status-page scheduled maintenance, covers the monitor whose id
 * `monitorId` names at `at`. Windows match on their stored current occurrence only and never after its end. Same
 * rule as worker/src/monitor/maintenance.ts: keep them in step.
 * `at` is a Date, or SQL for a timestamptz when each outer row has its own time.
 * `monitorId` and `at` must not reference an outer table aliased `m`, `w`, `t`, `r`, `scm`, `ic` or `i`: inner aliases would shadow it.
 */
export function monitorInMaintenanceSql(monitorId: SQL, at: Date | SQL): SQL {
  const instant = at instanceof Date ? sql`${at.toISOString()}::timestamptz` : at;
  return sql`(
    EXISTS (
      SELECT 1 FROM maintenance_windows w
      JOIN monitors m ON m.project_id = w.project_id AND m.organization_id = w.organization_id
      WHERE m.id = ${monitorId}
        AND w.cancelled_at IS NULL
        AND w.occurrence_starts_at <= ${instant} AND w.occurrence_ends_at > ${instant}
        AND (
          w.scope = 'project'
          OR EXISTS (SELECT 1 FROM maintenance_window_targets t
            WHERE t.window_id = w.id AND t.target_type = 'monitor' AND t.target_id = m.id)
          OR EXISTS (SELECT 1 FROM maintenance_window_targets t
            JOIN sre_service_resources r ON r.service_id = t.target_id AND r.resource_type = 'monitor' AND r.resource_id = m.id
            WHERE t.window_id = w.id AND t.target_type = 'service')
        )
    )
    OR EXISTS (
      SELECT 1 FROM status_page_component_monitors scm
      JOIN incident_components ic ON ic.component_id = scm.component_id
      JOIN incidents i ON i.id = ic.incident_id
      WHERE scm.monitor_id = ${monitorId} AND i.status <> 'resolved'
        AND i.scheduled_for <= ${instant} AND i.scheduled_until > ${instant}
    )
  )`;
}

function firstFlag(result: unknown): boolean {
  const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows) ?? [];
  return (rows[0] as { held?: boolean } | undefined)?.held === true;
}

export async function isMonitorInMaintenance(monitorId: string, at: Date, executor: Executor = db): Promise<boolean> {
  return firstFlag(await executor.execute(sql`SELECT ${monitorInMaintenanceSql(sql`${monitorId}::uuid`, at)} AS held`));
}

/** The ids among `monitorIds` that maintenance covers at `at`, in one query (the badge on monitor lists). */
export async function monitorsInMaintenance(monitorIds: string[], at: Date, executor: Executor = db): Promise<Set<string>> {
  if (monitorIds.length === 0) return new Set();
  const result = await executor.execute(sql`
    SELECT listed.id FROM monitors listed
    WHERE listed.id IN (${sql.join(monitorIds.map((id) => sql`${id}::uuid`), sql`, `)})
      AND ${monitorInMaintenanceSql(sql`listed.id`, at)}
  `);
  const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows) ?? [];
  return new Set(rows.map((row) => (row as { id: string }).id));
}

/**
 * True while an automatically opened incident (one with a trigger alert) has any monitor in maintenance: a monitor
 * behind its alerts, a monitor listed as affected, or a monitor mapped to its primary or an affected service.
 * A declared incident has no trigger alert and is never held: a person opened it, so it pages.
 */
export async function isIncidentPagingSuppressed(incidentId: string, at: Date, executor: Executor = db): Promise<boolean> {
  const result = await executor.execute(sql`
    WITH inc AS (SELECT id, primary_service_id FROM sre_incidents WHERE id = ${incidentId}::uuid),
    mons AS (
      SELECT e.source_id AS monitor_id FROM sre_incident_alerts a
        JOIN sre_alert_events e ON e.id = a.alert_event_id AND e.source_type = 'monitor'
        WHERE a.incident_id = ${incidentId}::uuid AND a.role IN ('trigger', 'related')
      UNION SELECT r.resource_id FROM sre_incident_resources r
        WHERE r.incident_id = ${incidentId}::uuid AND r.resource_type = 'monitor'
      UNION SELECT sr.resource_id FROM sre_service_resources sr
        WHERE sr.resource_type = 'monitor' AND (
          sr.service_id IN (SELECT primary_service_id FROM inc)
          OR sr.service_id IN (SELECT r.resource_id FROM sre_incident_resources r WHERE r.incident_id = ${incidentId}::uuid AND r.resource_type = 'service')
        )
    )
    SELECT (
      EXISTS (SELECT 1 FROM sre_incident_alerts WHERE incident_id = ${incidentId}::uuid AND role = 'trigger')
      AND EXISTS (SELECT 1 FROM mons WHERE ${monitorInMaintenanceSql(sql`mons.monitor_id`, at)})
    ) AS held
  `);
  return firstFlag(result);
}

/**
 * On-call's rule: held only while maintenance covers every monitor that is failing (or, when none is failing any more,
 * every monitor behind the incident). A failing job, or an incident a person declared, is never held.
 * A paused, disabled or deleted monitor or job no longer counts, like in incidentChecksSwitchedOff
 * (lib/sre/incident-lifecycle.ts), which covers an incident that has no other check.
 */
export async function isIncidentFullyInMaintenance(incidentId: string, at: Date, executor: Executor = db): Promise<boolean> {
  const result = await executor.execute(sql`
    WITH alerts AS (
      SELECT e.source_type, e.source_id, e.status = 'firing' AS firing FROM sre_incident_alerts a
        JOIN sre_alert_events e ON e.id = a.alert_event_id
        WHERE a.incident_id = ${incidentId}::uuid AND a.role IN ('trigger', 'related')
          AND (e.source_type NOT IN ('monitor', 'job')
            OR (e.source_type = 'monitor' AND EXISTS (SELECT 1 FROM monitors on_m
              WHERE on_m.id = e.source_id AND on_m.status <> 'paused' AND on_m.enabled AND ${liveMonitor("on_m")}))
            OR (e.source_type = 'job' AND EXISTS (SELECT 1 FROM jobs on_j WHERE on_j.id = e.source_id AND ${liveJob("on_j")})))
    ), counted AS (SELECT * FROM alerts WHERE firing OR NOT EXISTS (SELECT 1 FROM alerts WHERE firing))
    SELECT (
      EXISTS (SELECT 1 FROM sre_incident_alerts WHERE incident_id = ${incidentId}::uuid AND role = 'trigger')
      AND EXISTS (SELECT 1 FROM counted)
      AND NOT EXISTS (SELECT 1 FROM counted WHERE source_type <> 'monitor' OR source_id IS NULL OR NOT ${monitorInMaintenanceSql(sql`counted.source_id`, at)})
    ) AS held
  `);
  return firstFlag(result);
}
