import { and, desc, eq, exists, gte, inArray, isNull, lte, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  alertHistory,
  member,
  monitorResults,
  monitors,
  runs,
  sreAlertEvents,
  sreIncidentAlerts,
  sreIncidents,
  sreIncidentTimelineEvents,
  sreInvestigationRecommendations,
  sreInvestigationRuns,
  sreServices,
  user,
} from "@/db/schema";
import type { AuthContext } from "@/lib/auth-context";
import { liveMonitor } from "@/lib/deletion/visibility";
import { currentRunId } from "@/lib/on-call/still-needed";
import { checkColumns, checkFailure } from "@/lib/mobile/check";
import { withoutMarkdown } from "@/lib/mobile/plain";
import { getMobileRun } from "@/lib/mobile/run";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { runSaysNothingSql } from "@/lib/run-status-filter";
import { storedRootCause } from "@/lib/sre/evidence-brief-summary";
import { listAssignableUsers } from "@/lib/sre/incident-lifecycle";
import { listIncidentResources } from "@/lib/sre/incident-resources";
import { beforeReopen } from "@/lib/sre/incident-open-period";
import { getDisplayStatus } from "@/lib/sre/incident-status-display";
import { describeTimelineEvent } from "@/lib/sre/incident-timeline-format";
import { newestIncidentTimelineEvents } from "@/lib/sre/incident-timeline-query";
import { pagingGroups, timelineVisual } from "@/lib/sre/incident-timeline-visual";
import { loadTimelineRefs } from "@/lib/sre/timeline-refs";
import { listOpenLinkedStatusPageIncidents } from "@/lib/status-page-incident-core";
import { failStaleSreInvestigationRunsForIncident } from "@/sre/lib/stale-run-recovery";
import { db } from "@/utils/db";
import { listIncidentRunbooks } from "@/lib/sre/incident-runbooks";

const TIMELINE_LIMIT = 30;

/** The monitor or job whose failure opened the incident. */
async function incidentTrigger(incidentId: string) {
  const [alert] = await db
    .select({ type: sreAlertEvents.sourceType, sourceId: sreAlertEvents.sourceId, firedAt: sreIncidentAlerts.alertFiredAt, runId: alertHistory.runId })
    .from(sreIncidentAlerts)
    .innerJoin(sreAlertEvents, eq(sreAlertEvents.id, sreIncidentAlerts.alertEventId))
    .leftJoin(sreIncidentTimelineEvents, and(
      eq(sreIncidentTimelineEvents.incidentId, sreIncidentAlerts.incidentId),
      eq(sreIncidentTimelineEvents.eventType, "state_change"),
      sql`${sreIncidentTimelineEvents.eventData}->>'state' in ('created_from_alert_history', 'created_from_background_alert_triage')`,
    ))
    .leftJoin(alertHistory, and(
      eq(alertHistory.projectId, sreAlertEvents.projectId),
      eq(alertHistory.jobId, sreAlertEvents.sourceId),
      sql`${alertHistory.id}::text = ${sreIncidentTimelineEvents.eventData}->>'alertHistoryId'`,
    ))
    .where(and(eq(sreIncidentAlerts.incidentId, incidentId), eq(sreIncidentAlerts.role, "trigger")))
    .orderBy(sreIncidentAlerts.createdAt)
    .limit(1);
  return alert ?? null;
}

/** What the check saw when it failed: the error and, for a browser check, the screenshot. */
async function monitorEvidence(context: AuthContext, monitorId: string, openedAt: Date) {
  const [monitor] = await db
    .select({ id: monitors.id, name: monitors.name, type: monitors.type, status: monitors.status, since: monitors.lastStatusChangeAt, lastCheckAt: monitors.lastCheckAt })
    .from(monitors)
    .where(and(eq(monitors.id, monitorId), eq(monitors.projectId, context.project.id), eq(monitors.organizationId, context.organizationId), liveMonitor()))
    .limit(1);
  if (!monitor) return null;
  // The first failures come before the incident opens (the alert threshold), so look back a little, but not at an older outage.
  const [failed] = await db
    .select(checkColumns)
    .from(monitorResults)
    .where(and(eq(monitorResults.monitorId, monitorId), eq(monitorResults.isUp, false), lte(monitorResults.checkedAt, openedAt), gte(monitorResults.checkedAt, new Date(openedAt.getTime() - 60 * 60_000))))
    .orderBy(desc(monitorResults.checkedAt))
    .limit(1);
  if (!failed) return { monitor, failure: null };
  const { message, testTitle, screenshotUrl } = await checkFailure(failed);
  return {
    monitor,
    failure: { at: failed.at, location: failed.location, message, testTitle, screenshotUrl },
  };
}

