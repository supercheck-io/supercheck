import { executedTestCount } from "@/lib/run-test-count";
import { liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { deleteRunWithContext } from "@/lib/resource-deletion/run";
import { isInvalidUuidError, isUuid } from "@/lib/uuid";
import { NextResponse } from "next/server";
import { db } from "@/utils/db";
import { runs, reports, jobs, jobTests, projects } from "@/db/schema";
import { eq, and, count, sql, inArray } from "drizzle-orm";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { runReportPath } from "@/lib/run-report-url";
import { isAgentRun } from "@/lib/agent-test/run-is-agent";
import { sanitizeAgentSummary } from "@/lib/agent-test/run-summary";
import { publicRunFailureReason } from "@/lib/run-failure-reason";
import { RUN_CANCELLATION_MARKER } from "@/lib/run-cancellation-marker";
import { RUN_REPORT_ENTITY_TYPES, runHasReport } from "@/lib/run-report";

import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
// Get run handler - scoped to current project
export async function GET(
  request: Request,
  routeContext: { params: Promise<{ runId: string }> }
) {
  const params = await routeContext.params;
  try {
    const authCtx = await requireAuthContext();
    const runId = params.runId;

    if (!runId) {
      return NextResponse.json({ error: "Missing run ID" }, { status: 400 });
    }

    // Check view permission via context
    const canView = checkPermissionWithContext("job", "view", authCtx);
    if (!canView) {
      return NextResponse.json(
        { error: "Insufficient permissions" },
        { status: 403 }
      );
    }

    // Find the run scoped to current project
    if (!isUuid((await routeContext.params).runId)) return NextResponse.json({ error: "Run not found" }, { status: 404 });
    const result = await db
      .select({
        id: runs.id,
        jobId: runs.jobId,
        jobName: jobs.name,
        status: runs.status,
        durationMs: runs.durationMs,
        startedAt: runs.startedAt,
        completedAt: runs.completedAt,
        logsS3Url: runs.logsS3Url,
        errorDetails: runs.errorDetails,
        reportUrl: reports.s3Url,
        trigger: runs.trigger,
        testId: sql<string | null>`${runs.metadata}->>'testId'`,
        testType: sql<string | null>`${runs.metadata}->>'testType'`,
        testStatuses: sql<unknown>`${runs.metadata}->'testStatuses'`,
        testsNotRun: sql<unknown>`${runs.metadata}->'testsNotRun'`,
        // Only the agent summary leaves the row, through the sanitizer.
        agentMetadata: sql<unknown>`${runs.metadata}->'agent'`,
        projectId: runs.projectId,
        organizationId: projects.organizationId,
      })
      .from(runs)
      .leftJoin(jobs, eq(runs.jobId, jobs.id))
      .innerJoin(projects, eq(runs.projectId, projects.id))
      .leftJoin(
        reports,
        and(
          sql`${reports.entityId} = ${runs.id}::text`,
          // "test" covers single-test runs (`test execute`, playground), whose report is keyed by the run id.
          inArray(reports.entityType, RUN_REPORT_ENTITY_TYPES)
        )
      )
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.projectId, authCtx.project.id),
          eq(projects.organizationId, authCtx.organizationId),
          liveRunOfLiveJob(runs.jobId)
        )
      )
      .limit(1);

    if (result.length === 0) {
      return NextResponse.json({ error: "Run not found" }, { status: 404 });
    }

    const run = result[0];

    // Get test count for this job
    let testCount = 0;
    const executed = executedTestCount(run.testStatuses, run.testsNotRun);
    if (executed !== null) {
      testCount = executed; // what this run executed, not the job's current links
    } else if (run.jobId) {
      const testCountResult = await db
        .select({ count: count() })
        .from(jobTests)
        .where(eq(jobTests.jobId, run.jobId));

      testCount = testCountResult[0]?.count || 0;
    } else if (run.testId) {
      testCount = 1; // a single-test run has no job to count tests through
    }

    const { agentMetadata, testType, logsS3Url, testStatuses: _testStatuses, testsNotRun: _testsNotRun, ...rest } = run;
    const response = {
      ...rest,
      errorDetails: publicRunFailureReason(rest.status, rest.errorDetails, runHasReport(rest.reportUrl)),
      // A user cancellation ends as status 'error' with the marker; a run still stopping already has the marker.
      cancelled: rest.status === "error" && rest.errorDetails === RUN_CANCELLATION_MARKER,
      agent: sanitizeAgentSummary({ agent: agentMetadata }),
      isAgentRun: await isAgentRun({ jobId: run.jobId, testId: run.testId, testType, projectId: authCtx.project.id }),
      reportUrl: runReportPath(run.id, run.reportUrl),
      // The run's console log (k6 runs), served by the access-controlled artifact route, never the storage URL.
      // The artifact route serves the log through the run's report row, so link it only when that row has a location.
      logsUrl: logsS3Url && run.reportUrl ? `/api/test-results/${encodeURIComponent(run.id)}/console.log` : null,
      testCount,
    };

    return NextResponse.json(response);
  } catch (error) {
    if (isInvalidUuidError(error)) {
      return NextResponse.json({ error: "Run not found" }, { status: 404 });
    }
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Error fetching run:", error);
    return NextResponse.json({ error: "Failed to fetch run" }, { status: 500 });
  }
}

// Delete run handler
export async function DELETE(
  request: Request,
  routeContext: { params: Promise<{ runId: string }> },
) {
  try {
    const { runId } = await routeContext.params;
    const context = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, context.isCliAuth);
    if (originError) return originError;
    if (!checkPermissionWithContext("run", "delete", context)) {
      return await permissionDeniedResponse(context.organizationId, "Insufficient permissions");
    }
    if (!isUuid(runId)) return NextResponse.json({ error: "Run not found" }, { status: 404 });
    const result = await deleteRunWithContext(runId, context);
    const status = result.success ? 200 : result.error?.includes("not found") ? 404 : result.error?.includes("active") ? 409 : 500;
    return NextResponse.json(result, { status });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json({ error: "Authentication required" }, { status: authErrorStatus(error) });
    }
    console.error("Error deleting run:", error);
    return NextResponse.json({ success: false, error: "Failed to delete run" }, { status: 500 });
  }
}
