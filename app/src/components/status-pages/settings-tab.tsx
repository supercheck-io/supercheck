"use client";

import React, { useEffect, useRef, useState } from "react";
import Image from "next/image";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Separator } from "@/components/ui/separator";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Loader2,
  Save,
  RotateCcw,
  CheckCircle2,
  AlertTriangle,
  Globe,
  Bell,
  Palette,
  Settings2,
  Upload,
  Mail,
  Webhook,
  MessageSquare,
  Rss,
  ChevronDown,
  Image as ImageIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { CopyButton } from "@/components/ui/copy-button";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { AddressField } from "@/components/status-pages/address-field";
import { canChooseAddress } from "@/lib/status-pages/address";
import {
  InfoHint,
  InfoHintList,
  InfoHintText,
} from "@/components/status-pages/info-hint";
import { toast } from "sonner";
import {
  updateStatusPageSettings,
  resetBrandingToDefaults,
} from "@/actions/update-status-page-settings";
import { verifyStatusPageDomain } from "@/actions/verify-status-page-domain";
import { getStatusPageCertificateStatus } from "@/actions/get-status-page-certificate-status";
import { useRouter } from "next/navigation";
import { useForm, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { HEX_COLOR_REGEX, normalizeHexColor } from "@/lib/status-page-branding";
import { SUPPORTED_LANGUAGES } from "@/lib/status-page-translations";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { StatusPageDetailResponse } from "@/hooks/use-status-pages";
import { useAppConfig } from "@/hooks/use-app-config";
import { useOpenedProjectId } from "@/hooks/use-project-context";
import {
  getStatusPageSupportContactInputValue,
  normalizeStatusPageSupportContact,
  statusPageSupportContactSchema,
} from "@/lib/status-page-support";
import { getStatusPageDomainOwnershipRecord } from "@/lib/status-page-domain-guidance";
import { ACTION_ICON } from "@/lib/action-icons";

const CUSTOM_DOMAIN_EXAMPLE_HOSTNAME = "status.example.net";
const DNS_RECORD_COUNT = 2;
const codeClassName = "rounded bg-muted px-1 py-0.5 text-xs";

type StatusPage = {
  id: string;
  name: string;
  address: string | null;
  status?: string;
  headline: string | null;
  pageDescription: string | null;
  supportUrl: string | null;
  timezone: string | null;
  allowPageSubscribers: boolean | null;
  allowEmailSubscribers: boolean | null;
  allowWebhookSubscribers: boolean | null;
  allowSlackSubscribers: boolean | null;
  allowIncidentSubscribers: boolean | null;
  allowRssFeed: boolean | null;
  customDomain: string | null;
  customDomainVerified: boolean | null;
  language: string | null;
  cssBodyBackgroundColor: string | null;
  cssFontColor: string | null;
  cssGreens: string | null;
  cssYellows: string | null;
  cssOranges: string | null;
  cssBlues: string | null;
  cssReds: string | null;
  faviconLogo: string | null;
  transactionalLogo: string | null;
};

type SettingsTabProps = {
  statusPage: StatusPage;
  canUpdate: boolean;
  statusPageDomain?: string;
  statusPageCnameTarget?: string;
  onDirtyChange?: (dirty: boolean) => void;
};

// What "Reset" stores, and what a page without own colors shows.
const DEFAULT_COLORS = {
  cssGreens: "#2ecc71",
  cssYellows: "#f1c40f",
  cssOranges: "#e67e22",
  cssBlues: "#3498db",
  cssReds: "#e74c3c",
};

// #rgb or #rrggbb; saved as the 6-digit form.
const hexColorField = z
  .string()
  .regex(HEX_COLOR_REGEX, "Invalid color format")
  .transform((v) => normalizeHexColor(v)!);

const settingsSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Title is required")
    .max(255, "Title is too long"),
  address: z.string(),
  headline: z.string().max(255, "Headline is too long").trim().optional(),
  pageDescription: z
    .string()
    .max(2000, "Description is too long")
    .trim()
    .optional(),
  supportUrl: statusPageSupportContactSchema.optional(),
  customDomain: z
    .string()
    .trim()
    .toLowerCase()
    .max(255)
    .regex(
      /^$|^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/,
      "Invalid domain format",
    )
    .optional()
    .or(z.literal("")),
  allowPageSubscribers: z.boolean(),
  allowEmailSubscribers: z.boolean(),
  allowWebhookSubscribers: z.boolean(),
  allowSlackSubscribers: z.boolean(),
  allowIncidentSubscribers: z.boolean(),
  allowRssFeed: z.boolean(),
  cssGreens: hexColorField,
  cssYellows: hexColorField,
  cssOranges: hexColorField,
  cssBlues: hexColorField,
  cssReds: hexColorField,
  language: z.string().min(2).max(10).optional(),
});

type SettingsFormValues = z.infer<typeof settingsSchema>;

