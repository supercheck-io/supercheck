import { liveJob, liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/utils/db";
import { runs, jobs, reports } from "@/db/schema";
import { desc, eq, and, sql, inArray, isNotNull } from "drizzle-orm";
import { checkPermissionWithContext } from '@/lib/rbac/middleware';
import { requireAuthContext, isAuthError, authErrorStatus } from '@/lib/auth-context';
import { isUuid } from '@/lib/uuid';
import { loadCreators } from "@/lib/creators";
import { RUN_STATUS_FILTERS, isRunStatusFilter, runCancelledSql, runStatusCondition } from "@/lib/run-status-filter";
import { runReportPath } from "@/lib/run-report-url";

export async function GET(request: NextRequest) {
  try {
    // Require authentication and project context
    const context = await requireAuthContext();

    // PERFORMANCE: Use checkPermissionWithContext to avoid 5-8 duplicate DB queries
    // that would happen with hasPermission() after requireAuthContext()
    const canView = checkPermissionWithContext('job', 'view', context);

    if (!canView) {
      return NextResponse.json(
        { error: 'Insufficient permissions' },
        { status: 403 }
      );
    }

    const { searchParams } = new URL(request.url);
    // A non-numeric value (?page=abc) would otherwise become NaN and fail in Postgres with a 500.
    const safeInt = (value: string | null, fallback: number) => {
      const parsed = Number.parseInt(value ?? "", 10);
      return Number.isSafeInteger(parsed) ? parsed : fallback;
    };
    const pageParam = searchParams.get('page');
    // A non-integer page is a bad request, like a non-integer limit.
    const page = pageParam === null || pageParam === '' ? 1 : /^[+-]?\d+$/.test(pageParam) ? safeInt(pageParam, 1) : 0;
    const limitParam = searchParams.get('limit');
    const jobId = searchParams.get('jobId');
    // An empty ?jobId= means no filter, like a missing one. A malformed id is a bad request, not a missing job.
    if (jobId && !isUuid(jobId)) {
      return NextResponse.json({ error: 'Invalid jobId' }, { status: 400 });
    }
    const status = searchParams.get('status');

    // If no limit specified, fetch all data (for client-side filtering)
    // If limit specified, use pagination (max 1000 for safety)
    const fetchAll = !limitParam;
    // A non-integer limit is a bad request (like ?limit=-5), not a silent fallback.
    const limit = fetchAll ? 1000 : Math.min(/^[+-]?\d+$/.test(limitParam) ? safeInt(limitParam, 10) : 0, 1000);

    // Validate pagination parameters
    if (page < 1 || limit < 1) {
      return NextResponse.json(
        { error: 'Invalid pagination parameters. Page must be >= 1, limit must be >= 1' },
        { status: 400 }
      );
    }

    const offset = fetchAll ? 0 : (page - 1) * limit;

    // SECURITY: Always filter by org/project from session, never trust client params
    const filters = [eq(runs.projectId, context.project.id)];
    
    // Optional additional filters
    if (jobId) filters.push(eq(runs.jobId, jobId));
    if (status) {
      if (!isRunStatusFilter(status)) {
        return NextResponse.json(
          { error: `Invalid status filter. Valid values are: ${RUN_STATUS_FILTERS.join(', ')}` },
          { status: 400 }
        );
      }
      filters.push(runStatusCondition(status));
    }

    // The run's job, only when it belongs to the organization and is not being deleted. An inner lateral join with
    // LIMIT 1 tells the planner that nearly every run has one, so it reads runs newest first from
    // runs_project_recent_idx and stops at the page. With a plain join it expects few matches and sorts every run.
    const runJob = db
      .select({ name: jobs.name, jobType: jobs.jobType, cronSchedule: jobs.cronSchedule })
      .from(jobs)
      .where(and(eq(jobs.id, runs.jobId), eq(jobs.organizationId, context.organizationId), liveJob()))
      .limit(1)
      .as("run_job");

    // PERFORMANCE: Run count and data queries in parallel
    const [countResult, result] = await Promise.all([
      // Count query
      db
        .select({ count: sql<number>`count(*)` })
        .from(runs)
        .innerJoin(jobs, eq(runs.jobId, jobs.id))
        // Runs of a job being deleted are gone for the user at once (playground runs have no job).
        .where(and(...filters, eq(jobs.organizationId, context.organizationId), liveRunOfLiveJob(runs.jobId))),
      // Data query with all details
      db
        .select({
          id: runs.id,
          jobId: runs.jobId,
          jobName: runJob.name,
          jobType: runJob.jobType,
          cronSchedule: sql<string | null>`coalesce(${runs.metadata}->>'cronSchedule', ${runJob.cronSchedule})`,
          status: runs.status,
          durationMs: runs.durationMs,
          startedAt: runs.startedAt,
          completedAt: runs.completedAt,
          // logs: runs.logs, // OPTIMIZED: Exclude logs from list view to reduce payload size
          // errorDetails: runs.errorDetails, // OPTIMIZED: Exclude full error details from list view
          // A user cancellation is stored as status 'error'; flag it without shipping the details.
          cancelled: runCancelledSql,
          trigger: runs.trigger,
          location: runs.location,
          triggeredByUserId: runs.triggeredByUserId,
          triggerKeyName: sql<string | null>`${runs.metadata}->>'triggerKeyName'`,
        })
        .from(runs)
        .innerJoinLateral(runJob, sql`true`)
        .where(and(...filters))
        // Queued runs have no startedAt (NULL sorts first in DESC); fall back to createdAt and break ties by id.
        .orderBy(desc(sql`coalesce(${runs.startedAt}, ${runs.createdAt})`), desc(runs.id))
        .limit(limit)
        .offset(offset),
    ]);

    const total = Number(countResult[0]?.count ?? 0);

    // Reports are looked up for this page's runs only, never joined to every report.
    const [creatorOf, pageReports] = await Promise.all([
      loadCreators(result.map((run) => run.triggeredByUserId)),
      result.length === 0
        ? []
        : db
            .select({ runId: reports.entityId, s3Url: reports.s3Url })
            .from(reports)
            .where(and(inArray(reports.entityType, ["job", "k6_job"]), inArray(reports.entityId, result.map((run) => run.id)), isNotNull(reports.s3Url))),
    ]);
    const reportUrlOf = new Map(pageReports.map((report) => [report.runId, report.s3Url]));
    // The raw user id stays server-side; clients get the name and avatar.
    const withoutTriggeredByUserId = <T extends { triggeredByUserId: unknown }>({ triggeredByUserId: _omit, ...rest }: T) => rest;

    // Convert dates to ISO strings and format duration
    const formattedRuns = result.map(run => {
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

      return {
        ...withoutTriggeredByUserId(run),
        triggeredByName: creatorOf(run.triggeredByUserId).createdByName,
        triggeredByImage: creatorOf(run.triggeredByUserId).createdByImage,
        reportUrl: runReportPath(run.id, reportUrlOf.get(run.id)),
        duration: computeDuration(),
        startedAt: run.startedAt ? run.startedAt.toISOString() : null,
        completedAt: run.completedAt ? run.completedAt.toISOString() : null,
      };
    });

    // Calculate pagination metadata
    const totalPages = Math.ceil(total / limit);
    const hasNextPage = page < totalPages;
    const hasPrevPage = page > 1;

    return NextResponse.json({
      data: formattedRuns,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNextPage,
        hasPrevPage,
      },
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Authentication required' },
        { status: authErrorStatus(error) }
      );
    }
    console.error('Error fetching runs:', error);
    return NextResponse.json(
      { error: 'Failed to fetch runs' },
      { status: 500 }
    );
  }
}
