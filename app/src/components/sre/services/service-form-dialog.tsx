"use client";

import { useState, useTransition, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import {
  createSreService,
  updateSreService,
  type SreServiceListItem,
} from "@/actions/sre-services";
import { Button } from "@/components/ui/button";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { UserAvatar } from "@/components/ui/user-cell";
import { useSreIncidentAssignees } from "@/hooks/use-sre";

type ServiceFormDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  service: SreServiceListItem | null;
  onSaved: (service: SreServiceListItem) => void;
};

const NO_OWNER = "__none__";

type FieldErrors = Record<string, string[] | undefined>;

const tierOptions = [
  { value: "1", label: "Tier 1 - customer critical" },
  { value: "2", label: "Tier 2 - business critical" },
  { value: "3", label: "Tier 3 - standard" },
  { value: "4", label: "Tier 4 - internal" },
] as const;

const statusOptions = [
  { value: "active", label: "Active" },
  { value: "deprecated", label: "Deprecated" },
] as const;

function tagsToInput(tags: string[]) {
  return tags.join(", ");
}

function parseTags(value: string) {
  return Array.from(
    new Set(
      value
        .split(",")
        .map((tag) => tag.trim())
        .filter(Boolean)
    )
  );
}

function firstError(fieldErrors: FieldErrors | undefined, field: string) {
  return fieldErrors?.[field]?.[0] ?? null;
}

