"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ClipboardList } from "lucide-react";
import { DashboardEmptyState } from "@/components/dashboard/dashboard-empty-state";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/shared/page-header";
import { PageHelp } from "@/components/shared/page-help";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Runs } from "@/components/runs";
import { Skeleton } from "@/components/ui/skeleton";
import { K6Logo } from "@/components/logo/k6-logo";
import { PlaywrightLogo } from "@/components/logo/playwright-logo";
import { parseRunsView, type RunsView } from "./runs-view";
import { useProjectContext } from "@/hooks/use-project-context";
import { NAV } from "@/lib/nav-areas";

// The analytics tabs carry the charting library; load it only when one of them is opened.
const analyticsLoading = () => <Skeleton className="h-96 w-full" />;
const K6AnalyticsView = dynamic(
  () => import("@/components/runs/analytics/k6-analytics-view").then((m) => m.K6AnalyticsView),
  { loading: analyticsLoading },
);
const PlaywrightAnalyticsView = dynamic(
  () => import("@/components/runs/analytics/playwright-analytics-view").then((m) => m.PlaywrightAnalyticsView),
  { loading: analyticsLoading },
);

/** Runs page tabs; the active view lives in the URL as `?view=all|k6|playwright`. */
export function RunsViewTabs() {
  const { currentProject } = useProjectContext();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const view = parseRunsView(searchParams.get("view"));

  const handleViewChange = (value: string) => {
    const next = parseRunsView(value);
    const params = new URLSearchParams(searchParams.toString());
    params.delete("job"); // a job belongs to one view
    if (next === "all") params.delete("view");
    else params.set("view", next satisfies RunsView);
    const query = params.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  };

  return (
    <Tabs value={view} onValueChange={handleViewChange} className="space-y-4">
      <PageHeader
        title="Runs"
        icon={NAV.runs.icon}
        tone={NAV.runs.tone}
        description="The result of every job run"
        titleAdornment={<PageHelp page="runs" />}
        actions={
          // The header's actions wrapper is a flex item without min-w-0, so this wrapper needs a
          // zero-minimum grid track: it takes the full width below lg, where the tabs share it
          // equally with short labels and no icons so all three fit without scrolling.
          <div className="grid min-w-0 basis-full grid-cols-[minmax(0,1fr)] lg:block lg:basis-auto">
            <TabsList className="grid w-full grid-cols-3 lg:inline-flex lg:w-auto">
              <TabsTrigger value="all" className="gap-2" aria-label="All runs">
                <ClipboardList className="hidden h-4 w-4 sm:block" />
                <span className="hidden sm:inline">All runs</span>
                <span className="sm:hidden">All</span>
              </TabsTrigger>
              <TabsTrigger value="k6" className="gap-2" aria-label="Performance (k6)">
                <K6Logo className="hidden h-4 w-4 sm:block" />
                <span className="hidden sm:inline">Performance (k6)</span>
                <span className="sm:hidden">Performance</span>
              </TabsTrigger>
              <TabsTrigger value="playwright" className="gap-2" aria-label="Browser (Playwright)">
                <PlaywrightLogo className="hidden h-4 w-4 sm:block" />
                <span className="hidden sm:inline">Browser (Playwright)</span>
                <span className="sm:hidden">Browser</span>
              </TabsTrigger>
            </TabsList>
          </div>
        }
      />
      <TabsContent value="all">
        <Runs
          emptyState={
            <DashboardEmptyState
              className="min-h-[420px]"
              title="No runs yet"
              description="Each time a job runs, from Run, its schedule or CI/CD, the result shows here."
              icon={<NAV.runs.icon className="h-10 w-10" />}
              action={
                <Button asChild>
                  <Link href="/jobs">Go to jobs</Link>
                </Button>
              }
            />
          }
        />
      </TabsContent>
      <TabsContent value="k6">
        <K6AnalyticsView key={currentProject?.id ?? "no-project"} />
      </TabsContent>
      <TabsContent value="playwright">
        <PlaywrightAnalyticsView key={currentProject?.id ?? "no-project"} />
      </TabsContent>
    </Tabs>
  );
}
