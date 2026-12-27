import { sql, type SQL } from "drizzle-orm";

import { notInPendingOrganization } from "@/lib/deletion/visibility";

import { onCallIncluded } from "./plan";

/**
 * True while the incident of run `r` still needs someone, in the open period the run belongs to. An exhausted run
 * counts: its message to the admins may still be on its way.
 */
export const stillNeeded = sql`(i.status <> 'resolved' AND i.acknowledged_at IS NULL AND i.renotify_stopped_at IS NULL
  AND coalesce(i.reopened_at, i.created_at) = r.opened_at AND r.status IN ('paging', 'exhausted')
  AND ${notInPendingOrganization(sql`o.id`)}
  AND EXISTS (SELECT 1 FROM projects p WHERE p.id = r.project_id AND p.status <> 'deleted'))`;

/** `runId` must not name a column of `r`: inside, that is the run itself. */
const runWhere = (runId: SQL, condition: SQL) => sql`EXISTS (
  SELECT 1 FROM on_call_runs r JOIN sre_incidents i ON i.id = r.incident_id JOIN organization o ON o.id = r.organization_id
  WHERE r.id = ${runId} AND ${condition})`;
/** Whether the run may still page. Not the same as sending now: a raised severity can bring a run back whose hold is too old. */
export const runOpen = (runId: SQL) => runWhere(runId, stillNeeded);
export const runStillNeeded = (runId: SQL) => runWhere(runId, sql`${stillNeeded} AND NOT ${expiredHold}`);

/** Whether this person handed run `runId` to someone else and it did not come back to them. `since`: when they were paged, so an older one does not count. */
export const passedOn = (runId: SQL, userId: SQL, since: SQL) => sql`coalesce((SELECT t.actor_user_id = ${userId} AND t.event_data->>'assigneeUserId' <> ${userId}::text
  FROM sre_incident_timeline_events t JOIN on_call_runs pr ON pr.incident_id = t.incident_id
  WHERE pr.id = ${runId} AND t.event_data->>'state' = 'passed' AND t.created_at > ${since} AND (t.actor_user_id = ${userId} OR t.event_data->>'assigneeUserId' = ${userId}::text)
  ORDER BY t.created_at DESC LIMIT 1), false)`;
/** Since the newest page this person got for the run. */
export const passedOnNow = (runId: SQL, userId: SQL) => passedOn(runId, userId, sql`(SELECT max(pd.created_at) FROM on_call_deliveries pd WHERE pd.run_id = ${runId} AND pd.user_id = ${userId} AND pd.kind = 'page' AND pd.method <> 'call')`);

/** A phone rings for the step that is running, not for one that is over. `d` is the page, `r` its run. A page passed on before the first step has position 0 too. */
export const stepStillRuns = sql`(r.status = 'paging' AND d.position >= r.position - 1)`;

/** An incident older than this is not news, for example after a long outage of ours. Same as the reminders. */
export const MAX_AGE_DAYS = 2;

export const openedAt = sql.raw("coalesce(i.reopened_at, i.created_at)");

/** Someone raised the severity in this time. An old incident that turns serious is news again. */
export const raisedWithin = (interval: string) => sql`EXISTS (SELECT 1 FROM sre_incident_timeline_events t
        WHERE t.incident_id = i.id AND t.created_at > now() - ${interval}::interval AND t.event_data->>'state' = 'incident_updated'
          AND t.event_data->'current'->>'severity' < t.event_data->'previous'->>'severity')`;

const fresh = (opened: SQL) => sql`(${opened} > now() - make_interval(days => ${MAX_AGE_DAYS}) OR ${raisedWithin(`${MAX_AGE_DAYS} days`)})`;
// A hold can end just before the cutoff and go unnoticed until the next minute's check.
export const runFresh = fresh(sql`r.opened_at + interval '2 minutes'`);

// A hold belongs to one step, so a short pause cannot shorten a later wait or repeat.
export const stepHeld = sql`EXISTS (SELECT 1 FROM sre_incident_timeline_events t
  WHERE t.incident_id = r.incident_id AND t.event_data->>'state' = 'paging_held'
    AND t.event_data->>'runId' = r.id::text AND t.event_data->>'position' = r.position::text
    AND NOT EXISTS (SELECT 1 FROM sre_incident_timeline_events p WHERE p.incident_id = t.incident_id
      AND p.event_data->>'state' = 'passed' AND p.created_at > t.created_at))`;

export const expiredHold = sql`(r.status = 'paging' AND NOT ${runFresh} AND ${stepHeld})`;

/** FROM and WHERE for every incident that should page and has no run in this open period. A plan that ends stops new pages; one in progress goes on. */
export const incidentsToPage = () => sql`
    FROM sre_incidents i
    JOIN organization o ON o.id = i.organization_id
    JOIN projects p ON p.id = i.project_id AND p.status <> 'deleted'
    LEFT JOIN notification_policies np ON np.project_id = i.project_id
    LEFT JOIN sre_services s ON s.id = i.primary_service_id AND s.project_id = i.project_id
    JOIN escalation_policies ep ON ep.id = coalesce(s.escalation_policy_id, np.escalation_policy_id) AND ep.project_id = i.project_id
    WHERE i.status <> 'resolved' AND i.acknowledged_at IS NULL AND i.renotify_stopped_at IS NULL
      AND ${notInPendingOrganization(sql`o.id`)} AND ${onCallIncluded()}
      AND CASE WHEN s.escalation_policy_id IS NOT NULL THEN s.escalation_policy_since ELSE np.escalation_policy_since END <= ${openedAt}
      AND i.severity = ANY(coalesce(np.page_severities, o.on_call_page_severities))
      AND ${fresh(openedAt)}
      AND NOT EXISTS (SELECT 1 FROM on_call_runs r WHERE r.incident_id = i.id AND r.opened_at = ${openedAt})`;
