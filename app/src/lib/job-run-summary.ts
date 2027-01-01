import { and, desc, eq, notInArray, sql } from "drizzle-orm";

import { runs } from "@/db/schema";
import { liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { RUN_CANCELLATION_MARKER } from "@/lib/run-cancellation-marker";
import { finishedRunSql, runInLastDaysSql, runTimeSql } from "@/lib/run-metrics";
import { db } from "@/utils/db";

/** A finished run in the 30-day chart. "failed" covers failed and errored runs. */
export interface JobChartRun {
  id: string;
  outcome: "passed" | "failed";
  status: string;
  at: string;
  durationMs: number | null;
}

/** Computed on the server over the job's runs in the last 30 days (see the page for the rules). */
export interface JobRunSummary {
  runs30d: number;
  finished30d: number;
  passed30d: number;
  avgDurationMs: number | null;
  lastRun: { id: string; status: string; at: string } | null;
  chart: JobChartRun[];
}

// Same bound as the monitor page's chart: enough bars to read, few enough to stay a glance.
export const CHART_RUNS_LIMIT = 100;
const WINDOW_DAYS = 30;

const cancelled = sql<boolean>`coalesce(${runs.errorDetails} = ${RUN_CANCELLATION_MARKER}, false)`;
// A finished run counts toward pass rate and duration: passed, failed or error, but not a user cancellation or a run that a worker restart cut off.
const finished = finishedRunSql(runs.status);
const runTime = runTimeSql;

/** 30-day summary of one job's runs, scoped to its project. Callers check access to the job first. */
export async function loadJobRunSummary(jobId: string, projectId: string): Promise<JobRunSummary> {
  // liveRunOfLiveJob: a job whose deletion starts mid-request shows no runs, as in /api/runs.
  const ofThisJob = and(eq(runs.jobId, jobId), eq(runs.projectId, projectId), liveRunOfLiveJob(runs.jobId));
  const inWindow = and(ofThisJob, runInLastDaysSql(WINDOW_DAYS));

  const [[totals], chartRows, [last]] = await Promise.all([
    db
      .select({
        total: sql<number>`count(*)`,
        finished: sql<number>`count(*) filter (where ${finished})`,
        passed: sql<number>`count(*) filter (where ${runs.status} = 'passed')`,
        avgMs: sql<number | null>`avg(${runs.durationMs}) filter (where ${finished} and ${runs.durationMs} > 0)`,
      })
      .from(runs)
      .where(inWindow),
    db
      .select({ id: runs.id, status: runs.status, at: runTime, durationMs: runs.durationMs })
      .from(runs)
      .where(and(inWindow, finished))
      .orderBy(desc(runTime), desc(runs.id))
      .limit(CHART_RUNS_LIMIT),
    db
      .select({ id: runs.id, status: runs.status, at: sql<Date>`coalesce(${runs.completedAt}, ${runTime})`, cancelled })
      .from(runs)
      .where(and(ofThisJob, notInArray(runs.status, ["queued", "running"])))
      .orderBy(desc(runTime), desc(runs.id))
      .limit(1),
  ]);

  const iso = (value: Date | string) => new Date(value).toISOString();
  return {
    runs30d: Number(totals?.total ?? 0),
    finished30d: Number(totals?.finished ?? 0),
    passed30d: Number(totals?.passed ?? 0),
    avgDurationMs: totals?.avgMs === null || totals?.avgMs === undefined ? null : Number(totals.avgMs),
    lastRun: last
      ? { id: last.id, status: last.status === "error" && last.cancelled ? "cancelled" : last.status, at: iso(last.at) }
      : null,
    chart: chartRows.reverse().map((row) => ({
      id: row.id,
      outcome: row.status === "passed" ? "passed" : "failed",
      status: row.status,
      at: iso(row.at as Date | string),
      durationMs: row.durationMs,
    })),
  };
}
