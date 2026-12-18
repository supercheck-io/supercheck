"use client";

import React, { useMemo, useCallback, useState, useSyncExternalStore } from "react";
import { createColumns } from "./columns";
import { DataTable } from "./data-table";
import { DataTableSkeleton } from "@/components/ui/data-table-skeleton";
import { TestRun } from "./schema";
import { useRouter } from "next/navigation";
import { Row } from "@tanstack/react-table";
import { useProjectContext } from "@/hooks/use-project-context";
import { canCancelRuns, canDeleteRuns } from "@/lib/rbac/client-permissions";
import { normalizeRole } from "@/lib/rbac/role-normalizer";
import { useRuns } from "@/hooks/use-runs";
import { useIsMobile } from "@/hooks/use-mobile";
import { runHref } from "@/lib/run-navigation";
import { ListCapNote, ListErrorState } from "@/components/shared/list-states";

// GET /api/runs returns at most this many rows and the list has no pagination.
export const RUNS_LIST_CAP = 1000;

/**
 * Format duration for display
 */
function formatDuration(
  rawDuration?: unknown,
  startedAt?: unknown,
  completedAt?: unknown
): string | null {
  if (typeof rawDuration === "string" && rawDuration.trim() !== "") {
    return rawDuration;
  }

  if (typeof startedAt === "string" && typeof completedAt === "string") {
    const start = Date.parse(startedAt);
    const end = Date.parse(completedAt);
    if (!Number.isNaN(start) && !Number.isNaN(end) && end >= start) {
      const seconds = Math.round((end - start) / 1000);
      if (seconds >= 60) {
        const minutes = Math.floor(seconds / 60);
        const remainder = seconds % 60;
        return `${minutes}m${remainder ? ` ${remainder}s` : ""}`.trim();
      }
      if (seconds === 0) {
        return "<1s";
      }
      if (seconds > 0) {
        return `${seconds}s`;
      }
    }
  }

  return typeof rawDuration === "string" ? rawDuration : null;
}

// The job page shows one job, so Job and Type repeat the header. Triggered by starts hidden (View shows it) so the
// table fits beside the summary rail; Trigger still says how each run started.
const JOB_PAGE_HIDDEN_COLUMNS = { jobName: false, jobType: false, triggeredBy: false };
// Beside the summary rail the job page's table drops columns by its own width, not the window's (the sidebar and rail
// take a varying share), so Run ID, Status and Started always fit without sideways scrolling. View turns them back on.
const JOB_PAGE_HIDE_TRIGGER_BELOW = 640;
const JOB_PAGE_HIDE_DURATION_BELOW = 520;
const JOB_PAGE_COMPACT_BELOW = 480;
export function jobPageHiddenColumns(width: number) {
  return {
    ...JOB_PAGE_HIDDEN_COLUMNS,
    ...(width > 0 && width < JOB_PAGE_HIDE_TRIGGER_BELOW ? { trigger: false } : {}),
    ...(width > 0 && width < JOB_PAGE_HIDE_DURATION_BELOW ? { duration: false } : {}),
  };
}
// On a phone the job page shows Run ID, Status and Started, with the duration under Started, so nothing scrolls sideways.
const JOB_PAGE_PHONE_HIDDEN_COLUMNS = { ...JOB_PAGE_HIDDEN_COLUMNS, trigger: false, triggeredBy: false, duration: false, actions: false };

interface RunsProps {
  /** Only this job's runs (the job page); hides the Job column. */
  jobId?: string;
  /** Fixed rows per page instead of fitting the window. */
  pageSize?: number;
  /** Shown instead of the table when there are no runs at all. */
  emptyState?: React.ReactNode;
}

export function Runs({ jobId, pageSize, emptyState }: RunsProps = {}) {
  const router = useRouter();
  const { currentProject } = useProjectContext();
  
  // Hydration-safe mounted state - prevents mismatch between server and client
  // Server returns false, client returns true after hydration
  const isMounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false
  );

  // Check if user can delete runs
  const normalizedRole = normalizeRole(currentProject?.userRole);
  const canDelete = canDeleteRuns(normalizedRole);
  const canCancel = canCancelRuns(normalizedRole);

  // Use React Query hook for runs data (cached, handles loading/error)
  // No pageSize specified = API returns all runs for client-side filtering
  const { runs: rawRuns, isLoading, isPending, isRestoring, error, invalidate } = useRuns(jobId ? { jobId } : {});
  const isMobile = useIsMobile();
  const [tableWidth, setTableWidth] = useState(0);
  const measureRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => setTableWidth(Math.round(entry.contentRect.width)));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // Transform runs data with memoization
  const runs = useMemo<TestRun[]>(() => {
    if (!rawRuns || rawRuns.length === 0) return [];

    return rawRuns.map((run) => ({
      ...run,
      trigger: run.trigger ?? undefined,
      // Use jobType from API directly (not derived from nested job.test.type)
      jobType: (run.jobType as TestRun["jobType"]) ?? "playwright",
      location: run.location ?? null,
      // A blocked run never executed, so its timestamps measure queue time, not a duration.
      duration:
        run.status === "blocked"
          ? null
          : formatDuration(
              run.durationMs ? `${Math.round(run.durationMs / 1000)}s` : null,
              run.startedAt,
              run.completedAt
            ),
    })) as TestRun[];
  }, [rawRuns]);

  const handleRowClick = useCallback((row: Row<TestRun>) => {
    const run = row.original;
    router.push(runHref(run.id, jobId ? `/jobs/${jobId}` : null));
  }, [router, jobId]);

  // Refresh data after a run is deleted or cancelled
  const handleRunsChanged = useCallback(() => {
    invalidate();
  }, [invalidate]);

  // Create columns with the refresh handler and permissions
  // A phone, or a job page table squeezed beside the rail, gets the phone columns (duration under Started).
  const compact = Boolean(jobId) && (isMobile || (tableWidth > 0 && tableWidth < JOB_PAGE_COMPACT_BELOW));
  const columns = createColumns(handleRunsChanged, canDelete, canCancel, compact);

  // Don't render until mounted and cache is restored
  if (!isMounted || isRestoring) {
    return (
      <div className="flex h-full flex-col space-y-4 w-full max-w-full overflow-x-hidden">
        <DataTableSkeleton columns={6} rows={3} />
      </div>
    );
  }

  if (error && runs.length === 0) {
    return <ListErrorState title="Failed to fetch runs" error={error} onRetry={() => invalidate()} />;
  }

  // isPending, not isLoading: before the project loads the query is disabled and isLoading is false.
  if (emptyState && !isPending && runs.length === 0) {
    return <>{emptyState}</>;
  }

  return (
    <div ref={jobId ? measureRef : undefined} className="flex h-full flex-col space-y-4 w-full max-w-full overflow-x-hidden">
      <ListCapNote count={runs.length} cap={RUNS_LIST_CAP} />
      <DataTable
        columns={columns}
        data={runs}
        onRowClick={handleRowClick}
        isLoading={isLoading}
        initialColumnVisibility={jobId ? (compact ? JOB_PAGE_PHONE_HIDDEN_COLUMNS : jobPageHiddenColumns(tableWidth)) : {}}
        minWidthClassName={jobId ? "min-w-0" : undefined}
        fixedPageSize={pageSize}
        // The job page shares the window with its header and rail, so it may show as few as 3 rows.
        minFitRows={jobId ? 3 : undefined}
      />
    </div>
  );
}

