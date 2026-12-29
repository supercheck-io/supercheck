import { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";
import { and, asc, eq } from "drizzle-orm";

import { JobDetail } from "@/components/jobs/job-detail";
import { PageBreadcrumbs } from "@/components/page-breadcrumbs";
import { Card, CardContent } from "@/components/ui/card";
import { jobs, jobTests, tests } from "@/db/schema";
import type { Job as ApiJob } from "@/hooks/use-jobs";
import { liveJob } from "@/lib/deletion/visibility";
import { requirePageContext } from "@/lib/require-page-context";
import { hasPermissionForUser } from "@/lib/rbac/middleware";
import { loadJobRunSummary, type JobRunSummary } from "@/lib/job-run-summary";
import { isUuid } from "@/lib/uuid";
import { db } from "@/utils/db";

type JobPageProps = { params: Promise<{ id: string }> };

// cache: generateMetadata and the page both need it; one load per request.
const getJobDetail = cache(async (id: string): Promise<{ job: ApiJob; summary: JobRunSummary } | null> => {
  if (!isUuid(id)) return null;
  // Only the active project's jobs, like GET /api/jobs/[id] and /api/runs this page calls.
  const { userId, project } = await requirePageContext(`/jobs/${id}`);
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
      alertConfig: jobs.alertConfig,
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
    loadJobRunSummary(id, project.id),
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
      alertConfig: job.alertConfig,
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
    // Desktop fits the window (no page scrollbar); data-fit-fill tells the run table's fit what is stretched space.
    <div data-fit-viewport data-fit-fill className="flex min-h-0 flex-1 flex-col lg:min-h-[560px]">
      <PageBreadcrumbs items={breadcrumbs} />
      <Card data-fit-fill className="m-4 flex min-h-0 flex-1 flex-col shadow-sm">
        <CardContent data-fit-fill className="flex min-h-0 flex-1 flex-col p-4 sm:p-6 lg:p-4">
          <JobDetail initialJob={detail.job} summary={detail.summary} />
        </CardContent>
      </Card>
    </div>
  );
}
