import { eq, sql } from "drizzle-orm";

import { notificationProviders, onCallSchedules, user, type EscalationStep, type onCallRuns } from "@/db/schema";
import { notInPendingOrganization } from "@/lib/deletion/visibility";
import type { SreSeverity } from "@/lib/sre/alert-severity";
import { db } from "@/utils/db";

import { resolveTarget } from "./engine";
import { pagingHeld } from "./held";
import { pageableChannel } from "./page-send";
import { hasOnCall, onCallIncluded } from "./plan";
import { incidentsToPage, newEnough, openedAt, policyInUseAt, policyJoins, severityPages } from "./still-needed";

type PolicyRef = { id: string; name: string };
/** `target` is the schedule, person or channel paged first; `person` is who is on call on that schedule now. `next`, only when asked for: who is paged when they do not answer. */
export type WhoIsPaged =
  | { paged: true; policy: PolicyRef; target: string; person?: string; next?: string }
  | { paged: false; reason: "not_in_plan" | "no_policy" }
  | { paged: false; reason: "severity_not_paged" | "nobody_reachable"; policy: PolicyRef };

async function targetName({ targetType, targetId }: Pick<EscalationStep, "targetType" | "targetId">) {
  const [row] = targetType === "schedule" ? await db.select({ name: onCallSchedules.name }).from(onCallSchedules).where(eq(onCallSchedules.id, targetId))
    : targetType === "user" ? await db.select({ name: user.name }).from(user).where(eq(user.id, targetId))
    : await db.select({ name: notificationProviders.name }).from(notificationProviders).where(eq(notificationProviders.id, targetId));
  return row?.name;
}

/** Who an incident opening now would page first, by the SQL that opens real pages. The caller must have proved the scope. Maintenance only delays a page, so it is not looked at. */
export async function whoIsPaged(scope: { organizationId: string; projectId: string }, severity: SreSeverity, serviceId?: string | null, withNext = false): Promise<WhoIsPaged> {
  if (!(await hasOnCall(scope.organizationId))) return { paged: false, reason: "not_in_plan" };
  const [row] = await db.execute<{ id: string; name: string; steps: EscalationStep[]; pages: boolean }>(sql`
    SELECT ep.id, ep.name, ep.steps, ${severityPages(sql`${severity}::text`)} AS pages
    FROM projects p JOIN organization o ON o.id = p.organization_id
    ${policyJoins(sql`p.id`, sql`${serviceId ?? null}::uuid`)}
    WHERE p.id = ${scope.projectId}::uuid AND p.organization_id = ${scope.organizationId}::uuid AND p.status <> 'deleted'
      AND ${notInPendingOrganization(sql`o.id`)} AND ${policyInUseAt(sql`now()`)}`);
  if (!row) return { paged: false, reason: "no_policy" };
  const policy = { id: row.id, name: row.name };
  if (!row.pages) return { paged: false, reason: "severity_not_paged", policy };
  let now = new Date();
  let first: Extract<WhoIsPaged, { paged: true }> | undefined;
  const paged: string[] = [];
  for (const step of row.steps) {
    // Comes after a step that pages whoever is on call: when there is nobody, there is no next person either.
    if (step.next && !first) continue;
    const { reachable, userId } = step.targetType === "channel"
      ? {
          // A later channel that cannot be read must not hide who is paged first.
          reachable: await pageableChannel(scope.organizationId, scope.projectId, step.targetId).catch((error: unknown) => { if (first) return null; throw error; }),
          userId: step.targetId,
        }
      : await resolveTarget(db, scope, step, now, paged);
    if (!reachable || !userId) continue;
    const target = await targetName(step);
    if (!target) continue;
    // The next page goes out after this wait: by then someone else may be on call.
    now = new Date(now.getTime() + step.waitMinutes * 60_000);
    // A later step can name the person or channel that was just paged.
    if (paged.includes(userId)) continue;
    const person = step.targetType === "schedule" ? await targetName({ targetType: "user", targetId: userId }) : undefined;
    if (first) return { ...first, next: person ?? target };
    first = { paged: true, policy, target, ...(person ? { person } : {}) };
    if (!withNext) return first;
    paged.push(userId);
  }
  return first ?? { paged: false, reason: "nobody_reachable", policy };
}

type Handled = "acknowledged" | "resolved" | "severity_lowered";
/** Why nobody was paged for an incident. `policy` is null when it was deleted since. `reopened`: someone may have been paged before it was reopened. */
export type NotPaged = { reopened?: true } & (
  | { reason: Handled | "not_in_plan" | "no_policy" | "too_old" | "maintenance" | "checks_off" }
  | { reason: "severity_not_paged"; severity: SreSeverity }
  | { reason: "opened_before_policy"; policy: PolicyRef }
  | { reason: "nobody_reachable"; policy: PolicyRef | null });

/** The timer opens a run within seconds. Handled later than this, something else kept the incident from paging. */
const RUN_STARTS_WITHIN = "1 minute";
const handledAt = sql.raw("least(i.acknowledged_at, i.renotify_stopped_at, CASE WHEN i.status = 'resolved' THEN coalesce(i.resolved_at, 'infinity') END)");
const handledBy = sql`CASE ${handledAt} WHEN i.acknowledged_at THEN 'acknowledged' WHEN i.renotify_stopped_at THEN 'severity_lowered' ELSE CASE WHEN i.status = 'resolved' THEN 'resolved' END END`;