const toFormValues = (page: StatusPage): SettingsFormValues => ({
  name: page.name,
  address: page.address || "",
  headline: page.headline || "",
  pageDescription: page.pageDescription || "",
  supportUrl: getStatusPageSupportContactInputValue(page.supportUrl),
  customDomain: page.customDomain || "",
  allowPageSubscribers: page.allowPageSubscribers ?? true,
  allowEmailSubscribers: page.allowEmailSubscribers ?? true,
  allowWebhookSubscribers: page.allowWebhookSubscribers ?? true,
  allowSlackSubscribers: page.allowSlackSubscribers ?? true,
  allowIncidentSubscribers: page.allowIncidentSubscribers ?? true,
  allowRssFeed: page.allowRssFeed ?? true,
  cssGreens: page.cssGreens || DEFAULT_COLORS.cssGreens,
  cssYellows: page.cssYellows || DEFAULT_COLORS.cssYellows,
  cssOranges: page.cssOranges || DEFAULT_COLORS.cssOranges,
  cssBlues: page.cssBlues || DEFAULT_COLORS.cssBlues,
  cssReds: page.cssReds || DEFAULT_COLORS.cssReds,
  language: page.language || "en",
});

const normalizeHostname = (value: string): string => {
  return value.trim().toLowerCase().replace(/\.$/, "");
};

// Client-side equivalent of isReservedStatusPageHostname from status-page-domain.ts.
// Cannot import the server module directly because it pulls in process.env-dependent
// feature-flag helpers that are unavailable in the browser runtime.
const isReservedCustomDomain = (
  customDomain: string,
  statusPageDomain: string,
): boolean => {
  const hostname = normalizeHostname(customDomain);
  const baseDomain = normalizeHostname(statusPageDomain);

  if (!hostname || !baseDomain) {
    return false;
  }

  return hostname === baseDomain || hostname.endsWith(`.${baseDomain}`);
};

const isPublicHostnameCandidate = (hostname: string): boolean => {
  const normalizedHostname = normalizeHostname(hostname);

  if (
    !normalizedHostname ||
    normalizedHostname === "localhost" ||
    normalizedHostname === "127.0.0.1" ||
    normalizedHostname === "::1" ||
    /^(?:\d{1,3}\.){3}\d{1,3}$/.test(normalizedHostname) ||
    normalizedHostname.includes(":") ||
    !normalizedHostname.includes(".")
  ) {
    return false;
  }

  return true;
};

