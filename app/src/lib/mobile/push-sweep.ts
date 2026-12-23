import { and, desc, eq, exists, gt, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";

import { alertHistory, jobs, member, mobileAlerts, mobileDevices, monitors, projects, runs, session, sreAlertEvents, sreIncidentAlerts, sreIncidents } from "@/db/schema";
import { liveJob, liveMonitor, notInPendingOrganization } from "@/lib/deletion/visibility";
import { incidentsEnabled } from "@/lib/incident-settings";
import { deliverAlert, findRecipients, sendSignOutWarnings, type SentTicket } from "@/lib/mobile/push-deliver";
import { RUN_CANCELLATION_MARKER } from "@/lib/run-cancellation-marker";
import { runCancelledSql } from "@/lib/run-status-filter";
import { db } from "@/utils/db";

/** A failure waits this long, so an incident that opens for it sends its own alert instead. */
const SETTLE_MS = 60_000;
/** Older failures are not news. Covers an app restart, not a long outage of the app itself. */
const LOOK_BACK_MS = 15 * 60_000;
const MAX_PER_SWEEP = 100;
const DAY_MS = 24 * 60 * 60_000;
const KEEP_ALERTS_MS = 7 * DAY_MS;
/** A phone nobody opened for long hears about its sign-out a week before, and every three days until then. */
const WARN_BEFORE_MS = 7 * DAY_MS;
const WARN_AGAIN_MS = 3 * DAY_MS;

/** True when someone in the row's organization has a phone that can ring. */
const organizationHasPhone = (organizationId: typeof jobs.organizationId | typeof monitors.organizationId) =>
  exists(
    db
      .select({ one: sql`1` })
      .from(mobileDevices)
      .innerJoin(member, eq(member.userId, mobileDevices.userId))
      .where(and(eq(member.organizationId, organizationId), isNotNull(mobileDevices.pushToken))),
  );

/** Jobs that started to fail, unless an incident already tells people. A job that keeps failing is told once. */
async function failedJobAlerts(now: Date): Promise<SentTicket[]> {
  const failed = await db
    .select({ runId: runs.id, jobId: jobs.id, jobName: jobs.name, projectId: projects.id, projectName: projects.name, organizationId: projects.organizationId })
    .from(runs)
    .innerJoin(jobs, eq(jobs.id, runs.jobId))
    .innerJoin(projects, eq(projects.id, jobs.projectId))
    .where(and(
      gt(runs.completedAt, new Date(now.getTime() - LOOK_BACK_MS)),
      lt(runs.completedAt, new Date(now.getTime() - SETTLE_MS)),
      inArray(runs.status, ["failed", "error"]),
      sql`NOT ${runCancelledSql}`,
      liveJob(),
      notInPendingOrganization(jobs.organizationId),
      organizationHasPhone(jobs.organizationId),
      // The run before this one, cancelled ones aside, did not fail.
      sql`coalesce((
        SELECT prev.status FROM runs prev
        WHERE prev.job_id = ${runs.jobId} AND prev.created_at < ${runs.createdAt} AND prev.status IN ('passed', 'failed', 'error')
          AND NOT (prev.status = 'error' AND prev.error_details IS NOT DISTINCT FROM ${RUN_CANCELLATION_MARKER})
        ORDER BY prev.created_at DESC LIMIT 1), 'passed') = 'passed'`,
      sql`NOT EXISTS (
        SELECT 1 FROM ${sreAlertEvents} e JOIN ${sreIncidentAlerts} a ON a.alert_event_id = e.id JOIN ${sreIncidents} i ON i.id = a.incident_id
        WHERE e.project_id = ${jobs.projectId} AND e.source_type = 'job' AND e.source_id = ${jobs.id} AND i.status <> 'resolved')`,
      sql`NOT EXISTS (SELECT 1 FROM ${mobileAlerts} m WHERE m.kind = 'job' AND m.project_id = ${jobs.projectId} AND m.target_id = ${runs.id} AND m.pushed_at IS NOT NULL)`,
    ))
    .orderBy(runs.completedAt)
    .limit(MAX_PER_SWEEP);
  const sent: SentTicket[] = [];
  for (const run of failed) {
    const scope = { organizationId: run.organizationId, projectId: run.projectId };
    sent.push(...(await deliverAlert(
      { kind: "job", event: "failed", projectId: run.projectId, targetId: run.runId, title: run.jobName, body: `Job failed in ${run.projectName}`, severity: null },
      `job:${run.runId}`,
      await findRecipients(scope, "job", undefined, now),
      true,
      now,
    )));
  }
  return sent;
}

/** Monitors that alert without opening incidents: the phone follows the alert the monitor already sent. */
async function monitorAlerts(now: Date): Promise<SentTicket[]> {
  const rows = await db
    .selectDistinctOn([alertHistory.monitorId], {
      monitorId: monitors.id,
      name: monitors.name,
      alertConfig: monitors.alertConfig,
      outageKey: alertHistory.outageKey,
      alertId: alertHistory.id,
      projectId: projects.id,
      projectName: projects.name,
      organizationId: projects.organizationId,
    })
    .from(alertHistory)
    .innerJoin(monitors, eq(monitors.id, alertHistory.monitorId))
    .innerJoin(projects, eq(projects.id, monitors.projectId))
    .where(and(
      gt(alertHistory.sentAt, new Date(now.getTime() - LOOK_BACK_MS)),
      eq(alertHistory.type, "monitor_failure"),
      // Back up already: nothing to act on.
      eq(monitors.status, "down"),
      liveMonitor(),
      notInPendingOrganization(monitors.organizationId),
      organizationHasPhone(monitors.organizationId),
    ))
    .orderBy(alertHistory.monitorId, desc(alertHistory.sentAt))
    .limit(MAX_PER_SWEEP);
  const sent: SentTicket[] = [];
  for (const row of rows) {
    if (incidentsEnabled(row.alertConfig)) continue;
    const scope = { organizationId: row.organizationId, projectId: row.projectId };
    sent.push(...(await deliverAlert(
      { kind: "monitor", event: "down", projectId: row.projectId, targetId: row.monitorId, title: row.name, body: `Down in ${row.projectName}`, severity: row.alertConfig?.incidentSeverity ?? "sev3" },
      // One alert per outage, not per reminder the monitor sends.
      `monitor:${row.monitorId}:${row.outageKey ?? row.alertId}`,
      await findRecipients(scope, "monitor", undefined, now),
      true,
      now,
    )));
  }
  return sent;
}

/** Someone who only reads the notifications never opens the app, and would stop getting them without a word. */
async function signOutWarnings(now: Date): Promise<SentTicket[]> {
  const rows = await db
    .select({ device: mobileDevices, expiresAt: session.expiresAt })
    .from(mobileDevices)
    .innerJoin(session, eq(session.id, mobileDevices.sessionId))
    .where(and(
      isNotNull(mobileDevices.pushToken),
      gt(session.expiresAt, now),
      lt(session.expiresAt, new Date(now.getTime() + WARN_BEFORE_MS)),
      or(isNull(mobileDevices.signOutWarnedAt), lt(mobileDevices.signOutWarnedAt, new Date(now.getTime() - WARN_AGAIN_MS))),
    ))
    .orderBy(session.expiresAt)
    .limit(MAX_PER_SWEEP);
  return sendSignOutWarnings(rows.flatMap(({ device, expiresAt }) => (device.pushToken ? [{ device: { ...device, pushToken: device.pushToken }, expiresAt }] : [])), now);
}

/** Runs every minute: failures no incident tells about, phones about to be signed out, and the end of the 7 days an alert is listed. */
export async function sweepMobileAlerts(now = new Date()): Promise<SentTicket[]> {
  await db.delete(mobileAlerts).where(lt(mobileAlerts.createdAt, new Date(now.getTime() - KEEP_ALERTS_MS)));
  const [phone] = await db.select({ id: mobileDevices.id }).from(mobileDevices).where(isNotNull(mobileDevices.pushToken)).limit(1);
  if (!phone) return [];
  return [...(await failedJobAlerts(now)), ...(await monitorAlerts(now)), ...(await signOutWarnings(now))];
}
