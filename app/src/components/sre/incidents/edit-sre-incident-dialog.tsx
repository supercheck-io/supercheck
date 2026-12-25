"use client";

import { useState, useTransition } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2, Pencil } from "lucide-react";
import { toast } from "sonner";

import {
  updateSreIncident,
  type SreIncidentDetail,
  type SreIncidentListItem,
} from "@/actions/sre-incidents";
import type { SreServiceListItem } from "@/actions/sre-services";
import { Button } from "@/components/ui/button";
import {
  FormSheet,
  FormSheetBody,
  FormSheetContent,
  FormSheetDescription,
  FormSheetFooter,
  FormSheetHeader,
  FormSheetTitle,
  FormSheetTrigger,
} from "@/components/ui/form-sheet";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { getOpenIncidentsQueryKey } from "@/hooks/use-open-incidents";
import { toDisplayStatus } from "@/lib/sre/incident-status-display";
import { useProjectContext } from "@/hooks/use-project-context";
import {
  getSreIncidentAnalyticsQueryKey,
  getSreIncidentDetailQueryKey,
  getSreIncidentsQueryKey,
  getSreIncidentTimelineQueryKey,
} from "@/lib/sre/query-keys";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ACTION_ICON } from "@/lib/action-icons";

type EditSreIncidentDialogProps = {
  incident: SreIncidentDetail["incident"];
  services: SreServiceListItem[];
  canUpdate: boolean;
  /** Controlled mode: the caller owns the open state and supplies its own trigger. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
};

type FieldErrors = Record<string, string[] | undefined>;

const noServiceValue = "__unmapped__";

function firstError(fieldErrors: FieldErrors | undefined, field: string) {
  return fieldErrors?.[field]?.[0] ?? null;
}


const FIXING_STATUSES = new Set<SreIncidentListItem["status"]>([
  "identified",
  "recommendations_ready",
  "user_applying_fix",
]);
// Select items use stored values where a display status groups several.
const SELECT_VALUE: Record<string, string> = { fixing: "identified", monitoring: "verifying" };

export function EditSreIncidentDialog({
  incident,
  services,
  canUpdate,
  open: controlledOpen,
  onOpenChange,
}: EditSreIncidentDialogProps) {
  const queryClient = useQueryClient();
  const router = useRouter();
  const searchParams = useSearchParams();
  const mappingRequested = searchParams.get("edit") === "service";
  const { projectId } = useProjectContext();
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = onOpenChange ?? setInternalOpen;
  const [isPending, startTransition] = useTransition();
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>();
  const [title, setTitle] = useState(incident.title);
  const [severity, setSeverity] = useState<SreIncidentListItem["severity"]>(
    incident.severity,
  );
  // Null until the person picks a status, so saving other fields never posts one.
  const [status, setStatus] = useState<SreIncidentListItem["status"] | null>(null);
  // An acknowledged incident is stored as triggered + acknowledgedAt; show what the page header shows.
  const shownStatus = toDisplayStatus(
    status ?? incident.status,
    status ? null : incident.acknowledgedAt,
  );
  const stored = status ?? incident.status;
  const [primaryServiceId, setPrimaryServiceId] = useState(
    incident.primaryServiceId ?? noServiceValue,
  );

  // The dialog can open from the ?edit=service URL without handleOpenChange(true),
  // so re-seed the form whenever it transitions to open to avoid saving stale values.
  const isDialogOpen = open || mappingRequested;
  const [wasDialogOpen, setWasDialogOpen] = useState(false);
  // The values this edit started from, so the server can refuse it if someone else changed them meanwhile.
  const [loaded, setLoaded] = useState({ title: incident.title, severity: incident.severity, primaryServiceId: incident.primaryServiceId ?? null });
  if (isDialogOpen !== wasDialogOpen) {
    setWasDialogOpen(isDialogOpen);
    if (isDialogOpen) {
      setLoaded({ title: incident.title, severity: incident.severity, primaryServiceId: incident.primaryServiceId ?? null });
      setTitle(incident.title);
      setSeverity(incident.severity);
      setStatus(null);
      setPrimaryServiceId(incident.primaryServiceId ?? noServiceValue);
    }
  }

  const closeDialog = () => {
    setOpen(false);
    if (mappingRequested) {
      const params = new URLSearchParams(searchParams.toString());
      params.delete("edit");
      router.replace(`/incidents/${incident.id}${params.size ? `?${params}` : ""}`, { scroll: false });
    }
  };

  if (!canUpdate) {
    return null;
  }

  const handleSubmit = () => {
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setFieldErrors({ title: ["Incident title is required"] });
      return;
    }

    startTransition(async () => {
      const result = await updateSreIncident({
        id: incident.id,
        title: trimmedTitle,
        severity,
        ...(status ? { status } : {}),
        primaryServiceId:
          primaryServiceId === noServiceValue ? null : primaryServiceId,
        expected: loaded,
      }).catch(() => ({ success: false as const, error: "Could not save the incident. Try again.", fieldErrors: undefined, stale: undefined }));

      if (!result.success && result.stale) {
        // Reopening reseeds the form from the latest incident; keeping it open would refuse every save.
        toast.error("This incident was changed by someone else. Reopen Edit to see their changes.");
        // Refetch first, so reopening right away already seeds from the latest incident.
        await queryClient.refetchQueries({ queryKey: getSreIncidentDetailQueryKey(projectId, incident.id), exact: true });
        closeDialog();
        return;
      }
      if (!result.success) {
        setFieldErrors(result.fieldErrors);
        toast.error(result.fieldErrors?.title?.[0] ?? result.error);
        return;
      }

      toast.success(result.message);
      closeDialog();
      await Promise.all([
        queryClient.refetchQueries({
          queryKey: getSreIncidentDetailQueryKey(projectId, incident.id),
          exact: true,
        }),
        queryClient.invalidateQueries({
          queryKey: getSreIncidentsQueryKey(projectId),
        }),
        queryClient.invalidateQueries({
          queryKey: getSreIncidentAnalyticsQueryKey(projectId),
        }),
        queryClient.invalidateQueries({
          queryKey: getOpenIncidentsQueryKey(projectId),
        }),
        queryClient.invalidateQueries({
          queryKey: getSreIncidentTimelineQueryKey(projectId, incident.id),
        }),
      ]);
    });
  };

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      closeDialog();
      return;
    }

    setFieldErrors(undefined);
    setTitle(incident.title);
    setSeverity(incident.severity);
    setStatus(null);
    setPrimaryServiceId(incident.primaryServiceId ?? noServiceValue);
  };

  return (
    <FormSheet open={open || mappingRequested} onOpenChange={handleOpenChange}>
      {controlledOpen === undefined && (
        <FormSheetTrigger asChild>
          <Button type="button" variant="outline" size="sm">
            <Pencil className={`h-4 w-4 ${ACTION_ICON.edit}`} />
            Edit incident
          </Button>
        </FormSheetTrigger>
      )}
      <FormSheetContent>
        <FormSheetHeader>
          <FormSheetTitle>Edit incident</FormSheetTitle>
          <FormSheetDescription>
            Update incident ownership and response state without changing
            evidence or investigation history.
          </FormSheetDescription>
        </FormSheetHeader>

        <FormSheetBody className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="incident-title">Title</Label>
            <Input
              id="incident-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              maxLength={500}
              aria-invalid={Boolean(firstError(fieldErrors, "title"))}
              aria-describedby={firstError(fieldErrors, "title") ? "incident-title-error" : undefined}
            />
            {firstError(fieldErrors, "title") && (
              <p id="incident-title-error" className="text-xs text-destructive">
                {firstError(fieldErrors, "title")}
              </p>
            )}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="incident-severity">Severity</Label>
              <Select
                value={severity}
                onValueChange={(value) =>
                  setSeverity(value as SreIncidentListItem["severity"])
                }
              >
                <SelectTrigger id="incident-severity">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="sev1">SEV1 - Critical</SelectItem>
                  <SelectItem value="sev2">SEV2 - High</SelectItem>
                  <SelectItem value="sev3">SEV3 - Medium</SelectItem>
                  <SelectItem value="sev4">SEV4 - Low</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label htmlFor="incident-status">Status</Label>
              <Select
                value={SELECT_VALUE[shownStatus] ?? shownStatus}
                onValueChange={(value) =>
                  // Keep the stored fixing sub-state when "Fixing" is picked again.
                  setStatus(() => {
                    const next =
                      value === "identified" && FIXING_STATUSES.has(incident.status)
                        ? incident.status
                        : (value as SreIncidentListItem["status"]);
                    // Picking the stored status again is no change.
                    return next === incident.status ? null : next;
                  })
                }
              >
                <SelectTrigger id="incident-status">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="triggered">Triggered</SelectItem>
                  <SelectItem value="acknowledged" disabled>
                    Acknowledged (use Acknowledge)
                  </SelectItem>
                  <SelectItem value="investigating">Investigating</SelectItem>
                  <SelectItem value="identified">Fixing</SelectItem>
                  <SelectItem value="verifying">Monitoring</SelectItem>
                  <SelectItem value="resolved" disabled>
                    Resolved (use Resolve incident)
                  </SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {incident.status === "resolved"
                  ? stored === "resolved"
                    ? "Choosing another status reopens the incident."
                    : "Saving reopens the incident. It will need a new acknowledgement."
                  : "Use the Resolve incident action to close an incident with a recovery note."}
              </p>
            </div>
          </div>

          <div className="space-y-2">
            <Label htmlFor="incident-service">Service</Label>
            <Select
              value={primaryServiceId}
              onValueChange={setPrimaryServiceId}
            >
              <SelectTrigger id="incident-service">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={noServiceValue}>Unmapped</SelectItem>
                {services
                  // Deprecated services cannot be picked, but the linked one stays visible as the current value.
                  .filter((service) => service.status !== "deprecated" || service.id === incident.primaryServiceId)
                  .map((service) => (
                  <SelectItem key={service.id} value={service.id}>
                    {service.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {firstError(fieldErrors, "primaryServiceId") && (
              <p className="text-xs text-destructive">
                {firstError(fieldErrors, "primaryServiceId")}
              </p>
            )}
          </div>
        </FormSheetBody>

        <FormSheetFooter>
          <Button
            type="button"
            variant="outline"
            onClick={closeDialog}
            disabled={isPending}
          >
            Cancel
          </Button>
          <Button
            type="button"
            onClick={handleSubmit}
            disabled={isPending || !title.trim()}
          >
            {isPending && <Loader2 className="h-4 w-4 animate-spin" />}
            Save changes
          </Button>
        </FormSheetFooter>
      </FormSheetContent>
    </FormSheet>
  );
}
