import { sql, type AnyColumn, type SQL } from "drizzle-orm";

import { sreIncidents, type onCallDeliveries } from "@/db/schema";
import { notInPendingOrganization } from "@/lib/deletion/visibility";

import { onCallIncluded } from "./plan";

/** The incident of run `r` is open, in the open period the run belongs to. */
const samePeriod = sql`(i.status <> 'resolved' AND coalesce(i.reopened_at, i.created_at) = r.opened_at)`;
/** The organization and the project of run `r` are there: nothing is sent for one that is being deleted. */
const stillThere = sql`(${notInPendingOrganization(sql`o.id`)} AND EXISTS (SELECT 1 FROM projects p WHERE p.id = r.project_id AND p.status <> 'deleted'))`;
/** Whether run `r` may ask "Still working on this?" and page again. Paging that is in progress does not look at the plan: it goes on when the plan ends. */
export const pagingOn = () => sql`(${stillThere} AND ${onCallIncluded()})`;

/**
 * True while the incident of run `r` still needs someone, in the open period the run belongs to. An exhausted run
 * counts: its message to the admins may still be on its way.
 */
export const stillNeeded = sql`(${samePeriod} AND i.acknowledged_at IS NULL AND i.renotify_stopped_at IS NULL AND r.status IN ('paging', 'exhausted') AND ${stillThere})`;

/** `runId` must not name a column of `r`: inside, that is the run itself. */
const runWhere = (runId: SQL, condition: SQL) => sql`EXISTS (
  SELECT 1 FROM on_call_runs r JOIN sre_incidents i ON i.id = r.incident_id JOIN organization o ON o.id = r.organization_id
  WHERE r.id = ${runId} AND ${condition})`;
/** Whether the run may still page. Not the same as sending now: a raised severity can bring a run back whose hold is too old. */
export const runOpen = (runId: SQL) => runWhere(runId, stillNeeded);
export const runStillNeeded = (runId: SQL) => runWhere(runId, sql`${stillNeeded} AND NOT ${expiredHold}`);

/** When the person who acknowledged incident `i` last did something with it, or anyone said "Still on it". Reads the timeline only after `since`. */
const activeSince = (since: SQL) => sql`greatest(i.acknowledged_at,
  (SELECT max(t.created_at) FROM sre_incident_timeline_events t WHERE t.incident_id = i.id AND t.created_at > ${since}
    AND (t.event_data->>'state' = 'still_on_it' OR (t.actor_type = 'user' AND t.actor_user_id = i.acknowledged_by_user_id))),
  (SELECT max(n.created_at) FROM sre_investigation_runs n WHERE n.incident_id = i.id AND n.created_by_user_id = i.acknowledged_by_user_id AND n.origin = 'manual'))`;
export const lastActive = activeSince(sql`i.acknowledged_at`);
const ASKED = sql`r.asked_at - interval '10 minutes'`;
/** Something happened since run `r` asked. Whoever is asked did nothing for half an hour, so ten minutes only make up for clocks that differ. */
export const answered = sql`(${activeSince(sql`greatest(i.acknowledged_at, ${ASKED})`)} > ${ASKED})`;
/** Until when run `r` waits for an answer: the whole first step after its question went out, by email or phone. One that nobody can deliver does not hold up paging. */
export const answerBy = sql`(coalesce((SELECT max(q.sent_at) FROM on_call_deliveries q WHERE q.run_id = r.id AND q.kind = 'test' AND q.created_at >= r.asked_at), r.asked_at + interval '3 minutes')
  + make_interval(mins => (r.steps->0->>'waitMinutes')::int))`;

/** "Still working on this?" is a test message that has a run: a kind of its own would mean replacing a constraint. */
export const isQuestion = (message: Pick<typeof onCallDeliveries.$inferSelect, "kind" | "runId">) => message.kind === "test" && message.runId !== null;
export const questionOpen = (runId: SQL) => runWhere(runId, sql`r.asked_at IS NOT NULL AND ${samePeriod} AND i.acknowledged_at IS NOT NULL AND i.renotify_stopped_at IS NULL AND ${pagingOn()} AND NOT ${answered}`);
/** Whether a message about a run is still to be sent, or to stay on a phone. */
export const messageNeeded = (kind: SQL | AnyColumn, runId: SQL, page = runOpen) => sql`(CASE WHEN ${kind} = 'test' THEN ${questionOpen(runId)} ELSE ${page(runId)} END)`;

/** Whether this person handed run `runId` to someone else and it did not come back to them. `since`: when they were paged, so an older one does not count. */
export const passedOn = (runId: SQL, userId: SQL, since: SQL) => sql`coalesce((SELECT t.actor_user_id = ${userId} AND t.event_data->>'assigneeUserId' <> ${userId}::text
  FROM sre_incident_timeline_events t JOIN on_call_runs pr ON pr.incident_id = t.incident_id
  WHERE pr.id = ${runId} AND t.event_data->>'state' = 'passed' AND t.created_at > ${since} AND (t.actor_user_id = ${userId} OR t.event_data->>'assigneeUserId' = ${userId}::text)
  ORDER BY t.created_at DESC LIMIT 1), false)`;
