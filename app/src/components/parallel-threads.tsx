"use client";

import { useState } from "react";
import { Skeleton } from "./ui/skeleton";
import { ExecutionsDialog } from "./executions/executions-dialog";
import { useExecutions } from "@/hooks/use-executions";
import { useMediaQuery } from "@/hooks/use-media-query";

/**
 * ParallelThreads component - Top bar indicator for running/queued executions
 * 
 * Uses the shared useExecutions hook (SINGLE SOURCE OF TRUTH)
 * Same data source as the ExecutionsDialog for consistency.
 */
// The header shows the indicator from Tailwind's xl breakpoint up (the layout wraps it in `hidden xl:block`).
const XL_QUERY = "(min-width: 1280px)";

/**
 * The live indicator opens an event stream and polls, so it only mounts where it is visible. Below xl
 * (and until hydration) the placeholder renders instead; CSS hides it below xl.
 */
export function ParallelThreads() {
  return useMediaQuery(XL_QUERY) ? <LiveParallelThreads /> : <LoadingSkeleton />;
}

function LiveParallelThreads() {
  const {
    runningCount,
    queuedCount,
    runningCapacity,
    queuedCapacity,
    loading,
  } = useExecutions();

  const [activeDialogTab, setActiveDialogTab] = useState<
    "running" | "queued" | null
  >(null);

  // A capacity of 0 would give 0/0 = NaN, which the browser ignores and draws a full bar.
  const progress = (count: number, capacity: number) =>
    capacity > 0 ? Math.min(100, (count / capacity) * 100) : 0;
  const runningProgress = progress(runningCount, runningCapacity);
  const queuedProgress = progress(queuedCount, queuedCapacity);

  if (loading) {
    return <LoadingSkeleton />;
  }

  return (
    <>
      <button
        type="button"
        className="flex items-center border border-border rounded-md px-3 py-1.5 text-left cursor-pointer hover:bg-accent/50 transition-colors group outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        onClick={() => setActiveDialogTab("running")}
        title="Click to manage parallel executions"
      >
        <div className="flex items-center text-[11px]">
          <div className="flex flex-col mr-3 text-[10px] font-semibold text-muted-foreground leading-tight">
            <span>PARALLEL</span>
            <span>EXECUTIONS</span>
          </div>

          <div className="flex flex-col mr-4">
            <div className="flex items-center justify-between mb-1">
              <span
                className={`font-medium text-[11px] ${runningCount > 0
                  ? "text-blue-600 dark:text-blue-500"
                  : "text-muted-foreground"
                  }`}
              >
                RUNNING
              </span>
              <span className="text-muted-foreground ml-2 text-[11px]">
                {runningCount}/{runningCapacity}
              </span>
            </div>
            <div className="w-24 h-1.5 bg-secondary rounded-full overflow-hidden">
              <div
                className="h-full bg-blue-500 rounded-full transition-all duration-500 ease-in-out"
                style={{ width: `${runningProgress}%` }}
              />
            </div>
          </div>

          <div className="flex flex-col">
            <div className="flex items-center justify-between mb-1">
              <span
                className={`font-medium text-[11px] ${queuedCount > 0
                  ? "text-warning"
                  : "text-muted-foreground"
                  }`}
              >
                QUEUED
              </span>
              <span className="text-muted-foreground ml-2 text-[11px]">
                {queuedCount}/{queuedCapacity}
              </span>
            </div>
            <div className="w-24 h-1.5 bg-secondary rounded-full overflow-hidden">
              <div
                className="h-full bg-amber-600 rounded-full transition-all duration-500 ease-in-out"
                style={{ width: `${queuedProgress}%` }}
              />
            </div>
          </div>
        </div>
      </button>

      <ExecutionsDialog
        open={activeDialogTab !== null}
        onOpenChange={(open) => !open && setActiveDialogTab(null)}
        defaultTab={activeDialogTab || "running"}
      />
    </>
  );
}

// Loading skeleton for parallel executions component
function LoadingSkeleton() {
  return (
    <div className="flex items-center border border-border rounded-md px-3 py-1.5">
      <div className="flex items-center text-[11px]">
        <div className="flex flex-col mr-3 text-[10px] font-semibold text-muted-foreground leading-tight">
          <span>PARALLEL</span>
          <span>EXECUTIONS</span>
        </div>

        <div className="flex flex-col mr-4">
          <div className="flex items-center justify-between mb-1">
            <span className="font-medium text-[11px] text-muted-foreground">
              RUNNING
            </span>
            <Skeleton className="h-3.5 w-8 ml-2" />
          </div>
          <div className="w-24 h-1.5 bg-secondary rounded-full overflow-hidden">
            <Skeleton className="h-full w-full opacity-20" />
          </div>
        </div>

        <div className="flex flex-col">
          <div className="flex items-center justify-between mb-1">
            <span className="font-medium text-[11px] text-muted-foreground">
              QUEUED
            </span>
            <Skeleton className="h-3.5 w-8 ml-2" />
          </div>
          <div className="w-24 h-1.5 bg-secondary rounded-full overflow-hidden">
            <Skeleton className="h-full w-full opacity-20" />
          </div>
        </div>
      </div>
    </div>
  );
}


