"use client";

import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Loader2 } from "lucide-react";
import { AddressField } from "@/components/status-pages/address-field";
import { useAppConfig } from "@/hooks/use-app-config";
import { addressFromTitle, canChooseAddress } from "@/lib/status-pages/address";
import { createStatusPage, type CreateStatusPageData } from "@/actions/create-status-page";
import { useOpenedProjectId } from "@/hooks/use-project-context";
import { toast } from "sonner";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { InfoHint, InfoHintText } from "@/components/status-pages/info-hint";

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
  onSuccess: (statusPage: StatusPageResult) => void;
  onCancel: () => void;
};

const createStatusPageSchema = z.object({
  name: z.string().min(1, "Title is required").max(255, "Title is too long"),
  // The field and the server check its form, so a name that is taken and one that is not allowed read the same way.
  address: z.string().optional(),
  headline: z.string().max(255, "Headline is too long").optional(),
  pageDescription: z.string().max(2000, "Description is too long").optional(),
});

export function CreateStatusPageForm({ onSuccess, onCancel }: CreateStatusPageFormProps) {
  const [isCreating, setIsCreating] = useState(false);
  const openedProjectId = useOpenedProjectId();
  const { statusPageDomain, isLoading: configLoading } = useAppConfig();
  // Not the dirty state: emptied by hand, the field is back at its default and would follow the title again.
  const addressTyped = useRef(false);
  const withAddress = !configLoading && canChooseAddress(statusPageDomain);
  
  const {
    register,
    handleSubmit,
    control,
    setValue,
    setError,
    setFocus,
    formState: { errors, isSubmitting },
  } = useForm<CreateStatusPageData>({
    resolver: zodResolver(createStatusPageSchema),
    defaultValues: {
      name: "",
      address: "",
      headline: "",
      pageDescription: "",
    },
  });

  const onSubmit = async (data: CreateStatusPageData) => {
    setIsCreating(true);
    let refused: "address" | undefined;

    try {
      const result = await createStatusPage({ ...data, address: withAddress ? data.address : "" }, openedProjectId);

      if (result.success && result.statusPage) {
        onSuccess(result.statusPage);
      } else if ("field" in result && result.field) {
        refused = result.field;
        setError(result.field, { message: result.message });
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
      // After the render that turns the fields on again.
      if (refused) setTimeout(() => setFocus("address"));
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
            // Until the address is typed by hand, it follows the title.
            onChange: (event) => addressTyped.current || setValue("address", addressFromTitle(event.target.value), { shouldValidate: Boolean(errors.address) }),
          })}
          aria-invalid={Boolean(errors.name)}
          aria-describedby={errors.name ? "name-error" : undefined}
          disabled={isCreating}
        />
        {errors.name && (
          <p id="name-error" className="text-sm text-destructive">{errors.name.message}</p>
        )}
      </div>

      {withAddress ? (
        <Controller
          control={control}
          name="address"
          render={({ field }) => (
            <AddressField id="address" domain={statusPageDomain} value={field.value ?? ""} onChange={(value) => { addressTyped.current = true; field.onChange(value); }} onBlur={field.onBlur} ref={field.ref} error={errors.address?.message} disabled={isCreating} />
          )}
        />
      ) : null}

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
          aria-invalid={Boolean(errors.headline)}
          aria-describedby={errors.headline ? "headline-error" : undefined}
          disabled={isCreating}
        />
        {errors.headline && (
          <p id="headline-error" className="text-sm text-destructive">{errors.headline.message}</p>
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
          aria-invalid={Boolean(errors.pageDescription)}
          aria-describedby={errors.pageDescription ? "description-error" : undefined}
          rows={3}
          disabled={isCreating}
          className="resize-none"
        />
        {errors.pageDescription && (
          <p id="description-error" className="text-sm text-destructive">{errors.pageDescription.message}</p>
        )}
      </div>

      <p className="text-xs text-muted-foreground">
        Creates a draft. Add components next, then publish when you&apos;re
        ready.
      </p>

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" onClick={onCancel} disabled={isCreating}>
          Cancel
        </Button>
        {/* isSubmitting is set on the click itself, before the checks: a double click would create two. */}
        <Button type="submit" disabled={isCreating || isSubmitting}>
          {isCreating && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          {isCreating ? "Creating..." : "Create status page"}
        </Button>
      </div>
    </form>
  );
}
