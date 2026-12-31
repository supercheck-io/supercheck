"use client";

import { useState, useEffect } from "react";
import { useDiscardDialog } from "@/components/on-call/use-discard-dialog";
import { InlineErrorState } from "@/components/shared/list-states";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  FormSheet,
  FormSheetBody,
  FormSheetContent,
  FormSheetDescription,
  FormSheetFooter,
  FormSheetForm,
  FormSheetHeader,
  FormSheetTitle,
} from "@/components/ui/form-sheet";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { InfoHint, InfoHintText } from "@/components/status-pages/info-hint";
import { cn } from "@/lib/utils";
import { ChevronDown, Loader2 } from "lucide-react";
import {
  createIncident,
  type CreateIncidentData,
} from "@/actions/create-incident";
import { getSreIncidents } from "@/actions/sre-incidents";
import { useStatusPageDetail, useStatusPages } from "@/hooks/use-status-pages";
import {
  INCIDENT_MESSAGE_MAX_LENGTH,
  INCIDENT_TITLE_MAX_LENGTH,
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
type IncidentImpact = "none" | "minor" | "major" | "critical";
type ComponentStatus =
  | "operational"
  | "degraded_performance"
  | "partial_outage"
  | "major_outage"
  | "under_maintenance";

type Component = {
  id: string;
  name: string;
};

type IncidentFormDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess: () => void;
} & (
  | { statusPageId: string; components: Component[]; sreIncident?: undefined; excludeStatusPageIds?: undefined }
  | {
      /** Opened from an SRE incident: the person picks the page, and the post is linked to this incident. */
      statusPageId?: undefined;
      components?: undefined;
      sreIncident: { id: string; title: string };
      /** Pages that already have a post for this incident (one post per page). */
      excludeStatusPageIds?: string[];
    }
);

const incidentFormSchema = z
  .object({
    sreIncidentId: z.string(),
    scheduledFor: z.string(),
    scheduledUntil: z.string(),
    deliverNotifications: z.boolean(),
    name: z
      .string()
      .min(1, "Title is required")
      .max(INCIDENT_TITLE_MAX_LENGTH, "Title is too long"),
    body: z
      .string()
      .min(1, "Message is required")
      .max(INCIDENT_MESSAGE_MAX_LENGTH, "Message is too long"),
    status: z.enum([
      "investigating",
      "identified",
      "monitoring",
      "resolved",
      "scheduled",
    ]),
    impact: z.enum(["none", "minor", "major", "critical"]),
    componentStatus: z.enum([
      "operational",
      "degraded_performance",
      "partial_outage",
      "major_outage",
      "under_maintenance",
    ]),
    affectedComponentIds: z
      .array(z.string())
      .min(1, "Select at least one affected component"),
  })
  .superRefine((data, ctx) => {
    if (data.status !== "scheduled") return;

    if (!data.scheduledFor) {
      ctx.addIssue({
        code: "custom",
        path: ["scheduledFor"],
        message: "Start time is required",
      });
    }
    if (!data.scheduledUntil) {
      ctx.addIssue({
        code: "custom",
        path: ["scheduledUntil"],
        message: "End time is required",
      });
    }
    if (
      data.scheduledFor &&
      data.scheduledUntil &&
      new Date(data.scheduledFor) >= new Date(data.scheduledUntil)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["scheduledUntil"],
        message: "End time must be after the start time",
      });
    }
    if (data.scheduledUntil && new Date(data.scheduledUntil) <= new Date()) {
      ctx.addIssue({
        code: "custom",
        path: ["scheduledUntil"],
        message: "End time must be in the future",
      });
    }
  });

type IncidentFormData = z.infer<typeof incidentFormSchema>;

const statusOptions: {
  value: IncidentStatus;
  label: string;
  dotClassName: string;
}[] = [
  {
    value: "investigating",
    label: "Investigating",
    dotClassName: "bg-failure",
  },
  { value: "identified", label: "Identified", dotClassName: "bg-warning" },
  { value: "monitoring", label: "Monitoring", dotClassName: "bg-blue-500" },
  { value: "resolved", label: "Resolved", dotClassName: "bg-success" },
  { value: "scheduled", label: "Scheduled", dotClassName: "bg-purple-500" },
];