/** Since the newest page this person got for the run. */
export const passedOnNow = (runId: SQL, userId: SQL) => passedOn(runId, userId, sql`(SELECT max(pd.created_at) FROM on_call_deliveries pd WHERE pd.run_id = ${runId} AND pd.user_id = ${userId} AND pd.kind = 'page' AND pd.method <> 'call')`);

/** A phone rings for the step that is running, not for one that is over. `d` is the page, `r` its run. A page passed on before the first step has position 0 too. */
export const stepStillRuns = sql`(r.status = 'paging' AND d.position >= r.position - 1)`;

/** The page run of the outage an incident is in now, for a select on `sreIncidents` with a join. Null when none opened yet. Sent back to acknowledge that outage only. */
export const currentRunId = sql<string | null>`(SELECT r.id FROM on_call_runs r WHERE r.incident_id = ${sreIncidents.id} AND r.opened_at = coalesce(${sreIncidents.reopenedAt}, ${sreIncidents.createdAt}))`;

/** An incident older than this is not news, for example after a long outage of ours. Same as the reminders. */
export const MAX_AGE_DAYS = 2;

export const openedAt = sql.raw("coalesce(i.reopened_at, i.created_at)");

const raisedSince = (time: SQL) => sql`EXISTS (SELECT 1 FROM sre_incident_timeline_events t
        WHERE t.incident_id = i.id AND t.created_at > ${time} AND t.event_data->>'state' = 'incident_updated'
          AND t.event_data->'current'->>'severity' < t.event_data->'previous'->>'severity')`;

/** Someone raised the severity in this time. An old incident that turns serious is news again. */
export const raisedWithin = (interval: string) => raisedSince(sql`now() - ${interval}::interval`);

const fresh = (opened: SQL) => sql`(${opened} > now() - make_interval(days => ${MAX_AGE_DAYS}) OR ${raisedWithin(`${MAX_AGE_DAYS} days`)})`;
// A hold can end just before the cutoff and go unnoticed until the next minute's check.
export const runFresh = fresh(sql`coalesce(r.restarted_at, r.opened_at) + interval '2 minutes'`);

// A hold belongs to one step, so a short pause cannot shorten a later wait or repeat.
export const stepHeld = sql`EXISTS (SELECT 1 FROM sre_incident_timeline_events t
  WHERE t.incident_id = r.incident_id AND t.event_data->>'state' = 'paging_held'
    AND t.event_data->>'runId' = r.id::text AND t.event_data->>'position' = r.position::text
    AND NOT EXISTS (SELECT 1 FROM sre_incident_timeline_events p WHERE p.incident_id = t.incident_id
      AND p.event_data->>'state' = 'passed' AND p.created_at > t.created_at))`;

export const expiredHold = sql`(r.status = 'paging' AND NOT ${runFresh} AND ${stepHeld})`;

/** Run `r` stopped because its hold expired, and the severity rose after that: it pages again. The stop and its note are saved together, so with the same time. */
const raisedAfterHold = sql`(r.status = 'stopped' AND i.acknowledged_at IS NULL AND ${raisedSince(sql`r.ended_at`)}
        AND EXISTS (SELECT 1 FROM sre_incident_timeline_events h WHERE h.incident_id = i.id AND h.created_at = r.ended_at AND h.event_data->>'state' = 'hold_expired'))`;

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
export const newEnough = fresh(openedAt);

/** FROM and WHERE for every incident that should page and has no run in this open period, or one to start again. Also one that was acknowledged before the timer saw it, when its policy asks again. A plan that ends stops new pages; one in progress goes on. */
export const incidentsToPage = () => sql`
    FROM sre_incidents i
    JOIN organization o ON o.id = i.organization_id
    JOIN projects p ON p.id = i.project_id AND p.status <> 'deleted'
    ${policyJoins(sql`i.project_id`, sql`i.primary_service_id`)}
    WHERE i.status <> 'resolved' AND (i.acknowledged_at IS NULL OR ep.ask_again_minutes IS NOT NULL) AND i.renotify_stopped_at IS NULL
      AND ${notInPendingOrganization(sql`o.id`)} AND ${onCallIncluded()}
      AND ${policyInUseAt(openedAt)}
      AND ${severityPages(sql`i.severity`)}
      AND ${newEnough}
      AND NOT EXISTS (SELECT 1 FROM on_call_runs r WHERE r.incident_id = i.id AND r.opened_at = ${openedAt} AND NOT ${raisedAfterHold})`;
