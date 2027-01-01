import type { ColumnDef } from "@tanstack/react-table";
import { TimerIcon, Loader2, Zap, X } from "lucide-react";
import { useRef, useCallback, useEffect, useState } from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

import type { Job } from "./schema";
import { DataTableColumnHeader } from "./data-table-column-header";
import { DataTableRowActions } from "./data-table-row-actions";
import { Button, buttonVariants } from "@/components/ui/button";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { describeCron } from "@/lib/describe-cron";
import { useJobContext, JobStatusDisplay } from "./job-context";
import { UUIDField } from "@/components/ui/uuid-field";
import { useProjectContext } from "@/hooks/use-project-context";
import { canTriggerJobs } from "@/lib/rbac/client-permissions";
import { normalizeRole } from "@/lib/rbac/role-normalizer";
import { TruncatedTextWithTooltip } from "@/components/ui/truncated-text-with-tooltip";
import { PlaywrightLogo } from "@/components/logo/playwright-logo";
import { K6Logo } from "@/components/logo/k6-logo";
import { useQueryClient } from "@tanstack/react-query";
import { notifyExecutionsChanged } from "@/hooks/use-executions";
import { RUNS_QUERY_KEY } from "@/hooks/use-runs";
import {
  formatBillingBlockedMessage,
  isBillingBlockedError,
  isBillingBlockedStatus,
} from "@/lib/billing-errors";
import { createdByColumn } from "@/components/ui/created-by-column";
import { DateCell } from "@/components/ui/table-cells";
import { runErrorMessage } from "./run-error-message";

// Type definition for the extended meta object used in this table
interface JobsTableMeta {
  onDeleteJob?: (id: string) => void;
  globalFilterColumns?: string[];
  // Include other potential properties from the base TableMeta if needed
}

function getEffectiveJobStatus(job: Job): string {
  if (
    isBillingBlockedStatus(job.status) ||
    isBillingBlockedStatus(job.lastRun?.status) ||
    isBillingBlockedError(job.lastRun?.errorDetails)
  ) {
    return "blocked";
  }

  return job.status || "pending";
}

