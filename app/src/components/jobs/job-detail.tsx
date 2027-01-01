"use client";

import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Bar, BarChart, Cell, Tooltip, XAxis, YAxis } from "recharts";
import { Bell, BellOff, CalendarClock, ListChecks, Timer, TrendingUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";

import { PageHeader } from "@/components/shared/page-header";
import { MetricCard } from "@/components/dashboard/metric-card";
import { DashboardEmptyState } from "@/components/dashboard/dashboard-empty-state";
import { Runs } from "@/components/runs";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ChartContainer } from "@/components/ui/chart";
import { TableBadge } from "@/components/ui/table-badge";
import { CopyButton } from "@/components/ui/copy-button";
import {
  Tooltip as HintTooltip,
  TooltipContent as HintTooltipContent,
  TooltipTrigger as HintTooltipTrigger,
} from "@/components/ui/tooltip";
import { PlaywrightLogo } from "@/components/logo/playwright-logo";
import { K6Logo } from "@/components/logo/k6-logo";
import { types as testTypes } from "@/components/tests/data";
import { useJob, type Job as ApiJob } from "@/hooks/use-jobs";
import { useRuns } from "@/hooks/use-runs";
import { useMediaQuery } from "@/hooks/use-media-query";
import { describeCron } from "@/lib/describe-cron";
import { formatDistanceToNow } from "date-fns";
import { formatTimestamp } from "@/lib/date-utils";
import { NAV } from "@/lib/nav-areas";
import type { JobChartRun, JobRunSummary } from "@/lib/job-run-summary";
import { RunButton } from "./columns";
import { DeleteJobButton, EditJobButton } from "./data-table-row-actions";
import { toLocalJob } from "./to-local-job";
import { runHref } from "@/lib/run-navigation";

export type { JobChartRun, JobRunSummary };
// Below lg the page scrolls, so Run history pages by a fixed size instead of fitting the window.
export const RUN_HISTORY_PAGE_SIZE = 20;

const STATUS_LABEL: Record<string, string> = {
  passed: "Passed",
  failed: "Failed",
  error: "Error",
  cancelled: "Cancelled",
  blocked: "Blocked",
};