export function SettingsTab({
  statusPage,
  canUpdate,
  statusPageDomain,
  statusPageCnameTarget,
  onDirtyChange,
}: SettingsTabProps) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const openedProjectId = useOpenedProjectId();
  const {
    isSelfHosted,
    statusPageDomain: appConfigStatusPageDomain,
    statusPageCnameTarget: appConfigStatusPageCnameTarget,
  } = useAppConfig();
  const [isResetting, setIsResetting] = useState(false);
  const [isVerifyingDNS, setIsVerifyingDNS] = useState(false);
  const [dnsOpen, setDnsOpen] = useState(
    Boolean(statusPage.customDomain && !statusPage.customDomainVerified),
  );

  // Upload states
  const [isUploadingLogo, setIsUploadingLogo] = useState(false);
  const [isUploadingFavicon, setIsUploadingFavicon] = useState(false);
  const [logoUrl, setLogoUrl] = useState(statusPage.transactionalLogo || null);
  const [faviconUrl, setFaviconUrl] = useState(statusPage.faviconLogo || null);

  const {
    register,
    handleSubmit,
    control,
    watch,
    setValue,
    resetField,
    reset,
    setError,
    formState: { isSubmitting, isDirty, dirtyFields, errors },
  } = useForm<SettingsFormValues>({
    resolver: zodResolver(settingsSchema),
    defaultValues: toFormValues(statusPage),
  });

  // The stored values the form shows. A save sends them for its fields, so a newer value is not overwritten unseen.
  const loaded = useRef(statusPage);
  const storeSaved = (saved: Partial<StatusPage>) => {
    loaded.current = { ...loaded.current, ...saved };
    queryClient.setQueryData<StatusPageDetailResponse>(
      ["statusPage", statusPage.id, "detail"],
      (current) =>
        current && {
          ...current,
          statusPage: { ...current.statusPage, ...saved },
        },
    );
  };
  // While nothing is typed the form follows the stored page: the first render can come from an old cache.
  useEffect(() => {
    if (isDirty || loaded.current === statusPage) return;
    loaded.current = statusPage;
    reset(toFormValues(statusPage));
  }, [isDirty, statusPage, reset]);
  useEffect(() => onDirtyChange?.(isDirty), [isDirty, onDirtyChange]);

  const customDomainValue = watch("customDomain");
  const domainOwnership = getStatusPageDomainOwnershipRecord(
    customDomainValue || CUSTOM_DOMAIN_EXAMPLE_HOSTNAME,
    statusPage.id,
  );
  const effectiveStatusPageDomain = normalizeHostname(
    statusPageDomain || appConfigStatusPageDomain || "supercheck.io",
  );
  const effectiveStatusPageCnameTarget = normalizeHostname(
    statusPageCnameTarget ||
      appConfigStatusPageCnameTarget ||
      effectiveStatusPageDomain,
  );
  const customDomainConfigMessage =
    isSelfHosted && !isPublicHostnameCandidate(effectiveStatusPageCnameTarget)
      ? `Custom domains require a publicly reachable hostname. Set STATUS_PAGE_DOMAIN to a real DNS hostname instead of ${effectiveStatusPageCnameTarget}.`
      : null;
  const hasReservedCustomDomain =
    !!customDomainValue &&
    isReservedCustomDomain(customDomainValue, effectiveStatusPageDomain);

  const onSubmit = async (data: SettingsFormValues) => {
    try {
      const submittedCustomDomain = data.customDomain?.trim().toLowerCase() ?? "";
      const submittedDomainChanged =
        !!dirtyFields.customDomain &&
        (submittedCustomDomain || null) !== (loaded.current.customDomain || null);

      // A full hostname is checked only when the domain changes, so an older one-word value never blocks other saves.
      if (submittedDomainChanged && submittedCustomDomain && !submittedCustomDomain.includes(".")) {
        setError("customDomain", { message: "Enter a full hostname, such as status.example.com" }, { shouldFocus: true });
        return;
      }

      if (
        submittedCustomDomain &&
        isReservedCustomDomain(submittedCustomDomain, effectiveStatusPageDomain)
      ) {
        toast.error("Invalid custom domain", {
          description: `Custom domains cannot use ${effectiveStatusPageDomain} or its subdomains. Use a separate hostname and point its CNAME to ${effectiveStatusPageCnameTarget}.`,
        });
        return;
      }

      // Only what was changed here, so a save never puts back older values of the other fields.
      const changed = (Object.keys(dirtyFields) as (keyof SettingsFormValues)[]).filter(
        (key) => dirtyFields[key] && (key !== "customDomain" || submittedDomainChanged),
      );
      const pickChanged = <T extends object>(values: T) =>
        Object.fromEntries(changed.map((key) => [key, values[key as keyof T]])) as Partial<T>;

      const result = await updateStatusPageSettings({
        statusPageId: statusPage.id,
        ...pickChanged(data),
        expected: pickChanged(loaded.current),
      }, openedProjectId);

      if (result.success) {
        storeSaved({
          ...pickChanged({
            ...data,
            address: data.address || null,
            headline: data.headline || null,
            pageDescription: data.pageDescription || null,
            supportUrl: normalizeStatusPageSupportContact(data.supportUrl ?? ""),
            customDomain: submittedCustomDomain || null,
          }),
          ...(submittedDomainChanged ? { customDomainVerified: false } : {}),
        });

        await queryClient.invalidateQueries({
          queryKey: ["statusPage", statusPage.id, "detail"],
          refetchType: "active",
        });

        toast.success("Settings saved successfully");
        if (submittedDomainChanged) {
          setDnsOpen(Boolean(submittedCustomDomain));
        }
        reset(toFormValues(loaded.current));
        router.refresh();
      } else {
        if ("field" in result && result.field) {
          setError(result.field, { message: result.message }, { shouldFocus: true });
          return;
        }
        // A held hostname is claimed by adding the TXT record first: show the records and say so.
        if (submittedDomainChanged && "code" in result && result.code === "conflict") {
          setDnsOpen(true);
          setError("customDomain", { message: "This hostname is held by another status page. Add the TXT record under DNS records, wait for DNS to update, then save again." }, { shouldFocus: true });
        }
        toast.error("Failed to save settings", {
          description: result.message,
        });
      }
    } catch (error) {
      console.error("Error saving settings:", error);
      toast.error("An unexpected error occurred");
    }
  };

  const handleVerifyDNS = async () => {
    if (!customDomainValue) return;
    setIsVerifyingDNS(true);
    try {
      const result = await verifyStatusPageDomain(statusPage.id);
      if (result.success) {
        toast.success(result.message);
        // The detail query carries customDomainVerified; refetch it so the certificate status appears.
        await queryClient.invalidateQueries({ queryKey: ["statusPage", statusPage.id, "detail"], refetchType: "active" });
        void queryClient.invalidateQueries({ queryKey: ["status-page-certificate", statusPage.id] });
        router.refresh();
      } else {
        toast.error("Verification failed", {
          description: result.message,
        });
      }
    } catch (error) {
      console.error("Error verifying DNS:", error);
      toast.error("An unexpected error occurred");
    } finally {
      setIsVerifyingDNS(false);
    }
  };

  const handleResetBranding = async () => {
    setIsResetting(true);

    try {
      const result = await resetBrandingToDefaults(statusPage.id);

      if (result.success) {
        toast.success("Branding reset to defaults");
        // The reset persists immediately, so update each color's baseline
        // without clearing unsaved edits in other fields.
        storeSaved({ ...DEFAULT_COLORS, faviconLogo: null, transactionalLogo: null });
        for (const { name } of brandColors) resetField(name, { defaultValue: DEFAULT_COLORS[name] });

        // Reset logo and favicon URLs
        setLogoUrl(null);
        setFaviconUrl(null);
        router.refresh();
      } else {
        toast.error("Failed to reset branding");
      }
    } catch (error) {
      console.error("Error resetting branding:", error);
      toast.error("An unexpected error occurred");
    } finally {
      setIsResetting(false);
    }
  };

  const handleFileUpload = async (file: File, type: "logo" | "favicon") => {
    const setUploading =
      type === "logo" ? setIsUploadingLogo : setIsUploadingFavicon;
    setUploading(true);

    try {
      const formData = new FormData();
      formData.append("file", file);
      formData.append("type", type);

      const response = await fetch(
        `/api/status-pages/${statusPage.id}/upload`,
        {
          method: "POST",
          body: formData,
        },
      );

      const result = await response.json();

      if (result.success) {
        toast.success(
          `${type === "logo" ? "Logo" : "Favicon"} uploaded successfully`,
        );

        if (type === "logo") {
          setLogoUrl(result.url);
          storeSaved({ transactionalLogo: result.url });
        } else {
          setFaviconUrl(result.url);
          storeSaved({ faviconLogo: result.url });
        }

        router.refresh();
      } else {
        toast.error(result.message || "Upload failed");
      }
    } catch (error) {
      console.error("Upload error:", error);
      toast.error("An unexpected error occurred");
    } finally {
      setUploading(false);
    }
  };

  const handleFileChange = (
    event: React.ChangeEvent<HTMLInputElement>,
    type: "logo" | "favicon",
  ) => {
    const file = event.target.files?.[0];
    if (file) {
      // Validate file size (5MB)
      if (file.size > 5 * 1024 * 1024) {
        toast.error("File size must be less than 5MB");
        return;
      }

      // Validate file type
      const allowedTypes = [
        "image/png",
        "image/jpeg",
        "image/jpg",
        "image/gif",
        "image/svg+xml",
        "image/webp",
      ];
      if (!allowedTypes.includes(file.type)) {
        toast.error(
          "Please upload a valid image file (PNG, JPG, GIF, SVG, or WebP)",
        );
        return;
      }

      handleFileUpload(file, type);
    }
  };

  const subscriptionOptions = [
    {
      name: "allowPageSubscribers" as const,
      title: "Page subscriptions",
      description: "Let visitors subscribe to every update on this page.",
      icon: Bell,
    },
    {
      name: "allowEmailSubscribers" as const,
      title: "Email notifications",
      description: "Send incident and recovery updates by email.",
      icon: Mail,
    },
    {
      name: "allowWebhookSubscribers" as const,
      title: "Webhook notifications",
      description: "Let subscribers receive updates at their own endpoint.",
      icon: Webhook,
    },
    {
      name: "allowSlackSubscribers" as const,
      title: "Slack notifications",
      description: "Send updates to Slack channels through webhooks.",
      icon: MessageSquare,
    },
    {
      name: "allowIncidentSubscribers" as const,
      title: "Incident subscriptions",
      description: "Let visitors follow a single incident.",
      icon: AlertTriangle,
    },
    {
      name: "allowRssFeed" as const,
      title: "RSS and iCal feeds",
      description: "Publish feeds for readers and calendar apps.",
      icon: Rss,
    },
  ];

  const brandColors = [
    {
      name: "cssGreens" as const,
      label: "Operational",
      placeholder: "#2ecc71",
    },
    {
      name: "cssYellows" as const,
      label: "Degraded",
      placeholder: "#f1c40f",
    },
    {
      name: "cssOranges" as const,
      label: "Partial outage",
      placeholder: "#e67e22",
    },
    {
      name: "cssBlues" as const,
      label: "Maintenance",
      placeholder: "#3498db",
    },
    {
      name: "cssReds" as const,
      label: "Major outage",
      placeholder: "#e74c3c",
    },
  ];

  const normalizedCustomDomainValue = normalizeHostname(
    customDomainValue || "",
  );
  const savedCustomDomain = normalizeHostname(statusPage.customDomain || "");
  const customDomainChanged = normalizedCustomDomainValue !== savedCustomDomain;
  const isSavedDomainInField =
    Boolean(customDomainValue) &&
    normalizedCustomDomainValue === savedCustomDomain;
  const domainVerified =
    isSavedDomainInField && !!statusPage.customDomainVerified;
  const domainPending =
    isSavedDomainInField &&
    !!statusPage.customDomain &&
    !statusPage.customDomainVerified;
  const dnsHostname = customDomainValue || CUSTOM_DOMAIN_EXAMPLE_HOSTNAME;
  // Cloud only: Cloudflare issues the certificate after verification; poll until it is active.
  const certificateQuery = useQuery({
    queryKey: ["status-page-certificate", statusPage.id, statusPage.customDomain],
    queryFn: () => getStatusPageCertificateStatus(statusPage.id),
    enabled: domainVerified && !isSelfHosted,
    // Keep polling every non-final state (issuing, missing after a retry, lookup failures) until active.
    refetchInterval: (query) => (query.state.data?.status === "active" || query.state.data?.status === null ? false : 30_000),
  });
  // Cloud never shows "active" until Cloudflare says so; a failed or empty lookup reads as unavailable.
  const certificateStatus = !(domainVerified && !isSelfHosted)
    ? null
    : certificateQuery.isError
      ? "unavailable"
      : certificateQuery.isPending
        ? "checking"
        : certificateQuery.data?.status ?? "unavailable";

  return (
    <div className={cn("space-y-5", isDirty && "pb-24")}>
      {/* General */}
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <Settings2 className="h-5 w-5 text-muted-foreground" />
            <CardTitle className="text-lg">General</CardTitle>
          </div>
          <CardDescription>
            Page identity, contact details, and language for visitors.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-5 md:grid-cols-2">
          <div className="space-y-2">
            <div className="flex items-center gap-1">
              <Label htmlFor="name">Title</Label>
              <InfoHint label="Internal name details" title="Internal name">
                <InfoHintText>
                  Internal name used across the dashboard. Visitors see the
                  headline instead.
                </InfoHintText>
              </InfoHint>
            </div>
            <Input
              id="name"
              {...register("name")}
              aria-invalid={Boolean(errors.name)}
              aria-describedby={errors.name ? "name-error" : undefined}
              placeholder="My status page"
              disabled={!canUpdate}
            />
            {errors.name && (
              <p id="name-error" className="text-sm text-failure">{errors.name.message}</p>
            )}
          </div>

          <div className="space-y-2">
            <div className="flex items-center gap-1">
              <Label htmlFor="headline">Headline</Label>
              <InfoHint label="Public heading details" title="Public heading">
                <InfoHintText>
                  Main heading on the public page. Falls back to the page name
                  when left empty.
                </InfoHintText>
              </InfoHint>
            </div>
            <Input
              id="headline"
              {...register("headline")}
              aria-invalid={Boolean(errors.headline)}
              aria-describedby={errors.headline ? "headline-error" : undefined}
              placeholder="System status"
              maxLength={255}
              disabled={!canUpdate}
            />
            {errors.headline && (
              <p id="headline-error" className="text-sm text-failure">{errors.headline.message}</p>
            )}
          </div>

          {canChooseAddress(effectiveStatusPageDomain) ? (
            <div className="min-w-0 md:col-span-2">
              <Controller
                control={control}
                name="address"
                render={({ field }) => (
                  <AddressField id="address" domain={effectiveStatusPageDomain} page={statusPage} value={field.value} onChange={field.onChange} onBlur={field.onBlur} ref={field.ref} error={errors.address?.message} disabled={!canUpdate} />
                )}
              />
            </div>
          ) : null}

          <div className="space-y-2 md:col-span-2">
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
              {...register("pageDescription")}
              aria-invalid={Boolean(errors.pageDescription)}
              aria-describedby={errors.pageDescription ? "description-error" : undefined}
              placeholder="Describe your services and what this status page tracks..."
              disabled={!canUpdate}
              className="resize-none"
              rows={2}
            />
            {errors.pageDescription && (
              <p id="description-error" className="text-sm text-failure">
                {errors.pageDescription.message}
              </p>
            )}
          </div>

          <div className="space-y-2">
            <div className="flex items-center gap-1">
              <Label htmlFor="supportUrl">Support contact</Label>
              <InfoHint label="Contact options" title="Contact options">
                <InfoHintText>
                  Shown as a contact button on the public page. Email addresses
                  open the visitor&apos;s mail app; URLs open in a new tab.
                </InfoHintText>
              </InfoHint>
            </div>
            <Input
              id="supportUrl"
              type="text"
              {...register("supportUrl")}
              aria-invalid={Boolean(errors.supportUrl)}
              aria-describedby={errors.supportUrl ? "supportUrl-error" : undefined}
              placeholder="support@example.com or https://support.example.com"
              disabled={!canUpdate}
            />
            {errors.supportUrl && (
              <p id="supportUrl-error" className="text-sm text-failure">
                {errors.supportUrl.message}
              </p>
            )}
          </div>

          <div className="space-y-2">
            <div className="flex items-center gap-1">
              <Label htmlFor="language">Language</Label>
              <InfoHint label="Translation details" title="Translations">
                <InfoHintText>
                  Applies to public page text and subscriber emails.
                </InfoHintText>
              </InfoHint>
            </div>
            <Controller
              control={control}
              name="language"
              render={({ field }) => (
                <Select
                  value={field.value || "en"}
                  onValueChange={field.onChange}
                  disabled={!canUpdate}
                >
                  <SelectTrigger id="language" className="w-full">
                    <SelectValue placeholder="Select language" />
                  </SelectTrigger>
                  <SelectContent>
                    {SUPPORTED_LANGUAGES.map((lang) => (
                      <SelectItem key={lang.code} value={lang.code}>
                        {lang.nativeLabel} ({lang.label})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            />
          </div>
        </CardContent>
      </Card>

      {/* Custom domain */}
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <Globe className="h-5 w-5 text-muted-foreground" />
            <CardTitle className="text-lg">Custom domain</CardTitle>
            <InfoHint
              label="Domain setup details"
              title="How custom domains work"
              side="bottom"
              className="h-6 w-6"
              contentClassName="w-[34rem]"
            >
              <InfoHintList>
                <li>
                  Use a subdomain such as{" "}
                  <code className={codeClassName}>
                    {CUSTOM_DOMAIN_EXAMPLE_HOSTNAME}
                  </code>
                  . A root domain such as example.com cannot have a CNAME.
                </li>
                <li>
                  Put only the CNAME on that hostname, with no A or AAAA
                  records. Keep the TXT record after verifying.
                </li>
                <li>
                  Hostnames under{" "}
                  <code className={codeClassName}>
                    {effectiveStatusPageDomain}
                  </code>{" "}
                  are reserved for default page URLs.
                </li>
                {isSelfHosted ? (
                  <>
                    <li>
                      The target{" "}
                      <code className={codeClassName}>
                        {effectiveStatusPageCnameTarget}
                      </code>{" "}
                      must already resolve to your server.
                    </li>
                    <li>
                      For HTTPS, add a certificate for the hostname to your
                      ingress, or turn on the Cloudflare proxy after verifying
                      and use SSL <strong>Full</strong>.
                    </li>
                  </>
                ) : (
                  <>
                    <li>
                      Keep the CNAME on <strong>DNS only</strong> (grey cloud in
                      Cloudflare). Supercheck issues the HTTPS certificate,
                      usually within a few minutes of verifying.
                    </li>
                    <li>
                      If the domain has CAA records, allow letsencrypt.org,
                      pki.goog and ssl.com.
                    </li>
                  </>
                )}
              </InfoHintList>
            </InfoHint>
          </div>
          <CardDescription>
            Serve this status page from your own hostname, like{" "}
            {CUSTOM_DOMAIN_EXAMPLE_HOSTNAME}.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-6 lg:grid-cols-2 lg:items-start">
          <div className="min-w-0 space-y-4">
          <Label htmlFor="customDomain">Hostname</Label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              id="customDomain"
              placeholder={CUSTOM_DOMAIN_EXAMPLE_HOSTNAME}
              {...register("customDomain")}
              aria-invalid={Boolean(errors.customDomain)}
              aria-describedby={errors.customDomain ? "customDomain-error" : undefined}
              disabled={!canUpdate}
              className="font-mono text-sm"
            />
            {customDomainValue ? (
              <Button
                type="button"
                variant="outline"
                onClick={handleVerifyDNS}
                disabled={
                  isVerifyingDNS ||
                  !canUpdate ||
                  customDomainChanged ||
                  hasReservedCustomDomain ||
                  Boolean(customDomainConfigMessage)
                }
                title={
                  customDomainChanged
                    ? "Save changes to enable verification"
                    : ""
                }
                className="shrink-0"
              >
                {isVerifyingDNS ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  "Verify DNS"
                )}
              </Button>
            ) : null}
          </div>

          {customDomainChanged && customDomainValue && (
            <p className="text-xs text-muted-foreground">
              Save changes to enable domain verification.
            </p>
          )}

          {errors.customDomain && (
            <p id="customDomain-error" className="text-sm text-failure">
              {errors.customDomain.message}
            </p>
          )}

          {customDomainConfigMessage && (
            <div className="flex gap-2 rounded-md border border-warning/30 bg-warning/10 p-3 text-sm text-warning">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <p>{customDomainConfigMessage}</p>
            </div>
          )}

          {hasReservedCustomDomain && (
            <div className="flex gap-2 rounded-md border border-warning/30 bg-warning/10 p-3 text-sm text-warning">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <p>
                This domain is reserved for default status page routing. Use a
                different hostname and point its CNAME to{" "}
                <code className="rounded bg-warning/10 px-1 py-0.5 text-xs">
                  {effectiveStatusPageCnameTarget}
                </code>
                .
              </p>
            </div>
          )}

          {domainVerified && (certificateStatus === null || certificateStatus === "active") && (
            <div className="inline-flex items-center gap-2 rounded-md bg-success/10 px-2.5 py-1.5 text-sm text-success">
              <CheckCircle2 className="h-4 w-4" />
              {statusPage.status === "published"
                ? "Domain verified"
                : "Domain verified. Publish the page to serve it."}
            </div>
          )}

          {certificateStatus === "checking" && (
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Domain verified. Checking HTTPS…
            </p>
          )}

          {certificateStatus === "pending" && (
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Domain verified. Issuing the HTTPS certificate, usually within a
              few minutes.
            </p>
          )}

          {certificateStatus === "unavailable" && (
            <p role="status" className="text-sm text-muted-foreground">
              Domain verified. Could not check HTTPS status right now; retrying.
            </p>
          )}

          {certificateStatus === "missing" && (
            <p role="status" className="text-sm text-warning">
              Domain verified, but HTTPS is not set up yet. Select Verify DNS to
              retry.
            </p>
          )}

          {domainPending && !customDomainConfigMessage && (
            <p
              role="status"
              className="text-sm text-warning"
            >
              Pending verification. Add the records below, then select Verify
              DNS.
            </p>
          )}
          </div>

          {!customDomainConfigMessage && (
            <Collapsible open={dnsOpen} onOpenChange={setDnsOpen} className="min-w-0">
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
                      dnsOpen && "rotate-180",
                    )}
                  />
                  DNS records
                  <Badge
                    variant="secondary"
                    className="ml-1 h-5 px-1.5 text-[10px] font-medium"
                  >
                    {DNS_RECORD_COUNT}
                  </Badge>
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <div className="mt-1 space-y-4 rounded-lg border bg-muted/30 p-4">
                  <p className="text-sm text-muted-foreground">
                    {customDomainValue
                      ? "Create these records at your DNS provider."
                      : "Example records. Enter and save a hostname above to see your exact values."}
                  </p>

                  <div className="space-y-2">
                    <DnsRecord
                      type="CNAME"
                      purpose="Routes traffic"
                      fields={[
                        { label: "Host", value: dnsHostname },
                        {
                          label: "Target",
                          value: effectiveStatusPageCnameTarget,
                        },
                      ]}
                    />
                    <DnsRecord
                      type="TXT"
                      purpose="Proves ownership"
                      fields={[
                        { label: "Name", value: domainOwnership.name },
                        { label: "Value", value: domainOwnership.value },
                      ]}
                    />
                  </div>

                  <ol className="list-decimal space-y-1 pl-4 text-xs text-muted-foreground">
                    <li>
                      Add both records, with the CNAME set to DNS only (no
                      proxy).
                    </li>
                    <li>Wait for DNS to update, usually a few minutes.</li>
                    <li>Select Verify DNS, then publish the page.</li>
                  </ol>
                </div>
              </CollapsibleContent>
            </Collapsible>
          )}
        </CardContent>
      </Card>

      {/* Subscriptions */}
      <Card>
        <CardHeader>
          <div className="flex items-center gap-2">
            <Bell className="h-5 w-5 text-muted-foreground" />
            <CardTitle className="text-lg">Subscriptions</CardTitle>
            <InfoHint label="Subscription options" title="Subscriptions">
              <InfoHintText>
                These switches control which subscription options appear on the
                public page. Turning one off hides it without removing existing
                subscribers.
              </InfoHintText>
            </InfoHint>
          </div>
          <CardDescription>
            Choose how visitors can follow updates from this page.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 lg:grid-cols-2">
          {subscriptionOptions.map((option) => {
            const Icon = option.icon;
            // Following one incident is offered through page subscriptions, so it does nothing without them.
            const needsPageSubscriptions =
              option.name === "allowIncidentSubscribers" && !watch("allowPageSubscribers");
            return (
              <div
                key={option.name}
                className="flex items-start justify-between gap-3 rounded-lg border p-3"
              >
                <div className="flex min-w-0 items-start gap-3">
                  <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-muted">
                    <Icon className="h-4 w-4 text-muted-foreground" />
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-medium">{option.title}</p>
                    <p className="text-xs text-muted-foreground">
                      {needsPageSubscriptions
                        ? "Turn on page subscriptions to use this."
                        : option.description}
                    </p>
                  </div>
                </div>
                <Controller
                  control={control}
                  name={option.name}
                  render={({ field }) => (
                    <Switch
                      checked={field.value}
                      onCheckedChange={field.onChange}
                      disabled={!canUpdate || needsPageSubscriptions}
                      aria-label={`Allow ${option.title.toLowerCase()}`}
                      className="mt-0.5"
                    />
                  )}
                />
              </div>
            );
          })}
        </CardContent>
      </Card>

      {/* Branding */}
      <Card>
        <CardHeader className="flex flex-row items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Palette className="h-5 w-5 text-muted-foreground" />
              <CardTitle className="text-lg">Branding</CardTitle>
              <InfoHint label="Branding assets" title="Branding assets">
                <InfoHintText>
                  The logo appears on the public page and at the top of
                  subscriber emails, on a dark header; without one, emails
                  show only the page name. The favicon is the browser tab
                  icon. Colors apply to component and incident states.
                </InfoHintText>
              </InfoHint>
            </div>
            <CardDescription className="mt-1.5">
              Logo, favicon, and status colors for the public page.
            </CardDescription>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={handleResetBranding}
            disabled={isResetting || !canUpdate}
            title={
              !canUpdate ? "You don't have permission to reset branding" : ""
            }
            className="shrink-0"
          >
            {isResetting ? (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" />
            ) : (
              <RotateCcw className={cn("h-4 w-4 mr-2", ACTION_ICON.refresh)} />
            )}
            Reset
          </Button>
        </CardHeader>
        <CardContent className="space-y-6">
          <div className="grid gap-4 md:grid-cols-2">
            <div className="flex items-center gap-4 rounded-lg border border-dashed p-4">
              <div className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-md border bg-muted/40">
                {logoUrl ? (
                  <Image
                    src={logoUrl}
                    alt="Page logo preview"
                    width={128}
                    height={128}
                    className="h-full w-full object-contain"
                    unoptimized
                  />
                ) : (
                  <ImageIcon className="h-6 w-6 text-muted-foreground" />
                )}
              </div>
              <div className="min-w-0 flex-1 space-y-2">
                <div>
                  <p className="text-sm font-medium">Page logo</p>
                  <p className="text-xs text-muted-foreground">
                    630 × 420 px recommended · max 5 MB
                  </p>
                </div>
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/jpg,image/gif,image/svg+xml,image/webp"
                  onChange={(e) => handleFileChange(e, "logo")}
                  className="peer sr-only"
                  id="logo-upload"
                  disabled={isUploadingLogo || !canUpdate}
                />
                <label
                  htmlFor="logo-upload"
                  className={cn(
                    buttonVariants({ variant: "outline", size: "sm" }),
                    "cursor-pointer peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2",
                    (isUploadingLogo || !canUpdate) &&
                      "pointer-events-none opacity-50",
                  )}
                >
                  {isUploadingLogo ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Upload className={cn("h-4 w-4", ACTION_ICON.upload)} />
                  )}
                  {logoUrl ? "Replace logo" : "Upload logo"}
                </label>
              </div>
            </div>

            <div className="flex items-center gap-4 rounded-lg border border-dashed p-4">
              <div className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-md border bg-muted/40">
                {faviconUrl ? (
                  <Image
                    src={faviconUrl}
                    alt="Favicon preview"
                    width={64}
                    height={64}
                    className="h-full w-full object-contain"
                    unoptimized
                  />
                ) : (
                  <ImageIcon className="h-6 w-6 text-muted-foreground" />
                )}
              </div>
              <div className="min-w-0 flex-1 space-y-2">
                <div>
                  <p className="text-sm font-medium">Favicon</p>
                  <p className="text-xs text-muted-foreground">
                    96 × 96 px recommended · max 5 MB
                  </p>
                </div>
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/jpg,image/gif,image/svg+xml,image/webp"
                  onChange={(e) => handleFileChange(e, "favicon")}
                  className="peer sr-only"
                  id="favicon-upload"
                  disabled={isUploadingFavicon || !canUpdate}
                />
                <label
                  htmlFor="favicon-upload"
                  className={cn(
                    buttonVariants({ variant: "outline", size: "sm" }),
                    "cursor-pointer peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2",
                    (isUploadingFavicon || !canUpdate) &&
                      "pointer-events-none opacity-50",
                  )}
                >
                  {isUploadingFavicon ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Upload className={cn("h-4 w-4", ACTION_ICON.upload)} />
                  )}
                  {faviconUrl ? "Replace favicon" : "Upload favicon"}
                </label>
              </div>
            </div>
          </div>

          <Separator />

          <div>
            <h4 className="text-sm font-semibold">Status colors</h4>
            <p className="mt-1 text-sm text-muted-foreground">
              Used for component and incident states on the public page.
            </p>
            <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
              {brandColors.map((color) => (
                <div key={color.name} className="space-y-1.5">
                  <Label htmlFor={color.name} className="text-sm font-medium">
                    {color.label}
                  </Label>
                  <div className="flex gap-1.5">
                    <Input
                      id={color.name}
                      type="color"
                      value={
                        /^#[0-9a-f]{6}$/i.test(watch(color.name) ?? "")
                          ? (watch(color.name) as string)
                          : color.placeholder
                      }
                      onChange={(event) =>
                        setValue(color.name, event.target.value, { shouldDirty: true, shouldValidate: true })
                      }
                      className="h-9 w-10 cursor-pointer p-1"
                      disabled={!canUpdate}
                    />
                    <Input
                      {...register(color.name)}
                      placeholder={color.placeholder}
                      className="flex-1 font-mono text-sm"
                      disabled={!canUpdate}
                      aria-label={`${color.label} hex value`}
                      aria-invalid={Boolean(errors[color.name])}
                      aria-describedby={errors[color.name] ? `${color.name}-error` : undefined}
                    />
                  </div>
                  {errors[color.name] && (
                    <p id={`${color.name}-error`} className="text-sm text-failure">
                      {errors[color.name]?.message}
                    </p>
                  )}
                </div>
              ))}
            </div>
          </div>
        </CardContent>
      </Card>

      {isDirty && (
        <div className="fixed bottom-4 left-1/2 z-30 w-[calc(100%-2rem)] max-w-lg -translate-x-1/2">
          <div
            role="status"
            aria-live="polite"
            className="flex items-center justify-between gap-3 rounded-xl border bg-background/95 p-2 pl-4 shadow-lg backdrop-blur supports-[backdrop-filter]:bg-background/80"
          >
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <span className="h-1.5 w-1.5 rounded-full bg-warning" />
              Unsaved changes
            </p>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => reset()}
                disabled={isSubmitting}
              >
                Discard
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={handleSubmit(onSubmit)}
                disabled={isSubmitting || !canUpdate}
                title={
                  !canUpdate
                    ? "You don't have permission to save settings"
                    : undefined
                }
              >
                {isSubmitting ? (
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                ) : (
                  <Save className="h-4 w-4 mr-2" />
                )}
                Save changes
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function DnsRecord({
  type,
  purpose,
  fields,
}: {
  type: string;
  purpose: string;
  fields: Array<{ label: string; value: string }>;
}) {
  return (
    <div className="rounded-md border bg-background">
      <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
        <span className="font-mono text-xs font-medium">{type}</span>
        <span className="text-[11px] text-muted-foreground">{purpose}</span>
      </div>
      <dl className="divide-y">
        {fields.map((field) => (
          <div
            key={field.label}
            className="flex items-start justify-between gap-3 px-3 py-2"
          >
            <dt className="w-14 shrink-0 text-xs text-muted-foreground">
              {field.label}
            </dt>
            <dd className="min-w-0 flex-1 text-right">
              <code className="break-all font-mono text-xs">{field.value}</code>
            </dd>
            <CopyButton
              value={field.value}
              className="mt-0.5 shrink-0 opacity-100"
            />
          </div>
        ))}
      </dl>
    </div>
  );
}
