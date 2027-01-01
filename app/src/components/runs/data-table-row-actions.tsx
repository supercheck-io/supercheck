"use client";

import type { Row } from "@tanstack/react-table";
import { MoreHorizontal, Trash2, ExternalLink, Ban } from "lucide-react";
import { useRouter } from "next/navigation";

import { Button, buttonVariants } from "@/components/ui/button";
import { canCancelRun, type RunStatus } from "@/lib/job-status-utils";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { toast } from "sonner";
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
import { useState } from "react";
import { deleteRun } from "@/actions/delete-run";

import { TestRun } from "./schema";
import { ACTION_ICON } from "@/lib/action-icons";
import { currentPageFrom, runHref } from "@/lib/run-navigation";

interface DataTableRowActionsProps<TData> {
  row: Row<TData>;
  onRefresh?: () => void;
  canDelete?: boolean;
  canCancel?: boolean;
}


class DeleteTimeoutError extends Error {
  constructor() {
    super("Delete operation timed out after 30 seconds");
  }
}

export function DataTableRowActions<TData>({
  row,
  onRefresh,
  canDelete = true, // Default to true for backward compatibility
  canCancel = false,
}: DataTableRowActionsProps<TData>) {
  const router = useRouter();
  const run = row.original as unknown as TestRun;
  const [isDeleting, setIsDeleting] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const [showCancelDialog, setShowCancelDialog] = useState(false);
  const showCancel = canCancel && canCancelRun(run.status as RunStatus);

  const handleViewRun = (e: React.MouseEvent) => {
    e.stopPropagation(); // Prevent row click event
    router.push(runHref(run.id, currentPageFrom()));
  };

  const handleDeleteRun = async () => {
    if (!run.id) return;

    setIsDeleting(true);

    try {
      // Add timeout to prevent hanging
      const timeoutPromise = new Promise((_, reject) => {
        setTimeout(() => reject(new DeleteTimeoutError()), 30000);
      });

      const result = (await Promise.race([
        deleteRun(run.id),
        timeoutPromise,
      ])) as Awaited<ReturnType<typeof deleteRun>>;

      if (!result.success) {
        // If error is "Run not found", run may have been deleted already
        if (
          result.error === "Run not found" ||
          result.error === "Run not found or access denied"
        ) {
          // Show a warning instead of an error
          toast.warning("Run already deleted", {
            description: "This run was already deleted or doesn't exist.",
          });

          // Call the onRefresh callback to refresh data
          if (onRefresh) {
            onRefresh();
          }
          // Don't return early - let the finally block execute
        } else {
          // For other errors, throw the error to be caught below
          throw new Error(result.error || "Failed to delete run");
        }
      } else {
        toast.success("Run deleted successfully");

        // Call onRefresh callback if provided to refresh data
        if (onRefresh) {
          onRefresh();
        }
      }
    } catch (error) {
      if (error instanceof DeleteTimeoutError) {
        // The server may still finish the delete; refresh so the list shows its real state.
        toast.info("Still deleting", {
          description: "The list will refresh.",
        });
        onRefresh?.();
        return;
      }
      console.error("[DELETE_RUN_UI] Error deleting run:", error);
      console.error("[DELETE_RUN_UI] Error details:", {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : "No stack available",
      });
      toast.error("Error deleting run", {
        description:
          error instanceof Error ? error.message : "Failed to delete run",
        duration: 5000, // Add auto-dismiss after 5 seconds
      });
    } finally {
      setIsDeleting(false);
      setShowDeleteDialog(false);
    }
  };

  const handleCancelRun = async () => {
    if (!run.id) return;

    setIsCancelling(true);

    try {
      const response = await fetch(
        `/api/runs/${encodeURIComponent(run.id)}/cancel`,
        { method: "POST" }
      );

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        toast.error("Failed to cancel run", {
          description: errorData.error || "Unknown error occurred",
        });
        return;
      }

      const data = await response.json();

      // Marked, but the stop signal could not reach the worker (Redis down): the run may still be executing.
      if (data.signalSent === false) {
        toast.warning("Cancellation not confirmed", {
          description: data.message,
        });
        return;
      }

      if (data.cancellationComplete === false) {
        toast.info("Cancellation requested", { description: data.message });
        onRefresh?.();
        return;
      }

      toast.success("Run cancelled", {
        description: "The execution has been cancelled successfully",
      });
      onRefresh?.();
    } catch (error) {
      toast.error("Error cancelling run", {
        description: error instanceof Error ? error.message : "Network error",
      });
    } finally {
      setIsCancelling(false);
      setShowCancelDialog(false);
    }
  };

  return (
    <>
      <TooltipProvider>
      <DropdownMenu>
        <DropdownMenuTrigger asChild onClick={(e) => e.stopPropagation()}>
          <Button
            variant="ghost"
            className="flex h-8 w-8 p-0 data-[state=open]:bg-muted"
          >
            <MoreHorizontal className="h-4 w-4" />
            <span className="sr-only">Open actions for {run.jobName || "Unknown Job"}, run {run.id.slice(-6)}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-[160px]"
          onClick={(e) => e.stopPropagation()}
        >
          <DropdownMenuItem onClick={handleViewRun}>
            <ExternalLink className={`mr-2 h-4 w-4 ${ACTION_ICON.open}`} />
            <span>View run</span>
          </DropdownMenuItem>
          {showCancel && (
            <DropdownMenuItem
              onClick={(e) => {
                e.stopPropagation();
                setShowCancelDialog(true);
              }}
            >
              <Ban className="mr-2 h-4 w-4" />
              <span>Cancel run</span>
            </DropdownMenuItem>
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuItem
                onClick={(e) => {
                  e.stopPropagation();
                  if (canDelete) {
                    setShowDeleteDialog(true);
                  }
                }}
                // aria-disabled (not disabled) keeps the item focusable so keyboard users can reach the tooltip.
                aria-disabled={!canDelete}
                onSelect={(e) => {
                  if (!canDelete) e.preventDefault();
                }}
                variant="destructive"
                className={canDelete ? undefined : "opacity-50 cursor-not-allowed"}
              >
                <Trash2 className="mr-2 h-4 w-4" />
                <span>Delete</span>
              </DropdownMenuItem>
            </TooltipTrigger>
            {!canDelete && (
              <TooltipContent>
                <p>Insufficient permissions to delete runs</p>
              </TooltipContent>
            )}
          </Tooltip>
        </DropdownMenuContent>
      </DropdownMenu>
      </TooltipProvider>

      <AlertDialog open={showCancelDialog} onOpenChange={setShowCancelDialog}>
        <AlertDialogContent onClick={(e) => e.stopPropagation()}>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel execution?</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to cancel this test execution? This action
              cannot be undone and the run will be marked as cancelled.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isCancelling}>
              Continue running
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void handleCancelRun();
              }}
              disabled={isCancelling}
              className={buttonVariants({ variant: "destructive" })}
            >
              {isCancelling ? "Cancelling..." : "Cancel execution"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
        <AlertDialogContent onClick={(e) => e.stopPropagation()}>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete run</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete this run. This action cannot be
              undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isDeleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void handleDeleteRun();
              }}
              disabled={isDeleting}
              className={buttonVariants({ variant: "destructive" })}
            >
              {isDeleting ? "Deleting..." : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
