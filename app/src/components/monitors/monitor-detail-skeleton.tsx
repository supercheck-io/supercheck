"use client";

import { Skeleton } from "@/components/ui/skeleton";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { AvailabilityBarChart } from "./AvailabilityBarChart";
import { ResponseTimeBarChart } from "@/components/monitors/response-time-line-chart";

/** One stat cell, sized like MetricStat in monitor-detail-client so values drop in without moving. */
function StatPlaceholder({ hint = false }: { hint?: boolean }) {
  return (
    <div className="min-w-0">
      <div className="flex h-5 items-center gap-1.5">
        <Skeleton className="size-4 rounded-full" />
        <Skeleton className="h-3 w-14" />
      </div>
      <div className="mt-1 flex h-7 items-center">
        <Skeleton className="h-5 w-16" />
      </div>
      {hint && <div className="min-h-4" />}
    </div>
  );
}

function GroupPlaceholder({ title, hint }: { title?: string; hint?: boolean }) {
  return (
    <div className="@container rounded-lg border bg-card px-4 py-3 shadow-sm">
      {/* No title for the range group: ?range= is unknown here, so a placeholder keeps the line without a wrong label. */}
      <div className="mb-2 flex h-4 items-center text-xs font-medium text-muted-foreground">{title ?? <Skeleton className="h-3 w-20" />}</div>
      <div className="grid auto-cols-fr grid-flow-col gap-3 has-[>:nth-child(4)]:grid-flow-row has-[>:nth-child(4)]:grid-cols-2 @md:has-[>:nth-child(4)]:grid-flow-col @md:has-[>:nth-child(4)]:grid-cols-none lg:gap-2">
        <StatPlaceholder hint={hint} />
        <StatPlaceholder />
        <StatPlaceholder />
        <StatPlaceholder />
      </div>
    </div>
  );
}

/**
 * The monitor detail page while it loads: the same header, stat groups, chart cards and results card as
 * MonitorDetailClient, so the page fills in place instead of jumping from a centred spinner.
 */
export function MonitorDetailSkeleton() {
  return (
    // One announcement for screen readers; the placeholders underneath are visual only.
    <div
      className="flex min-h-0 flex-1 flex-col"
      role="status"
      aria-label="Loading monitor"
      aria-busy="true"
    >
      <div className="flex min-h-0 flex-1 flex-col" aria-hidden="true">
        <div className="mb-4 shrink-0 rounded-lg border bg-card p-4 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-2 lg:flex-nowrap">
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <Skeleton className="size-8 shrink-0" />
              <div className="min-w-0 flex-1">
                <div className="mt-1 flex h-8 items-center">
                  <Skeleton className="h-6 w-64 max-w-full" />
                </div>
                <div className="flex h-[22px] items-center">
                  <Skeleton className="h-4 w-48 max-w-full" />
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 lg:shrink-0 lg:flex-nowrap">
              <Skeleton className="size-8" />
              <Skeleton className="size-8" />
              <Skeleton className="h-8 w-36" />
              <Skeleton className="h-8 w-40" />
              <Skeleton className="size-8" />
              <Skeleton className="size-8" />
            </div>
          </div>
          <div className="mt-2 grid grid-cols-[repeat(auto-fit,minmax(280px,1fr))] gap-3">
            <GroupPlaceholder title="Current" hint />
            <GroupPlaceholder />
          </div>
          {/* The "When it fails" line: one row on desktop, its parts under each other on a phone. */}
          <Skeleton className="mt-3 h-[330px] sm:h-[186px] xl:h-[62px]" />
        </div>

        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,min(46%,38rem))] lg:grid-rows-[minmax(22rem,1fr)]">
          <div className="flex min-h-0 min-w-0 flex-col gap-4">
            <div className="shrink-0">
              <AvailabilityBarChart
                data={[]}
                description={"\u00a0"}
                headerActions={<Skeleton className="h-[34px] w-28" />}
                fill
                loading
              />
            </div>
            <div className="min-h-[10.5rem] flex-1">
              <ResponseTimeBarChart
                data={[]}
                description="Average of up checks."
                loading
              />
            </div>
          </div>
          <div className="relative lg:min-h-[16rem]">
            <div className="lg:absolute lg:inset-0">
              <Card className="flex h-full flex-col overflow-hidden shadow-sm">
                <CardHeader className="flex-shrink-0">
                  <CardTitle className="text-lg font-semibold">
                    Recent Check Results
                  </CardTitle>
                  <CardDescription>Loading checks…</CardDescription>
                </CardHeader>
                <CardContent className="flex min-h-0 flex-1 flex-col overflow-hidden p-0">
                  <div className="h-[41px] border-b" />
                  {Array.from({ length: 8 }, (_, row) => (
                    <div
                      key={row}
                      className="flex h-[45px] shrink-0 items-center gap-6 px-3"
                    >
                      <Skeleton className="size-4 shrink-0 rounded-full" />
                      <Skeleton className="h-4 w-14" />
                      <Skeleton className="h-4 w-20" />
                      <Skeleton className="h-4 w-12" />
                      <Skeleton className="h-4 flex-1" />
                    </div>
                  ))}
                </CardContent>
              </Card>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
