import { liveJob, liveMonitor, notInPendingOrganization } from "@/lib/deletion/visibility";
import { and, eq, gte, isNotNull, isNull, lt, ne, not, or, sql, type SQL } from "drizzle-orm";

import { alertHistory, jobs, monitorResults, monitors, runs, sreAlertEvents, sreIncidentAlerts, sreIncidentTimelineEvents, sreIncidents, sreInvestigationRuns } from "@/db/schema";
import { createLogger } from "@/lib/logger/index";
import { runSaysNothingSql } from "@/lib/run-status-filter";
import { incidentHasFailingCheck, openedByAlert, recoverableTrigger, recoveryInCurrentOpenPeriod } from "@/lib/sre/incident-lifecycle";
import { isMultiLocationMonitor, jobRecoveryAt, monitorRecoveryAt, notSuperseded, sourceRecoveredSince } from "@/lib/sre/source-recovery";
import { isSreBackgroundAlertTriageEnabled } from "@/sre/lib/feature-gates";
import {
  announceNewIncident,
  handleSourceRecovery,
  startAutomaticIncidentTriage,
} from "@/sre/lib/background-alert-triage";
import { STALE_RUN_AFTER_MS, failStaleSreInvestigationRunsForIncident, failStaleSreRuns } from "@/sre/lib/stale-run-recovery";
import { enqueueSreAlertTriageJob, enqueueSreSourceFailure } from "@/sre/lib/background-alert-triage-queue";
import { isMonitorInMaintenance, monitorInMaintenanceSql } from "@/lib/maintenance/predicate";
import { db } from "@/utils/db";
import { failureSignalInFlight, relayControlPlaneSignals } from "./control-plane-signal-relay";

const logger = createLogger({ module: "sre-incident-sweep" }) as {
  warn: (data: unknown, message?: string) => void;
  error: (data: unknown, message?: string) => void;
};

// Per branch and tick. Candidates are filtered in SQL and picked in random order, so ones a gate keeps refusing
// (billing, AI config, org cap) cannot permanently crowd out the rest.
const BATCH = 25;
// Wall-clock budget per tick (the job lock is 120 s), split so slow recovery work cannot starve re-triage;
// remaining candidates wait for the next tick.
const TICK_BUDGET_MS = 60_000;
// Only recent incidents are swept: a first deploy or a long outage must not mass-resolve, and so mass-notify,
// months-old incidents (those are left for their owners), and re-triage must not spend credits on old ones.
const RECOVERY_MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;
// Only recent incidents are re-triaged: a late-enabled gate must not spend AI credits on old ones.
const RETRIAGE_MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;

// Alerts older than the grace are past the worker's own enqueue retries (seconds); older than the window are left
// alone. Short on purpose: a worker that cannot reach the queue (monitor-control) relies on this sweep for every alert row.
const MISSED_ALERT_GRACE_MS = 60 * 1000;
const MISSED_ALERT_MAX_AGE_MS = 2 * 60 * 60 * 1000;
// Per project, so one noisy project cannot crowd out the rest.
const MISSED_ALERT_PER_PROJECT = 10;
// Unsignalled failures: the wait before the sweep signals a check itself, and how often an open incident of a continuing
// outage is refreshed (one repeat alert) so the recovery reconcile, which only looks back RECOVERY_MAX_AGE_MS, still sees it.
const SIGNAL_GRACE_MS = 30_000;
const INCIDENT_REFRESH_MS = 24 * 60 * 60 * 1000;
const MISSED_ALERT_TYPES = ["monitor_failure", "job_failed", "job_timeout", "ssl_expiring"];

// An incident's first message: past the grace its alert job no longer runs, past the window the news is too old to send.
const ANNOUNCE_GRACE_MS = 2 * 60 * 1000;
const ANNOUNCE_MAX_AGE_MS = 2 * 60 * 60 * 1000;

type AlertConfig = { autoResolveIncident?: boolean; recoveryThreshold?: number } | null;
type SourceType = "monitor" | "job";