export function formatRunDuration(ms: number | null): string | undefined {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return undefined;
  const seconds = Math.round(ms / 1000);
  if (seconds < 1) return "<1s";
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

export function passRate(summary: Pick<JobRunSummary, "finished30d" | "passed30d">): string | undefined {
  if (summary.finished30d === 0) return undefined;
  return `${Math.round((summary.passed30d / summary.finished30d) * 1000) / 10}%`;
}

const chartConfig = {
  passed: { label: "Passed", color: "var(--success)" },
  failed: { label: "Failed", color: "var(--failure)" },
};

function RunsChart({ runs, jobId }: { runs: JobChartRun[]; jobId: string }) {
  const router = useRouter();
  return (
    <Card className="min-w-0 shadow-none">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2 space-y-0 p-4 pb-2">
        <div className="space-y-1">
          <CardTitle className="text-base font-semibold">Recent results</CardTitle>
          <CardDescription>
            {runs.length > 0
              ? `The last ${runs.length} finished ${runs.length === 1 ? "run" : "runs"} in 30 days, oldest first.`
              : "Pass and fail of each finished run."}
          </CardDescription>
        </div>
        {runs.length > 0 ? (
          <div className="flex items-center gap-3 text-xs text-muted-foreground">
            {(["passed", "failed"] as const).map((key) => (
              <span key={key} className="flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-sm" style={{ background: chartConfig[key].color }} aria-hidden="true" />
                {chartConfig[key].label}
              </span>
            ))}
          </div>
        ) : null}
      </CardHeader>
      <CardContent className="px-4 pb-3">
        {runs.length === 0 ? (
          <div className="flex h-16 items-center lg:h-12 justify-center text-sm text-muted-foreground">
            No finished runs in the last 30 days.
          </div>
        ) : (
          <ChartContainer config={chartConfig} className="h-16 w-full lg:h-12" data-testid="job-results-chart">
            <BarChart data={runs.map((run) => ({ ...run, value: 1 }))} barCategoryGap={1}>
              <XAxis dataKey="id" hide />
              <YAxis hide domain={[0, 1]} />
              <Tooltip
                cursor={false}
                content={({ active, payload }) => {
                  const run = active ? (payload?.[0]?.payload as JobChartRun | undefined) : undefined;
                  if (!run) return null;
                  return (
                    <div className="rounded-lg border bg-background px-2.5 py-1.5 text-xs shadow-sm">
                      <div className="font-medium">{STATUS_LABEL[run.status] ?? run.status}</div>
                      <div className="text-muted-foreground">{formatTimestamp(run.at)}</div>
                      {formatRunDuration(run.durationMs) ? (
                        <div className="text-muted-foreground">{formatRunDuration(run.durationMs)}</div>
                      ) : null}
                    </div>
                  );
                }}
              />
              <Bar
                dataKey="value"
                radius={[2, 2, 0, 0]}
                className="cursor-pointer"
                onClick={(data: { payload?: JobChartRun }) => {
                  if (data.payload?.id) router.push(runHref(data.payload.id, `/jobs/${jobId}`));
                }}
              >
                {runs.map((run) => (
                  <Cell key={run.id} fill={chartConfig[run.outcome].color} />
                ))}
              </Bar>
            </BarChart>
          </ChartContainer>
        )}
      </CardContent>
    </Card>
  );
}

function TestsCard({ tests }: { tests: Array<{ id: string; name: string; type: string }> }) {
  return (
    <Card className="min-w-0 shadow-none">
      <CardHeader className="space-y-1 p-4 pb-2">
        <CardTitle className="text-base font-semibold">Tests in this job</CardTitle>
        <CardDescription>Run in this order.</CardDescription>
      </CardHeader>
      {/* Desktop keeps the card as tall as the chart beside it; a long list scrolls inside. */}
      <CardContent className="px-4 pb-3 lg:max-h-20 lg:overflow-y-auto">
        {tests.length === 0 ? (
          <p className="py-4 text-center text-sm text-muted-foreground">No tests in this job.</p>
        ) : (
          <ol className="-mx-2 divide-y">
            {tests.map((test) => {
              const type = testTypes.find((t) => t.value === test.type);
              return (
                <li key={test.id}>
                  <Link
                    href={`/playground/${test.id}`}
                    className="flex min-w-0 items-center gap-3 rounded-md px-2 py-2 text-sm outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {type ? <type.icon className={`h-4 w-4 shrink-0 ${type.color ?? ""}`} aria-hidden="true" /> : null}
                    <span className="min-w-0 flex-1 truncate" title={test.name}>{test.name}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">{type?.label ?? test.type}</span>
                  </Link>
                </li>
              );
            })}
          </ol>
        )}
      </CardContent>
    </Card>
  );
}

const noopSubscribe = () => () => {};

export function JobDetail({ initialJob, summary }: { initialJob: ApiJob; summary: JobRunSummary }) {
  const router = useRouter();
  // Dates render after mount: on the server they would format in the server's time zone, not the viewer's.
  const mounted = useSyncExternalStore(noopSubscribe, () => true, () => false);
  // The server copy renders first; the cached query keeps the header current after edits.
  const { data: liveJob } = useJob(initialJob.id);
  const apiJob = liveJob ?? initialJob;
  const job = useMemo(() => toLocalJob(apiJob), [apiJob]);

  // The summary is computed on the server: refresh it when this job's run set changes. The latest run's status
  // catches a run starting or finishing; the total catches a run deleted anywhere in the history.
  const { runs, total, isPending: runsPending } = useRuns({ jobId: initialJob.id });
  const latestKey = runsPending ? null : `${total}:${runs?.[0] ? `${runs[0].id}:${runs[0].status}` : "empty"}`;
  const seenKey = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (latestKey === null) return;
    if (seenKey.current !== undefined && seenKey.current !== latestKey) router.refresh();
    seenKey.current = latestKey;
  }, [latestKey, router]);

  const fitsWindow = useMediaQuery("(min-width: 1024px)");
  const isK6 = job.jobType === "k6";
  const TypeLogo = isK6 ? K6Logo : PlaywrightLogo;
  const tests = job.tests ?? [];
  const rate = passRate(summary);
  const lastRun = summary.lastRun;

  return (
    // Desktop fits the window: the summary stays compact and Run history pages to the rows that fit below it.
    <div data-fit-fill className="flex min-h-0 flex-1 flex-col gap-4 lg:gap-3">
      <PageHeader
        title={job.name}
        icon={NAV.jobs.icon}
        tone={NAV.jobs.tone}
        // One line on desktop (full name on hover) with the actions kept on the right, so a long name or meta row never
        // pushes the fitted page into a scrollbar.
        className="[&_h1]:break-words lg:flex-nowrap lg:[&>div:last-child]:shrink-0 lg:[&_div:has(>h1)]:flex-nowrap lg:[&_h1]:min-w-0 lg:[&_h1]:truncate"
        titleHover
        titleAdornment={
          <TableBadge tone="neutral" className="gap-1.5" data-testid="job-type-badge">
            <TypeLogo width={14} height={14} />
            {isK6 ? "k6" : "Playwright"}
          </TableBadge>
        }
        description={
          <>
            {job.description?.trim() ? (
              <HintTooltip>
                <HintTooltipTrigger asChild>
                  <span tabIndex={0} className="mt-1 line-clamp-2 break-words lg:line-clamp-1" data-testid="job-description">
                    {job.description}
                  </span>
                </HintTooltipTrigger>
                <HintTooltipContent className="max-w-md whitespace-pre-wrap break-words">{job.description}</HintTooltipContent>
              </HintTooltip>
            ) : null}
            <span className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
              <span className="flex items-center gap-1.5" data-testid="job-schedule">
                <Timer className="h-3.5 w-3.5" aria-hidden="true" />
                {job.cronSchedule ? describeCron(job.cronSchedule) : "No schedule"}
              </span>
              {mounted && job.cronSchedule && job.nextRunAt ? (
                <span className="flex items-center gap-1.5">
                  <CalendarClock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    Next run{" "}
                    <time dateTime={job.nextRunAt}>
                      {formatTimestamp(job.nextRunAt)}
                    </time>
                  </span>
                </span>
              ) : null}
              <span className="flex items-center gap-1.5">
                <ListChecks className="h-3.5 w-3.5" aria-hidden="true" />
                {tests.length === 1 ? "1 test" : `${tests.length} tests`}
              </span>
              <span className="flex items-center gap-1.5" data-testid="job-alerts">
                {job.alertConfig?.enabled ? (
                  <Bell className="h-3.5 w-3.5 text-success" aria-hidden="true" />
                ) : (
                  <BellOff className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                {job.alertConfig?.enabled ? "Alerts on" : "Alerts off"}
              </span>
              <span className="flex items-center gap-1.5">
                <code className="font-mono text-xs">{job.id.slice(0, 8)}</code>
                <CopyButton
                  value={job.id}
                  aria-label="Copy job ID"
                  title="Copy job ID"
                  className="opacity-100"
                  onCopy={() => toast.success("Job ID copied")}
                />
              </span>
            </span>
          </>
        }
        actions={
          <>
            <RunButton job={job} />
            <Button variant="outline" size="sm" className="h-7" asChild data-testid="view-trends">
              <Link href={`/runs?view=${isK6 ? "k6" : "playwright"}&job=${job.id}`}>
                <TrendingUp className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                View trends
              </Link>
            </Button>
            <EditJobButton jobId={job.id} />
            <DeleteJobButton job={job} onDeleted={() => router.push("/jobs")} />
          </>
        }
      />

      {/* Tighter cards on desktop so Run history keeps room in the window. */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4 lg:gap-3 lg:[&>div>div]:space-y-1 lg:[&>div>div]:p-3">
        <MetricCard
          testId="metric-pass-rate"
          title="Pass rate"
          value={rate}
          emptyMessage="No finished runs"
          caption={`${summary.passed30d} of ${summary.finished30d} passed`}
          info={{
            title: "How pass rate is calculated",
            description: "The share of this job's finished runs in the last 30 days that passed.",
            bullets: [
              "Finished runs are passed, failed and error runs",
              "Cancelled, interrupted, blocked, queued and running runs are left out",
              "Counts every trigger: manual, schedule and API",
            ],
            ariaLabel: "Learn how pass rate is calculated",
          }}
        />
        <MetricCard
          testId="metric-avg-duration"
          title="Average duration"
          value={formatRunDuration(summary.avgDurationMs)}
          emptyMessage="No finished runs"
          caption="Last 30 days"
        />
        <MetricCard
          testId="metric-last-result"
          title="Last result"
          href={lastRun ? runHref(lastRun.id, `/jobs/${job.id}`) : undefined}
          value={lastRun ? STATUS_LABEL[lastRun.status] ?? lastRun.status : undefined}
          emptyMessage="Not run yet"
          caption={
            lastRun && mounted ? (
              <time dateTime={lastRun.at} title={formatTimestamp(lastRun.at)}>
                {formatDistanceToNow(new Date(lastRun.at), { addSuffix: true })}
              </time>
            ) : undefined
          }
        />
        <MetricCard
          testId="metric-runs-30d"
          title="Runs, last 30 days"
          value={summary.runs30d.toLocaleString("en-US")}
          caption="All triggers"
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-3 lg:gap-3">
        <div className="min-w-0 lg:col-span-2">
          <RunsChart runs={summary.chart} jobId={job.id} />
        </div>
        <TestsCard tests={tests.map((t) => ({ id: t.id, name: t.name, type: t.type }))} />
      </div>

      {/* A flex column, so the Runs list's h-full ends at the section's bottom instead of overhanging it by the
          heading's height, which the fit counted as content and so showed one row fewer. */}
      <section className="flex flex-col gap-2" aria-labelledby="run-history-heading">
        <h2 id="run-history-heading" className="text-base font-semibold">Run history</h2>
        <Runs
          // The fitted or fixed size is read on mount, so remount when the layout switches.
          key={fitsWindow ? "fit" : "fixed"}
          jobId={job.id}
          pageSize={fitsWindow ? undefined : RUN_HISTORY_PAGE_SIZE}
          emptyState={
            <DashboardEmptyState
              className="min-h-[240px]"
              title="No runs yet"
              description="Runs of this job show here, from Run, its schedule or the API."
              icon={<NAV.runs.icon className="h-10 w-10" />}
            />
          }
        />
      </section>
    </div>
  );
}