/** The job's run that failed when the incident opened. */
async function jobEvidence(context: AuthContext, jobId: string, openedAt: Date, runId: string | null) {
  const [failed] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(
      eq(runs.jobId, jobId),
      eq(runs.projectId, context.project.id),
      inArray(runs.status, ["failed", "error"]),
      sql`NOT ${runSaysNothingSql()}`,
      runId ? eq(runs.id, runId) : and(
        lte(runs.completedAt, openedAt),
        gte(runs.completedAt, new Date(openedAt.getTime() - 60 * 60_000)),
      ),
    ))
    .orderBy(desc(runs.completedAt))
    .limit(1);
  const run = failed && (await getMobileRun(context, failed.id));
  // The incident shows why the run failed; its list of tests is on the run's own screen.
  return run ? { ...run, report: null } : null;
}

/** The newest AI investigation, so the app can wait for it or say that it failed. */
async function latestInvestigation(scope: { organizationId: string; projectId: string }, incidentId: string) {
  // A run whose process died would look busy for ever; the web page releases it on read too.
  await failStaleSreInvestigationRunsForIncident({ ...scope, incidentId }).catch(() => undefined);
  const [run] = await db
    .select({ id: sreInvestigationRuns.id, status: sreInvestigationRuns.status, createdAt: sreInvestigationRuns.createdAt, completedAt: sreInvestigationRuns.completedAt, state: sreInvestigationRuns.agentStateSnapshot })
    .from(sreInvestigationRuns)
    .where(and(
      eq(sreInvestigationRuns.incidentId, incidentId),
      eq(sreInvestigationRuns.organizationId, scope.organizationId),
      eq(sreInvestigationRuns.projectId, scope.projectId),
      eq(sreInvestigationRuns.agentType, "investigation"),
    ))
    .orderBy(desc(sreInvestigationRuns.createdAt))
    .limit(1);
  return run;
}

