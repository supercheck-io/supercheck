import type { Row } from "@tanstack/react-table";
import { ArrowRight, Edit, MoreHorizontal, PanelRight, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { Button, buttonVariants } from "@/components/ui/button";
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
import { deleteJob } from "@/actions/delete-job";
import { useProjectContext } from "@/hooks/use-project-context";
import { canEditJobs, canDeleteJobs } from "@/lib/rbac/client-permissions";
import { normalizeRole } from "@/lib/rbac/role-normalizer";
import { ACTION_ICON } from "@/lib/action-icons";
import { cn } from "@/lib/utils";

import { Job } from "./schema";
import { openJobSheet } from "./job-sheet-history";
import { useQueryClient } from "@tanstack/react-query";
import { invalidateJobCaches } from "@/hooks/use-jobs";

// Icons take the app-wide action colours (DESIGN.md "Action icons"); the buttons keep their variants.
const EDIT_ICON = `h-4 w-4 ${ACTION_ICON.edit}`;
const DELETE_ICON = `h-4 w-4 ${ACTION_ICON.delete}`;

function useJobRole() {
  const { currentProject } = useProjectContext();
  const userRole = currentProject?.userRole ? normalizeRole(currentProject.userRole) : null;
  return {
    canEdit: userRole ? canEditJobs(userRole) : false,
    canDelete: userRole ? canDeleteJobs(userRole) : false,
  };
}

// A blocked action stays focusable (aria-disabled, not disabled) so keyboard and screen-reader users reach its
// tooltip, which says why; its click does nothing.
const BLOCKED = "cursor-not-allowed opacity-50";

/** Tooltip on an action button, shown on hover and on keyboard focus. */
function IconAction({ tip, children }: { tip: string; children: React.ReactElement }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  );
}

