import { Suspense } from "react";
import { JobCreationWizard } from "@/components/jobs/job-creation-wizard";
import { PageBreadcrumbs } from "@/components/page-breadcrumbs";
import { SupercheckLoading } from "@/components/shared/supercheck-loading";

const breadcrumbs = [
  { label: "Home", href: "/" },
  { label: "Jobs", href: "/jobs" },
  { label: "Create", href: "/jobs/create" },
  { label: "Performance Job", isCurrentPage: true },
];

export default function CreateK6JobPage() {
  return (
    <div data-fit-fill className="flex flex-1 flex-col">
      <PageBreadcrumbs items={breadcrumbs} />
      {/* Suspense boundary required because JobCreationWizard uses useSearchParams() */}
      <Suspense
        fallback={
          <div className="flex min-h-[400px] items-center justify-center">
            <SupercheckLoading size="md" message="Loading job wizard..." />
          </div>
        }
      >
        <JobCreationWizard jobType="k6" />
      </Suspense>
    </div>
  );
}
