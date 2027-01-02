"use client";

import { useState, useEffect } from "react";
import { useDiscardDialog } from "@/components/on-call/use-discard-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { Loader2 } from "lucide-react";
import {
  updateIncidentStatus,
  type UpdateIncidentStatusData,
} from "@/actions/update-incident-status";
import {
  INCIDENT_MESSAGE_MAX_LENGTH,
} from "@/lib/validations/incident-status";
import { toast } from "sonner";
import { useForm, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";

type IncidentStatus =
  | "investigating"
  | "identified"
  | "monitoring"
  | "resolved"
  | "scheduled";

type Incident = {
  id: string;
  name: string;
  status: IncidentStatus;
  scheduledFor?: Date | string | null;
  scheduledUntil?: Date | string | null;
  autoTransitionDeliverNotificationsAtEnd?: boolean | null;
  affectedComponentsCount: number;
};

type IncidentUpdateDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  statusPageId: string;
  incident: Incident | null;
  onSuccess: () => void;
  /** The server refused: the incident changed since the dialog opened. */
  onStale?: () => void;
};

export const incidentUpdateFormSchema = z
  .object({
    deliverNotifications: z.boolean(),
    status: z.enum([
      "investigating",
      "identified",
      "monitoring",
      "resolved",
      "scheduled",
    ]),
    body: z
      .string()
      .min(1, "Message is required")
      .max(INCIDENT_MESSAGE_MAX_LENGTH, "Message is too long"),
    restoreComponentStatus: z.boolean(),
    maintenanceNotifications: z.boolean(),
    scheduledFor: z.string(),
    scheduledUntil: z.string(),
  })
  .superRefine((data, ctx) => {
    if (data.status !== "scheduled") return;
    if (!data.scheduledFor)
      ctx.addIssue({
        code: "custom",
        path: ["scheduledFor"],
        message: "Start time is required",
      });
    if (!data.scheduledUntil)
      ctx.addIssue({
        code: "custom",
        path: ["scheduledUntil"],
        message: "End time is required",
      });
    if (
      data.scheduledFor &&
      data.scheduledUntil &&
      new Date(data.scheduledFor) >= new Date(data.scheduledUntil)
    )
      ctx.addIssue({
        code: "custom",
        path: ["scheduledUntil"],
        message: "End time must be after the start time",
      });
    if (data.scheduledUntil && new Date(data.scheduledUntil) <= new Date())
      ctx.addIssue({
        code: "custom",
        path: ["scheduledUntil"],
        message: "End time must be in the future",
      });
  });

type UpdateFormData = z.infer<typeof incidentUpdateFormSchema>;

function toLocalDatetimeInput(value?: Date | string | null): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 16);
}

const statusOptions: { value: IncidentStatus; label: string; color: string }[] =
  [
    {
      value: "investigating",
      label: "Investigating",
      color: "text-failure",
    },
    { value: "identified", label: "Identified", color: "text-warning" },
    { value: "monitoring", label: "Monitoring", color: "text-blue-600" },
    { value: "resolved", label: "Resolved", color: "text-success" },
    { value: "scheduled", label: "Scheduled", color: "text-purple-600" },
  ];

// Resolving should clear Degraded components by default; the server skips ones another active post still affects.
// Mirrors hasPendingMaintenanceNotices on the server: only these still have a start or end notice to send.
const hasPendingNotices = (incident: Incident) =>
  incident.status === "scheduled" || (incident.status === "monitoring" && incident.scheduledUntil != null);
// A null column means its default: notify.
const storedMaintenanceNotifications = (incident: Incident) => incident.autoTransitionDeliverNotificationsAtEnd !== false;

const restoreByDefault = (status: IncidentStatus, affectedComponentsCount: number) =>
  status === "resolved" && affectedComponentsCount > 0;