/**
 * Safety net for two signals that can be lost: the worker's recovery enqueue (Redis down for all retries)
 * and a detached AI triage or investigation run killed by an app restart (such runs are failed as stale_run). Runs on the incident re-notify tick; a
 * transaction advisory lock makes a second replica skip the tick. The lock holds one pooled connection, so the
 * tick stops at a wall-clock budget well under the 120 s job lock instead of running unbounded.
 */
export async function sweepSreIncidents(now = new Date()) {
  if (!isSreBackgroundAlertTriageEnabled()) return { skipped: "disabled" as const };
  return db.transaction(async (tx) => {
    const [lock] = await tx.execute<{ locked: boolean }>(
      sql`SELECT pg_try_advisory_xact_lock(7311, hashtext('sre-incident-sweep')) AS locked`,
    );
    if (!lock?.locked) return { skipped: "locked" as const };
    // One branch failing must not starve the other.
    // Two-key form: a separate lock space from the single-key organization locks.
    // First, so re-triage below sees dead runs as failed and manual runs do not wait for someone to open the incident.
    const failedStale = await failStaleSreRuns().catch((error) => {
      logger.error({ error }, "Stale run sweep failed");
      return 0;
    });
    // Before the recoveries, so an outage that is over is still announced before it is resolved.
    const announced = await announceMissedIncidents(now, Date.now() + TICK_BUDGET_MS / 2).catch((error) => {
      logger.error({ error }, "Missed incident message sweep failed");
      return 0;
    });
    const reconciled = await reconcileRecoveries(now, Date.now() + TICK_BUDGET_MS / 2).catch((error) => {
      logger.error({ error }, "Incident recovery reconcile failed");
      return 0;
    });
    // Before the unsignalled failures, which leave a failure queued here to its own job.
    const relayed = await relayControlPlaneSignals(now, Date.now() + TICK_BUDGET_MS / 2).catch((error) => {
      logger.error({ error }, "Control-plane signal relay failed");
      return 0;
    });
    const retriaged = await retriageStaleRuns(now, Date.now() + TICK_BUDGET_MS / 2).catch((error) => {
      logger.error({ error }, "Incident re-triage failed");
      return 0;
    });
    const requeuedAlertAt = new Map<string, Date>();
    const requeued = await requeueMissedAlerts(now, Date.now() + TICK_BUDGET_MS / 2, requeuedAlertAt).catch((error) => {
      logger.error({ error }, "Missed alert requeue failed");
      return 0;
    });
    const signalled = await openUnsignalledFailures(now, Date.now() + TICK_BUDGET_MS / 2, requeuedAlertAt).catch((error) => {
      logger.error({ error }, "Unsignalled failure sweep failed");
      return 0;
    });
    return { failedStale, announced, reconciled, retriaged, requeued, relayed, signalled };
  });
}

/** Sends the first message of open incidents whose alert job stopped (a restart) between storing the incident and sending it. */
export async function announceMissedIncidents(now = new Date(), deadline = Infinity): Promise<number> {
  const rows = await db
    .select({
      organizationId: sreIncidents.organizationId,
      projectId: sreIncidents.projectId,
      incidentId: sreIncidents.id,
      assigneeUserId: sreIncidents.assigneeUserId,
      alertId: alertHistory.id,
      alertStatus: alertHistory.status,
      deliveryMetadata: alertHistory.deliveryMetadata,
    })
    .from(sreIncidents)
    .innerJoin(sreIncidentTimelineEvents, eq(sreIncidentTimelineEvents.incidentId, sreIncidents.id))
    .leftJoin(alertHistory, sql`${alertHistory.id} = (${sreIncidentTimelineEvents.eventData}->>'alertHistoryId')::uuid`)
    .where(
      and(
        ne(sreIncidents.status, "resolved"),
        isNull(sreIncidents.acknowledgedAt),
        isNull(sreIncidents.reopenedAt), // the reopening had its own message
        gte(sreIncidents.createdAt, new Date(now.getTime() - ANNOUNCE_MAX_AGE_MS)),
        lt(sreIncidents.createdAt, new Date(now.getTime() - ANNOUNCE_GRACE_MS)),
        sql`${sreIncidentTimelineEvents.eventData} ? 'announcePending'`,
        notInPendingOrganization(sreIncidents.organizationId),
        sql`NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = ${sreIncidents.projectId} AND p.status = 'deleted')`,
      ),
    )
    .orderBy(sreIncidents.createdAt)
    .limit(BATCH);
  let count = 0;
  for (const { alertId, alertStatus, deliveryMetadata, ...incident } of rows) {
    if (Date.now() > deadline) break;
    if (await announceNewIncident(incident, { id: alertId, status: alertStatus ?? "", deliveryMetadata })) count += 1;
  }
  return count;
}