/** Everything the app's incident screen shows, or null when the project has no such incident. */
export async function getMobileIncident(context: AuthContext, incidentId: string) {
  const scope = { organizationId: context.organizationId, projectId: context.project.id };
  // Before the incident: a run that ends in between then still looks busy, never finished without its findings.
  const investigation = checkPermissionWithContext("sre_investigation", "view", context) ? await latestInvestigation(scope, incidentId) : undefined;
  const assignee = alias(user, "assignee");
  const acknowledger = alias(user, "acknowledger");
  const [incident] = await db
    .select({
      id: sreIncidents.id,
      number: sreIncidents.incidentNumber,
      title: sreIncidents.title,
      severity: sreIncidents.severity,
      status: sreIncidents.status,
      serviceName: sreServices.name,
      assigneeUserId: sreIncidents.assigneeUserId,
      assigneeName: assignee.name,
      acknowledgedAt: sreIncidents.acknowledgedAt,
      acknowledgedByUserId: sreIncidents.acknowledgedByUserId,
      acknowledgedByName: acknowledger.name,
      resolvedAt: sreIncidents.resolvedAt,
      resolutionSummary: sreIncidents.resolutionSummary,
      rootCause: sreIncidents.rootCauseSummary,
      confidence: sreIncidents.confidenceScore,
      createdAt: sreIncidents.createdAt,
      runId: currentRunId,
      reopenedAt: sreIncidents.reopenedAt,
    })
    .from(sreIncidents)
    .leftJoin(sreServices, eq(sreServices.id, sreIncidents.primaryServiceId))
    .leftJoin(assignee, eq(assignee.id, sreIncidents.assigneeUserId))
    // As on the timeline: no name of someone outside the organization.
    .leftJoin(acknowledger, and(eq(acknowledger.id, sreIncidents.acknowledgedByUserId), exists(db.select({ id: member.id }).from(member).where(and(eq(member.userId, acknowledger.id), eq(member.organizationId, sreIncidents.organizationId))))))
    .where(and(eq(sreIncidents.id, incidentId), eq(sreIncidents.organizationId, scope.organizationId), eq(sreIncidents.projectId, scope.projectId)))
    .limit(1);
  if (!incident) return null;

  const canUpdate = checkPermissionWithContext("sre_incident", "update", context);
  const [events, trigger, resources, suggestion, statusPageIncidents, people] = await Promise.all([
    newestIncidentTimelineEvents(incidentId),
    incidentTrigger(incidentId),
    listIncidentResources(scope, incidentId),
    db
      .select({ text: sreInvestigationRecommendations.recommendationText })
      .from(sreInvestigationRecommendations)
      .where(and(
        eq(sreInvestigationRecommendations.incidentId, incidentId),
        isNull(sreInvestigationRecommendations.supersededById),
        ne(sreInvestigationRecommendations.applicationStatus, "skipped"),
      ))
      .orderBy(desc(sreInvestigationRecommendations.createdAt))
      .limit(1),
    checkPermissionWithContext("status_page", "view", context) ? listOpenLinkedStatusPageIncidents(scope, incidentId) : [],
    canUpdate ? listAssignableUsers(scope.organizationId, scope.projectId) : [],
  ]);
  const recent = events.slice(-TIMELINE_LIMIT).reverse();
  const groups = pagingGroups(recent);
  const canViewMonitors = checkPermissionWithContext("monitor", "view", context);
  const sourceId = trigger?.sourceId;
  const [refs, monitor, run] = await Promise.all([
    loadTimelineRefs(db, { ...scope, rows: recent }),
    trigger?.type === "monitor" && sourceId && canViewMonitors ? monitorEvidence(context, sourceId, trigger.firedAt ?? incident.createdAt) : null,
    trigger?.type === "job" && sourceId && checkPermissionWithContext("job", "view", context) ? jobEvidence(context, sourceId, trigger.firedAt ?? incident.createdAt, trigger.runId) : null,
  ]);
  const actorIds = refs.users;
  const storedCause = storedRootCause(incident.rootCause);
  const rootCause = storedCause && withoutMarkdown(storedCause);
  const runbooks = await listIncidentRunbooks(scope, incidentId, { monitor: canViewMonitors, job: checkPermissionWithContext("job", "view", context) });
  return {
    runbooks,
    incident: {
      ...incident,
      displayStatus: getDisplayStatus(incident.status, incident.acknowledgedAt).value,
      /** What Acknowledge answers, as on Home. */
      openingAt: incident.reopenedAt ?? incident.createdAt,
      rootCause,
      // A confidence belongs to a root cause; without one it would describe nothing.
      confidence: rootCause && incident.confidence != null ? Number(incident.confidence) : null,
      suggestedFix: suggestion[0] ? withoutMarkdown(suggestion[0].text) : null,
    },
    investigation: investigation && !beforeReopen(incident, investigation)
      ? {
          id: investigation.id,
          status: investigation.status,
          /** It ran out of steps, so its answer did not become the incident's root cause. */
          partial: investigation.state?.stepLimitReached === true,
          errorCode: typeof investigation.state?.errorCode === "string" ? investigation.state.errorCode : null,
        }
      : null,
    trigger: { monitor: monitor?.monitor ?? null, failure: monitor?.failure ?? null, run },
    resources,
    timeline: recent.map((event) => ({
      id: event.id,
      at: event.createdAt,
      actor: event.actorUserId ? (actorIds?.[event.actorUserId] ?? null) : null,
      ...describeTimelineEvent(event, refs),
      ...timelineVisual(event),
      /** Paging lines that belong together: shown as one line that opens. */
      group: groups.get(event.id) ?? null,
    })),
    statusPageIncidents,
    people: people.map(({ id, name }) => ({ id, name })),
  };
}
