import { PageBreadcrumbs } from "@/components/page-breadcrumbs";
import { MonitorDetailSkeleton } from "@/components/monitors/monitor-detail-skeleton";

// Same frame as page.tsx, so the page fills in place when the monitor arrives.
export default function Loading() {
  return (
    <div data-fit-viewport className="flex min-h-0 flex-1 flex-col lg:min-h-[600px]">
      <PageBreadcrumbs items={[{ label: "Home", href: "/" }, { label: "Monitors", href: "/monitors" }]} />
      <div className="m-4 flex min-h-0 flex-1 flex-col">
        <MonitorDetailSkeleton />
      </div>
    </div>
  );
}