export function IncidentUpdateDialog({
  open,
  onOpenChange,
  statusPageId,
  incident,
  onSuccess,
  onStale,
}: IncidentUpdateDialogProps) {
  const [isSubmitting, setIsSubmitting] = useState(false);

  const {
    register,
    handleSubmit,
    control,
    watch,
    reset,
    setValue,
    formState: { errors, isDirty },
  } = useForm<UpdateFormData>({
    resolver: zodResolver(incidentUpdateFormSchema),
    defaultValues: {
      status: "investigating",
      body: "",
      deliverNotifications: false,
      restoreComponentStatus: false,
      maintenanceNotifications: false,
      scheduledFor: "",
      scheduledUntil: "",
    },
  });
  const { close, dialog } = useDiscardDialog(open && isDirty, "This update", () => onOpenChange(false));

  const status = watch("status");
  // Only while the notices stay pending after this update: moving out of maintenance drops them.
  const showMaintenanceNotices = !!incident && hasPendingNotices(incident) && (status === "scheduled" || status === "monitoring");

  // Reset form when dialog opens
  useEffect(() => {
    if (open && incident) {
      reset({
        status: incident.status,
        body: "",
        deliverNotifications: false,
        restoreComponentStatus: false,
        maintenanceNotifications: storedMaintenanceNotifications(incident),
        scheduledFor: toLocalDatetimeInput(incident.scheduledFor),
        scheduledUntil: toLocalDatetimeInput(incident.scheduledUntil),
      });
    }
  }, [open, incident, reset]);

  const onSubmit = async (data: UpdateFormData) => {
    if (!incident) return;
    setIsSubmitting(true);

    try {
      const updateData: UpdateIncidentStatusData = {
        incidentId: incident.id,
        statusPageId,
        status: data.status,
        body: data.body,
        deliverNotifications: data.deliverNotifications,
        restoreComponentStatus: data.restoreComponentStatus,
        // Sent only when changed, so a dialog opened before another change cannot undo it.
        maintenanceNotifications: showMaintenanceNotices && data.maintenanceNotifications !== storedMaintenanceNotifications(incident) ? data.maintenanceNotifications : undefined,
        scheduledFor:
          data.status === "scheduled" && data.scheduledFor
            ? new Date(data.scheduledFor)
            : undefined,
        scheduledUntil:
          data.status === "scheduled" && data.scheduledUntil
            ? new Date(data.scheduledUntil)
            : undefined,
      };

      const result = await updateIncidentStatus(updateData, { expectedStatus: incident.status });

      if (result.success) {
        toast.success(result.reopened ? "Incident reopened" : "Incident updated");
        onSuccess();
        onOpenChange(false);
      } else {
        const stale = /changed since/i.test(result.message ?? "");
        if (stale) onStale?.();
        toast.error("Failed to update incident", {
          description: stale
            ? "The incident changed since you opened this. Copy your message, then close and reopen it."
            : result.message || "An unexpected error occurred",
        });
      }
    } catch (error) {
      console.error("Failed to update incident:", error);
      toast.error("Failed to update incident");
    } finally {
      setIsSubmitting(false);
    }
  };

  if (!incident) return null;

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Post update</DialogTitle>
          <DialogDescription>
            Post a status update for your users
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
          <div className="flex items-center gap-2">
            <Checkbox
              id="update-notify"
              checked={watch("deliverNotifications")}
              onCheckedChange={(value) =>
                setValue("deliverNotifications", value === true, { shouldDirty: true })
              }
            />
            <Label htmlFor="update-notify">Notify subscribers</Label>
          </div>
          {showMaintenanceNotices && (
            <div className="flex items-start gap-2">
              <Checkbox
                id="update-maintenance-notify"
                className="mt-0.5"
                checked={watch("maintenanceNotifications")}
                onCheckedChange={(value) =>
                  setValue("maintenanceNotifications", value === true, { shouldDirty: true })
                }
                disabled={isSubmitting}
              />
              <div className="space-y-0.5">
                <Label htmlFor="update-maintenance-notify">
                  Notify subscribers when maintenance starts and ends
                </Label>
                <p className="text-xs text-muted-foreground">
                  Applies to the automatic notices still to come.
                </p>
              </div>
            </div>
          )}
          <div className="p-2.5 bg-muted rounded-md">
            <p className="text-sm font-medium truncate">{incident.name}</p>
            <p className="text-xs text-muted-foreground">
              Current:{" "}
              <span className="capitalize">
                {incident.status.replace(/_/g, " ")}
              </span>
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="incident-update-status">New Status *</Label>
            <Controller
              control={control}
              name="status"
              render={({ field }) => (
                <Select
                  value={field.value}
                  onValueChange={(value) => {
                    field.onChange(value);
                    // Only a change to Resolved defaults on: a note added to an already-resolved post must not reset components set by hand since.
                    setValue("restoreComponentStatus", value !== incident.status && restoreByDefault(value as IncidentStatus, incident.affectedComponentsCount), { shouldDirty: true });
                  }}
                  disabled={isSubmitting}
                >
                  <SelectTrigger id="incident-update-status">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {statusOptions.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        <span className={option.color}>{option.label}</span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            />
          </div>

          {status === "scheduled" && (
            <div className="space-y-3 rounded-lg border bg-muted/20 p-4">
              <div className="space-y-0.5">
                <h3 className="text-sm font-medium">Maintenance window</h3>
                <p className="text-xs text-muted-foreground">
                  Scheduled updates need a start and end time.
                </p>
              </div>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="update-maintenance-start">
                    Starts (your local time)
                  </Label>
                  <Input
                    id="update-maintenance-start"
                    type="datetime-local"
                    {...register("scheduledFor")}
                    aria-invalid={Boolean(errors.scheduledFor)}
                    aria-describedby={errors.scheduledFor ? "update-maintenance-start-error" : undefined}
                    disabled={isSubmitting}
                  />
                  {errors.scheduledFor && (
                    <p id="update-maintenance-start-error" className="text-xs text-failure">
                      {errors.scheduledFor.message}
                    </p>
                  )}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="update-maintenance-end">
                    Ends (your local time)
                  </Label>
                  <Input
                    id="update-maintenance-end"
                    type="datetime-local"
                    {...register("scheduledUntil")}
                    aria-invalid={Boolean(errors.scheduledUntil)}
                    aria-describedby={errors.scheduledUntil ? "update-maintenance-end-error" : undefined}
                    disabled={isSubmitting}
                  />
                  {errors.scheduledUntil && (
                    <p id="update-maintenance-end-error" className="text-xs text-failure">
                      {errors.scheduledUntil.message}
                    </p>
                  )}
                </div>
              </div>
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="body">Update Message *</Label>
            <Textarea
              id="body"
              placeholder="Describe progress or what has changed..."
              {...register("body")}
              aria-invalid={Boolean(errors.body)}
              aria-describedby={errors.body ? "body-error" : undefined}
              rows={3}
              disabled={isSubmitting}
            />
            {errors.body && (
              <p id="body-error" className="text-xs text-failure">{errors.body.message}</p>
            )}
          </div>

          {status === "resolved" && (
            <Controller
              control={control}
              name="restoreComponentStatus"
              render={({ field }) => (
                <div className="flex items-center gap-2 p-2.5 bg-success/10 rounded-md">
                  <Checkbox
                    id="restoreStatus"
                    checked={field.value}
                    onCheckedChange={field.onChange}
                    disabled={isSubmitting}
                  />
                  <Label
                    htmlFor="restoreStatus"
                    className="text-sm cursor-pointer"
                  >
                    Restore components to operational
                  </Label>
                </div>
              )}
            />
          )}

          <div className="flex gap-2 justify-end pt-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onOpenChange(false)}
              disabled={isSubmitting}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={isSubmitting}>
              {isSubmitting && (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              )}
              Post update
            </Button>
          </div>
        </form>
        {dialog}
      </DialogContent>
    </Dialog>
  );
}
