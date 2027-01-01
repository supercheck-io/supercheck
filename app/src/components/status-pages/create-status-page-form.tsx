"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Loader2 } from "lucide-react";
import { createStatusPage } from "@/actions/create-status-page";
import { useOpenedProjectId } from "@/hooks/use-project-context";
import { toast } from "sonner";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { AddressField } from "@/components/status-pages/address-field";
import { InfoHint, InfoHintText } from "@/components/status-pages/info-hint";
import { isPublicHostname } from "@/lib/domain-utils";
import { ADDRESS_MIN, addressFromTitle, addressProblem } from "@/lib/status-pages/address";

type StatusPageResult = {
  id: string;
  name: string;
  headline: string | null;
  pageDescription: string | null;
  subdomain: string;
  address: string | null;
  status: string;
  createdAt: Date | null;
  updatedAt: Date | null;
  createdByUserId: string;
};

type CreateStatusPageFormProps = {
  /** The status page domain of this install; without a public one pages have only their generated address. */
  domain?: string;
  onSuccess: (statusPage: StatusPageResult) => void;
  onCancel: () => void;
};

const createStatusPageSchema = z.object({
  name: z.string().min(1, "Title is required").max(255, "Title is too long"),
  address: z.string().superRefine((value, ctx) => {
    const problem = value ? addressProblem(value) : null;
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  }),
  headline: z.string().max(255, "Headline is too long").optional(),
  pageDescription: z.string().max(2000, "Description is too long").optional(),
});

type FormValues = z.infer<typeof createStatusPageSchema>;

export function CreateStatusPageForm({ domain, onSuccess, onCancel }: CreateStatusPageFormProps) {
  const [isCreating, setIsCreating] = useState(false);
  const openedProjectId = useOpenedProjectId();
  
  const withAddress = isPublicHostname(domain);

  const {
    register,
    handleSubmit,
    control,
    setValue,
    setError,
    formState: { errors, isSubmitting, dirtyFields },
  } = useForm<FormValues>({
    resolver: zodResolver(createStatusPageSchema),
    defaultValues: {
      name: "",
      address: "",
      headline: "",
      pageDescription: "",
    },
  });

  const onSubmit = async ({ address, ...data }: FormValues) => {
    setIsCreating(true);

    try {
      const result = await createStatusPage({ ...data, ...(withAddress && address && { address }) }, openedProjectId);

      if (result.success && result.statusPage) {
        onSuccess(result.statusPage);
      } else if ("code" in result && result.code === "address_taken") {
        setError("address", { message: "This address is taken" }, { shouldFocus: true });
      } else {
        toast.error("Failed to create status page", {
          description: result.message || "An unexpected error occurred",
        });
      }
    } catch (error) {
      console.error("Failed to create status page:", error);
      toast.error("Failed to create status page", {
        description: "An unexpected error occurred",
      });
    } finally {
      setIsCreating(false);
    }
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-6">
      <div className="space-y-2">
        <div className="flex items-center gap-1">
          <Label htmlFor="name">Title *</Label>
          <InfoHint label="Internal name details" title="Internal name">
            <InfoHintText>
              Internal name used in the dashboard. Visitors see the public
              headline instead.
            </InfoHintText>
          </InfoHint>
        </div>
        <Input
          id="name"
          placeholder="My Service Status"
          {...register("name", {
            // Follows the title until someone types an address.
            onChange: (event) => {
              if (!withAddress || dirtyFields.address) return;
              const address = addressFromTitle(event.target.value);
              setValue("address", address.length < ADDRESS_MIN ? "" : address);
            },
          })}
          disabled={isCreating}
        />
        {errors.name && (
          <p className="text-sm text-destructive">{errors.name.message}</p>
        )}
      </div>

      {withAddress && (
        <Controller
          control={control}
          name="address"
          render={({ field }) => (
            <AddressField
              value={field.value}
              onChange={(value) => setValue("address", value, { shouldDirty: true, shouldValidate: Boolean(errors.address) })}
              domain={domain!}
              error={errors.address?.message}
              hint={dirtyFields.address || !field.value ? undefined : "Filled in from the title. Change it if you like."}
              disabled={isCreating}
            />
          )}
        />
      )}

      <div className="space-y-2">
        <div className="flex items-center gap-1">
          <Label htmlFor="headline">Public Headline</Label>
          <InfoHint label="Public heading details" title="Public heading">
            <InfoHintText>
              Main heading on the public page. Falls back to the name when left
              empty.
            </InfoHintText>
          </InfoHint>
        </div>
        <Input
          id="headline"
          placeholder="Service Status Dashboard"
          {...register("headline")}
          disabled={isCreating}
        />
        {errors.headline && (
          <p className="text-sm text-destructive">{errors.headline.message}</p>
        )}
      </div>

      <div className="space-y-2">
        <div className="flex items-center gap-1">
          <Label htmlFor="description">Description</Label>
          <InfoHint label="Public summary details" title="Public summary">
            <InfoHintText>
              Short summary shown below the headline on the public page.
            </InfoHintText>
          </InfoHint>
        </div>
        <Textarea
          id="description"
          placeholder="Stay updated on the status of our services"
          {...register("pageDescription")}
          rows={3}
          disabled={isCreating}
          className="resize-none"
        />
        {errors.pageDescription && (
          <p className="text-sm text-destructive">{errors.pageDescription.message}</p>
        )}
      </div>

      <p className="text-xs text-muted-foreground">
        {withAddress ? "Creates a draft." : "Creates a draft with a generated address."} Add components next,
        then publish when you&apos;re ready.
      </p>

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onCancel} disabled={isCreating}>
          Cancel
        </Button>
        {/* isSubmitting is set on the click itself, before the checks: a double click would create two. */}
        <Button type="submit" disabled={isCreating || isSubmitting}>
          {isCreating && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {isCreating ? "Creating..." : "Create Status Page"}
        </Button>
      </div>
    </form>
  );
}
