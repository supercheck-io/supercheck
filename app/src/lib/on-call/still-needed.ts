import { sql, type SQL } from "drizzle-orm";

import { notInPendingOrganization } from "@/lib/deletion/visibility";

/**
 * True while the incident of run `r` still needs someone, in the open period the run belongs to. An exhausted run
 * counts: its message to the admins may still be on its way.
 */
export const stillNeeded = sql`(i.status <> 'resolved' AND i.acknowledged_at IS NULL AND i.renotify_stopped_at IS NULL
  AND coalesce(i.reopened_at, i.created_at) = r.opened_at AND r.status IN ('paging', 'exhausted')
  AND ${notInPendingOrganization(sql`o.id`)}
  AND EXISTS (SELECT 1 FROM projects p WHERE p.id = r.project_id AND p.status <> 'deleted'))`;

export const runStillNeeded = (runId: SQL) => sql`EXISTS (
  SELECT 1 FROM on_call_runs r JOIN sre_incidents i ON i.id = r.incident_id JOIN organization o ON o.id = r.organization_id
  WHERE r.id = ${runId} AND ${stillNeeded})`;

/** A phone rings for the step that is running, not for one that is over. `d` is the page, `r` its run. A page passed on before the first step has position 0 too. */
export const stepStillRuns = sql`(r.status = 'paging' AND d.position >= r.position - 1)`;

/** An incident older than this is not news, for example after a long outage of ours. Same as the reminders. */
export const MAX_AGE_DAYS = 2;

export const openedAt = sql.raw("coalesce(i.reopened_at, i.created_at)");

/** Someone raised the severity in this time. An old incident that turns serious is news again. */
export const raisedWithin = (interval: string) => sql`EXISTS (SELECT 1 FROM sre_incident_timeline_events t
        WHERE t.incident_id = i.id AND t.created_at > now() - ${interval}::interval AND t.event_data->>'state' = 'incident_updated'
          AND t.event_data->'current'->>'severity' < t.event_data->'previous'->>'severity')`;

/** Which policy pages, for real incidents and for who-is-paged.ts: the service's own (`s`) before the project's (`np`). `ep` is null when none does. */
export const policyJoins = (projectId: SQL, serviceId: SQL) => sql`
    LEFT JOIN notification_policies np ON np.project_id = ${projectId}
    LEFT JOIN sre_services s ON s.id = ${serviceId} AND s.project_id = ${projectId}
    LEFT JOIN escalation_policies ep ON ep.id = coalesce(s.escalation_policy_id, np.escalation_policy_id) AND ep.project_id = ${projectId}`;
/** The policy was in use at that time. Null, so not true, when it was never switched on. */
export const policyInUseAt = (time: SQL) => sql`(ep.id IS NOT NULL AND CASE WHEN s.escalation_policy_id IS NOT NULL THEN s.escalation_policy_since ELSE np.escalation_policy_since END <= ${time})`;
/** The project's own severities, or else the organization's default, whichever policy is used. */
export const severityPages = (severity: SQL) => sql`(${severity} = ANY(coalesce(np.page_severities, o.on_call_page_severities)))`;

/** Young enough to start paging. */
export const newEnough = sql`(${openedAt} > now() - make_interval(days => ${MAX_AGE_DAYS}) OR ${raisedWithin(`${MAX_AGE_DAYS} days`)})`;

/** FROM and WHERE for every incident that should page and has no run in this open period. */
export const incidentsToPage = sql`
    FROM sre_incidents i
    JOIN organization o ON o.id = i.organization_id
    JOIN projects p ON p.id = i.project_id AND p.status <> 'deleted'
    ${policyJoins(sql`i.project_id`, sql`i.primary_service_id`)}
    WHERE i.status <> 'resolved' AND i.acknowledged_at IS NULL AND i.renotify_stopped_at IS NULL
      AND ${notInPendingOrganization(sql`o.id`)}
      AND ${policyInUseAt(openedAt)}
      AND ${severityPages(sql`i.severity`)}
      AND ${newEnough}
      AND NOT EXISTS (SELECT 1 FROM on_call_runs r WHERE r.incident_id = i.id AND r.opened_at = ${openedAt})`;
