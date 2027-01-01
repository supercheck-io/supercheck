import { and, asc, desc, eq, inArray, isNull, lt, not, sql } from "drizzle-orm";

import { jobTests, jobs, k6PerformanceRuns, projects, reports, runs, tests } from "@/db/schema";
import { liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { hasPermissionForUser, requireAuth } from "@/lib/rbac/middleware";
import { loadReport, readableError } from "@/lib/report-failure";
import { RUN_CANCELLATION_MARKER } from "@/lib/run-cancellation-marker";
import { publicRunFailureReason } from "@/lib/run-failure-reason";
import { RUN_REPORT_ENTITY_TYPES, runHasReport } from "@/lib/run-report";
import { runSaysNothingSql } from "@/lib/run-status-filter";
import { findOpenIncidentsByJob, type OpenMonitorIncident } from "@/lib/sre/incident-resources";
import { detectTimeoutError, getTimeoutErrorMessages } from "@/lib/timeout-utils";
import { executedTestCount } from "@/lib/run-test-count";
import { isUuid } from "@/lib/uuid";
import { db } from "@/utils/db";

const MAX_REASON_LENGTH = 300;
/** The run was stopped at its time limit; the worker writes exactly this. */
const TIMED_OUT = /^Execution timed out after \d+ms$/;

export type RunFailure = {
  /** The first test that failed; null when the run failed as a whole, or it is not known. */
  title: string | null;
  /** Failed tests of those that ran, when there were several; counted like the run's Tests Executed. */
  count: { failed: number; total: number } | null;
  /** One line; null when it could not be read. */
  reason: string | null;
  line: number | null;
  /** The saved test, when it still exists. */
  test: { id: string; title: string } | null;
  /** What the same test did in the run before; null when there is none. */
  previous: "passed" | "failed" | null;
  /** Most severe first. */
  incidents: OpenMonitorIncident[];
  /** The job to run again, when this person may. */
  runAgain: { jobId: string; jobName: string } | null;
};

/** What the line says when its data could not be loaded. */
const UNKNOWN: RunFailure = { title: null, count: null, reason: null, line: null, test: null, previous: null, incidents: [], runAgain: null };

function firstLine(text: string | null | undefined): string | null {
  if (!text) return null;
  if (TIMED_OUT.test(text)) return getTimeoutErrorMessages(detectTimeoutError(text)).message;
  const line = readableError(text)?.split("\n")[0]!.trim().replace(/^Error: /, "").replace(/ See the report for details\.$/, "");
  if (!line) return null;
  return line.length > MAX_REASON_LENGTH ? `${line.slice(0, MAX_REASON_LENGTH)}…` : line;
}

function testStatusesOf(metadata: unknown): Record<string, unknown> {
  const statuses = (metadata as { testStatuses?: unknown } | null)?.testStatuses;
  return statuses && typeof statuses === "object" && !Array.isArray(statuses) ? (statuses as Record<string, unknown>) : {};
}

function testsNotRunOf(metadata: unknown): unknown[] {
  const ids = (metadata as { testsNotRun?: unknown } | null)?.testsNotRun;
  return Array.isArray(ids) ? ids : [];
}

/**
 * What broke in a failed run and why, or null for a run that did not fail. Never throws: the rest of the run page works
 * without it. The caller has checked that the person may view the run.
 */
export async function loadRunFailure(runId: string): Promise<RunFailure | null> {
  try {
    return await readRunFailure(runId);
  } catch (error) {
    console.error("Could not read why a run failed:", error instanceof Error ? error.name : "Unknown error");
    return UNKNOWN;
  }
}

async function readRunFailure(runId: string): Promise<RunFailure | null> {
  const { userId } = await requireAuth();
  const [run] = await db
    .select({
      status: runs.status,
      errorDetails: runs.errorDetails,
      createdAt: runs.createdAt,
      metadata: runs.metadata,
      projectId: projects.id,
      organizationId: projects.organizationId,
      jobId: jobs.id,
      jobName: jobs.name,
      jobType: jobs.jobType,
      k6TestId: k6PerformanceRuns.testId,
      reportUrl: reports.s3Url,
    })
    .from(runs)
    .innerJoin(projects, eq(projects.id, runs.projectId))
    .leftJoin(jobs, eq(jobs.id, runs.jobId))
    .leftJoin(k6PerformanceRuns, eq(k6PerformanceRuns.runId, runs.id))
    .leftJoin(reports, and(sql`${reports.entityId} = ${runs.id}::text`, inArray(reports.entityType, RUN_REPORT_ENTITY_TYPES)))
    .where(and(eq(runs.id, runId), liveRunOfLiveJob(runs.jobId)))
    .limit(1);
  if (!run || !["failed", "error"].includes(run.status) || run.errorDetails === RUN_CANCELLATION_MARKER) return null;

  const scope = { organizationId: run.organizationId, projectId: run.projectId };
  const metadata = run.metadata as { testId?: unknown; testType?: unknown } | null;
  const isPerformance = run.jobType === "k6" || run.k6TestId !== null || metadata?.testType === "performance";
  const hasReport = runHasReport(run.reportUrl);
  const [report, mayViewIncidents, mayRun] = await Promise.all([
    isPerformance ? null : loadReport(run.reportUrl),
    run.jobId ? hasPermissionForUser(userId, "sre_incident", "view", scope) : false,
    run.jobId ? hasPermissionForUser(userId, "job", "trigger", scope) : false,
  ]);
  const failure = report?.failures[0];

  // Without its report, a job run still knows which of its tests failed.
  const statuses = Object.entries(testStatusesOf(run.metadata));
  // A script without a test is stored as failed, but it did not run.
  const notRun = testsNotRunOf(run.metadata);
  // A script that the run's time limit cut off is stored as failed too, and cannot be told from one that did fail.
  const timedOut = TIMED_OUT.test(run.errorDetails ?? "");
  const failed = timedOut ? [] : statuses.filter(([id, status]) => status === "failed" && !notRun.includes(id));
  const single = typeof metadata?.testId === "string" ? metadata.testId : null;
  // Stored results are sorted by id, so which of several failed first comes from the order of the job.
  const several = !failure?.testId && run.jobId && failed.length > 1 ? failed.map(([id]) => id).filter(isUuid) : [];
  const [first] = several.length
    ? await db.select({ id: jobTests.testId }).from(jobTests).where(and(eq(jobTests.jobId, run.jobId!), inArray(jobTests.testId, several))).orderBy(asc(jobTests.orderPosition)).limit(1)
    : [];
  const testId = failure?.testId ?? run.k6TestId ?? first?.id ?? failed[0]?.[0] ?? single;
  const count = { failed: failed.length, total: executedTestCount(testStatusesOf(run.metadata), notRun) ?? 0 };

  const [test, previous, incidents] = await Promise.all([
    testId && isUuid(testId)
      ? db.select({ id: tests.id, title: tests.title }).from(tests).where(and(eq(tests.id, testId), eq(tests.projectId, run.projectId))).limit(1).then((rows) => rows[0] ?? null)
      : null,
    testId && run.createdAt ? previousResult({ ...run, createdAt: run.createdAt }, testId) : null,
    run.jobId && mayViewIncidents ? findOpenIncidentsByJob(scope, run.jobId) : [],
  ]);

  // A report that is there but cannot be read: other stored text may be about something else than the tests.
  const unreadable = hasReport && !isPerformance && !report;
  const stored = firstLine(publicRunFailureReason(run.status, run.errorDetails, hasReport));
  return {
    title: failure?.title ?? test?.title ?? null,
    count: count.failed && count.total > 1 ? count : null,
    reason: failure ? firstLine(failure.message) : unreadable && !timedOut ? null : stored,
    line: failure?.line ?? null,
    test,
    // Results are kept per script: with several tests in it, another one may have failed then.
    previous: previous === "failed" && failure && !failure.alone ? null : previous,
    incidents,
    runAgain: run.jobId && mayRun ? { jobId: run.jobId, jobName: run.jobName ?? "Job" } : null,
  };
}

/** The test's result in the run before this one, when that run says something about it. */
async function previousResult(run: { jobId: string | null; projectId: string; createdAt: Date; k6TestId: string | null }, testId: string): Promise<RunFailure["previous"]> {
  const [earlier] = await db
    .select({ status: runs.status, metadata: runs.metadata, errorDetails: runs.errorDetails })
    .from(runs)
    .where(and(
      eq(runs.projectId, run.projectId),
      liveRunOfLiveJob(runs.jobId),
      run.jobId ? eq(runs.jobId, run.jobId) : and(isNull(runs.jobId), sql`${runs.metadata}->>'testId' = ${testId}`),
      lt(runs.createdAt, run.createdAt),
      inArray(runs.status, ["passed", "failed", "error"]),
      not(runSaysNothingSql()),
      // A k6 job can have another test now than it had then.
      run.k6TestId ? inArray(runs.id, db.select({ id: k6PerformanceRuns.runId }).from(k6PerformanceRuns).where(eq(k6PerformanceRuns.testId, run.k6TestId))) : undefined,
    ))
    .orderBy(desc(runs.createdAt))
    .limit(1);
  // A Playwright job has one result per test; a k6 job or a single test has the run's own.
  if (testsNotRunOf(earlier?.metadata).includes(testId)) return null;
  const perTest = Boolean(run.jobId && !run.k6TestId);
  const status = perTest ? testStatusesOf(earlier?.metadata)[testId] : earlier?.status;
  // The time limit of a job run cut this test off, or it failed before that: it is not known which.
  if (perTest && status === "failed" && TIMED_OUT.test(earlier?.errorDetails ?? "")) return null;
  return status === "passed" || status === "failed" ? status : null;
}
