import { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";
import { and, asc, desc, eq, notInArray, sql } from "drizzle-orm";

import { JobDetail, type JobRunSummary } from "@/components/jobs/job-detail";
import { PageBreadcrumbs } from "@/components/page-breadcrumbs";
import { Card, CardContent } from "@/components/ui/card";
import { jobs, jobTests, runs, tests } from "@/db/schema";
import type { Job as ApiJob } from "@/hooks/use-jobs";
import { liveJob } from "@/lib/deletion/visibility";
import { requireProjectContext } from "@/lib/project-context";
import { hasPermissionForUser } from "@/lib/rbac/middleware";
import { RUN_CANCELLATION_MARKER } from "@/lib/run-cancellation-marker";
import { isUuid } from "@/lib/uuid";
import { db } from "@/utils/db";

// Same bound as the monitor page's chart: enough bars to read, few enough to stay a glance.
const CHART_RUNS_LIMIT = 100;
const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

type JobPageProps = { params: Promise<{ id: string }> };

const cancelled = sql<boolean>`coalesce(${runs.errorDetails} = ${RUN_CANCELLATION_MARKER}, false)`;
// A finished run counts toward pass rate and duration: passed, failed or error, but not a user cancellation.
const finished = sql`${runs.status} in ('passed', 'failed', 'error') and not ${cancelled}`;
const runTime = sql`coalesce(${runs.startedAt}, ${runs.createdAt})`;

async function loadSummary(jobId: string, projectId: string): Promise<JobRunSummary> {
  // An ISO string: a Date bound to a raw SQL expression (no column type to map it) is sent as Date.toString().
  const since = new Date(Date.now() - WINDOW_MS).toISOString();
  const ofThisJob = and(eq(runs.jobId, jobId), eq(runs.projectId, projectId));
  const inWindow = and(ofThisJob, sql`${runTime} >= ${since}::timestamptz`);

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

// cache: generateMetadata and the page both need it; one load per request.
const getJobDetail = cache(async (id: string): Promise<{ job: ApiJob; summary: JobRunSummary } | null> => {
  if (!isUuid(id)) return null;
  // Only the active project's jobs, like GET /api/jobs/[id] and /api/runs this page calls.
  const { userId, project } = await requireProjectContext();
  const [job] = await db
    .select({
      id: jobs.id,
      name: jobs.name,
      description: jobs.description,
      cronSchedule: jobs.cronSchedule,
      status: jobs.status,
      jobType: jobs.jobType,
      lastRunAt: jobs.lastRunAt,
      nextRunAt: jobs.nextRunAt,
      createdAt: jobs.createdAt,
      updatedAt: jobs.updatedAt,
      projectId: jobs.projectId,
      organizationId: jobs.organizationId,
    })
    .from(jobs)
    .where(and(eq(jobs.id, id), liveJob()))
    .limit(1);

  if (!job?.projectId || !job.organizationId || job.projectId !== project.id) return null;
  const canView = await hasPermissionForUser(userId, "job", "view", {
    organizationId: job.organizationId,
    projectId: job.projectId,
  });
  if (!canView) return null;

  const [testRows, summary] = await Promise.all([
    db
      .select({ id: tests.id, title: tests.title, type: tests.type })
      .from(tests)
      .innerJoin(jobTests, eq(tests.id, jobTests.testId))
      .where(and(eq(jobTests.jobId, id), eq(tests.projectId, project.id)))
      .orderBy(asc(jobTests.orderPosition)),
    loadSummary(id, project.id),
  ]);

  const iso = (value: Date | null) => (value ? value.toISOString() : null);
  return {
    job: {
      id: job.id,
      name: job.name,
      description: job.description,
      cronSchedule: job.cronSchedule,
      status: job.status as ApiJob["status"],
      jobType: job.jobType as ApiJob["jobType"],
      lastRunAt: iso(job.lastRunAt),
      nextRunAt: iso(job.nextRunAt),
      createdAt: iso(job.createdAt),
      updatedAt: iso(job.updatedAt),
      tests: testRows.map((test) => ({ id: test.id, title: test.title, name: test.title, type: test.type })),
    },
    summary,
  };
});

export async function generateMetadata({ params }: JobPageProps): Promise<Metadata> {
  const { id } = await params;
  const detail = await getJobDetail(id);
  return { title: detail ? `${detail.job.name} | Jobs | Supercheck` : "Job Not Found | Supercheck" };
}

export default async function JobDetailPage({ params }: JobPageProps) {
  const { id } = await params;
  const detail = await getJobDetail(id);
  if (!detail) notFound();

  const { name } = detail.job;
  const breadcrumbs = [
    { label: "Home", href: "/" },
    { label: "Jobs", href: "/jobs" },
    { label: name.length > 30 ? `${name.substring(0, 30)}...` : name, isCurrentPage: true },
  ];

  return (
    <div className="flex flex-1 flex-col">
      <PageBreadcrumbs items={breadcrumbs} />
      <Card className="m-4 shadow-sm">
        <CardContent className="p-4 sm:p-6">
          <JobDetail initialJob={detail.job} summary={detail.summary} />
        </CardContent>
      </Card>
    </div>
  );
}
