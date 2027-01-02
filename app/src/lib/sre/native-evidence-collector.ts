import { liveJob, liveMonitor, liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { createHash } from "crypto";
import { and, desc, eq, getTableColumns, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";

import {
  alertHistory,
  jobs,
  k6PerformanceRuns,
  monitorResults,
  monitors,
  runs,
  sreAlertEvents,
  sreIncidentAlerts,
  sreIncidentTimelineEvents,
  sreIncidents,
  sreServiceDeployments,
  sreServices,
} from "@/db/schema";
import { listIncidentResources } from "@/lib/sre/incident-resources";
import { db } from "@/utils/db";
import { monitorConfigForRead, monitorResultForRead, monitorTargetForRead } from "@/lib/monitor-read-config";
import { alertSeverity } from "@/lib/sre/alert-severity";
import { linkedAlertFields } from "@/lib/sre/incident-alert-snapshot";
import { isNotable, nearAlertFirst, NOTABLE_CONFIDENCE } from "@/lib/sre/near-alert-first";
import { MONITOR_READ_COLUMNS } from "@/lib/monitor-response";
import { redactConnectorText } from "@/lib/sre/connectors/output-sanitizer";
import { publicRunFailureReason } from "@/lib/run-failure-reason";
import { runHasReportSql } from "@/lib/run-report";

/** The runbook link is the team's own address: it never goes into an AI prompt. */
const alertConfigForAi = <T extends { runbookUrl?: string } | null | undefined>(config: T) => config && { ...config, runbookUrl: undefined };

export const DEFAULT_LOOKBACK_MINUTES = 120;
const DEFAULT_FORWARD_BUFFER_MINUTES = 10;
/** Deploys are a cause, not a symptom: look back a full day from the incident start, wider than the telemetry window. */
const DEPLOY_LOOKBACK_HOURS = 24;
const MAX_DEPLOY_EVIDENCE = 5;
const MAX_EXCERPT_LENGTH = 1800;
const MAX_MONITOR_RESULTS = 10;
const MAX_JOB_RUNS = 8;
const MAX_K6_RUNS = 5;
/** Longest time from the start of a run, with its wait in the queue, to its end: how far before the window to look for one that ended in it. */
const MAX_RUN_HOURS = 24;

type EvidenceType = "metric" | "log" | "artifact" | "event" | "deployment";

export type NativeEvidenceCandidate = {
  sourceUri: string;
  title: string;
  summary: string;
  rawContentExcerpt: string;
  evidenceType: EvidenceType;
  severity: string | null;
  confidence: number;
  observedAt: Date;
  citationQuery: string;
  citationResultHash: string;
  tags: Record<string, unknown>;
  metadata: Record<string, unknown>;
  /** Place within its own monitor or job: 0 is the most telling item. Halves put its alert after the first failure and its configuration after the second. */
  rank: number;
};

export type NativeEvidenceWindow = {
  since: Date;
  until: Date;
  source: "alert.firedAt" | "incident.createdAt" | "default";
  confidence: number;
};

export type NativeEvidenceCollection = {
  incident: {
    id: string;
    title: string;
    severity: string;
    status: string;
    primaryServiceId: string | null;
    createdAt: Date;
    reopenedAt: Date | null;
  };
  window: NativeEvidenceWindow;
  evidence: NativeEvidenceCandidate[];
};

function hash(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function safeJson(value: unknown) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function redact(value: string) {
  return redactConnectorText(value)
    .replace(/Basic\s+[A-Za-z0-9+/]+=*/gi, "Basic [REDACTED]")
    .replace(
      /(authorization|api[_-]?key|token|password|secret|cookie)(["']?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s,}]+)/gi,
      "$1$2[REDACTED]"
    );
}

function excerpt(value: unknown) {
  const text = redact(typeof value === "string" ? value : safeJson(value));
  return text.length > MAX_EXCERPT_LENGTH ? `${text.slice(0, MAX_EXCERPT_LENGTH - 3)}...` : text;
}

function addEvidence(
  target: NativeEvidenceCandidate[],
  item: Omit<NativeEvidenceCandidate, "citationResultHash">
) {
  // Alert text and run errors can hold credentials: clean every text field here, not only the excerpt.
  const input = { ...item, title: redact(item.title), summary: redact(item.summary) };
  const citationResultHash = hash(
    JSON.stringify({
      sourceUri: input.sourceUri,
      title: input.title,
      summary: input.summary,
      rawContentExcerpt: input.rawContentExcerpt,
      observedAt: input.observedAt.toISOString(),
    })
  );

  if (target.some((item) => item.citationResultHash === citationResultHash)) {
    return;
  }

  target.push({ ...input, citationResultHash });
}

function hasNonEmptyText(value: string | null | undefined) {
  return typeof value === "string" && value.trim().length > 0;
}

function resolveWindow(anchor: Date | null, fallback: Date): NativeEvidenceWindow {
  const untilAnchor = anchor ?? fallback ?? new Date();
  const until = new Date(untilAnchor.getTime() + DEFAULT_FORWARD_BUFFER_MINUTES * 60_000);
  const since = new Date(untilAnchor.getTime() - DEFAULT_LOOKBACK_MINUTES * 60_000);

  return {
    since,
    until,
    source: anchor ? "alert.firedAt" : fallback ? "incident.createdAt" : "default",
    confidence: anchor ? 1 : 0.5,
  };
}

export async function collectNativeEvidence(input: {
  organizationId: string;
  projectId: string;
  incidentId: string;
}): Promise<NativeEvidenceCollection | null> {
  const [incident] = await db
    .select({
      id: sreIncidents.id,
      title: sreIncidents.title,
      severity: sreIncidents.severity,
      status: sreIncidents.status,
      primaryServiceId: sreIncidents.primaryServiceId,
      createdAt: sreIncidents.createdAt,
      reopenedAt: sreIncidents.reopenedAt,
    })
    .from(sreIncidents)
    .where(
      and(
        eq(sreIncidents.id, input.incidentId),
        eq(sreIncidents.organizationId, input.organizationId),
        eq(sreIncidents.projectId, input.projectId)
      )
    )
    .limit(1);

  if (!incident) {
    return null;
  }

  let linkedAlerts = await db
    .select({
      id: sreAlertEvents.id,
      fingerprintHash: sreAlertEvents.fingerprintHash,
      dedupKey: sreAlertEvents.dedupKey,
      severity: linkedAlertFields.severity,
      status: sreAlertEvents.status,
      sourceType: sreAlertEvents.sourceType,
      sourceId: sreAlertEvents.sourceId,
      title: linkedAlertFields.title,
      description: linkedAlertFields.description,
      firedAt: linkedAlertFields.firedAt,
      resolvedAt: sreAlertEvents.resolvedAt,
    })
    .from(sreIncidentAlerts)
    .innerJoin(sreAlertEvents, eq(sreIncidentAlerts.alertEventId, sreAlertEvents.id))
    .where(eq(sreIncidentAlerts.incidentId, input.incidentId))
    .orderBy(desc(linkedAlertFields.firedAt))
    .limit(50);

  if (linkedAlerts.length === 0) {
    const timelineRows = await db
      .select({
        eventData: sreIncidentTimelineEvents.eventData,
      })
      .from(sreIncidentTimelineEvents)
      .where(eq(sreIncidentTimelineEvents.incidentId, input.incidentId))
      .orderBy(desc(sreIncidentTimelineEvents.createdAt))
      .limit(200);

    const alertHistoryIds = Array.from(
      new Set(
        timelineRows.flatMap((row) => {
          const alertHistoryId = row.eventData?.alertHistoryId;
          return typeof alertHistoryId === "string" ? [alertHistoryId] : [];
        }),
      ),
    );

    if (alertHistoryIds.length > 0) {
      const fallbackAlerts = await db
        .select({
          id: alertHistory.id,
          target: alertHistory.target,
          targetType: alertHistory.targetType,
          monitorId: alertHistory.monitorId,
          jobId: alertHistory.jobId,
          type: alertHistory.type,
          message: alertHistory.message,
          status: alertHistory.status,
          sentAt: alertHistory.sentAt,
          observedAt: alertHistory.observedAt,
          monitorName: monitors.name,
          jobName: jobs.name,
        })
        .from(alertHistory)
        .leftJoin(monitors, eq(alertHistory.monitorId, monitors.id))
        .leftJoin(jobs, eq(alertHistory.jobId, jobs.id))
        .where(and(inArray(alertHistory.id, alertHistoryIds), eq(alertHistory.projectId, input.projectId), or(isNull(alertHistory.monitorId), liveMonitor()), or(isNull(alertHistory.jobId), liveJob())));

      linkedAlerts = fallbackAlerts.map((alert) => {
        // targetType, not the id: a deleted monitor or job leaves both ids NULL.
        const sourceType = alert.targetType === "job" ? ("job" as const) : ("monitor" as const);
        const sourceId = alert.monitorId ?? alert.jobId;
        const title = `${alert.monitorName ?? alert.jobName ?? alert.target}: ${alert.type.replace(/_/g, " ")}`;
        const firedAt = alert.observedAt ?? alert.sentAt ?? incident.createdAt;
        const dedupKey = [
          input.projectId,
          sourceType,
          sourceId ?? alert.target,
          alert.type,
        ].join(":");

        return {
          id: alert.id,
          fingerprintHash: hash(`${input.organizationId}:${dedupKey}`),
          dedupKey,
          severity: alertSeverity(alert.type),
          status: alert.status === "sent" ? "firing" : "resolved",
          sourceType,
          sourceId,
          title,
          description: alert.message,
          firedAt,
          resolvedAt: null,
        };
      });
      // Newest first, like the linked alerts above.
      linkedAlerts.sort((a, b) => b.firedAt.getTime() - a.firedAt.getTime());
    }
  }

  const primaryAlert = linkedAlerts[0];
  const startedAt = incident.reopenedAt ?? incident.createdAt;
  // After a manual reopen the linked alerts belong to the earlier outage, so the reopen time is the anchor.
  const alertIsCurrent = primaryAlert && (!incident.reopenedAt || primaryAlert.firedAt.getTime() >= startedAt.getTime() - DEFAULT_LOOKBACK_MINUTES * 60_000);
  const window = resolveWindow(alertIsCurrent ? primaryAlert.firedAt : null, startedAt);
  // The linked alert can be from before the reopen: the window must still reach the reopened outage.
  if (incident.reopenedAt) window.until = new Date(Math.max(window.until.getTime(), startedAt.getTime() + DEFAULT_FORWARD_BUFFER_MINUTES * 60_000));
  const evidence: NativeEvidenceCandidate[] = [];
  const monitorIds = Array.from(
    new Set(linkedAlerts.flatMap((alert) => alert.sourceType === "monitor" && alert.sourceId ? [alert.sourceId] : []))
  );
  const jobIds = Array.from(
    new Set(linkedAlerts.flatMap((alert) => alert.sourceType === "job" && alert.sourceId ? [alert.sourceId] : []))
  );

  // Newest alert first, so each source keeps its latest one. After a reopen the reopened outage is the one to explain.
  const alertAtBySource = new Map<string, Date>();
  for (const { sourceId, firedAt } of linkedAlerts) {
    if (sourceId && !alertAtBySource.has(sourceId)) {
      alertAtBySource.set(sourceId, incident.reopenedAt && incident.reopenedAt > firedAt ? incident.reopenedAt : firedAt);
    }
  }
  const alertAtSql = (sourceId: string) => sql`${alertAtBySource.get(sourceId)!.toISOString()}::timestamptz`;

  const loadMonitorResults = (monitorId: string) =>
    db
      .select()
      .from(monitorResults)
      .where(
        and(
          eq(monitorResults.monitorId, monitorId),
          inArray(monitorResults.monitorId, db.select({ id: monitors.id }).from(monitors).where(and(eq(monitors.id, monitorId), liveMonitor()))),
          gte(monitorResults.checkedAt, window.since),
          lte(monitorResults.checkedAt, window.until)
        )
      )
      .orderBy(...nearAlertFirst(or(eq(monitorResults.isUp, false), eq(monitorResults.isStatusChange, true)), monitorResults.checkedAt, alertAtSql(monitorId)))
      .limit(MAX_MONITOR_RESULTS);

  const loadJobRuns = async (jobId: string) => {
    const scope = and(eq(runs.projectId, input.projectId), eq(runs.jobId, jobId), liveRunOfLiveJob(runs.jobId));
    const endedAt = sql`coalesce(${runs.completedAt}, ${runs.createdAt})`;
    const jobRuns = await db
      .select({ ...getTableColumns(runs), hasReport: runHasReportSql() })
      .from(runs)
      .where(
        and(
          scope,
          gte(runs.createdAt, new Date(window.since.getTime() - MAX_RUN_HOURS * 3_600_000)),
          lte(runs.createdAt, window.until),
          // By its end: the run that raised the alert can have started before the window, and one that started in it can have failed long after.
          gte(endedAt, window.since.toISOString()),
          lte(endedAt, window.until.toISOString())
        )
      )
      .orderBy(...nearAlertFirst(inArray(runs.status, ["failed", "error"]), endedAt, alertAtSql(jobId)))
      .limit(MAX_JOB_RUNS);
    if (jobRuns.length === 0) return { jobRuns, k6Runs: [] };
    const k6Rows = await db
      .select()
      .from(k6PerformanceRuns)
      .where(and(eq(k6PerformanceRuns.projectId, input.projectId), inArray(k6PerformanceRuns.runId, jobRuns.map((run) => run.id)), liveRunOfLiveJob(k6PerformanceRuns.jobId)));
    return { jobRuns, k6Runs: jobRuns.flatMap((run) => k6Rows.filter((k6Run) => k6Run.runId === run.id).map((k6Run) => ({ ...k6Run, hasReport: run.hasReport }))).slice(0, MAX_K6_RUNS) };
  };

  const [
    monitorRows,
    monitorResultRows,
    jobRows,
    jobRunRows,
  ] = await Promise.all([
    monitorIds.length > 0
      ? db
          .select(MONITOR_READ_COLUMNS)
          .from(monitors)
          .where(
            and(
              eq(monitors.organizationId, input.organizationId),
              eq(monitors.projectId, input.projectId),
              inArray(monitors.id, monitorIds),
              liveMonitor()
            )
          )
      : Promise.resolve([]),
    Promise.all(monitorIds.map(loadMonitorResults)),
    jobIds.length > 0
      ? db
          .select()
          .from(jobs)
          .where(
            and(
              eq(jobs.organizationId, input.organizationId),
              eq(jobs.projectId, input.projectId),
              inArray(jobs.id, jobIds),
              liveJob()
            )
          )
      : Promise.resolve([]),
    Promise.all(jobIds.map(loadJobRuns)),
  ]);

  const monitorsById = new Map(monitorRows.map((monitor) => [monitor.id, monitor]));
  const jobsById = new Map(jobRows.map((job) => [job.id, job]));
  const monitorResultsByMonitorId = new Map(monitorIds.map((id, i) => [id, monitorResultRows[i]]));
  const runsByJobId = new Map(jobIds.map((id, i) => [id, jobRunRows[i]]));

  const alertsBySource = new Map<string | null, number>();
  for (const alert of linkedAlerts) {
    const alertRank = alertsBySource.get(alert.sourceId) ?? 0;
    alertsBySource.set(alert.sourceId, alertRank + 1);
    addEvidence(evidence, {
      rank: alertRank + 0.5,
      // Stored URI kept stable so evidence dedupe still matches older rows; /alerts redirects to Notifications delivery history.
      sourceUri: `/alerts?tab=sre-alerts&fingerprint=${encodeURIComponent(alert.fingerprintHash)}`,
      title: `Alert event: ${alert.title}`,
      summary: alert.description ?? `SRE alert ${alert.status} with severity ${alert.severity}`,
      rawContentExcerpt: excerpt(alert),
      evidenceType: "event",
      severity: alert.severity,
      confidence: 0.9,
      observedAt: alert.firedAt,
      citationQuery: `sre_alert_events.id = ${alert.id}`,
      tags: { source: "supercheck_native", alertStatus: alert.status },
      metadata: {
        alertEventId: alert.id,
        dedupKey: alert.dedupKey,
        sourceType: alert.sourceType,
        sourceId: alert.sourceId,
        resolvedAt: alert.resolvedAt?.toISOString() ?? null,
      },
    });

    if (alert.sourceType === "monitor" && alert.sourceId) {
      const monitor = monitorsById.get(alert.sourceId);

      if (monitor) {
        addEvidence(evidence, {
          rank: 1.5,
          sourceUri: `/monitors/${monitor.id}`,
          title: `Monitor configuration: ${monitor.name}`,
          summary: monitor.type === "heartbeat"
            ? `heartbeat monitor expecting a ping every ${monitor.frequencyMinutes} minutes is currently ${monitor.status}.`
            : `${monitor.type} monitor targeting ${monitorTargetForRead(monitor.target, false)} is currently ${monitor.status}.`,
          rawContentExcerpt: excerpt({
            name: monitor.name,
            type: monitor.type,
            target: monitorTargetForRead(monitor.target, false),
            status: monitor.status,
            alertConfig: alertConfigForAi(monitor.alertConfig),
            // Evidence is readable by viewers; keep request credentials out of it.
            config: monitorConfigForRead(monitor.config, false),
          }),
          evidenceType: "event",
          severity: monitor.status === "down" || monitor.status === "error" ? "sev2" : alert.severity,
          confidence: 0.85,
          observedAt: monitor.lastCheckAt ?? alert.firedAt,
          citationQuery: `monitors.id = ${monitor.id}`,
          tags: { source: "supercheck_native", resourceType: "monitor" },
          metadata: { monitorId: monitor.id, monitorType: monitor.type, monitorStatus: monitor.status },
        });
      }

      const results = monitorResultsByMonitorId.get(alert.sourceId) ?? [];

      for (const [rank, rawResult] of results.entries()) {
        const result = monitorResultForRead(rawResult);
        addEvidence(evidence, {
          rank,
          sourceUri: `/monitors/${alert.sourceId}?result=${result.id}`,
          title: `Monitor result: ${result.status} at ${result.location}`,
          summary: `Monitor check was ${result.status}; response time ${result.responseTimeMs ?? "unknown"}ms; consecutive failures ${result.consecutiveFailureCount}.`,
          rawContentExcerpt: excerpt({
            status: result.status,
            isUp: result.isUp,
            responseTimeMs: result.responseTimeMs,
            details: result.details,
            consecutiveFailureCount: result.consecutiveFailureCount,
            consecutiveSuccessCount: result.consecutiveSuccessCount,
            testExecutionId: result.testExecutionId,
            testReportS3Url: result.testReportS3Url,
          }),
          evidenceType: result.testReportS3Url ? "artifact" : "metric",
          severity: result.isUp ? "sev4" : alert.severity,
          confidence: result.isStatusChange ? 0.9 : result.isUp ? 0.75 : NOTABLE_CONFIDENCE,
          observedAt: result.checkedAt,
          citationQuery: `monitor_results.id = ${result.id}`,
          tags: { source: "supercheck_native", resourceType: "monitor_result", location: result.location },
          metadata: {
            monitorResultId: result.id,
            monitorId: alert.sourceId,
            testExecutionId: result.testExecutionId,
            testReportS3Url: result.testReportS3Url,
          },
        });
      }
    }

    if (alert.sourceType === "job" && alert.sourceId) {
      const job = jobsById.get(alert.sourceId);

      if (job) {
        addEvidence(evidence, {
          rank: 1.5,
          sourceUri: `/jobs/${job.id}`,
          title: `Job configuration: ${job.name}`,
          summary: `${job.jobType} job is currently ${job.status}.`,
          rawContentExcerpt: excerpt({ name: job.name, jobType: job.jobType, status: job.status, alertConfig: alertConfigForAi(job.alertConfig) }),
          evidenceType: "event",
          severity: job.status === "failed" || job.status === "error" ? "sev2" : alert.severity,
          confidence: 0.8,
          observedAt: job.lastRunAt ?? alert.firedAt,
          citationQuery: `jobs.id = ${job.id}`,
          tags: { source: "supercheck_native", resourceType: "job" },
          metadata: { jobId: job.id, jobType: job.jobType, jobStatus: job.status },
        });
      }

      const { jobRuns = [], k6Runs = [] } = runsByJobId.get(alert.sourceId) ?? {};

      for (const [rank, run] of jobRuns.entries()) {
        addEvidence(evidence, {
          rank,
          sourceUri: `/runs/${run.id}`,
          title: `Job run: ${run.status}`,
          summary: `Run ${run.status}; duration ${run.durationMs ?? "unknown"}ms; trigger ${run.trigger}.`,
          rawContentExcerpt: excerpt({
            status: run.status,
            durationMs: run.durationMs,
            errorDetails: publicRunFailureReason(run.status, run.errorDetails, run.hasReport),
            logs: run.logs,
            reportS3Url: run.reportS3Url,
            logsS3Url: run.logsS3Url,
            videoS3Url: run.videoS3Url,
            screenshotsS3Path: run.screenshotsS3Path,
            artifactPaths: run.artifactPaths,
          }),
          evidenceType: hasNonEmptyText(run.logs) || hasNonEmptyText(run.errorDetails) ? "log" : "artifact",
          severity: run.status === "failed" || run.status === "error" ? alert.severity : "sev4",
          confidence: run.status === "failed" || run.status === "error" ? NOTABLE_CONFIDENCE : 0.65,
          observedAt: run.completedAt ?? run.startedAt ?? run.createdAt ?? alert.firedAt,
          citationQuery: `runs.id = ${run.id}`,
          tags: { source: "supercheck_native", resourceType: "run", runStatus: run.status },
          metadata: {
            runId: run.id,
            jobId: alert.sourceId,
            reportS3Url: run.reportS3Url,
            logsS3Url: run.logsS3Url,
            videoS3Url: run.videoS3Url,
            screenshotsS3Path: run.screenshotsS3Path,
          },
        });
      }

      for (const [rank, k6Run] of k6Runs.entries()) {
        addEvidence(evidence, {
          // After the run it belongs to, so a job does not take two turns at once.
          rank: rank + 0.25,
          sourceUri: `/runs/${k6Run.runId}`,
          title: `k6 performance run: ${k6Run.status}`,
          summary: `k6 thresholds ${k6Run.thresholdsPassed ? "passed" : "failed"}; p95 ${k6Run.p95ResponseTimeMs ?? "unknown"}ms; failed requests ${k6Run.failedRequests ?? "unknown"}.`,
          rawContentExcerpt: excerpt({
            status: k6Run.status,
            thresholdsPassed: k6Run.thresholdsPassed,
            totalRequests: k6Run.totalRequests,
            failedRequests: k6Run.failedRequests,
            avgResponseTimeMs: k6Run.avgResponseTimeMs,
            p95ResponseTimeMs: k6Run.p95ResponseTimeMs,
            p99ResponseTimeMs: k6Run.p99ResponseTimeMs,
            errorDetails: publicRunFailureReason(k6Run.status, k6Run.errorDetails, k6Run.hasReport),
            consoleOutput: k6Run.consoleOutput,
            reportS3Url: k6Run.reportS3Url,
            summaryS3Url: k6Run.summaryS3Url,
          }),
          evidenceType: "metric",
          severity: k6Run.thresholdsPassed === false ? alert.severity : "sev4",
          confidence: k6Run.thresholdsPassed === false || k6Run.status === "failed" || k6Run.status === "error" ? NOTABLE_CONFIDENCE : 0.8,
          observedAt: k6Run.completedAt ?? k6Run.startedAt ?? k6Run.createdAt ?? alert.firedAt,
          citationQuery: `k6_performance_runs.id = ${k6Run.id}`,
          tags: { source: "supercheck_native", resourceType: "k6_run", location: k6Run.location },
          metadata: { k6RunId: k6Run.id, runId: k6Run.runId, jobId: alert.sourceId },
        });
      }
    }
  }

  // Every source's alerts and failures come before any passes, one of each source at a time, so a noisy source does not push out another.
  evidence.sort((a, b) => Number(isNotable(b)) - Number(isNotable(a)) || a.rank - b.rank);

  // Deploys go first: the brief keeps only the first items, and a busy monitor would otherwise push the likely cause out.
  const deploys: NativeEvidenceCandidate[] = [];
  await addDeployEvidence(deploys, input, { primaryServiceId: incident.primaryServiceId, startedAt }, window);

  return { incident, window, evidence: [...deploys, ...evidence] };
}

/** Recorded deploys of the incident's primary and affected services, from a day before it started up to its start. */
async function addDeployEvidence(
  evidence: NativeEvidenceCandidate[],
  scope: { organizationId: string; projectId: string; incidentId: string },
  incident: { primaryServiceId: string | null; startedAt: Date },
  window: NativeEvidenceWindow,
) {
  const affected = await listIncidentResources(scope, scope.incidentId);
  const serviceIds = [
    ...new Set([incident.primaryServiceId, ...affected.filter((r) => r.type === "service").map((r) => r.id)].filter((id): id is string => !!id)),
  ];
  if (serviceIds.length === 0) return;
  const start = new Date(Math.min(incident.startedAt.getTime(), window.since.getTime() + DEFAULT_LOOKBACK_MINUTES * 60_000) - DEPLOY_LOOKBACK_HOURS * 3_600_000);
  const deploys = await db
    .select({
      id: sreServiceDeployments.id,
      serviceId: sreServiceDeployments.serviceId,
      serviceName: sreServices.name,
      environment: sreServiceDeployments.environment,
      version: sreServiceDeployments.version,
      status: sreServiceDeployments.status,
      commitSha: sreServiceDeployments.commitSha,
      commitMessage: sreServiceDeployments.commitMessage,
      deployedBy: sreServiceDeployments.deployedBy,
      prUrl: sreServiceDeployments.prUrl,
      source: sreServiceDeployments.source,
      deployedAt: sreServiceDeployments.deployedAt,
      finishedAt: sreServiceDeployments.finishedAt,
    })
    .from(sreServiceDeployments)
    .innerJoin(sreServices, eq(sreServices.id, sreServiceDeployments.serviceId))
    .where(
      and(
        inArray(sreServiceDeployments.serviceId, serviceIds),
        eq(sreServiceDeployments.projectId, scope.projectId),
        eq(sreServices.organizationId, scope.organizationId),
        gte(sreServiceDeployments.deployedAt, start),
        // Up to the window anchor (the alert or incident start): later deploys must not push out the likely cause.
        lte(sreServiceDeployments.deployedAt, new Date(window.until.getTime() - DEFAULT_FORWARD_BUFFER_MINUTES * 60_000)),
      ),
    )
    .orderBy(desc(sreServiceDeployments.deployedAt))
    .limit(MAX_DEPLOY_EVIDENCE);

  for (const deploy of deploys) {
    const minutesBefore = Math.round((incident.startedAt.getTime() - deploy.deployedAt.getTime()) / 60_000);
    const timing = minutesBefore >= 0 ? `${minutesBefore} minutes before the incident started` : `${-minutesBefore} minutes after the incident started`;
    const label = deploy.version ?? deploy.commitSha?.slice(0, 12) ?? "a deploy";
    addEvidence(evidence, {
      rank: 0,
      sourceUri: `/services/${deploy.serviceId}`,
      title: `Deploy of ${deploy.serviceName}: ${label} (${deploy.status.replaceAll("_", " ")})`,
      summary: `${deploy.serviceName} was deployed to ${deploy.environment} ${timing}.`,
      // CI text is untrusted: redacted here and fenced as untrusted data when the prompt is built.
      rawContentExcerpt: excerpt({
        environment: deploy.environment,
        version: deploy.version,
        status: deploy.status,
        commitSha: deploy.commitSha,
        commitMessage: deploy.commitMessage,
        author: deploy.deployedBy,
        url: deploy.prUrl,
        source: deploy.source,
        deployedAt: deploy.deployedAt.toISOString(),
        finishedAt: deploy.finishedAt?.toISOString() ?? null,
      }),
      evidenceType: "deployment",
      severity: null,
      // A deploy shortly before the incident is a stronger lead than one a day earlier.
      confidence: minutesBefore >= 0 && minutesBefore <= 120 ? 0.8 : 0.5,
      observedAt: deploy.deployedAt,
      citationQuery: `sre_service_deployments.id = ${deploy.id}`,
      tags: { source: "supercheck_native", resourceType: "deployment", environment: deploy.environment },
      metadata: { deploymentId: deploy.id, serviceId: deploy.serviceId, commitSha: deploy.commitSha },
    });
  }
}