// Necessary conditions (the exact recovery check is sourceRecoveredSince): open, opened by or from an alert (never declared by a person),
// unacknowledged (an acknowledged incident stays open for its owner, so the worker signal alone leaves its note), source in the same org/project. The source opened the incident
// with autoResolve not off, or joined it (the switch of the check that opened it then decides, when the recovery is applied).
// A source whose own alert already ended is retried only once no other grouped check still fails, for example because the
// last one was paused or deleted; until then it would hold a batch slot for nothing.
// One a person reopened after the source's last recovery (`recoveredAt`) stays theirs until it fails and recovers again;
// its alert that still counts as firing is ended all the same.
const openAutomaticIncident = (alertConfig: typeof monitors.alertConfig | typeof jobs.alertConfig, sourceType: SourceType, now: Date, recoveredAt: SQL) =>
  and(
    ne(sreIncidents.status, "resolved"),
    or(openedByAlert(), isNull(sreIncidents.createdByUserId)),
    isNull(sreIncidents.acknowledgedAt),
    gte(sreIncidents.lastAlertAt, new Date(now.getTime() - RECOVERY_MAX_AGE_MS)),
    or(recoveryInCurrentOpenPeriod(recoveredAt), eq(sreAlertEvents.status, "firing")),
    recoverableTrigger(),
    eq(sreAlertEvents.organizationId, sreIncidents.organizationId),
    eq(sreAlertEvents.projectId, sreIncidents.projectId),
    eq(sreAlertEvents.sourceType, sourceType),
    or(
      and(eq(sreIncidentAlerts.role, "trigger"), sql`${alertConfig}->>'autoResolveIncident' is distinct from 'false'`),
      eq(sreIncidentAlerts.role, "related"),
    ),
    or(eq(sreAlertEvents.status, "firing"), not(incidentHasFailingCheck())),
  );

type RecoveryCandidate = {
  organizationId: string;
  projectId: string;
  sourceType: SourceType;
  sourceId: string;
  name: string;
  alertConfig: AlertConfig;
  firedAt: Date;
};

// The source's own latest failure: the incident's last alert can belong to another check that joined later.
const latestFiredAt = sql<string>`max(${sreAlertEvents.firedAt})`;

const recoveryThreshold = (config: typeof monitors.alertConfig | typeof jobs.alertConfig) =>
  sql`greatest(1, floor((${config}->>'recoveryThreshold')::float))`;