/** Delete confirmation, opened by the job page's Delete button or the row menu. */
export function DeleteJobDialog({
  job,
  open,
  onOpenChange,
  onDeleted,
}: {
  job: Pick<Job, "id" | "name">;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Runs after a delete instead of refreshing the current page. */
  onDeleted?: () => void;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [isDeleting, setIsDeleting] = useState(false);
  const setShowDeleteDialog = onOpenChange;

  const handleDeleteJob = async () => {
    if (!job.id) return;

    setIsDeleting(true);

    try {
      const result = await deleteJob(job.id);

      if (!result.success) {
        // If error is "Job not found", job may have been deleted already
        if (result.error === "Job not found") {
          toast.warning("Job already deleted", {
            description:
              "This job was already deleted or doesn't exist. Refreshing view.",
          });
          if (onDeleted) onDeleted();
          else router.refresh();
          invalidateJobCaches(queryClient, job.id);
          return;
        }

        throw new Error(result.error || "Failed to delete job");
      }

      toast.success("Job deleted successfully");

      // Start leaving the deleted job's page (router.push does not finish synchronously) before invalidating, so its
      // query is less likely to refetch a job that no longer exists.
      if (onDeleted) onDeleted();
      else router.refresh();
      invalidateJobCaches(queryClient, job.id);
    } catch (error) {
      console.error("Error deleting job:", error);
      toast.error("Error deleting job", {
        description:
          error instanceof Error ? error.message : "Failed to delete job",
        duration: 5000,
      });
    } finally {
      setIsDeleting(false);
      setShowDeleteDialog(false);
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent onClick={(e) => e.stopPropagation()}>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete job</AlertDialogTitle>
          <AlertDialogDescription>
            This will permanently delete the job{" "}
            <span className="font-semibold">&quot;{job.name}&quot;</span>. This
            action cannot be undone.
            <br />
            <br />
            <strong>Note:</strong> All the runs related to this job will also
            be deleted.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isDeleting}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={(e) => {
              e.preventDefault();
              void handleDeleteJob();
            }}
            disabled={isDeleting}
            className={buttonVariants({ variant: "destructive" })}
          >
            {isDeleting ? "Deleting..." : "Delete"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Delete button for the job page header. */
export function DeleteJobButton({
  job,
  onDeleted,
}: {
  job: Pick<Job, "id" | "name">;
  onDeleted?: () => void;
}) {
  const { canDelete } = useJobRole();
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  return (
    <>
      <IconAction tip={canDelete ? "Delete job" : "Insufficient permissions to delete jobs"}>
        <Button
          variant="outline"
          size="sm"
          className={cn("h-7", !canDelete && BLOCKED)}
          aria-disabled={!canDelete}
          onClick={() => {
            if (canDelete) setShowDeleteDialog(true);
          }}
        >
          <Trash2 className={DELETE_ICON} />
          Delete
        </Button>
      </IconAction>
      <DeleteJobDialog job={job} open={showDeleteDialog} onOpenChange={setShowDeleteDialog} onDeleted={onDeleted} />
    </>
  );
}

/** Edit button for the job page header. */
export function EditJobButton({ jobId }: { jobId: string }) {
  const { canEdit } = useJobRole();
  return canEdit ? (
    <Button variant="outline" size="sm" className="h-7" asChild>
      <Link href={`/jobs/edit/${jobId}`}>
        <Edit className={EDIT_ICON} />
        Edit
      </Link>
    </Button>
  ) : (
    <IconAction tip="Insufficient permissions to edit jobs">
      <Button variant="outline" size="sm" className={cn("h-7", BLOCKED)} aria-disabled>
        <Edit className={EDIT_ICON} />
        Edit
      </Button>
    </IconAction>
  );
}

interface DataTableRowActionsProps<TData> {
  row: Row<TData>;
  /** Runs after the row's job is deleted, e.g. to close its open Sheet. */
  onDelete?: () => void;
}

export function DataTableRowActions<TData>({ row, onDelete }: DataTableRowActionsProps<TData>) {
  const router = useRouter();
  const { canEdit, canDelete } = useJobRole();
  const job = row.original as unknown as Job;
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);

  // View details (the job page), Quick view (the summary sheet on this list), Edit, then Delete.
  return (
    <TooltipProvider>
      <DropdownMenu>
        <DropdownMenuTrigger asChild onClick={(e) => e.stopPropagation()}>
          <Button variant="ghost" className="flex h-8 w-8 p-0 data-[state=open]:bg-muted">
            <MoreHorizontal className="h-4 w-4" />
            <span className="sr-only">Open actions for {job.name}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[160px]" onClick={(e) => e.stopPropagation()}>
          <DropdownMenuItem onClick={() => router.push(`/jobs/${job.id}`)}>
            <ArrowRight className={`mr-2 h-4 w-4 ${ACTION_ICON.open}`} />
            <span>View details</span>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => openJobSheet(router, job.id)}>
            <PanelRight className={`mr-2 h-4 w-4 ${ACTION_ICON.open}`} />
            <span>Quick view</span>
          </DropdownMenuItem>
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuItem
                onClick={() => {
                  if (canEdit) router.push(`/jobs/edit/${job.id}`);
                }}
                // aria-disabled (not disabled) keeps the item focusable so keyboard users can reach the tooltip.
                aria-disabled={!canEdit}
                onSelect={(e) => {
                  if (!canEdit) e.preventDefault();
                }}
                className={canEdit ? undefined : "opacity-50 cursor-not-allowed"}
              >
                <Edit className={`mr-2 h-4 w-4 ${ACTION_ICON.edit}`} />
                <span>Edit</span>
              </DropdownMenuItem>
            </TooltipTrigger>
            {!canEdit && (
              <TooltipContent>
                <p>Insufficient permissions to edit jobs</p>
              </TooltipContent>
            )}
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuItem
                onClick={() => {
                  if (canDelete) setShowDeleteDialog(true);
                }}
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
                <p>Insufficient permissions to delete jobs</p>
              </TooltipContent>
            )}
          </Tooltip>
        </DropdownMenuContent>
      </DropdownMenu>
      <DeleteJobDialog
        job={job}
        open={showDeleteDialog}
        onOpenChange={setShowDeleteDialog}
        onDeleted={() => {
          onDelete?.();
          router.refresh();
        }}
      />
    </TooltipProvider>
  );
}