// Create a proper React component for the run button
export function RunButton({ job }: { job: Job }) {
  const queryClient = useQueryClient();
  const { isJobRunning, setJobRunning, startJobRun, activeRuns } =
    useJobContext();
  const { currentProject } = useProjectContext();
  const eventSourceRef = useRef<EventSource | null>(null);
  const [localRunId, setLocalRunId] = useState<string | null>(null);
  const [isCancelling, setIsCancelling] = useState(false);
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);

  // Get job running state from global context
  const isRunning = isJobRunning(job.id);

  // Get the current run ID from context (preferred) or local state
  // This ensures we can recover the run ID after a page refresh
  const currentRunId = activeRuns[job.id]?.runId || localRunId;

  // Check if user has permission to trigger jobs
  const hasPermission = currentProject?.userRole
    ? canTriggerJobs(normalizeRole(currentProject.userRole))
    : false;

  // Cleanup function to handle SSE connection close
  const closeSSEConnection = useCallback(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
  }, []);

  // Cleanup on component unmount
  useEffect(() => {
    return () => {
      closeSSEConnection();
    };
  }, [closeSSEConnection]);

  const handleRunJob = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation(); // Prevent row click event
    e.preventDefault(); // Prevent opening the sheet

    // Only prevent execution if this specific job is running or user lacks permission
    if (isRunning || !hasPermission) {
      return;
    }

    try {
      // Close any existing SSE connection first
      closeSSEConnection();

      // Set just this job as running
      setJobRunning(true, job.id);

      if (!job.tests || job.tests.length === 0) {
        toast.error("Cannot run job", {
          description: "This job has no tests associated with it.",
        });
        // Reset state if returning early
        setJobRunning(false, job.id);
        return;
      }

      // Prepare the test data
      const testData = job.tests.map((test) => ({
        id: test.id,
        name: test.name || "",
        title: test.name || "",
      }));

      // Call the API endpoint for running jobs
      const response = await fetch("/api/jobs/run", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jobId: job.id,
          tests: testData,
          trigger: "manual", // Add trigger value
        }),
        cache: "no-store",
      });

      if (!response.ok) {
        const errorText = await response.text();
        // Handle the error directly without throwing
        let errorMessage = "Unknown error";

        if (response.status === 429) {
          errorMessage =
            "Queue capacity limit reached. Please try again later.";
        } else if (response.status === 402) {
          try {
            const errorJson = JSON.parse(errorText) as {
              code?: string;
              error?: string;
            };
            errorMessage =
              errorJson.code === "BILLING_BLOCKED"
                ? formatBillingBlockedMessage(errorJson.error)
                : errorJson.error || errorText;
          } catch {
            errorMessage = formatBillingBlockedMessage(errorText);
          }
        } else {
          errorMessage = runErrorMessage(errorText);
        }

        toast.error("Error running job", {
          description: errorMessage,
        });

        setJobRunning(false, job.id);
        return; // Exit early without throwing
      }

      const data = await response.json();

      if (data.runId) {
        // Store the runId for cancellation
        setLocalRunId(data.runId);
        // Use the global job context to manage toast notifications and SSE
        startJobRun(data.runId, job.id, job.name);
        queryClient.invalidateQueries({ queryKey: RUNS_QUERY_KEY });
        // Notify executions hook to refresh immediately (instant UI update)
        notifyExecutionsChanged();
      } else {
        // No runId received, something is wrong
        toast.error("Error running job", {
          description: "Failed to get run ID for the job.",
        });
        setJobRunning(false, job.id);
      }
    } catch (error) {
      console.error("[RunButton] Error running job:", error);

      // This catch block now only handles network errors, parsing errors, etc.
      // HTTP errors are handled above
      let errorMessage = "Network error occurred while running the job.";

      if (error instanceof Error) {
        errorMessage = error.message;

        // Limit the length of the error message
        if (errorMessage.length > 100) {
          errorMessage = errorMessage.substring(0, 100) + "...";
        }
      }

      toast.error("Error running job", {
        description: errorMessage,
      });

      setJobRunning(false, job.id);
    }
  };

  const handleCancelClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    e.preventDefault();
    setShowCancelConfirm(true);
  };

  const handleCancelRun = async (e?: React.MouseEvent) => {
    // Prevent event bubbling to row click handler
    if (e) {
      e.stopPropagation();
    }

    if (!currentRunId) {
      toast.error("Cannot cancel", {
        description: "No active run to cancel",
      });
      return;
    }

    setIsCancelling(true);
    setShowCancelConfirm(false);

    try {
      const response = await fetch(`/api/runs/${currentRunId}/cancel`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
      });

      if (!response.ok) {
        const errorData = await response.json();
        toast.error("Failed to cancel run", {
          description: errorData.error || "Unknown error occurred",
        });
        setIsCancelling(false);
        return;
      }

      const data = await response.json();

      // Marked, but the stop signal could not reach the worker (Redis down): the run may still be executing.
      if (data.signalSent === false) {
        toast.warning("Cancellation not confirmed", { description: data.message });
        setIsCancelling(false);
        return;
      }

      if (data.success) {
        toast.success("Run cancelled", {
          description: "The execution has been cancelled successfully",
        });

        // Reset state
        setJobRunning(false, job.id);
        setLocalRunId(null);
        closeSSEConnection();
        // Trigger global UI refresh immediately
        notifyExecutionsChanged();
      } else {
        toast.error("Failed to cancel run", {
          description: data.message || "Unknown error occurred",
        });
      }
    } catch (error) {
      console.error("[RunButton] Error cancelling run:", error);
      toast.error("Error cancelling run", {
        description: error instanceof Error ? error.message : "Network error",
      });
    } finally {
      setIsCancelling(false);
    }
  };

  return (
    <div className="relative ml-1 inline-flex">
      {/* Run Button - always visible */}
      <Button
        onClick={isRunning ? undefined : handleRunJob}
        size="sm"
        variant="default"
        className={cn(
          "flex items-center justify-center",
          "h-7 px-2 rounded-md",
          "gap-1.5",
          isRunning && "cursor-default pr-3"
        )}
        disabled={
          isRunning || !job.tests || job.tests.length === 0 || !hasPermission
        }
        title={
          !hasPermission && !isRunning
            ? "Insufficient permissions to trigger jobs"
            : isRunning
              ? "Job is currently running"
              : !job.tests || job.tests.length === 0
                ? "No tests available to run"
                : "Run job"
        }
      >
        {isRunning ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" />
            <span className="text-xs">Running...</span>
          </>
        ) : (
          <>
            <Zap className="h-4 w-4" />
            <span className="text-xs mr-1">Run</span>
          </>
        )}
      </Button>

      {/* Cancel Button - overlaid on top right when running */}
      {isRunning && hasPermission && (
        <TooltipProvider>
          <Tooltip delayDuration={200}>
            <TooltipTrigger asChild>
              <Button
                onClick={handleCancelClick}
                size="sm"
                variant="destructive"
                disabled={isCancelling}
                className={cn(
                  "absolute -top-1.5 -right-1.5 h-5 w-5 p-0 rounded-full shadow-md transition-colors",
                  isCancelling && "cursor-not-allowed"
                )}
                title={isCancelling ? "Cancelling..." : "Cancel run"}
                aria-label={isCancelling ? "Cancelling run" : "Cancel run"}
              >
                {isCancelling ? (
                  <Loader2 className="h-3 w-3 animate-spin text-white" />
                ) : (
                  <X className="h-3 w-3 text-white" />
                )}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">
              <p>{isCancelling ? "Cancelling..." : "Cancel run"}</p>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )}

      {/* Cancel Confirmation Dialog */}
      <AlertDialog open={showCancelConfirm} onOpenChange={setShowCancelConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel execution?</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to cancel this job execution? This action
              cannot be undone and the run will be marked as cancelled.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={(e) => e.stopPropagation()}>
              Continue running
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.stopPropagation();
                handleCancelRun(e);
              }}
              className={buttonVariants({ variant: "destructive" })}
            >
              Cancel execution
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