/**
 * Why nobody was paged for this incident; null when someone was, may still be, or it is not known. `run` is its newest.
 * What is stored about the incident decides first. Today's settings count only when no run started in time: had they
 * been different then, one would have. The caller must have proved the scope.
 */
export async function whyNotPaged(incidentId: string, run?: typeof onCallRuns.$inferSelect): Promise<NotPaged | null> {
  const ofRun = run && (await whyRunPagedNobody(incidentId, run));
  if (ofRun !== undefined) return ofRun;
  const why = await whyNoRun(incidentId);
  return why && run ? { ...why, reopened: true } : why;
}

async function whyNoRun(incidentId: string): Promise<NotPaged | null> {
  const [row] = await db.execute<{ severity: SreSeverity; policy_id: string | null; name: string; linked: boolean; linked_first: boolean; started: boolean; in_time: boolean; pages: boolean; handled: Handled | null; handled_first: boolean | null; is_new: boolean; due: boolean; set_up: boolean; included: boolean }>(sql`
    SELECT i.severity, ep.id AS policy_id, ep.name, ${policyInUseAt(sql`'infinity'::timestamptz`)} AS linked, ${policyInUseAt(sql`coalesce(${handledAt}, 'infinity')`)} AS linked_first, ${policyInUseAt(openedAt)} AS in_time,
      ${severityPages(sql`i.severity`)} AS pages, ${handledBy} AS handled, ${handledAt} <= ${openedAt} + ${RUN_STARTS_WITHIN}::interval AS handled_first, ${newEnough} AS is_new,
      EXISTS (SELECT 1 ${incidentsToPage()} AND i.id = ${incidentId}::uuid) AS due,
      EXISTS (SELECT 1 FROM on_call_runs r WHERE r.incident_id = i.id AND r.opened_at = ${openedAt}) AS started,
      (EXISTS (SELECT 1 FROM escalation_policies x WHERE x.organization_id = i.organization_id) OR EXISTS (SELECT 1 FROM on_call_schedules x WHERE x.organization_id = i.organization_id)) AS set_up,
      ${onCallIncluded()} AS included
    FROM sre_incidents i JOIN organization o ON o.id = i.organization_id
    ${policyJoins(sql`i.project_id`, sql`i.primary_service_id`)}
    WHERE i.id = ${incidentId}::uuid`);
  // An organization that does not use on-call does not have to hear about it on every incident.
  // `started`: the timer opened a run a moment ago, after the caller looked for one.
  if (!row?.set_up || row.due || row.started) return null;
  // Without on-call in the plan no page was due, however soon someone took the incident.
  if (!row.included) return { reason: "not_in_plan" };
  if (row.handled && row.handled_first) return { reason: row.handled };
  if (!row.policy_id || !row.linked) return { reason: "no_policy" };
  // This policy came after the incident was handled, so it says nothing about then.
  if (row.handled && !row.linked_first) return { reason: row.handled };
  if (!row.in_time) return { reason: "opened_before_policy", policy: { id: row.policy_id, name: row.name } };
  // A lowered severity stops paging for good, whatever the severity is now.
  if (row.handled === "severity_lowered") return { reason: row.handled };
  if (!row.pages) return { reason: "severity_not_paged", severity: row.severity };
  if (row.handled) return { reason: row.handled };
  return row.is_new ? null : { reason: "too_old" };
}

/** Only what is on record counts: old pages are deleted, so a run without any may have paged someone. A phone that failed may have rung later. Undefined for a run from before the incident was reopened. */
async function whyRunPagedNobody(incidentId: string, run: typeof onCallRuns.$inferSelect): Promise<NotPaged | null | undefined> {
  const [row] = await db.execute<{ handled: Handled | null; passed: boolean; untouched: boolean; unreached: boolean | null; name: string | null; included: boolean }>(sql`
    SELECT ${handledBy} AS handled, ep.name,
      -- "Still working on this?" is a test message, not a page.
      r.position = 0 AND NOT EXISTS (SELECT 1 FROM on_call_deliveries d WHERE d.run_id = r.id AND d.kind <> 'test') AS untouched,
      EXISTS (SELECT 1 FROM sre_incident_timeline_events t WHERE t.incident_id = i.id AND t.created_at >= r.opened_at AND t.event_data->>'kind' = 'on_call' AND t.event_data->>'state' = 'passed') AS passed,
      r.status = 'exhausted' AND (SELECT bool_or(d.position = 0) AND bool_and(d.status = 'nobody' OR (d.status = 'failed' AND d.method <> 'push')) FROM on_call_deliveries d WHERE d.run_id = r.id AND d.kind = 'page') AS unreached,
      ${onCallIncluded()} AS included
    FROM on_call_runs r JOIN sre_incidents i ON i.id = r.incident_id JOIN organization o ON o.id = i.organization_id LEFT JOIN escalation_policies ep ON ep.id = r.policy_id
    WHERE r.id = ${run.id}::uuid AND r.opened_at = ${openedAt}`);
  if (!row) return undefined;
  // Someone chose a person by hand, and the record of that page may be deleted.
  if (row.passed) return null;
  if (row.unreached) return { reason: "nobody_reachable", policy: run.policyId && row.name ? { id: run.policyId, name: row.name } : null };
  if (!row.untouched) return null;
  if (row.handled) return { reason: row.handled };
  if (!row.included) return { reason: "not_in_plan" };
  const held = await pagingHeld(incidentId, new Date());
  return held && { reason: held };
}
