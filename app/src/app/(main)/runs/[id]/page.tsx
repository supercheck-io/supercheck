import { RunDetails } from "@/components/runs/run-details";
import { RunFailureLine, RunFailureLineSkeleton } from "@/components/runs/run-failure-line";
import { getRun } from "@/actions/get-runs";
import { requirePageContext } from "@/lib/require-page-context";
import { notFound } from "next/navigation";
import { PageBreadcrumbs } from "@/components/page-breadcrumbs";
import { Suspense } from "react";
import { RUN_CANCELLATION_MARKER } from "@/lib/run-cancellation-marker";
import { isUuid } from "@/lib/uuid";
import { getBackTarget } from "@/lib/run-navigation";
import { Skeleton } from "@/components/ui/skeleton";

type Params = {
  params: Promise<{
    id: string;
  }>;
  searchParams: Promise<{ from?: string | string[] }>;
};

function DetailSkeleton() {
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-10 w-24" />
      </div>
      <Skeleton className="h-[300px] w-full" />
      <Skeleton className="h-[400px] w-full" />
    </div>
  );
}

export default async function RunPage({ params, searchParams }: Params) {
  const { id } = await params;
  const back = getBackTarget((await searchParams).from);

  if (!isUuid(id)) notFound();
  // A failed load goes to the error page, where it can be tried again.
  const { project } = await requirePageContext(`/runs/${id}`);
  const run = await getRun(id, { projectId: project.id });
  if (!run) notFound();

  const failed = ["failed", "error"].includes(run.status) && run.errorDetails !== RUN_CANCELLATION_MARKER;
  const jobLabel =
    run.jobName && run.jobName.length > 20
      ? `${run.jobName.substring(0, 20)}...`
      : run.jobName || id;

  const breadcrumbs = [
    { label: "Home", href: "/" },
    { label: back.crumb, href: back.crumbHref },
    {
      label: jobLabel,
      href: run.jobId ? `/jobs/${run.jobId}` : back.crumbHref,
    },
    { label: "Report", isCurrentPage: true },
  ];

  return (
    <div data-fit-viewport className={`flex min-h-0 flex-1 flex-col lg:overflow-hidden ${failed ? "lg:min-h-[650px]" : "lg:min-h-[560px]"}`}>
      <PageBreadcrumbs items={breadcrumbs} />
      <div className="m-4 flex min-h-0 flex-1 flex-col">
        <Suspense fallback={<DetailSkeleton />}>
          <RunDetails
            key={run.id}
            run={run}
            back={back}
            failureLine={failed && (
              <Suspense fallback={<RunFailureLineSkeleton />}><RunFailureLine runId={run.id} /></Suspense>
            )}
          />
        </Suspense>
      </div>
    </div>
  );
}