export const columns: ColumnDef<Job>[] = [
  {
    id: "run",
    header: () => "Trigger",
    cell: ({ row }) => {
      const job = row.original;
      return <RunButton job={job} />;
    },
    enableSorting: false,
    enableHiding: false,
  },
  {
    accessorKey: "id",
    meta: { label: "Job ID" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Job ID" />
    ),
    cell: ({ row }) => {
      const id = row.getValue("id") as string;

      return (
        <div className="w-[90px]">
          <UUIDField
            value={id}
            maxLength={8}
            onCopy={() => toast.success("ID copied to clipboard")}
          />
        </div>
      );
    },
    enableSorting: false,
  },
  {
    accessorKey: "name",
    // Sizes to the name and wraps to two lines when the table is tight, instead of taking a fixed share.
    meta: { label: "Title" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Title" />
    ),
    cell: ({ row }) => {
      const name = row.getValue("name") as string;

      return (
        <span className="line-clamp-2 whitespace-normal [overflow-wrap:anywhere] font-medium" title={name}>
          {name}
        </span>
      );
    },
  },
  {
    accessorKey: "jobType",
    meta: { label: "Type" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Type" />
    ),
    cell: ({ row }) => {
      const jobType = row.getValue("jobType") as string;
      const isK6 = jobType === "k6";
      const LabelIcon = isK6 ? K6Logo : PlaywrightLogo;
      const label = isK6 ? "k6" : "Playwright";

      return (
        <div className="flex items-center gap-2 w-[100px]">
          <LabelIcon width={20} height={20} />
          <span>{label}</span>
        </div>
      );
    },
    enableSorting: true,
  },
  {
    accessorKey: "description",
    meta: { label: "Description", fill: true },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Description" />
    ),
    cell: ({ row }) => {
      const description = row.getValue("description") as string | null;

      return (
        <TruncatedTextWithTooltip
          text={description || "No description provided"}
          className={description ? undefined : "text-muted-foreground"}
          maxWidth="100%"
        />
      );
    },
  },
  {
    accessorKey: "cronSchedule",
    meta: { label: "Schedule" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Schedule" />
    ),
    cell: ({ row }) => {
      const cronSchedule = row.getValue("cronSchedule") as string | null;
      return (
        <div className="flex items-center max-w-[230px]" title={cronSchedule ? `${cronSchedule} (UTC)` : undefined}>
          <TimerIcon
            className={`${cronSchedule ? "text-sky-500" : "text-muted-foreground"
              } mr-2 h-4 w-4 flex-shrink-0`}
          />
          <span
            className={`${cronSchedule ? "text-foreground" : "text-muted-foreground"
              } truncate`}
          >
            {cronSchedule ? describeCron(cronSchedule) : "None"}
          </span>
        </div>
      );
    },
  },
  {
    id: "status",
    accessorFn: getEffectiveJobStatus,
    meta: { label: "Status" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Status" />
    ),
    cell: ({ row }) => {
      const jobId = row.getValue("id") as string;
      const dbStatus = row.getValue("status") as string;
      const lastRun = row.original.lastRun as {
        errorDetails?: string | null;
      } | null;

      return (
        <JobStatusDisplay
          jobId={jobId}
          dbStatus={dbStatus}
          lastRunErrorDetails={lastRun?.errorDetails}
        />
      );
    },
    filterFn: (row, id, value) => {
      return value.includes(row.getValue(id));
    },
  },
  {
    accessorKey: "lastRunAt",
    meta: { label: "Last Run" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Last Run" />
    ),
    cell: ({ row }) => <DateCell value={row.getValue("lastRunAt") as string | null} />,
  },
  {
    accessorKey: "nextRunAt",
    meta: { label: "Next Run" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Next Run" />
    ),
    cell: ({ row }) => (
      <DateCell value={row.getValue("cronSchedule") ? (row.getValue("nextRunAt") as string | null) : null} />
    ),
  },
  createdByColumn<Job>(),
  {
    accessorKey: "createdAt",
    meta: { label: "Created" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Created" />
    ),
    cell: ({ row }) => <DateCell value={row.getValue("createdAt") as Date | string | null} empty="—" />,
  },
  {
    accessorKey: "updatedAt",
    meta: { label: "Updated" },
    header: ({ column }) => (
      <DataTableColumnHeader column={column} title="Updated" />
    ),
    cell: ({ row }) => {
      const updatedAt = row.getValue("updatedAt") as Date | string | null;
      // A fresh row has updatedAt equal to createdAt, which is not an edit.
      return <DateCell value={updatedAt !== row.getValue("createdAt") ? updatedAt : null} empty="Not updated" />;
    },
  },
  {
    id: "actions",
    cell: ({ row, table }) => {
      // Explicitly cast table.options.meta to the extended type
      const meta = table.options.meta as JobsTableMeta | undefined;
      const onDeleteCallback = meta?.onDeleteJob;

      return (
        <DataTableRowActions
          row={row}
          onDelete={
            onDeleteCallback
              ? () => onDeleteCallback(row.original.id)
              : undefined
          }
        />
      );
    },
  },
];
