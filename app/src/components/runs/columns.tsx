import type { ColumnDef } from "@tanstack/react-table";
import { CalendarClock, CalendarIcon, ClockIcon, KeyRound } from "lucide-react";

import { runStatuses, triggerTypes } from "./data";
import type { TestRun } from "./schema";
import { DataTableColumnHeader } from "../jobs/data-table-column-header";
import { formatDistanceToNow, formatDistanceToNowStrict } from "date-fns";
import { formatTimestamp } from "@/lib/date-utils";
import { UUIDField } from "@/components/ui/uuid-field";
import { toast } from "sonner";
import { JobStatus } from "./job-status";
import { DataTableRowActions } from "./data-table-row-actions";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useState } from "react";
import { cn } from "@/lib/utils";
import { describeCron } from "@/lib/describe-cron";
import { PlaywrightLogo } from "@/components/logo/playwright-logo";
import { K6Logo } from "@/components/logo/k6-logo";
import {
  formatBillingBlockedMessage,
  isBillingBlockedError,
  isBillingBlockedStatus,
} from "@/lib/billing-errors";
import { UserCell } from "@/components/ui/user-cell";

// Helper to validate status is one of the allowed values
function mapDbStatusToDisplayStatus(
  dbStatus: string,
  errorDetails?: string | null,
  cancelled?: boolean | null
): string {
  // Convert the dbStatus to lowercase for case-insensitive comparison
  const status = typeof dbStatus === "string" ? dbStatus.toLowerCase() : "";

  // Check if this is a billing-blocked run
  if (
    isBillingBlockedStatus(status) ||
    isBillingBlockedError(errorDetails)
  ) {
    return "blocked";
  }

  // Only return one of the allowed status values
  switch (status) {
    case "queued":
      return "queued";
    case "running":
      return "running";
    case "passed":
      return "passed";
    case "failed":
      return "failed";
    case "error":
      // A user cancellation is stored as an error run; the list API flags it.
      return cancelled ? "cancelled" : "error";
    case "blocked":
      return "blocked";
    default:
      console.warn(`Unknown status: ${dbStatus}, defaulting to running`);
      return "running";
  }
}


// Separate component for job name with popover
function JobNameWithPopover({ jobName }: { jobName: string | undefined }) {
  const [isOpen, setIsOpen] = useState(false);
  const displayName = jobName || "Unknown Job";

  // Check if text is likely to be truncated
  const isTruncated = displayName.length > 40;

  if (!isTruncated) {
    return (
      <div className="font-medium max-w-[250px] truncate">{displayName}</div>
    );
  }

  return (
    <Popover open={isOpen} onOpenChange={setIsOpen}>
      <PopoverTrigger asChild>
        <div
          className="font-medium max-w-[250px] truncate cursor-pointer"
          onMouseEnter={() => setIsOpen(true)}
          onMouseLeave={() => setIsOpen(false)}
        >
          {displayName}
        </div>
      </PopoverTrigger>
      <PopoverContent className="flex justify-center items-center w-auto max-w-[500px]">
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">{displayName}</p>
        </div>
      </PopoverContent>
    </Popover>
  );
}