async function findRecoveryCandidates(now: Date): Promise<RecoveryCandidate[]> {
  const monitorRows = await db
    .select({
      organizationId: monitors.organizationId,
      projectId: monitors.projectId,
      sourceId: monitors.id,
      name: monitors.name,
      alertConfig: monitors.alertConfig,
      firedAt: latestFiredAt,
    })
    .from(sreIncidents)
    .innerJoin(sreIncidentAlerts, eq(sreIncidentAlerts.incidentId, sreIncidents.id))
    .innerJoin(sreAlertEvents, eq(sreAlertEvents.id, sreIncidentAlerts.alertEventId))
    .innerJoin(
      monitors,
      and(
        eq(monitors.id, sreAlertEvents.sourceId),
        eq(monitors.organizationId, sreIncidents.organizationId),
        eq(monitors.projectId, sreIncidents.projectId),
      ),
    )
    .where(
      and(
        openAutomaticIncident(monitors.alertConfig, "monitor", now, monitorRecoveryAt(recoveryThreshold(monitors.alertConfig))),
        liveMonitor(),
        eq(monitors.status, "up"),
        // Resolving first would leave a reminder that is on its way uncounted; the recovery signal follows it.
        not(failureSignalInFlight(now)),
      ),
    )
    .groupBy(monitors.id)
    // Actionable only if the source's latest failure in an open incident came before the recovery.
    .having(sql`${latestFiredAt} < ${monitors.lastStatusChangeAt}`)
    .orderBy(sql`random()`)
    .limit(BATCH);
  const jobRows = await db
    .select({
      organizationId: jobs.organizationId,
      projectId: jobs.projectId,
      sourceId: jobs.id,
      name: jobs.name,
      alertConfig: jobs.alertConfig,
      firedAt: latestFiredAt,
    })
    .from(sreIncidents)
    .innerJoin(sreIncidentAlerts, eq(sreIncidentAlerts.incidentId, sreIncidents.id))
    .innerJoin(sreAlertEvents, eq(sreAlertEvents.id, sreIncidentAlerts.alertEventId))
    .innerJoin(
      jobs,
      and(
        eq(jobs.id, sreAlertEvents.sourceId),
        eq(jobs.organizationId, sreIncidents.organizationId),
        eq(jobs.projectId, sreIncidents.projectId),
      ),
    )
    .where(
      and(
        openAutomaticIncident(jobs.alertConfig, "job", now, jobRecoveryAt(sql`${sreAlertEvents.firedAt}`, recoveryThreshold(jobs.alertConfig))),
        liveJob(),
      ),
    )
    .groupBy(jobs.id)
    .having(sql`(select r.status from ${runs} r where r.job_id = ${jobs.id} and r.completed_at > ${latestFiredAt} and r.status in ('passed', 'failed', 'error') and not ${runSaysNothingSql(sql`r.error_details`)} order by r.completed_at desc limit 1) = 'passed'`)
    .orderBy(sql`random()`)
    .limit(BATCH);
  return [
    ...monitorRows.map((row) => ({ ...row, sourceType: "monitor" as const })),
    ...jobRows.map((row) => ({ ...row, sourceType: "job" as const })),
  ].flatMap((row) =>
    row.organizationId && row.projectId
      ? [{ ...row, organizationId: row.organizationId, projectId: row.projectId, firedAt: new Date(row.firedAt) }]
      : [],
  );
}

/** Resolves open incidents whose source recovered after their latest alert, as the worker's lost signal would have. */
export async function reconcileRecoveries(now = new Date(), deadline = Infinity): Promise<number> {
  let count = 0;
  for (const source of await findRecoveryCandidates(now)) {
    if (Date.now() > deadline) break;
    try {
      // Source still down, its recovery threshold not met yet, or a failure newer than its recovery: null, nothing is touched.
      const recoveredAt = await sourceRecoveredSince(source.sourceType, source.sourceId, source.firedAt, source.alertConfig?.recoveryThreshold);
      if (!recoveredAt) continue;
      const recovery = await handleSourceRecovery({
        organizationId: source.organizationId,
        projectId: source.projectId,
        sourceType: source.sourceType,
        sourceId: source.sourceId,
        targetName: source.name,
        autoResolve: source.alertConfig?.autoResolveIncident !== false,
        recoveredAt,
        // Deterministic per recovery, so a repeat dedupes its notification.
        discriminator: `${source.sourceType}:${source.sourceId}:${recoveredAt.toISOString()}:sweep`,
      });
      count += recovery.resolved.length;
    } catch (error) {
      logger.error({ error, sourceId: source.sourceId }, "Incident recovery reconcile failed for a source");
    }
  }
  return count;
}

