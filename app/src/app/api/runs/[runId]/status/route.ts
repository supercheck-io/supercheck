import { liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { publicRunFailureReason } from "@/lib/run-failure-reason";
import { RUN_CANCELLATION_MARKER } from "@/lib/run-cancellation-marker";
import { isUuid } from "@/lib/uuid";
import { NextResponse } from "next/server";
import { db } from "@/utils/db";
import { runs, reports, jobs } from "@/db/schema";
import { eq, and, inArray } from "drizzle-orm";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { runReportPath } from "@/lib/run-report-url";
import { RUN_REPORT_ENTITY_TYPES, runHasReport } from "@/lib/run-report";

export async function GET(
  request: Request, 
  context: { params: Promise<{ runId: string }> }
) {
  const params = await context.params;
  const runId = params.runId;

  if (!runId) {
    return NextResponse.json({ error: "Run ID is required" }, { status: 400 });
  }

  try {
    // Require authentication and project context
    const authCtx = await requireAuthContext();

    // Check view permission via context
    const canView = checkPermissionWithContext("job", "view", authCtx);
    if (!canView) {
      return NextResponse.json(
        { error: "Insufficient permissions" },
        { status: 403 }
      );
    }

    // Fetch run scoped to current project
    // Use leftJoin to support playground/single-test runs where jobId is null
    if (!isUuid((await context.params).runId)) return NextResponse.json({ error: "Run not found" }, { status: 404 });
    const runResult = await db
      .select({
        id: runs.id,
        jobId: runs.jobId,
        status: runs.status,
        startedAt: runs.startedAt,
        completedAt: runs.completedAt,
        durationMs: runs.durationMs,
        errorDetails: runs.errorDetails,
      })
      .from(runs)
      .leftJoin(jobs, eq(runs.jobId, jobs.id))
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.projectId, authCtx.project.id),
          liveRunOfLiveJob(runs.jobId)
        )
      )
      .limit(1);

    if (runResult.length === 0) {
      return NextResponse.json({ error: "Run not found" }, { status: 404 });
    }

    const run = runResult[0];

    // Fetch report details for this run
    const reportResult = await db.query.reports.findFirst({
      where: and(
        eq(reports.entityId, runId),
        inArray(reports.entityType, RUN_REPORT_ENTITY_TYPES)
      ),
      columns: {
        s3Url: true
      }
    });

    // Return the relevant fields including the report URL
    return NextResponse.json({
      runId: run.id,
      jobId: run.jobId,
      status: run.status,
      startedAt: run.startedAt,
      completedAt: run.completedAt,
      durationMs: run.durationMs,
      errorDetails: publicRunFailureReason(run.status, run.errorDetails, runHasReport(reportResult?.s3Url)),
      cancelled: run.status === "error" && run.errorDetails === RUN_CANCELLATION_MARKER,
      // Use s3Url from reportResult if found, otherwise null
      reportUrl: runReportPath(run.id, reportResult?.s3Url),
    });

  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    console.error(`Error fetching status for run ${runId}:`, error);
    return NextResponse.json(
      { error: "Failed to fetch run status" },
      { status: 500 }
    );
  }
} 