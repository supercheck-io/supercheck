import { runCancelledSql, runSaysNothingSql } from "@/lib/run-status-filter";
import { avgFinishedDurationSql, finishedRunSql, passRateOfFinished, runInLastDaysSql, runTimeSql } from "@/lib/run-metrics";
import { localBucketStarts, validTimeZone } from "@/lib/monitor-aggregation-service";
import { liveJob, liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { isUuid } from '@/lib/uuid';
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/utils/db";
import { jobs, runs } from "@/db/schema";
import { eq, and, desc, count, sql, inArray } from "drizzle-orm";
import {
  IN_FLIGHT_RUN_STATUSES,
  NOT_PASSED_RUN_STATUSES,
} from "@/lib/dashboard/run-outcomes";
import { checkPermissionWithContext } from '@/lib/rbac/middleware';
import { publicRunFailureReason } from '@/lib/run-failure-reason';
import { runHasReportSql } from '@/lib/run-report';
import { requireAuthContext, isAuthError, authErrorStatus } from '@/lib/auth-context';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Playwright Analytics API
 * 
 * GET /api/analytics/playwright
 * Query params:
 *   - jobId (optional): Filter to specific job
 *   - period: 30 | 60 | 90 (days, default 30)
 * 
 * Returns historical Playwright job metrics for trend analysis.
 */
export async function GET(request: NextRequest) {
  try {
    const context = await requireAuthContext();
    const targetProjectId = context.project.id;
    
    // Check permissions
    const canView = checkPermissionWithContext('project', 'view', context);
    if (!canView) {
      return NextResponse.json(
        { error: 'Insufficient permissions' },
        { status: 403 }
      );
    }

    const searchParams = request.nextUrl.searchParams;
    const jobId = searchParams.get('jobId');
    if (jobId && !isUuid(jobId)) {
      return NextResponse.json({ error: 'Invalid jobId' }, { status: 400 });
    }
    const period = parseInt(searchParams.get('period') || '30', 10);

    // Validate period
    const validPeriods = [30, 60, 90];
    const periodDays = validPeriods.includes(period) ? period : 30;
    
    // Days on the viewer's calendar. The edges are computed here: Postgres does not know every zone name a browser
    // sends (Asia/Calcutta, Europe/Kiev).
    const timeZone = validTimeZone(searchParams.get('tz'));
    const dayStarts = localBucketStarts(Date.now() - (periodDays + 1) * DAY_MS, Date.now() + DAY_MS, DAY_MS, timeZone);
    const dayName = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });

    const dbInstance = db;

    // Build conditions for runs query
    const baseRunConditions = [
      runInLastDaysSql(periodDays),
      eq(runs.projectId, targetProjectId),
      sql`${runs.completedAt} IS NOT NULL`,
      // Runs of a job being deleted are gone at once.
      liveRunOfLiveJob(runs.jobId),
    ];

    if (jobId) {
      baseRunConditions.push(eq(runs.jobId, jobId));
    }

    // OPTIMIZED: Execute all independent queries in parallel using Promise.all
    const [playwrightJobs, historicalRuns, aggregateStats, runsPerDay] = await Promise.all([
      // 1. Fetch Playwright jobs
      dbInstance
        .select({
          id: jobs.id,
          name: jobs.name,
          status: jobs.status,
          lastRunAt: jobs.lastRunAt,
        })
        .from(jobs)
        .where(
          and(
            eq(jobs.projectId, targetProjectId),
            eq(jobs.organizationId, context.organizationId),
            eq(jobs.jobType, 'playwright'),
            liveJob()
          )
        )
        .orderBy(desc(jobs.lastRunAt)),

      // 2. Fetch historical runs
      dbInstance
        .select({
          id: runs.id,
          jobId: runs.jobId,
          status: runs.status,
          startedAt: runs.startedAt,
          completedAt: runs.completedAt,
          durationMs: runs.durationMs,
          errorDetails: runs.errorDetails,
          hasReport: runHasReportSql(),
          trigger: runs.trigger,
          jobName: jobs.name,
          jobType: jobs.jobType,
        })
        .from(runs)
        .innerJoin(jobs, eq(runs.jobId, jobs.id))
        .where(
          and(
            ...baseRunConditions,
            eq(jobs.jobType, 'playwright'),
            eq(jobs.organizationId, context.organizationId)
          )
        )
        .orderBy(desc(runTimeSql))
        .limit(100),

      // 3. Calculate aggregate stats
      dbInstance
        .select({
          totalRuns: count(),
          // Same rule as the job page: finished runs only (see lib/run-metrics.ts).
          avgDurationMs: avgFinishedDurationSql(runs.status, runs.durationMs),
          finishedRuns: sql<number>`SUM(CASE WHEN ${finishedRunSql(runs.status)} THEN 1 ELSE 0 END)`,
          // Over every run in the period like the other tiles, not just the 100 listed below.
          p95DurationMs: sql<number | null>`percentile_disc(0.95) WITHIN GROUP (ORDER BY ${runs.durationMs}) FILTER (WHERE ${runs.durationMs} > 0)`,
          passedRuns: sql<number>`SUM(CASE WHEN ${runs.status} = 'passed' THEN 1 ELSE 0 END)`,
          notPassedRuns: sql<number>`SUM(CASE WHEN ${inArray(runs.status, [...NOT_PASSED_RUN_STATUSES])} AND NOT ${runSaysNothingSql()} THEN 1 ELSE 0 END)`,
          inFlightRuns: sql<number>`SUM(CASE WHEN ${inArray(runs.status, [...IN_FLIGHT_RUN_STATUSES])} THEN 1 ELSE 0 END)`,
          cancelledRuns: sql<number>`SUM(CASE WHEN ${runCancelledSql} THEN 1 ELSE 0 END)`,
          totalDurationMs: sql<number>`SUM(COALESCE(${runs.durationMs}, 0))`,
        })
        .from(runs)
        .innerJoin(jobs, eq(runs.jobId, jobs.id))
        .where(
          and(
            ...baseRunConditions,
            eq(jobs.jobType, 'playwright'),
            eq(jobs.organizationId, context.organizationId)
          )
        ),

      // 4. Calculate runs per day
      dbInstance
        .select({
          day: sql<number>`width_bucket(${runTimeSql}, ARRAY[${sql.join(dayStarts.map((t) => sql`${new Date(t).toISOString()}`), sql`, `)}]::timestamptz[])`,
          count: count(),
          passed: sql<number>`SUM(CASE WHEN ${runs.status} = 'passed' THEN 1 ELSE 0 END)`,
          // every terminal non-passed outcome (failed, error, blocked)
          failed: sql<number>`SUM(CASE WHEN ${inArray(runs.status, [...NOT_PASSED_RUN_STATUSES])} AND NOT ${runSaysNothingSql()} THEN 1 ELSE 0 END)`,
          cancelled: sql<number>`SUM(CASE WHEN ${runCancelledSql} THEN 1 ELSE 0 END)`,
        })
        .from(runs)
        .innerJoin(jobs, eq(runs.jobId, jobs.id))
        .where(
          and(
            ...baseRunConditions,
            eq(jobs.jobType, 'playwright'),
            eq(jobs.organizationId, context.organizationId)
          )
        )
        // By position: Postgres does not treat two copies of an expression with parameters as the same one.
        .groupBy(sql`1`)
        .orderBy(sql`1`)
    ]);

    const stats = aggregateStats[0];
    const totalRuns = Number(stats?.totalRuns) || 0;
    const passedRuns = Number(stats?.passedRuns) || 0;
    const notPassedRuns = Number(stats?.notPassedRuns) || 0;
    const inFlightRuns = Number(stats?.inFlightRuns) || 0;
    // Over finished runs only, like the job page: blocked, cancelled and in-flight runs stay in the totals but out of the rate.
    const passRate = passRateOfFinished(passedRuns, Number(stats?.finishedRuns) || 0);
    const avgDurationMs = Math.round(Number(stats?.avgDurationMs) || 0);

    const p95DurationMs = Math.round(Number(stats?.p95DurationMs) || 0);

    // Format runs for response
    const formattedRuns = historicalRuns.map((run, index) => {
      const prevRun = historicalRuns[index + 1];
      const durationDelta = prevRun && run.durationMs !== null && prevRun.durationMs !== null
        ? run.durationMs - prevRun.durationMs
        : null;
      const durationDeltaPercent = prevRun && run.durationMs !== null && prevRun.durationMs !== null && prevRun.durationMs > 0
        ? Math.round(((run.durationMs - prevRun.durationMs) / prevRun.durationMs) * 100 * 10) / 10
        : null;

      return {
        id: run.id,
        jobId: run.jobId,
        jobName: run.jobName,
        status: run.status,
        startedAt: run.startedAt?.toISOString(),
        completedAt: run.completedAt?.toISOString(),
        durationMs: run.durationMs,
        durationFormatted: formatDuration(run.durationMs),
        trigger: run.trigger,
        errorDetails: publicRunFailureReason(run.status, run.errorDetails, run.hasReport)?.substring(0, 200) ?? null, // Truncate for list view
        delta: {
          durationMs: durationDelta,
          durationPercent: durationDeltaPercent,
        }
      };
    });

    // Prepare chart data (for simple line charts)
    const chartData = formattedRuns
      .slice()
      .reverse() // Oldest first for charts
      .map(run => ({
        date: run.startedAt,
        durationMs: run.durationMs,
        durationSeconds: run.durationMs ? Math.round(run.durationMs / 1000) : null,
        status: run.status,
      }));

    const response = NextResponse.json({
      jobs: playwrightJobs,
      runs: formattedRuns,
      stats: {
        totalRuns,
        passRate,
        passedRuns,
        notPassedRuns,
        inFlightRuns,
        cancelledRuns: Number(stats?.cancelledRuns) || 0,
        avgDurationMs,
        avgDurationFormatted: formatDuration(avgDurationMs),
        p95DurationMs,
        p95DurationFormatted: formatDuration(p95DurationMs),
        totalDurationMs: Number(stats?.totalDurationMs) || 0,
        totalDurationMinutes: Math.round((Number(stats?.totalDurationMs) || 0) / 60000 * 10) / 10,
      },
      chartData,
      frequencyData: runsPerDay.map(day => ({
        date: dayName.format(dayStarts[Number(day.day) - 1]),
        total: Number(day.count),
        passed: Number(day.passed),
        failed: Number(day.failed),
        cancelled: Number(day.cancelled) || 0,
      })),
      period: periodDays,
      selectedJobId: jobId,
    });

    response.headers.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    return response;

  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Authentication required' },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Playwright Analytics API error:", error instanceof Error ? error.message : 'Unknown error');
    return NextResponse.json(
      { error: "Failed to fetch Playwright analytics data" },
      { status: 500 }
    );
  }
}

/**
 * Format duration in milliseconds to human-readable string
 */
function formatDuration(ms: number | null): string {
  if (ms === null || ms === undefined) return '-';
  
  if (ms < 1000) {
    return `${ms}ms`;
  }
  
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) {
    return `${seconds}s`;
  }
  
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  
  if (minutes < 60) {
    return remainingSeconds > 0 ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`;
  }
  
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}
