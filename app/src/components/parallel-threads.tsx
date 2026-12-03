"use client";

import { useState } from "react";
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
 * The live indicator reads the shared executions feed, so it only mounts where it is visible: from xl
 * up, after hydration. Below that the sidebar's Runs badge shows the same counts.
 */
export function ParallelThreads() {
  return useMediaQuery(XL_QUERY) ? <LiveParallelThreads /> : null;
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

  // Calculate progress percentages
  const runningProgress = Math.min(
    100,
    (runningCount / runningCapacity) * 100
  );
  const queuedProgress = Math.min(
    100,
    (queuedCount / queuedCapacity) * 100
  );

  // Idle is noise: show the indicator only while something runs or waits (or its dialog is open).
  if (loading || (runningCount + queuedCount === 0 && activeDialogTab === null)) {
    return null;
  }
  // Every slot busy and runs waiting: new runs will queue, so the border turns amber.
  const atLimit = runningCount >= runningCapacity && queuedCount > 0;

  return (
    <>
      <div
        role="button"
        tabIndex={0}
        aria-label={`Parallel executions: ${runningCount} of ${runningCapacity} running, ${queuedCount} queued${atLimit ? ", at capacity" : ""}`}
        className={`flex items-center border rounded-md px-3 py-1.5 cursor-pointer hover:bg-accent/50 transition-colors group ${atLimit ? "border-warning" : "border-border"}`}
        onClick={() => setActiveDialogTab("running")}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setActiveDialogTab("running");
          }
        }}
        title={atLimit ? "At capacity: new runs wait in the queue" : "Click to manage parallel executions"}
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
                  ? "text-amber-600 dark:text-amber-500"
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
      </div>

      <ExecutionsDialog
        open={activeDialogTab !== null}
        onOpenChange={(open) => !open && setActiveDialogTab(null)}
        defaultTab={activeDialogTab || "running"}
      />
    </>
  );
}