type RunRow = { origin: "auto" | "manual"; status: string; startedAt: Date; errorCode: string | null };

/** Retry exactly once: the only automatic run died stale, and nothing else completed or is still alive. */
export function shouldRetriage(runRows: RunRow[], now: Date) {
  const auto = runRows.filter((run) => run.origin === "auto");
  if (auto.length !== 1 || auto[0].status !== "failed" || auto[0].errorCode !== "stale_run") return false;
  return !runRows.some(
    (run) => run.status === "completed" || (run.status === "running" && run.startedAt.getTime() > now.getTime() - STALE_RUN_AFTER_MS),
  );
}

/** Starts automatic triage once more for open incidents whose only automatic run was failed as stale. */
export async function retriageStaleRuns(now = new Date(), deadline = Infinity): Promise<number> {
  const cutoff = new Date(now.getTime() - STALE_RUN_AFTER_MS).toISOString();
  // Starts from the small set of open, recent, automatic incidents and reaches runs only per incident (a LATERAL
  // aggregate cannot be flattened into a runs-first join), so sre_investigation_runs_incident_id_idx serves it.
  // Per incident: exactly one automatic run, it failed stale (or is a dead "running" one), and no completed or live run.
  const incidents = await db.execute<{ id: string; organizationId: string; projectId: string }>(sql`
    select i.id, i.organization_id as "organizationId", i.project_id as "projectId"
    from ${sreIncidents} i
    cross join lateral (
      select
        count(*) filter (where r.origin = 'auto') as autos,
        bool_or(r.origin = 'auto' and (
          (r.status = 'failed' and r.agent_state_snapshot->>'errorCode' = 'stale_run')
          or (r.status = 'running' and r.started_at < ${cutoff}::timestamptz))) as stale,
        bool_or(r.status = 'completed' or (r.status = 'running' and r.started_at >= ${cutoff}::timestamptz)) as busy
      from ${sreInvestigationRuns} r
      where r.incident_id = i.id and r.organization_id = i.organization_id and r.project_id = i.project_id
    ) s
    where i.status <> 'resolved'
      and i.created_by_user_id is null
      and i.created_at >= ${new Date(now.getTime() - RETRIAGE_MAX_AGE_MS).toISOString()}::timestamptz
      and s.autos = 1 and coalesce(s.stale, false) and not coalesce(s.busy, false)
    order by random()
    limit ${BATCH}`);

  let count = 0;
  for (const incident of incidents) {
    if (Date.now() > deadline) break;
    const scope = { organizationId: incident.organizationId, projectId: incident.projectId, incidentId: incident.id };
    try {
      // Fails a still-"running" dead run so it frees its slot, then re-reads under the same org/project scope.
      await failStaleSreInvestigationRunsForIncident(scope);
      const rows = await db
        .select({
          origin: sreInvestigationRuns.origin,
          status: sreInvestigationRuns.status,
          startedAt: sreInvestigationRuns.startedAt,
          errorCode: sql<string | null>`${sreInvestigationRuns.agentStateSnapshot}->>'errorCode'`,
        })
        .from(sreInvestigationRuns)
        .where(
          and(
            eq(sreInvestigationRuns.incidentId, incident.id),
            eq(sreInvestigationRuns.organizationId, incident.organizationId),
            eq(sreInvestigationRuns.projectId, incident.projectId),
          ),
        );
      if (!shouldRetriage(rows, now)) continue;
      // Same gates as the alert job: auto-investigate policy, automation flag, AI config, billing, org run cap.
      const started = await startAutomaticIncidentTriage(scope);
      if (!started.skipped && started.success) count += 1;
      else if (!started.skipped) logger.warn({ incidentId: incident.id }, "Incident re-triage could not start");
    } catch (error) {
      logger.error({ error, incidentId: incident.id }, "Incident re-triage failed for an incident");
    }
  }
  return count;
}