export function ServiceFormDialog({
  open,
  onOpenChange,
  service,
  onSaved,
}: ServiceFormDialogProps) {
  const [isPending, startTransition] = useTransition();
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>();
  const [name, setName] = useState(service?.name ?? "");
  const [description, setDescription] = useState(service?.description ?? "");
  const [tier, setTier] = useState<"1" | "2" | "3" | "4">(service?.tier ?? "3");
  const [environment, setEnvironment] = useState(service?.environment ?? "");
  const [ownerTeam, setOwnerTeam] = useState(service?.ownerTeam ?? "");
  const [ownerUserId, setOwnerUserId] = useState<string | null>(service?.ownerUserId ?? null);
  const owners = useSreIncidentAssignees(open);
  const people = owners.data?.success ? owners.data.assignees : [];
  // A stored owner who was demoted or removed is not in the list; keep it visible so it can be cleared.
  const staleOwner = Boolean(owners.data?.success && ownerUserId && !people.some((person) => person.id === ownerUserId));
  const [repoUrl, setRepoUrl] = useState(service?.repoUrl ?? "");
  const [otelServiceName, setOtelServiceName] = useState(service?.otelServiceName ?? "");
  const [slackChannel, setSlackChannel] = useState(service?.slackChannel ?? "");
  const [status, setStatus] = useState<"active" | "deprecated">(
    service?.status === "deprecated" ? "deprecated" : "active"
  );
  const [tags, setTags] = useState(tagsToInput(service?.tags ?? []));

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const payload = {
      name,
      description,
      tier,
      environment,
      ownerTeam,
      ownerUserId,
      repoUrl,
      otelServiceName,
      slackChannel,
      status,
      tags: parseTags(tags),
    };

    startTransition(async () => {
      const result = await (service
        ? updateSreService({ id: service.id, ...payload })
        : createSreService(payload)
      ).catch(() => ({ success: false as const, error: "Could not save the service. Try again.", fieldErrors: undefined }));

      if (!result.success) {
        setFieldErrors(result.fieldErrors);
        toast.error(result.error);
        return;
      }

      if (result.service) {
        onSaved(result.service);
      }
      toast.success(result.message);
      onOpenChange(false);
    });
  };

  return (
    <FormSheet open={open} onOpenChange={onOpenChange}>
      <FormSheetContent>
        <FormSheetHeader>
          <FormSheetTitle>{service ? "Edit service" : "Add service"}</FormSheetTitle>
          <FormSheetDescription>
            Define ownership, runtime identity, and routing metadata for SRE investigations.
          </FormSheetDescription>
        </FormSheetHeader>

        <FormSheetForm onSubmit={handleSubmit}>
          <FormSheetBody className="grid content-start gap-4 sm:grid-cols-2">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="service-name">Title *</Label>
              <Input
                id="service-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="checkout-api"
                aria-invalid={Boolean(firstError(fieldErrors, "name"))}
              />
              {firstError(fieldErrors, "name") && (
                <p className="text-xs text-destructive">{firstError(fieldErrors, "name")}</p>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="service-tier">Tier</Label>
              <Select value={tier} onValueChange={(value) => setTier(value as typeof tier)}>
                <SelectTrigger id="service-tier">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {tierOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="service-status">Status</Label>
              <Select value={status} onValueChange={(value) => setStatus(value as typeof status)}>
                <SelectTrigger id="service-status">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {statusOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="service-environment">Environment</Label>
              <Input
                id="service-environment"
                value={environment}
                onChange={(event) => setEnvironment(event.target.value)}
                placeholder="production"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="service-owner">Owner team</Label>
              <Input
                id="service-owner"
                value={ownerTeam}
                onChange={(event) => setOwnerTeam(event.target.value)}
                placeholder="payments-platform"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="service-owner-user">Owner (emailed for SEV1-2)</Label>
              <Select
                value={ownerUserId ?? NO_OWNER}
                onValueChange={(value) => setOwnerUserId(value === NO_OWNER ? null : value)}
              >
                <SelectTrigger id="service-owner-user" aria-invalid={Boolean(firstError(fieldErrors, "ownerUserId"))}>
                  <SelectValue placeholder="No owner" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_OWNER}>No owner</SelectItem>
                  {staleOwner && ownerUserId && <SelectItem value={ownerUserId}>Current owner (no longer eligible)</SelectItem>}
                  {people.map((person) => (
                    <SelectItem key={person.id} value={person.id}>
                      <span className="flex items-center gap-2">
                        <UserAvatar name={person.name} userId={person.id} image={person.image} className="h-5 w-5" />
                        {person.name}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {firstError(fieldErrors, "ownerUserId") && (
                <p className="text-xs text-destructive">{firstError(fieldErrors, "ownerUserId")}</p>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="service-otel">OpenTelemetry service</Label>
              <Input
                id="service-otel"
                value={otelServiceName}
                onChange={(event) => setOtelServiceName(event.target.value)}
                placeholder="checkout-api"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="service-slack">Slack channel</Label>
              <Input
                id="service-slack"
                value={slackChannel}
                onChange={(event) => setSlackChannel(event.target.value)}
                placeholder="#payments-alerts"
              />
            </div>

            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="service-repo">Repository URL</Label>
              <Input
                id="service-repo"
                value={repoUrl}
                onChange={(event) => setRepoUrl(event.target.value)}
                placeholder="https://github.com/acme/checkout-api"
                aria-invalid={Boolean(firstError(fieldErrors, "repoUrl"))}
              />
              {firstError(fieldErrors, "repoUrl") && (
                <p className="text-xs text-destructive">{firstError(fieldErrors, "repoUrl")}</p>
              )}
            </div>

            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="service-tags">Tags</Label>
              <Input
                id="service-tags"
                value={tags}
                onChange={(event) => setTags(event.target.value)}
                placeholder="payments, node, postgres"
              />
              <p className="text-xs text-muted-foreground">Separate tags with commas.</p>
            </div>

            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="service-description">Description</Label>
              <Textarea
                id="service-description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="What this service owns and what users notice when it fails."
                rows={3}
              />
            </div>
          </FormSheetBody>

          <FormSheetFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={isPending} data-testid="submit-service-btn">
              {isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {service ? "Save changes" : "Add service"}
            </Button>
          </FormSheetFooter>
        </FormSheetForm>
      </FormSheetContent>
    </FormSheet>
  );
}
