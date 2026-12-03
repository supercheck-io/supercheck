import type { Row } from "@tanstack/react-table";
import { Edit, ExternalLink, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { Button, buttonVariants } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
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

import { Job } from "./schema";
import { useQueryClient } from "@tanstack/react-query";
import { invalidateJobCaches } from "@/hooks/use-jobs";

// Icons take the app-wide action colours (DESIGN.md "Action icons"); the buttons keep their variants.
const OPEN_ICON = `h-4 w-4 ${ACTION_ICON.open}`;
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

/** Icon-only button: the label is in aria-label and the tooltip. A disabled button gets no pointer events, so a wrapper shows its tooltip on hover. */
function IconAction({ tip, disabled, children }: { tip: string; disabled?: boolean; children: React.ReactElement }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {disabled ? <span className="inline-flex">{children}</span> : children}
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  );
}

/** Delete with a confirmation. `iconOnly` for table rows; the job page shows the word too. */
export function DeleteJobButton({
  job,
  iconOnly,
  onDeleted,
}: {
  job: Pick<Job, "id" | "name">;
  iconOnly?: boolean;
  /** Runs after a delete instead of refreshing the current page. */
  onDeleted?: () => void;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { canDelete } = useJobRole();
  const [isDeleting, setIsDeleting] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);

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

      // Leave the job's page before its cache entry goes, so nothing refetches the deleted job.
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

  const tip = canDelete ? "Delete job" : "Insufficient permissions to delete jobs";
  const trigger = iconOnly ? (
    <IconAction tip={tip} disabled={!canDelete}>
      <Button
        variant="ghost"
        size="icon"
        className="h-8 w-8"
        aria-label={`Delete ${job.name}`}
        disabled={!canDelete}
        onClick={() => setShowDeleteDialog(true)}
      >
        <Trash2 className={DELETE_ICON} />
      </Button>
    </IconAction>
  ) : (
    <Button
      variant="outline"
      size="sm"
      className="h-7"
      disabled={!canDelete}
      title={tip}
      onClick={() => setShowDeleteDialog(true)}
    >
      <Trash2 className={DELETE_ICON} />
      Delete
    </Button>
  );

  return (
    <>
      {trigger}
      <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
        <AlertDialogContent>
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
    <Button variant="outline" size="sm" className="h-7" disabled title="Insufficient permissions to edit jobs">
      <Edit className={EDIT_ICON} />
      Edit
    </Button>
  );
}

interface DataTableRowActionsProps<TData> {
  row: Row<TData>;
  /** Runs after the row's job is deleted, e.g. to close its open Sheet. */
  onDelete?: () => void;
}

export function DataTableRowActions<TData>({ row, onDelete }: DataTableRowActionsProps<TData>) {
  const router = useRouter();
  const { canEdit } = useJobRole();
  const job = row.original as unknown as Job;

  return (
    // The delete dialog renders in a portal but its events still bubble here; keep them from opening the row.
    <div
      className="flex items-center justify-end gap-1"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <IconAction tip="Open job">
        <Button variant="ghost" size="icon" className="h-8 w-8" asChild>
          <Link href={`/jobs/${job.id}`} aria-label={`Open ${job.name}`}>
            <ExternalLink className={OPEN_ICON} />
          </Link>
        </Button>
      </IconAction>
      <IconAction tip={canEdit ? "Edit job" : "Insufficient permissions to edit jobs"} disabled={!canEdit}>
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          aria-label={`Edit ${job.name}`}
          disabled={!canEdit}
          onClick={() => router.push(`/jobs/edit/${job.id}`)}
        >
          <Edit className={EDIT_ICON} />
        </Button>
      </IconAction>
      <DeleteJobButton
        job={job}
        iconOnly
        onDeleted={() => {
          onDelete?.();
          router.refresh();
        }}
      />
    </div>
  );
}