const impactOptions: {
  value: IncidentImpact;
  label: string;
  dotClassName: string;
}[] = [
  { value: "none", label: "None", dotClassName: "bg-gray-400" },
  { value: "minor", label: "Minor", dotClassName: "bg-warning" },
  { value: "major", label: "Major", dotClassName: "bg-failure/60" },
  { value: "critical", label: "Critical", dotClassName: "bg-failure" },
];

const componentStatusOptions: { value: ComponentStatus; label: string }[] = [
  { value: "operational", label: "Operational" },
  { value: "degraded_performance", label: "Degraded performance" },
  { value: "partial_outage", label: "Partial outage" },
  { value: "major_outage", label: "Major outage" },
  { value: "under_maintenance", label: "Under maintenance" },
];

export function IncidentFormDialog({
  open,
  onOpenChange,
  statusPageId: fixedStatusPageId,
  components: fixedComponents,
  sreIncident,
  excludeStatusPageIds,
  onSuccess,
}: IncidentFormDialogProps) {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isSreLinkOpen, setIsSreLinkOpen] = useState(false);
  const [pickedStatusPageId, setPickedStatusPageId] = useState<string | null>(null);
  const statusPages = useStatusPages({ enabled: open && Boolean(sreIncident) });
  const pickedPage = useStatusPageDetail(open && sreIncident ? pickedStatusPageId : null);
  const statusPageId = fixedStatusPageId ?? pickedStatusPageId;
  const components: Component[] = fixedComponents ?? (pickedStatusPageId ? pickedPage.components : []);
  const pageOptions = ((statusPages.statusPages ?? []) as Array<{ id: string; name: string }>).filter(
    (page) => !excludeStatusPageIds?.includes(page.id),
  );

  const {
    register,
    handleSubmit,
    control,
    watch,
    reset,
    setValue,
    formState: { errors, isDirty },
  } = useForm<IncidentFormData>({
    resolver: zodResolver(incidentFormSchema),
    defaultValues: {
      name: "",
      sreIncidentId: "",
      scheduledFor: "",
      scheduledUntil: "",
      deliverNotifications: false,
      body: "",
      status: "investigating",
      impact: "minor",
      componentStatus: "partial_outage",
      affectedComponentIds: [],
    },
  });
  const { close, dialog } = useDiscardDialog(open && isDirty, "This status update", () => onOpenChange(false));

  const status = watch("status");
  const affectedComponentIds = watch("affectedComponentIds");

  // Reset form when dialog opens
  useEffect(() => {
    if (open) {
      reset({
        // Cut on the UTF-16 limit, minus a trailing half emoji.
        name: sreIncident?.title.slice(0, INCIDENT_TITLE_MAX_LENGTH).replace(/[\uD800-\uDBFF]$/, "") ?? "",
        sreIncidentId: sreIncident?.id ?? "",
        scheduledFor: "",
        scheduledUntil: "",
        deliverNotifications: false,
        body: "",
        status: "investigating",
        impact: "minor",
        componentStatus: "partial_outage",
        affectedComponentIds: [],
      });
      setIsSreLinkOpen(false);
      setPickedStatusPageId(null);
    }
  }, [open, reset, sreIncident?.id, sreIncident?.title]);

  const [sreIncidents, setSreIncidents] = useState<
    Array<{ id: string; title: string }>
  >([]);
  useEffect(() => {
    // From an SRE incident the link is fixed, so the list is not needed.
    if (open && !sreIncident)
      void getSreIncidents({ scope: "all" }).then((result) => {
        if (result.success) setSreIncidents(result.incidents);
      });
  }, [open, sreIncident]);

  const onSubmit = async (data: IncidentFormData) => {
    if (!statusPageId) {
      toast.error("Select a status page");
      return;
    }
    setIsSubmitting(true);

    try {
      const createData: CreateIncidentData = {
        statusPageId,
        name: data.name,
        sreIncidentId: data.sreIncidentId || undefined,
        scheduledFor:
          data.status === "scheduled" && data.scheduledFor
            ? new Date(data.scheduledFor)
            : undefined,
        scheduledUntil:
          data.status === "scheduled" && data.scheduledUntil
            ? new Date(data.scheduledUntil)
            : undefined,
        deliverNotifications: data.deliverNotifications,
        body: data.body || undefined,
        status: data.status,
        impact: data.impact,
        affectedComponentIds: data.affectedComponentIds,
        componentStatus: data.componentStatus,
      };

      const result = await createIncident(createData);

      if (result.success) {
        toast.success("Status update created");
        onSuccess();
        onOpenChange(false);
      } else {
        toast.error("Failed to create status update", {
          description: result.message || "An unexpected error occurred",
        });
      }
    } catch (error) {
      console.error("Failed to create incident:", error);
      toast.error("Failed to create status update", {
        description: "An unexpected error occurred",
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  const linkedSreIncident =
    sreIncident ??
    sreIncidents.find((incident) => incident.id === watch("sreIncidentId"));

  return (
    <FormSheet open={open} onOpenChange={(next) => !next && close()}>
      <FormSheetContent>
        <FormSheetHeader>
          <FormSheetTitle>New status update</FormSheetTitle>
          <FormSheetDescription>
            {status === "scheduled"
              ? "Announce planned maintenance to your users."
              : "Report a service disruption to your users."}
          </FormSheetDescription>
        </FormSheetHeader>

        <FormSheetForm onSubmit={handleSubmit(onSubmit)}>
          <FormSheetBody className="space-y-5">
            {sreIncident && (
              <div className="space-y-1.5">
                <Label htmlFor="incident-status-page">Status page *</Label>
                <Select
                  value={pickedStatusPageId ?? undefined}
                  onValueChange={(value) => {
                    setPickedStatusPageId(value);
                    setValue("affectedComponentIds", []);
                  }}
                  disabled={isSubmitting}
                >
                  <SelectTrigger id="incident-status-page">
                    <SelectValue
                      placeholder={
                        statusPages.loading
                          ? "Loading status pages..."
                          : "Select a status page"
                      }
                    />
                  </SelectTrigger>
                  <SelectContent>
                    {pageOptions.map((page) => (
                      <SelectItem key={page.id} value={page.id}>
                        {page.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {statusPages.error && pageOptions.length === 0 && (
                  <InlineErrorState message="Status pages could not be loaded." onRetry={() => void statusPages.refetch()} />
                )}
                {!statusPages.loading && !statusPages.error && pageOptions.length === 0 && (
                  <p className="text-xs text-muted-foreground">
                    {excludeStatusPageIds?.length
                      ? "This incident is already on every status page in this project."
                      : "This project has no status pages."}
                  </p>
                )}
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="name">Title *</Label>
              <Input
                id="name"
                placeholder="Database connectivity issues"
                {...register("name")}
                aria-invalid={Boolean(errors.name)}
                aria-describedby={errors.name ? "name-error" : undefined}
                disabled={isSubmitting}
              />
              {errors.name && (
                <p id="name-error" className="text-xs text-failure">{errors.name.message}</p>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="body">Initial Message *</Label>
              <Textarea
                id="body"
                placeholder="We are investigating..."
                {...register("body")}
                aria-invalid={Boolean(errors.body)}
                aria-describedby={errors.body ? "body-error" : undefined}
                rows={4}
                disabled={isSubmitting}
                className="resize-none"
              />
              {errors.body && (
                <p id="body-error" className="text-xs text-failure">{errors.body.message}</p>
              )}
              <p className="text-xs text-muted-foreground">
                This update is published immediately. You can add more updates
                from the incident page.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="incident-status">Status *</Label>
                <Controller
                  control={control}
                  name="status"
                  render={({ field }) => (
                    <Select
                      value={field.value}
                      onValueChange={(value) => {
                        field.onChange(value);
                        // Planned maintenance is not an outage: don't carry over the default "minor" impact.
                        if (value === "scheduled" && watch("impact") === "minor")
                          setValue("impact", "none");
                      }}
                      disabled={isSubmitting}
                    >
                      <SelectTrigger id="incident-status">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {statusOptions.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            <span className="flex items-center gap-2">
                              <span
                                className={cn(
                                  "h-2 w-2 rounded-full",
                                  option.dotClassName,
                                )}
                              />
                              {option.label}
                            </span>
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="incident-impact">Impact *</Label>
                <Controller
                  control={control}
                  name="impact"
                  render={({ field }) => (
                    <Select
                      value={field.value}
                      onValueChange={field.onChange}
                      disabled={isSubmitting}
                    >
                      <SelectTrigger id="incident-impact">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {impactOptions.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            <span className="flex items-center gap-2">
                              <span
                                className={cn(
                                  "h-2 w-2 rounded-full",
                                  option.dotClassName,
                                )}
                              />
                              {option.label}
                            </span>
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                />
              </div>
            </div>

            {status === "scheduled" && (
              <div className="space-y-3 rounded-lg border bg-muted/20 p-4">
                <div className="space-y-0.5">
                  <h3 className="text-sm font-medium">Maintenance window</h3>
                  <p className="text-xs text-muted-foreground">
                    Starts and completes automatically. Alerts are suppressed
                    while the window is active.
                  </p>
                </div>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="maintenance-start">
                      Starts (your local time)
                    </Label>
                    <Input
                      id="maintenance-start"
                      type="datetime-local"
                      {...register("scheduledFor")}
                      aria-invalid={Boolean(errors.scheduledFor)}
                      aria-describedby={errors.scheduledFor ? "maintenance-start-error" : undefined}
                      disabled={isSubmitting}
                    />
                    {errors.scheduledFor && (
                      <p id="maintenance-start-error" className="text-xs text-failure">
                        {errors.scheduledFor.message}
                      </p>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="maintenance-end">
                      Ends (your local time)
                    </Label>
                    <Input
                      id="maintenance-end"
                      type="datetime-local"
                      {...register("scheduledUntil")}
                      aria-invalid={Boolean(errors.scheduledUntil)}
                      aria-describedby={errors.scheduledUntil ? "maintenance-end-error" : undefined}
                      disabled={isSubmitting}
                    />
                    {errors.scheduledUntil && (
                      <p id="maintenance-end-error" className="text-xs text-failure">
                        {errors.scheduledUntil.message}
                      </p>
                    )}
                  </div>
                </div>
              </div>
            )}

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label id="affected-components-label">
                  Affected Components *
                </Label>
                <span className="text-xs text-muted-foreground">
                  {affectedComponentIds.length} selected
                </span>
              </div>
              <Controller
                control={control}
                name="affectedComponentIds"
                render={({ field }) => (
                  <div
                    role="group"
                    aria-labelledby="affected-components-label"
                    aria-describedby={
                      errors.affectedComponentIds
                        ? "affected-components-error"
                        : undefined
                    }
                    className="rounded-lg border"
                  >
                    {sreIncident && pickedStatusPageId && pickedPage.error ? (
                      <div role="alert" className="flex items-center justify-center gap-2 px-3 py-6 text-xs text-failure">
                        Components could not be loaded.
                        <Button type="button" variant="outline" size="sm" onClick={() => void pickedPage.refetch()}>
                          Retry
                        </Button>
                      </div>
                    ) : components.length === 0 ? (
                      <p className="px-3 py-6 text-center text-xs text-muted-foreground">
                        {!statusPageId
                          ? "Select a status page to see its components."
                          : sreIncident && pickedPage.isLoading
                            ? "Loading components..."
                            : "No components available. Add a component first."}
                      </p>
                    ) : (
                      components.map((component) => (
                        <div
                          key={component.id}
                          className="flex items-center gap-3 px-3 py-2 text-sm transition-colors hover:bg-muted/50"
                        >
                          <Checkbox
                            id={`component-${component.id}`}
                            checked={field.value.includes(component.id)}
                            onCheckedChange={(checked) => {
                              if (checked) {
                                field.onChange([...field.value, component.id]);
                              } else {
                                field.onChange(
                                  field.value.filter(
                                    (id) => id !== component.id,
                                  ),
                                );
                              }
                            }}
                            disabled={isSubmitting}
                          />
                          <Label
                            htmlFor={`component-${component.id}`}
                            className="flex-1 cursor-pointer text-sm font-normal"
                          >
                            {component.name}
                          </Label>
                        </div>
                      ))
                    )}
                  </div>
                )}
              />
              {errors.affectedComponentIds && (
                <p
                  id="affected-components-error"
                  role="alert"
                  className="text-xs text-failure"
                >
                  {errors.affectedComponentIds.message}
                </p>
              )}
            </div>

            {affectedComponentIds.length > 0 && status === "scheduled" && (
              <p className="text-xs text-muted-foreground">
                Affected components show Under maintenance during the window.
              </p>
            )}
            {affectedComponentIds.length > 0 && status !== "scheduled" && (
              <div className="space-y-1.5 sm:max-w-[50%]">
                <div className="flex items-center gap-1.5">
                  <Label htmlFor="incident-component-status">
                    Component status during incident *
                  </Label>
                  <InfoHint label="Component status" title="Component status">
                    <InfoHintText>
                      Sets the status shown for every affected component while
                      the incident is active.
                    </InfoHintText>
                  </InfoHint>
                </div>
                <Controller
                  control={control}
                  name="componentStatus"
                  render={({ field }) => (
                    <Select
                      value={field.value}
                      onValueChange={field.onChange}
                      disabled={isSubmitting}
                    >
                      <SelectTrigger id="incident-component-status">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {componentStatusOptions.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                />
              </div>
            )}

            {sreIncident ? (
              <p className="text-xs text-muted-foreground">
                Linked to this incident. Only the title and message you write
                here are published; internal evidence and notes stay private.
              </p>
            ) : (
            <Collapsible open={isSreLinkOpen} onOpenChange={setIsSreLinkOpen}>
              <CollapsibleTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="-ml-2 h-8 gap-1.5 px-2 text-muted-foreground hover:text-foreground"
                >
                  <ChevronDown
                    className={cn(
                      "h-4 w-4 transition-transform duration-200",
                      isSreLinkOpen && "rotate-180",
                    )}
                  />
                  Link internal incident
                  <span className="font-normal">
                    · {linkedSreIncident?.title ?? "None"}
                  </span>
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent className="pt-2">
                <Controller
                  control={control}
                  name="sreIncidentId"
                  render={({ field }) => (
                    <Select
                      value={field.value || "none"}
                      onValueChange={(value) =>
                        field.onChange(value === "none" ? "" : value)
                      }
                      disabled={isSubmitting}
                    >
                      <SelectTrigger
                        id="public-sre-incident"
                        aria-label="Linked incident"
                      >
                        <SelectValue placeholder="No linked incident" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">
                          No linked incident
                        </SelectItem>
                        {sreIncidents.map((incident) => (
                          <SelectItem key={incident.id} value={incident.id}>
                            {incident.title}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                />
                <p className="mt-2 text-xs text-muted-foreground">
                  Only the title and message you write here are published.
                  Internal evidence and investigation notes stay private.
                </p>
              </CollapsibleContent>
            </Collapsible>
            )}
          </FormSheetBody>

          <FormSheetFooter className="flex-col gap-3 sm:justify-between">
            <div className="flex items-start gap-2">
              <Checkbox
                id="incident-notify"
                checked={watch("deliverNotifications")}
                onCheckedChange={(value) =>
                  setValue("deliverNotifications", value === true, {
                    shouldDirty: true,
                  })
                }
                disabled={isSubmitting}
                className="mt-0.5"
              />
              <div className="space-y-0.5">
                <Label htmlFor="incident-notify" className="font-medium">
                  Notify subscribers
                </Label>
                <p className="text-xs text-muted-foreground">
                  Sends updates through the channels enabled for this page.
                  {status === "scheduled" &&
                    " Also applies to the automatic start and end notices; change it later with Post update."}
                </p>
              </div>
            </div>
            <div className="flex flex-col-reverse gap-2 sm:flex-row">
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
                disabled={isSubmitting}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={isSubmitting || components.length === 0}
                title={
                  components.length === 0
                    ? "Add a component before creating an incident"
                    : undefined
                }
              >
                {isSubmitting && (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                )}
                Post status update
              </Button>
            </div>
          </FormSheetFooter>
        </FormSheetForm>
        {dialog}
      </FormSheetContent>
    </FormSheet>
  );
}
