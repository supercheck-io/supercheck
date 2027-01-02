import { and, desc, eq, exists, gt, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";

import { alertHistory, jobs, member, mobileAlerts, mobileDeliveries, mobileDevices, monitors, projects, runs, session, sreAlertEvents, sreIncidentAlerts, sreIncidents, sreIncidentTimelineEvents } from "@/db/schema";
import { liveJob, liveMonitor, notInPendingOrganization } from "@/lib/deletion/visibility";
import { incidentsEnabled } from "@/lib/incident-settings";
import { checkReceipts, deliverAlert, deliverIncidentPush, findRecipients, sendSignOutWarnings, type SentTicket } from "@/lib/mobile/push-deliver";
import { runSaysNothingSql } from "@/lib/run-status-filter";
import { db } from "@/utils/db";

/** A failure waits this long, so an incident that opens for it sends its own alert instead. */
const SETTLE_MS = 60_000;
/** Older failures are not news. Covers an app restart, not a long outage of the app itself. */
const LOOK_BACK_MS = 15 * 60_000;
const MAX_PER_SWEEP = 100;
const DAY_MS = 24 * 60 * 60_000;
const KEEP_ALERTS_MS = 7 * DAY_MS;
/** How long an alert that did not get through is still worth sending. */
const MISSED_MS = 60 * 60_000;
/** A phone nobody opened for long hears about its sign-out a week before, and every three days until then. */
const WARN_BEFORE_MS = 7 * DAY_MS;
const WARN_AGAIN_MS = 3 * DAY_MS;

/** Time a source may lose on sends that fail, so an outage of the push service (15 s each) does not keep a sweep busy for an hour. */
const MAX_FAILING_MS = 45_000;

/** One alert that fails must not stop the ones after it. Throws the first failure at the end, so the sweep still counts as failed. */
function separately() {
  let failed: { error: unknown } | undefined;
  let lost = 0;
  return {
    async run(send: () => Promise<unknown>) {
      const started = Date.now();
      try {
        await send();
      } catch (error) {
        failed ??= { error };
        lost += Date.now() - started;
        if (lost >= MAX_FAILING_MS) throw error;
      }
    },
    end() {
      if (failed) throw failed.error;
    },
  };
}

/** True when someone in the row's organization has a phone that can ring. */
const organizationHasPhone = (organizationId: typeof jobs.organizationId | typeof monitors.organizationId | typeof sreIncidents.organizationId) =>
  exists(
    db
      .select({ one: sql`1` })
      .from(mobileDevices)
      .innerJoin(member, eq(member.userId, mobileDevices.userId))
      .where(and(eq(member.organizationId, organizationId), isNotNull(mobileDevices.pushToken))),
  );

/** Jobs that started to fail, unless an incident already tells people. A job that keeps failing is told once. */
async function failedJobAlerts(now: Date): Promise<void> {
  const alerts = separately();
  let after: string | undefined;
  for (;;) {
    const failed = await db
      .select({ runId: runs.id, jobId: jobs.id, jobName: jobs.name, projectId: projects.id, projectName: projects.name, organizationId: projects.organizationId })
      .from(runs)
      .innerJoin(jobs, eq(jobs.id, runs.jobId))
      .innerJoin(projects, eq(projects.id, jobs.projectId))
      .where(and(
        after ? gt(runs.id, after) : undefined,
        gt(runs.completedAt, new Date(now.getTime() - LOOK_BACK_MS)),
        lt(runs.completedAt, new Date(now.getTime() - SETTLE_MS)),
        inArray(runs.status, ["failed", "error"]),
        sql`NOT ${runSaysNothingSql()}`,
        liveJob(),
        notInPendingOrganization(jobs.organizationId),
        organizationHasPhone(jobs.organizationId),
        // The run before this one, cancelled and interrupted ones aside, did not fail.
        sql`coalesce((
          SELECT prev.status FROM runs prev
          WHERE prev.job_id = ${runs.jobId} AND prev.created_at < ${runs.createdAt} AND prev.status IN ('passed', 'failed', 'error')
            AND NOT ${runSaysNothingSql(sql`prev.error_details`)}
          ORDER BY prev.created_at DESC LIMIT 1), 'passed') = 'passed'`,
        sql`NOT EXISTS (
          SELECT 1 FROM ${sreAlertEvents} e JOIN ${sreIncidentAlerts} a ON a.alert_event_id = e.id JOIN ${sreIncidents} i ON i.id = a.incident_id
          WHERE e.project_id = ${jobs.projectId} AND e.source_type = 'job' AND e.source_id = ${jobs.id} AND
            (i.status <> 'resolved' OR coalesce(a.alert_fired_at, e.fired_at) = ${runs.completedAt}
              OR EXISTS (SELECT 1 FROM ${sreIncidentTimelineEvents} t JOIN ${alertHistory} h ON h.id::text = t.event_data->>'alertHistoryId'
                WHERE t.incident_id = i.id AND h.project_id = e.project_id AND h.job_id = e.source_id AND h.run_id = ${runs.id})))`,
      ))
      .orderBy(runs.id)
      .limit(MAX_PER_SWEEP);
    for (const run of failed) {
      const scope = { organizationId: run.organizationId, projectId: run.projectId };
      await alerts.run(async () => deliverAlert(
        { kind: "job", event: "failed", projectId: run.projectId, targetId: run.runId, title: run.jobName, body: `Job failed in ${run.projectName}`, severity: null },
        `job:${run.runId}`,
        await findRecipients(scope, "job", undefined, now),
        true,
        now,
      ));
    }
    if (failed.length < MAX_PER_SWEEP) return alerts.end();
    after = failed[MAX_PER_SWEEP - 1].runId;
  }
}

/** Monitors that alert without opening incidents: the phone follows the alert the monitor already sent. */
async function monitorAlerts(now: Date): Promise<void> {
  const alerts = separately();
  let after: string | undefined;
  for (;;) {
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
        after ? gt(alertHistory.monitorId, after) : undefined,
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
    for (const row of rows) {
      if (incidentsEnabled(row.alertConfig)) continue;
      const scope = { organizationId: row.organizationId, projectId: row.projectId };
      await alerts.run(async () => deliverAlert(
        { kind: "monitor", event: "down", projectId: row.projectId, targetId: row.monitorId, title: row.name, body: `Down in ${row.projectName}`, severity: row.alertConfig?.incidentSeverity ?? "sev3" },
        // One alert per outage, not per reminder the monitor sends.
        `monitor:${row.monitorId}:${row.outageKey ?? row.alertId}`,
        await findRecipients(scope, "monitor", undefined, now),
        true,
        now,
      ));
    }
    if (rows.length < MAX_PER_SWEEP) return alerts.end();
    after = rows[MAX_PER_SWEEP - 1].monitorId;
  }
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

/** Replay openings missed during a queue outage and outstanding phones left by failed attempts. */
async function missedIncidents(now: Date) {
  const timeline = sreIncidentTimelineEvents;
  const active = and(
    sql`${sreIncidents.status} <> 'resolved'`,
    isNull(sreIncidents.acknowledgedAt),
    isNull(sreIncidents.renotifyStoppedAt),
    notInPendingOrganization(sreIncidents.organizationId),
  );
  const scope = {
    incidentId: sreIncidents.id, organizationId: sreIncidents.organizationId, projectId: sreIncidents.projectId,
    reopened: sreIncidents.reopenedAt,
  };
  const openings = await db.select({ ...scope, eventId: timeline.id, actorUserId: timeline.actorUserId })
    .from(timeline).innerJoin(sreIncidents, eq(sreIncidents.id, timeline.incidentId))
    .where(and(active, eq(timeline.eventType, "state_change"),
      // Recent ones only: a phone that has just signed in must not ring for last week's incidents.
      gt(timeline.createdAt, new Date(now.getTime() - MISSED_MS)),
      lt(timeline.createdAt, new Date(now.getTime() - SETTLE_MS)),
      organizationHasPhone(sreIncidents.organizationId),
      sql`((${sreIncidents.reopenedAt} is null and ${timeline.eventData}->>'state' in
        ('manual_incident_created', 'created_from_background_alert_triage', 'created_from_alert_history'))
        or (${timeline.eventData}->>'state' in ('reopened', 'failure_returned') and ${timeline.createdAt} = ${sreIncidents.reopenedAt}))`,
      sql`not exists (select 1 from ${mobileAlerts} m where m.project_id = ${sreIncidents.projectId}
        and m.target_id = ${sreIncidents.id} and m.kind = 'incident'
        and m.event = case when ${sreIncidents.reopenedAt} is null then 'created' else 'reopened' end
        and m.created_at >= coalesce(${sreIncidents.reopenedAt}, ${sreIncidents.createdAt}))`,
    ));
  const alerts = separately();
  for (const row of openings) {
    await alerts.run(() => deliverIncidentPush({ ...row, event: row.reopened ? "reopened" : "created", reopenedAt: row.reopened?.toISOString() ?? null }, now));
  }

  const pending = await db.selectDistinct({ ...scope, event: mobileAlerts.event, key: mobileAlerts.dedupeKey, userId: mobileAlerts.userId })
    .from(mobileDeliveries).innerJoin(mobileAlerts, eq(mobileAlerts.id, mobileDeliveries.alertId))
    .innerJoin(sreIncidents, and(eq(sreIncidents.id, mobileAlerts.targetId), eq(sreIncidents.projectId, mobileAlerts.projectId)))
    .where(and(active, eq(mobileAlerts.kind, "incident"), isNull(mobileDeliveries.sentAt), gt(mobileAlerts.createdAt, new Date(now.getTime() - MISSED_MS)),
      or(isNull(mobileDeliveries.leaseUntil), sql`${mobileDeliveries.leaseUntil} <= now()`),
      or(isNull(sreIncidents.reopenedAt), sql`${mobileAlerts.createdAt} >= ${sreIncidents.reopenedAt}`),
    ));
  for (const row of pending) {
    await alerts.run(() => deliverIncidentPush({
      ...row, reopenedAt: row.reopened?.toISOString() ?? null,
      eventId: row.key.slice(`incident:${row.incidentId}:${row.event}:`.length),
      assigneeUserId: row.userId, commanderUserId: row.userId,
    }, now, false, row.userId));
  }
  alerts.end();
}

/** Accepted batches keep their tickets even if another batch or the queue fails. */
async function dueReceipts(now: Date) {
  const rows = await db.select({ deviceId: mobileDeliveries.deviceId, ticketId: mobileDeliveries.ticketId, tokenHash: mobileDeliveries.tokenHash })
    .from(mobileDeliveries).where(and(
      isNotNull(mobileDeliveries.ticketId),
      lt(mobileDeliveries.sentAt, new Date(now.getTime() - 15 * 60_000)),
      gt(mobileDeliveries.sentAt, new Date(now.getTime() - DAY_MS)),
    ));
  if (!rows.length) return;
  const checked = await checkReceipts(rows.flatMap(({ deviceId, ticketId, tokenHash }) => ticketId && tokenHash ? [{ deviceId, ticketId, tokenHash }] : []));
  if (checked.length) await db.update(mobileDeliveries).set({ ticketId: null, tokenHash: null }).where(inArray(mobileDeliveries.ticketId, checked));
}

/** Runs every minute: failures no incident tells about, phones about to be signed out, and the end of the 7 days an alert is listed. */
export async function sweepMobileAlerts(now = new Date()): Promise<SentTicket[]> {
  await db.delete(mobileAlerts).where(lt(mobileAlerts.createdAt, new Date(now.getTime() - KEEP_ALERTS_MS)));
  const [phone] = await db.select({ id: mobileDevices.id }).from(mobileDevices).where(isNotNull(mobileDevices.pushToken)).limit(1);
  if (!phone) return [];
  // One failed source must not block the others.
  const results = await Promise.allSettled([signOutWarnings(now), missedIncidents(now), failedJobAlerts(now), monitorAlerts(now), dueReceipts(now)]);
  for (const result of results) if (result.status === "rejected") throw result.reason;
  return results[0].status === "fulfilled" ? results[0].value : [];
}
