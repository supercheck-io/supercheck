"use server";

import { executedTestCount } from "@/lib/run-test-count";
import { liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { db } from "@/utils/db";
import { runs, reports, jobs, jobTests, projects, tests } from "@/db/schema";
import type { JobType } from "@/db/schema";
import { eq, and, count, sql, inArray } from "drizzle-orm";
import { RUN_REPORT_ENTITY_TYPES, runHasReport } from "@/lib/run-report";
import {
  requireAuth,
  getUserRole,
  hasPermissionForUser,
} from "@/lib/rbac/middleware";
import { Role } from "@/lib/rbac/permissions";
import { isAgentRun } from "@/lib/agent-test/run-is-agent";
import { sanitizeAgentSummary, type AgentRunSummary } from "@/lib/agent-test/run-summary";
import { runReportPath } from "@/lib/run-report-url";
import { publicRunFailureReason } from "@/lib/run-failure-reason";

// Type based on the actual API response from /api/runs/[runId]
type RunResponse = {
  id: string;
  jobId: string | null;
  jobName?: string | undefined;
  projectName?: string | undefined;
  jobType?: JobType;
  status: string;
  duration?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  logs?: string | null;
  errorDetails?: string | null;
  reportUrl?: string | null;
  timestamp?: string;
  testCount?: number;
  trigger?: string;
  location?: string | null;
  agent?: AgentRunSummary;
  /** Server-computed: the run is, or contains, an agent test. */
  isAgentRun?: boolean;
};

export async function getRun(
  runId: string,
  /** The main run page passes the active project; alert links (notification-run) open any run the user may view. */
  options: { projectId?: string } = {}
): Promise<RunResponse | null> {
  try {
    if (!runId) {
      throw new Error("Missing run ID");
    }

    // Check authentication
    const { userId } = await requireAuth();

    // First, find the run and its associated job/project without filtering by active project
    const result = await db
      .select({
        id: runs.id,
        jobId: runs.jobId,
        jobName: jobs.name,
        testTitle: tests.title,
        projectName: projects.name,
        status: runs.status,
        durationMs: runs.durationMs,
        startedAt: runs.startedAt,
        completedAt: runs.completedAt,
        logs: runs.logs,
        errorDetails: runs.errorDetails,
        reportUrl: reports.s3Url,
        trigger: runs.trigger,
        location: runs.location,
        metadata: runs.metadata,
        jobType: jobs.jobType,
        projectId: projects.id,
        organizationId: projects.organizationId,
      })
      .from(runs)
      .leftJoin(jobs, eq(runs.jobId, jobs.id))
      .leftJoin(projects, sql`${projects.id} = coalesce(${runs.projectId}, ${jobs.projectId})`)
      // A single-test run has no job: its title comes from the test in the same project.
      .leftJoin(
        tests,
        and(
          // Compare as uuid (the text cast would defeat the primary key index); malformed metadata matches nothing.
          sql`${tests.id} = CASE WHEN ${runs.metadata}->>'testId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (${runs.metadata}->>'testId')::uuid END`,
          eq(tests.projectId, runs.projectId)
        )
      )
      .leftJoin(
        reports,
        and(
          sql`${reports.entityId} = ${runs.id}::text`,
          inArray(reports.entityType, RUN_REPORT_ENTITY_TYPES)
        )
      )
      .where(and(eq(runs.id, runId), liveRunOfLiveJob(runs.jobId)))
      .limit(1);

    if (result.length === 0) {
      return null;
    }

    const { metadata, testTitle, ...run } = result[0];
    // Playground runs carry a testId even when the test was never saved.
    const hasTest = typeof (metadata as { testId?: unknown } | null)?.testId === "string";

    // Check if user has access to this run's organization
    const userRole = await getUserRole(userId);

    if (!run.organizationId || !run.projectId) return null;
    if (options.projectId && run.projectId !== options.projectId) return null;
    if (userRole !== Role.SUPER_ADMIN) {
      const canView = await hasPermissionForUser(userId, "run", "view", {
        organizationId: run.organizationId,
        projectId: run.projectId,
      });

      if (!canView) {
        throw new Error("Access denied: Insufficient permissions to view this run");
      }
    }

    // Get test count for this job (if associated with a job)
    let testCount = 0;
    const recorded = metadata as { testStatuses?: unknown; testsNotRun?: unknown } | null;
    const executed = executedTestCount(recorded?.testStatuses, recorded?.testsNotRun);
    if (executed !== null) {
      testCount = executed; // what this run executed, not the job's current links
    } else if (run.jobId) {
      const testCountResult = await db
        .select({ count: count() })
        .from(jobTests)
        .where(eq(jobTests.jobId, run.jobId));

      testCount = testCountResult[0]?.count || 0;
    } else if (hasTest) {
      testCount = 1; // a single-test run has no job to count tests through
    }

    const computeDuration = () => {
      // A blocked run never executed: its timestamps measure queue time, not a duration.
      if (run.status === "blocked") return null;
      // Use durationMs if available
      if (run.durationMs !== null && run.durationMs !== undefined && run.durationMs > 0) {
        const seconds = Math.round(run.durationMs / 1000);
        if (seconds >= 60) {
          const minutes = Math.floor(seconds / 60);
          const remainder = seconds % 60;
          return `${minutes}m${remainder ? ` ${remainder}s` : ""}`.trim();
        }
        if (seconds === 0) {
          return "<1s";
        }
        return `${seconds}s`;
      }
      // Fallback to calculating from timestamps
      if (run.startedAt && run.completedAt) {
        const start = run.startedAt.getTime();
        const end = run.completedAt.getTime();
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
          const seconds = Math.round((end - start) / 1000);
          if (seconds >= 60) {
            const minutes = Math.floor(seconds / 60);
            const remainder = seconds % 60;
            return `${minutes}m${remainder ? ` ${remainder}s` : ""}`.trim();
          }
          if (seconds === 0) {
            return "<1s";
          }
          if (seconds > 0) {
            return `${seconds}s`;
          }
        }
      }
      return null;
    };

    const response: RunResponse = {
      ...run,
      reportUrl: runReportPath(run.id, run.reportUrl),
      errorDetails: publicRunFailureReason(run.status, run.errorDetails, runHasReport(run.reportUrl)),
      jobName: run.jobName || testTitle || (hasTest ? "Playground test" : undefined),
      projectName: run.projectName || undefined,
      // A single k6 test run has no job; its stored test type marks it as performance.
      jobType: run.jobType || ((metadata as { testType?: unknown } | null)?.testType === "performance" ? "k6" : undefined),
      duration: computeDuration(),
      startedAt: run.startedAt?.toISOString() || null,
      completedAt: run.completedAt?.toISOString() || null,
      location: run.location || null,
      testCount,
      agent: sanitizeAgentSummary(metadata),
      isAgentRun: await isAgentRun({ jobId: run.jobId, testId: (metadata as { testId?: unknown } | null)?.testId, testType: (metadata as { testType?: unknown } | null)?.testType, projectId: run.projectId }),
    };

    return response;
  } catch (error) {
    console.error("Error fetching run:", error);
    throw new Error("Failed to fetch run");
  }
}