/**
 * Re-enqueues recent delivered failure alerts that never produced an incident (Redis was down for every worker
 * retry). alert_history has no incident link, so "covered" means an incident of the same source whose latest alert is
 * not older than the row. The job id is the worker's own (sre-alert-triage-<id>), so a row whose job still exists is a
 * no-op, and the processor dedups by source, so a row that raced into an incident is not duplicated.
 * shortcut: a later alert on the source hides an earlier missed one, which the incident already covers.
 * `requeuedAlertAt` collects the time of the latest failure alert requeued per monitor, for openUnsignalledFailures.
 */
export async function requeueMissedAlerts(now = new Date(), deadline = Infinity, requeuedAlertAt?: Map<string, Date>): Promise<number> {
  const rows = await db.execute<{ id: string; monitorId: string | null; type: string; firedAt: string | Date }>(sql`
    with candidate as materialized (
      select ah.id, ah.monitor_id, ah.type, ah.sent_at, coalesce(ah.observed_at, ah.sent_at) as fired_at,
        coalesce(m.organization_id, j.organization_id) as organization_id, coalesce(m.project_id, j.project_id) as project_id,
        case when ah.monitor_id is not null then 'monitor' else 'job' end as source_type, coalesce(ah.monitor_id, ah.job_id) as source_id
      from ${alertHistory} ah
      left join ${monitors} m on m.id = ah.monitor_id
      left join ${jobs} j on j.id = ah.job_id
      where ah.status in ('sent', 'failed')
        and ah.type in (${sql.join(MISSED_ALERT_TYPES.map((type) => sql`${type}`), sql`, `)})
        and ah.sent_at >= ${new Date(now.getTime() - MISSED_ALERT_MAX_AGE_MS).toISOString()}::timestamptz
        and ah.sent_at < ${new Date(now.getTime() - MISSED_ALERT_GRACE_MS).toISOString()}::timestamptz
        and coalesce(m.organization_id, j.organization_id) is not null
        and (ah.monitor_id is null or (${liveMonitor("m")}))
        and (ah.job_id is null or (${liveJob("j")}))
        and ${notInPendingOrganization(sql`coalesce(m.organization_id, j.organization_id)`)}
        -- Sources the processor skips on purpose never get an incident; they must not hold the batch slots.
        and (m.id is null or (m.status <> 'paused' and m.enabled is not false))
        and coalesce(m.alert_config, j.alert_config)->>'incidentEnabled' is distinct from 'false'
        -- A window added after the alert went out still covers it: the processor answers in_maintenance, so it only loops.
        and (ah.monitor_id is null or not ${monitorInMaintenanceSql(sql`ah.monitor_id`, sql`coalesce(ah.observed_at, ah.sent_at)`)})
    ), covered as materialized (
      -- How far the incidents of each source reach, read once for all its alerts. OFFSET 0 reads the alert events of the
      -- projects first and once: otherwise every incident of a project was read again for each source that alerted.
      select e.source_type, e.source_id, e.project_id, e.dedup_key,
        max(coalesce(i.last_alert_at, i.created_at)) as last_alert_at,
        max(i.resolved_at) filter (where i.status = 'resolved') as resolved_at
      from (
        select id, organization_id, project_id, source_type, source_id, dedup_key from ${sreAlertEvents}
        where project_id = any(array(select distinct project_id from candidate))
          and (source_type, source_id) in (select source_type, source_id from candidate)
        offset 0
      ) e
      join ${sreIncidentAlerts} ia on ia.alert_event_id = e.id
      join ${sreIncidents} i on i.id = ia.incident_id and i.organization_id = e.organization_id and i.project_id = e.project_id
      group by e.source_type, e.source_id, e.project_id, e.dedup_key
    )
    select id, monitor_id as "monitorId", type, fired_at as "firedAt" from (
      select ca.*, row_number() over (partition by ca.project_id order by ca.sent_at) rn
      from candidate ca
      where not exists (
        select 1 from covered co
        where co.project_id = ca.project_id and co.source_type = ca.source_type and co.source_id = ca.source_id
          -- A failure absorbed by an incident resolved at or after it fired: the processor answers resolved_incident,
          -- so requeueing only loops. Recoverable types only; an SSL notice still needs its own incident.
          and (
            -- Incident times are on the alert's own clock (observed_at; sent_at on older rows), as triage sets them.
            co.last_alert_at >= ca.fired_at
            or (co.resolved_at >= ca.fired_at
              -- Only the incident the processor would find (and skip as resolved): its event identity ends with this alert's type.
              and co.dedup_key = concat_ws(':', ca.project_id, ca.source_type, ca.source_id, ca.type))
          )
      )
    ) c
    where rn <= ${MISSED_ALERT_PER_PROJECT}
    order by id
    limit ${BATCH * 4}`);
  let count = 0;
  for (const row of rows) {
    if (Date.now() > deadline) break;
    try {
      if (!(await enqueueSreAlertTriageJob({ alertHistoryId: row.id }))) continue;
      count++;
      if (row.monitorId && row.type === "monitor_failure") {
        const firedAt = new Date(row.firedAt);
        const latest = requeuedAlertAt?.get(row.monitorId);
        if (!latest || latest < firedAt) requeuedAlertAt?.set(row.monitorId, firedAt);
      }
    } catch (error) {
      // Redis is still down: the rest would fail the same way; the next tick retries.
      logger.error({ error }, "Missed alert requeue stopped");
      break;
    }
  }
  return count;
}

