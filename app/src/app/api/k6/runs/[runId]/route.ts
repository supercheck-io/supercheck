import { liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { isUuid } from "@/lib/uuid";
import { publicRunFailureReason } from "@/lib/run-failure-reason";
import { runHasReport } from "@/lib/run-report";
import { NextResponse } from "next/server";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/utils/db";
import {
  k6PerformanceRuns,
  runs as runsTable,
  tests,
} from "@/db/schema";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";

type Params = { runId: string };

export async function GET(
  _request: Request,
  context: { params: Promise<Params> }
) {
  const params = await context.params;
  const runId = params.runId;

  if (!runId) {
    return NextResponse.json({ error: "Missing run ID" }, { status: 400 });
  }

  try {
    const authCtx = await requireAuthContext();
    const { project, organizationId } = authCtx;

    // Ensure user can view tests within project
    const canViewTests = checkPermissionWithContext("test", "view", authCtx);

    if (!canViewTests) {
      return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    }

    if (!isUuid((await context.params).runId)) return NextResponse.json({ error: "Run not found" }, { status: 404 });
    const result = await db
      .select({
        id: k6PerformanceRuns.id,
        runId: k6PerformanceRuns.runId,
        testId: k6PerformanceRuns.testId,
        status: k6PerformanceRuns.status,
        startedAt: k6PerformanceRuns.startedAt,
        completedAt: k6PerformanceRuns.completedAt,
        durationMs: k6PerformanceRuns.durationMs,
        location: k6PerformanceRuns.location,
        thresholdsPassed: k6PerformanceRuns.thresholdsPassed,
        totalRequests: k6PerformanceRuns.totalRequests,
        failedRequests: k6PerformanceRuns.failedRequests,
        requestRate: k6PerformanceRuns.requestRate,
        avgResponseTimeMs: k6PerformanceRuns.avgResponseTimeMs,
        p95ResponseTimeMs: k6PerformanceRuns.p95ResponseTimeMs,
        p99ResponseTimeMs: k6PerformanceRuns.p99ResponseTimeMs,
        reportS3Url: k6PerformanceRuns.reportS3Url,
        summaryS3Url: k6PerformanceRuns.summaryS3Url,
        consoleS3Url: k6PerformanceRuns.consoleS3Url,
        errorDetails: k6PerformanceRuns.errorDetails,
        consoleOutput: k6PerformanceRuns.consoleOutput,
        summaryJson: k6PerformanceRuns.summaryJson,
        runStatus: runsTable.status,
        runReportUrl: runsTable.reportS3Url,
        runLogsUrl: runsTable.logsS3Url,
        testTitle: tests.title,
      })
      .from(k6PerformanceRuns)
      .leftJoin(runsTable, eq(runsTable.id, k6PerformanceRuns.runId))
      .leftJoin(tests, eq(tests.id, k6PerformanceRuns.testId))
      .where(
        and(
          eq(k6PerformanceRuns.runId, runId),
          eq(k6PerformanceRuns.projectId, project.id),
          eq(k6PerformanceRuns.organizationId, organizationId),
          liveRunOfLiveJob(k6PerformanceRuns.jobId)
        )
      )
      .limit(1);

    if (result.length === 0) {
      // The worker writes the k6 row when the run ends, so a queued or running run has none yet: answer with
      // the run's own status (a 404 here only adds console errors). Finished runs still 404 until the row lands.
      const [pending] = await db
        .select({ status: runsTable.status, startedAt: runsTable.startedAt, location: runsTable.location })
        .from(runsTable)
        .where(
          and(
            eq(runsTable.id, runId),
            eq(runsTable.projectId, project.id),
            inArray(runsTable.status, ["queued", "running"]),
            liveRunOfLiveJob(runsTable.jobId)
          )
        )
        .limit(1);
      if (pending) {
        return NextResponse.json({ runId, status: pending.status, runStatus: pending.status, startedAt: pending.startedAt, location: pending.location });
      }
      return NextResponse.json({ error: "Run not found" }, { status: 404 });
    }

    // Return app routes, never the internal storage URLs the row stores.
    const row = result[0];
    const artifact = (stored: string | null, file: string) =>
      stored ? `/api/test-results/${encodeURIComponent(row.runId)}/${file}` : null;
    return NextResponse.json({
      ...row,
      errorDetails: publicRunFailureReason(row.runStatus ?? row.status, row.errorDetails, runHasReport(row.runReportUrl)),
      reportS3Url: artifact(row.reportS3Url, "report/report.html"),
      summaryS3Url: artifact(row.summaryS3Url, "summary.json"),
      consoleS3Url: artifact(row.consoleS3Url, "console.log"),
      runReportUrl: artifact(row.runReportUrl, "report/report.html"),
      runLogsUrl: artifact(row.runLogsUrl, "console.log"),
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Error fetching k6 run:", error);
    return NextResponse.json(
      { error: "Failed to fetch run details" },
      { status: 500 }
    );
  }
}
