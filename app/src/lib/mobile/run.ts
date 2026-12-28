import { and, eq, inArray, sql } from "drizzle-orm";

import { jobTests, jobs, k6PerformanceRuns, projects, reports, runs, user } from "@/db/schema";
import type { AuthContext } from "@/lib/auth-context";
import { liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { loadReport } from "@/lib/mobile/report-failure";
import { RUN_CANCELLATION_MARKER } from "@/lib/run-cancellation-marker";
import { publicRunFailureReason } from "@/lib/run-failure-reason";
import { RUN_REPORT_ENTITY_TYPES, runHasReport } from "@/lib/run-report";
import { db } from "@/utils/db";

/** A failed test's screenshot, served by the access-controlled report route. */
export function screenshotUrl(entityId: string | null, screenshot: string | null | undefined) {
  return entityId && screenshot ? `/api/test-results/${encodeURIComponent(entityId)}/report/${screenshot}` : null;
}

function countTests(testStatuses: unknown, linked: number) {
  if (!testStatuses || typeof testStatuses !== "object" || Array.isArray(testStatuses)) return { total: linked, passed: null, failed: null };
  const statuses = Object.values(testStatuses as Record<string, unknown>);
  return {
    total: Math.max(statuses.length, 0),
    passed: statuses.filter((status) => status === "passed").length,
    failed: statuses.filter((status) => status === "failed" || status === "error").length,
  };
}

/** Everything the app's run screen shows, or null when the project has no such run. */
export async function getMobileRun(context: AuthContext, runId: string) {
  const [run] = await db
    .select({
      id: runs.id,
      status: runs.status,
      trigger: runs.trigger,
      startedAt: runs.startedAt,
      completedAt: runs.completedAt,
      createdAt: runs.createdAt,
      durationMs: runs.durationMs,
      errorDetails: runs.errorDetails,
      testStatuses: sql<unknown>`${runs.metadata}->'testStatuses'`,
      jobId: jobs.id,
      jobName: jobs.name,
      jobType: jobs.jobType,
      triggeredByName: user.name,
      reportUrl: reports.s3Url,
      k6Requests: k6PerformanceRuns.totalRequests,
      k6Failed: k6PerformanceRuns.failedRequests,
      k6P95: k6PerformanceRuns.p95ResponseTimeMs,
      k6ThresholdsPassed: k6PerformanceRuns.thresholdsPassed,
    })
    .from(runs)
    .innerJoin(projects, eq(projects.id, runs.projectId))
    .leftJoin(jobs, eq(jobs.id, runs.jobId))
    .leftJoin(user, eq(user.id, runs.triggeredByUserId))
    .leftJoin(k6PerformanceRuns, eq(k6PerformanceRuns.runId, runs.id))
    .leftJoin(reports, and(sql`${reports.entityId} = ${runs.id}::text`, inArray(reports.entityType, RUN_REPORT_ENTITY_TYPES)))
    .where(and(eq(runs.id, runId), eq(runs.projectId, context.project.id), eq(projects.organizationId, context.organizationId), liveRunOfLiveJob(runs.jobId)))
    .limit(1);
  if (!run) return null;

  const cancelled = run.status === "error" && run.errorDetails === RUN_CANCELLATION_MARKER;
  const failed = !cancelled && (run.status === "failed" || run.status === "error");
  const isPerformance = run.jobType === "k6" || run.k6Requests != null;
  const finished = failed || run.status === "passed";
  const [report, linkedTests, latest] = await Promise.all([
    finished && !isPerformance ? loadReport(run.reportUrl) : null,
    run.jobId ? db.select({ testId: jobTests.testId }).from(jobTests).where(eq(jobTests.jobId, run.jobId)).orderBy(jobTests.orderPosition) : [],
    run.jobId
      ? db.select({ id: runs.id }).from(runs).where(eq(runs.jobId, run.jobId)).orderBy(sql`${runs.createdAt} DESC NULLS LAST`).limit(1)
      : [],
  ]);
  const failures = failed ? (report?.failures ?? []) : [];
  return {
    id: run.id,
    status: cancelled ? "cancelled" : run.status,
    trigger: run.trigger,
    triggeredByName: run.triggeredByName,
    startedAt: run.startedAt ?? run.createdAt,
    completedAt: run.completedAt,
    durationMs: run.durationMs,
    // The job as it is now, with what a new run of it needs.
    job: run.jobId ? { id: run.jobId, name: run.jobName, testIds: linkedTests.map((row) => row.testId) } : null,
    latestRunId: latest[0] && latest[0].id !== run.id ? latest[0].id : null,
    reason: failed ? publicRunFailureReason(run.status, run.errorDetails, runHasReport(run.reportUrl)) : null,
    tests: isPerformance ? null : countTests(run.testStatuses, linkedTests.length || 1),
    performance: isPerformance
      ? { requests: run.k6Requests, failedRequests: run.k6Failed, p95Ms: run.k6P95, thresholdsPassed: run.k6ThresholdsPassed }
      : null,
    /** Page of the web app that shows the full report. It asks for a sign-in itself. */
    reportPath: finished && runHasReport(run.reportUrl) ? `/notification-run/${run.id}` : null,
    /** Every test of the report with its result. `tests` counts what the job runs, so the app uses only this one when it is here. */
    report: report && {
      counts: report.counts,
      tests: report.tests.map(({ failure, ...test }) => ({
        ...test,
        message: failure === null ? null : report.failures[failure]!.message,
        screenshotUrl: failure === null ? null : screenshotUrl(run.id, report.failures[failure]!.screenshot),
      })),
    },
    failures: failures.map(({ screenshot, ...failure }) => ({ ...failure, screenshotUrl: screenshotUrl(run.id, screenshot) })),
  };
}