/**
 * Opens the incident of a monitor whose failure the worker counted as alerted (its first alert window is used) but that
 * has no incident for the current outage: a lost worker enqueue, or a control plane that predates its outbox
 * (relayControlPlaneSignals). It also refreshes the incident of a long outage daily. The worker counts
 * a failure only once it is past the threshold, outside maintenance and with failure alerts or incidents on, so no
 * threshold logic is repeated here. firedAt is the latest check: the same job id as the worker's own signal for it.
 * When this tick also requeued an alert of the same outage, the signal carries that alert's time instead, so the
 * incident counts the failure once.
 */
export async function openUnsignalledFailures(
  now = new Date(),
  deadline = Infinity,
  requeuedAlertAt?: ReadonlyMap<string, Date>,
): Promise<number> {
  // Incidents of this monitor that took an alert since the current outage began.
  const outageIncidents = sql`select 1 from ${sreIncidentAlerts} ia
    join ${sreIncidents} i on i.id = ia.incident_id
    join ${sreAlertEvents} e on e.id = ia.alert_event_id
    where i.organization_id = ${monitors.organizationId}
      and i.project_id = ${monitors.projectId}
      and e.project_id = ${monitors.projectId}
      and e.source_type = 'monitor'
      and e.source_id = ${monitors.id}
      -- Only failure incidents: an open SSL incident is not one this signal can join, so it must not cover or refresh it.
      and e.dedup_key = concat_ws(':', ${monitors.projectId}::text, 'monitor', ${monitors.id}::text, 'monitor_failure')
      and coalesce(i.last_alert_at, i.created_at) >= ${monitors.lastStatusChangeAt}`;
  const refreshBefore = new Date(now.getTime() - INCIDENT_REFRESH_MS).toISOString();
  const graceCutoff = new Date(now.getTime() - SIGNAL_GRACE_MS).toISOString();
  const recentCutoff = new Date(now.getTime() - RECOVERY_MAX_AGE_MS).toISOString();
  const aggregated = sql`${monitors.config}->'aggregatedAlertState'`;
  const candidates = await db
    .select({ id: monitors.id, lastCheckAt: monitors.lastCheckAt, lastStatusChangeAt: monitors.lastStatusChangeAt })
    .from(monitors)
    .where(
      and(
        eq(monitors.status, "down"),
        eq(monitors.enabled, true),
        liveMonitor(),
        notInPendingOrganization(monitors.organizationId),
        isNotNull(monitors.lastCheckAt),
        // Leaves the regional worker time to deliver its own signal for the same check first. Not needed when that is
        // past: a multi-location cycle closes in the control plane, whose signal went first (relayControlPlaneSignals), and an
        // earlier check of this outage already counted an alert. Without this, a monitor whose checks land just before each tick never opens.
        sql`(${monitors.lastCheckAt} < ${graceCutoff}::timestamptz
          or ${isMultiLocationMonitor}
          or exists (select 1 from ${monitorResults} r where r.monitor_id = ${monitors.id}
            and r.checked_at >= greatest(${monitors.lastStatusChangeAt}, ${recentCutoff}::timestamptz)
            and r.checked_at < ${graceCutoff}::timestamptz
            and r.alerts_sent_for_failure >= 1))`,
        // A recent outage, or one whose open incident needs its daily refresh (below). Older outages are never backfilled.
        sql`(${monitors.lastStatusChangeAt} >= ${new Date(now.getTime() - RECOVERY_MAX_AGE_MS).toISOString()}::timestamptz
          or exists (${outageIncidents} and i.status <> 'resolved'))`,
        // incidentsEnabled (app/src/lib/incident-settings.ts): on by default with alerts, opt-in without.
        sql`case when ${monitors.alertConfig}->>'enabled' = 'true'
          then ${monitors.alertConfig}->>'incidentEnabled' is distinct from 'false'
          else ${monitors.alertConfig}->>'incidentEnabled' = 'true' end`,
        sql`case when ${isMultiLocationMonitor}
          then case when jsonb_typeof(${aggregated}->'alertsSentForFailure') = 'number'
              and jsonb_typeof(${aggregated}->'consecutiveFailureCount') = 'number'
            then (${aggregated}->>'alertsSentForFailure')::numeric >= 1
              and (${aggregated}->>'consecutiveFailureCount')::numeric > 0
            else false end
          else coalesce((select r.alerts_sent_for_failure from ${monitorResults} r
            where r.monitor_id = ${monitors.id} and ${notSuperseded("r")} order by r.checked_at desc limit 1), 0) >= 1 end`,
        // Covered: an open incident of this outage alerted within the refresh interval, or one a person resolved while no
        // later incident of the outage is open (that later one still needs its refresh). The daily refresh keeps a long
        // outage's incident inside the recovery reconcile's window, since the control plane sends at most three failures per outage.
        sql`not exists (${outageIncidents}
          and i.status <> 'resolved' and coalesce(i.last_alert_at, i.created_at) >= ${refreshBefore}::timestamptz)`,
        sql`(exists (${outageIncidents} and i.status <> 'resolved') or not exists (${outageIncidents} and i.status = 'resolved'))`,
        // The control plane's own signal for this outage is on its way: a second one for a later check would count one
        // alert twice.
        not(failureSignalInFlight(now, monitors.lastStatusChangeAt)),
      ),
    )
    .orderBy(sql`random()`)
    .limit(BATCH);

  let count = 0;
  for (const monitor of candidates) {
    if (Date.now() > deadline) break;
    if (!monitor.lastCheckAt) continue;
    try {
      // Muted at the processor too; skipping here keeps a monitor in maintenance from queueing a job every tick.
      if (await isMonitorInMaintenance(monitor.id, monitor.lastCheckAt)) continue;
      const alertAt = requeuedAlertAt?.get(monitor.id);
      const sameOutage = alertAt && monitor.lastStatusChangeAt && alertAt >= monitor.lastStatusChangeAt;
      const job = await enqueueSreSourceFailure(
        {
          sourceType: "monitor",
          sourceId: monitor.id,
          type: "monitor_failure",
          message: "Monitor is down",
          firedAt: (sameOutage ? alertAt : monitor.lastCheckAt).toISOString(),
        },
        monitor.lastCheckAt,
      );
      if (job) count++;
    } catch (error) {
      // Redis is down: the rest would fail the same way; the next tick retries.
      logger.error({ error, sourceId: monitor.id }, "Unsignalled failure enqueue stopped");
      break;
    }
  }
  return count;
}