// Create a function that returns the columns with the refresh handler and permissions
export const createColumns = (
  onRefresh?: () => void,
  canDelete?: boolean,
  canCancel?: boolean,
  /** Phone layout: no copy button, and Started also shows the duration (the Duration column is hidden). */
  compact?: boolean
): ColumnDef<TestRun>[] => [
    {
      accessorKey: "id",
      meta: { label: "Run ID" },
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title="Run ID" />
      ),
      cell: ({ row }) => {
        const id = row.getValue("id") as string;

        return (
          <div className="w-[90px]">
            <UUIDField
              className={compact ? "[&>button]:hidden" : undefined}
              value={id}
              maxLength={8}
              onCopy={() => toast.success("Run ID copied to clipboard")}
            />
          </div>
        );
      },
      enableSorting: false,
    },
    // {
    //   accessorKey: "jobId",
    //   header: ({ column }) => (
    //     <DataTableColumnHeader column={column} title="Job ID" />
    //   ),
    //   cell: ({ row }) => {
    //     const jobId = row.getValue("jobId") as string;

    //     return (
    //       <div className="w-[90px]">
    //         <UUIDField
    //           value={jobId}
    //           maxLength={24}
    //           className="w-[90px]"
    //           onCopy={() => toast.success("Job ID copied to clipboard")}
    //         />
    //       </div>
    //     );
    //   },
    //   enableSorting: false,
    // },
    {
      accessorKey: "jobName",
      meta: { label: "Job" },
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title="Job" />
      ),
      cell: ({ row }) => {
        const jobName = row.getValue("jobName") as string | undefined;

        return <JobNameWithPopover jobName={jobName} />;
      },
    },
    {
      accessorKey: "jobType",
      meta: { label: "Type" },
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title="Type" />
      ),
      cell: ({ row }) => {
        const jobType = row.getValue("jobType") as string | undefined;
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
      accessorKey: "trigger",
      meta: { label: "Trigger" },
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title="Trigger" />
      ),
      cell: ({ row }) => {
        const trigger = row.original.trigger;
        const triggerType = triggerTypes.find((t) => t.value === trigger);

        if (!triggerType) {
          return <div className="text-muted-foreground">-</div>;
        }

        const { icon: Icon, label, color } = triggerType;

        return (
          <div className="flex items-center gap-2 w-[100px]">
            <Icon className={cn("w-4 h-4", color)} />
            <span>{label}</span>
          </div>
        );
      },
      filterFn: (row, id, value) => {
        return value.includes(row.getValue(id));
      },
      enableSorting: true,
    },
    {
      id: "triggeredBy",
      meta: { label: "Triggered by" },
      accessorFn: (row) =>
        row.trigger === "schedule"
          ? (row.cronSchedule ? describeCron(row.cronSchedule) : "Scheduler")
          : (row.triggerKeyName ?? row.triggeredByName ?? ""),
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title="Triggered by" />
      ),
      cell: ({ row }) => {
        const run = row.original;
        if (run.trigger === "schedule") {
          return (
            <div
              className="flex w-[150px] items-center gap-2 text-sm text-muted-foreground"
              title={run.cronSchedule ? `${run.cronSchedule} (UTC)` : undefined}
            >
              <CalendarClock className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="truncate">{run.cronSchedule ? describeCron(run.cronSchedule) : "Scheduler"}</span>
            </div>
          );
        }
        if (run.triggerKeyName) {
          return (
            <div className="flex w-[180px] items-center gap-2 text-sm" title={run.triggeredByName ? `API key · ${run.triggeredByName}` : "API key"}>
              <KeyRound className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="truncate">{run.triggerKeyName}</span>
              {run.triggeredByName ? <UserCell name={run.triggeredByName} image={run.triggeredByImage} compact avatarClassName="size-5" className="ml-auto shrink-0" /> : null}
            </div>
          );
        }
        return (
          <UserCell name={run.triggeredByName} image={run.triggeredByImage} emptyLabel="Unknown" compact className="h-8" />
        );
      },
    },
    {
      id: "status",
      // Use accessorFn to return the mapped status (including cancelled)
      // This ensures facet counts are correct
      meta: { label: "Status" },
      accessorFn: (row) =>
        mapDbStatusToDisplayStatus(row.status, row.errorDetails, row.cancelled),
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title="Status" />
      ),
      cell: ({ row }) => {
	        const mappedStatus = row.getValue("status") as string;
	        const statusInfo = runStatuses.find((s) => s.value === mappedStatus);
	        const title =
	          mappedStatus === "blocked"
	            ? formatBillingBlockedMessage(row.original.errorDetails)
	            : statusInfo?.label;

	        return (
	          <div className={cn("flex items-center", !compact && "w-[100px]")} title={title}>
            {statusInfo ? (
              <div className="flex items-center">
                {statusInfo.icon && (
                  <statusInfo.icon
                    className={`h-4 w-4 mr-2 ${statusInfo.color}`}
                  />
                )}
                <span>{statusInfo.label}</span>
              </div>
            ) : (
              <JobStatus runId={row.original.id} initialStatus={mappedStatus} />
            )}
          </div>
        );
      },
      filterFn: (row, id, value) => {
        return value.includes(row.getValue(id));
      },
    },

    {
      accessorKey: "duration",
      meta: { label: "Duration" },
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title="Duration" />
      ),
      cell: ({ row }) => {
        const duration = row.getValue("duration") as string | number | undefined;

        if (!duration) {
          return (
            <div className="flex items-center gap-1 w-[100px]">
              <ClockIcon className="h-4 w-4 text-muted-foreground mr-1" />
              <span className="text-muted-foreground">-</span>
            </div>
          );
        }

        // Format the duration when it's a number (seconds)
        let formattedDuration = duration;

        if (typeof duration === "string") {
          // Check if the string contains only a number (legacy format)
          const numericDuration = parseInt(duration, 10);
          if (!isNaN(numericDuration)) {
            const seconds = numericDuration;
            const minutes = Math.floor(seconds / 60);
            const remainingSeconds = seconds % 60;

            formattedDuration =
              minutes > 0
                ? `${minutes}m ${remainingSeconds}s`
                : `${remainingSeconds}s`;
          }
          // If the duration is already formatted (like "3s" or "2m 5s"), use it as is
        } else if (typeof duration === "number") {
          // Convert seconds to a readable format (not milliseconds)
          const seconds = duration;
          const minutes = Math.floor(seconds / 60);
          const remainingSeconds = seconds % 60;

          formattedDuration =
            minutes > 0
              ? `${minutes}m ${remainingSeconds}s`
              : `${remainingSeconds}s`;
        }

        return (
          <div className="flex items-center gap-1 w-[100px]">
            <ClockIcon className="h-4 w-4 text-muted-foreground mr-1" />
            <span>{formattedDuration}</span>
          </div>
        );
      },
    },

    {
      accessorKey: "startedAt",
      meta: { label: "Started" },
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title="Started" />
      ),
      cell: ({ row }) => {
        const startedAt = row.getValue("startedAt") as string | undefined;
        if (!startedAt) {
          return <div className="text-muted-foreground">-</div>;
        }
        if (compact) {
          const duration = row.getValue("duration") as string | number | undefined;
          return (
            <div className="flex flex-col">
              <span title={formatTimestamp(startedAt)}>
                {formatDistanceToNowStrict(new Date(startedAt), { addSuffix: true })}
              </span>
              {duration ? <span className="text-xs text-muted-foreground">{duration}</span> : null}
            </div>
          );
        }
        return (
          <div className="flex items-center gap-1 w-[150px]">
            <CalendarIcon className="h-4 w-4 text-muted-foreground mr-1" />
            <span title={formatTimestamp(startedAt)}>
              {formatDistanceToNow(new Date(startedAt), { addSuffix: true })}
            </span>
          </div>
        );
      },
    },

    {
      id: "actions",
      cell: ({ row }) => (
        <DataTableRowActions
          row={row}
          onRefresh={onRefresh}
          canDelete={canDelete}
          canCancel={canCancel}
        />
      ),
    },
  ];

// Export a default set of columns for backward compatibility
export const columns = createColumns();
