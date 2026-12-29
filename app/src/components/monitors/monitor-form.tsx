"use client";

import React, { useState, useEffect, useCallback, useMemo } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { z } from "zod";
import { useForm, Resolver } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import TestSelector from "@/components/shared/test-selector";
import { Test } from "@/components/jobs/schema";
import { monitorTypes } from "./data";
import {
  Loader2,
  SaveIcon,
  ChevronDown,
  ChevronRight,
  Shield,
  BellIcon,
  MapPin,
} from "lucide-react";
import { InfoPopover } from "@/components/ui/info-popover";
import { cn } from "@/lib/utils";
import { isValidStatusCodes, validateHeaders } from "@/lib/monitor-validation";
import { channelsOptional } from "@/lib/incident-settings";
import { AlertSettings } from "@/components/alerts/alert-settings";
import { MonitorTypesPopover } from "./monitor-types-popover";
import { LocationConfigSection } from "./location-config-section";
import { DEFAULT_LOCATION_CONFIG } from "@/lib/location-service";
import type { LocationConfig } from "@/lib/location-service";
import { sanitizeMonitorFormData, type MonitorFormData } from "@/lib/input-sanitizer";

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Switch } from "@/components/ui/switch";
import { canCreateMonitors } from "@/lib/rbac/client-permissions";
import { normalizeRole } from "@/lib/rbac/role-normalizer";
import { useOpenedProjectId, useProjectContext } from "@/hooks/use-project-context";
import { newMonitorFailureThreshold } from "@/lib/alert-thresholds";
import { PROJECT_HEADER } from "@/lib/project-header";
import { useAppConfig } from "@/hooks/use-app-config";
import { useAvailableLocations } from "@/hooks/use-locations";
import { useQueryClient } from "@tanstack/react-query";
import { invalidateMonitorCaches, mergeEditConfig, withCurrentInterval } from "./monitor-actions";
import { useTest } from "@/hooks/use-tests";
import { useMonitorTags, useSaveMonitorTags } from "@/hooks/use-tags";
import { MonitorTagsField } from "./monitor-tags-field";
import { CredentialField } from "./credential-field";
import { monitorPrefill } from "./monitor-prefill";
import { addAiEndpointIssues, AiEndpointFields, AI_ENDPOINT_DEFAULT_URL, buildAiEndpointConfig } from "./ai-endpoint-fields";
import { addMcpIssues, buildMcpConfig, McpServerFields, MCP_DEFAULT_TIMEOUT } from "./mcp-server-fields";
import { useLeavePageDialog } from "@/components/shared/leave-page-dialog";
import { OptionalSection } from "./optional-section";
import { HeartbeatFields } from "./heartbeat-fields";
import { heartbeatToMinutes, type HeartbeatUnit } from "./heartbeat-format";
import { HEARTBEAT_MAX_GRACE_MINUTES, HEARTBEAT_MAX_INTERVAL_MINUTES } from "@/lib/heartbeat/state";
import { isValidTimeZone, validateHeartbeatSchedule } from "@/lib/heartbeat/schedule";
import { hasWarningOn } from "@/lib/alerts/warning-kinds";

// Defaults a new AI Endpoint Monitor starts with.
const AI_PRESET_INTERVAL = "300";

// Define presets for Expected Status Codes
function ipv6Parses(target: string): boolean {
  try {
    new URL(`http://[${target}]/`);
    return true;
  } catch {
    return false;
  }
}

/** The server's rule: an MCP server is reached over https, or http when the deployment allows internal targets. */
export function mcpTargetNeedsHttps(type: unknown, target: unknown, allowInternal: boolean): boolean {
  if (type !== "mcp_server" || allowInternal) return false;
  try {
    return new URL(String(target ?? "").trim()).protocol === "http:";
  } catch {
    return false; // the schema reports an unparsable target
  }
}

/** Parsed like the form's URL validation, so what validates as https shows the SSL section. */
function isHttpsTarget(target: unknown): boolean {
  try {
    return new URL(String(target ?? "").trim()).protocol === "https:";
  } catch {
    return false;
  }
}

const statusCodePresets = [
  { label: "Any 2xx (Success)", value: "200-299" },
  { label: "Any 3xx (Redirection)", value: "300-399" },
  { label: "Any 4xx (Client Error)", value: "400-499" },
  { label: "Any 5xx (Server Error)", value: "500-599" },
  { label: "Specific Code", value: "custom" }, // User can input custom code
];

// Interval options for non-synthetic monitors (can start from 1 minute)
const standardCheckIntervalOptions = [
  { value: "60", label: "1 minute" },
  { value: "300", label: "5 minutes" },
  { value: "600", label: "10 minutes" },
  { value: "900", label: "15 minutes" },
  { value: "1800", label: "30 minutes" },
  { value: "3600", label: "1 hour" },
  { value: "10800", label: "3 hours" },
  { value: "43200", label: "12 hours" },
  { value: "86400", label: "24 hours" },
];

// Interval options for synthetic monitors (minimum 5 minutes)
const syntheticCheckIntervalOptions = [
  { value: "300", label: "5 minutes" },
  { value: "600", label: "10 minutes" },
  { value: "900", label: "15 minutes" },
  { value: "1800", label: "30 minutes" },
  { value: "3600", label: "1 hour" },
  { value: "10800", label: "3 hours" },
  { value: "43200", label: "12 hours" },
  { value: "86400", label: "24 hours" },
];


// Create schema for the form with conditional validation
// Exported for the validation spec.
export const formSchema = z
  .object({
    name: z
      .string()
      // Same limits as the API: 1-255 characters.
      .refine((value) => value.trim().length >= 1, "Name is required")
      .refine((value) => [...value].length <= 255, "Name must be 255 characters or less"),
    target: z.string().optional(),
    type: z.enum(
      ["http_request", "website", "ping_host", "port_check", "synthetic_test", "heartbeat", "mcp_server"],
      {
        error: "Please select a check type",
      }
    ),
    interval: z.string().default("1800"),
    // Project tags, saved through the monitor tags API after the monitor itself.
    tags: z
      .array(z.object({ id: z.string(), name: z.string(), color: z.string().nullable() }))
      .optional(),
    // Synthetic test specific
    syntheticConfig_testId: z.string().optional(),
    // Heartbeat: expected interval and grace period as number + unit (stored in minutes)
    heartbeatConfig_every: z.string().optional(),
    heartbeatConfig_everyUnit: z.enum(["minutes", "hours", "days"]).optional(),
    heartbeatConfig_grace: z.string().optional(),
    heartbeatConfig_graceUnit: z.enum(["minutes", "hours", "days"]).optional(),
    // Heartbeat schedule: a plain interval, or a 5-field cron expression in an IANA time zone
    heartbeatConfig_mode: z.enum(["interval", "cron"]).optional(),
    heartbeatConfig_cron: z.string().optional(),
    heartbeatConfig_timezone: z.string().optional(),
    // Optional fields that may be required based on type
    // HTTP Request specific
    httpConfig_method: z
      .enum(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"])
      .default("GET"),
    httpConfig_headers: z
      .string()
      .optional()
      .refine((val) => {
        if (!val || val.trim() === "") return true;
        try {
          const parsed = JSON.parse(val);
          return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
        } catch {
          return false;
        }
      }, 'Headers must be valid JSON format, e.g., {"Content-Type": "application/json"}')
      .superRefine((val, ctx) => {
        // Same names, sizes and characters the API enforces.
        if (!val || val.trim() === "") return;
        let parsed: unknown;
        try { parsed = JSON.parse(val); } catch { return; } // reported above
        const result = validateHeaders(parsed);
        if (!result.success) ctx.addIssue({ code: z.ZodIssueCode.custom, message: result.details });
      }),
    httpConfig_body: z.string().optional(),
    httpConfig_expectedStatusCodes: z
      .string()
      .min(1, "Expected status codes are required")
      .default("200-299"),
    httpConfig_keywordInBody: z.string().optional(),
    httpConfig_keywordShouldBePresent: z.boolean().default(true),
    // Auth fields for HTTP Request
    httpConfig_authType: z.enum(["none", "basic", "bearer"]).default("none"),
    httpConfig_authUsername: z.string().optional(),
    httpConfig_authPassword: z.string().optional(),
    httpConfig_authToken: z.string().optional(),
    // Where a bearer token / basic password comes from: a project secret (default for new monitors) or typed inline
    httpConfig_authSource: z.enum(["secret", "inline"]).optional(),
    httpConfig_authSecretKey: z.string().optional(),
    // AI endpoint preset (http_request only)
    preset: z.enum(["none", "ai_endpoint"]).optional(),
    aiConfig_secretKey: z.string().optional(),
    aiConfig_noKey: z.boolean().optional(),
    aiConfig_keyHeader: z.string().optional(),
    aiConfig_model: z.string().optional(),
    aiConfig_prompt: z.string().optional(),
    aiConfig_maxTokens: z.string().optional(),
    aiConfig_expectText: z.string().optional(),
    aiConfig_firstTokenTimeoutSeconds: z.string().optional(),
    aiConfig_timeoutSeconds: z.string().optional(),
    aiConfig_warnFirstTokenMs: z.string().optional(),
    aiConfig_warnTotalTokens: z.string().optional(),
    // MCP Monitor (mcp_server only)
    mcpConfig_authType: z.enum(["none", "bearer", "header"]).optional(),
    mcpConfig_secretKey: z.string().optional(),
    mcpConfig_headerName: z.string().optional(),
    mcpConfig_protocol: z.enum(["auto", "2025", "2026"]).optional(),
    mcpConfig_requiredTools: z.array(z.string()).optional(),
    mcpConfig_toolName: z.string().optional(),
    mcpConfig_toolArgs: z.string().optional(),
    mcpConfig_toolExpect: z.string().optional(),
    mcpConfig_slowMs: z.string().optional(),
    mcpConfig_timeoutSeconds: z.string().optional(),
    // Port Check specific
    portConfig_port: z.coerce
      .number()
      .int()
      .min(1, "Port must be at least 1")
      .max(65535, "Port must be 65535 or less")
      .optional(),
    portConfig_protocol: z.enum(["tcp", "udp"]).default("tcp"),
    portConfig_expectClosed: z.boolean().default(false), // When true, expects port to be closed
    // Website SSL checking
    websiteConfig_enableSslCheck: z.boolean().default(false),
    // The range is checked in superRefine, only while the SSL check applies, so a hidden bad value cannot block saving.
    websiteConfig_sslDaysUntilExpirationWarning: z.coerce
      .number()
      .int()
      .default(30), // 1 day to 1 year
  })
  .superRefine((data, ctx) => {
    // Interval validation for synthetic monitors
    if (data.type === "synthetic_test") {
      const intervalSeconds = parseInt(data.interval, 10);
      if (intervalSeconds < 300) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "Synthetic monitors require a minimum check interval of 5 minutes",
          path: ["interval"],
        });
      }
    }

    // Heartbeat: no target; the job calls the ping URL. Interval 1 min to 31 days, grace 1 min to 1 day.
    if (data.type === "heartbeat") {
      const every = heartbeatToMinutes(data.heartbeatConfig_every ?? "", data.heartbeatConfig_everyUnit ?? "hours");
      const cronMode = data.heartbeatConfig_mode === "cron";
      if (cronMode) {
        const scheduleError = validateHeartbeatSchedule(
          data.heartbeatConfig_cron?.trim() || undefined,
          data.heartbeatConfig_timezone?.trim() || undefined,
        );
        if (scheduleError || !data.heartbeatConfig_cron?.trim()) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Enter a 5-field cron expression (for example 0 2 * * *) and an IANA time zone (for example Europe/Berlin)",
            path: [data.heartbeatConfig_cron?.trim() && !isValidTimeZone(data.heartbeatConfig_timezone?.trim() || "UTC") ? "heartbeatConfig_timezone" : "heartbeatConfig_cron"],
          });
        }
      }
      // The interval is the fallback for a cron schedule, so it is only checked in interval mode.
      if (!cronMode && !(every >= 1 && every <= HEARTBEAT_MAX_INTERVAL_MINUTES)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Enter a whole number from 1 minute to 31 days",
          path: ["heartbeatConfig_every"],
        });
      }
      const grace = heartbeatToMinutes(data.heartbeatConfig_grace ?? "", data.heartbeatConfig_graceUnit ?? "minutes");
      if (!(grace >= 1 && grace <= HEARTBEAT_MAX_GRACE_MINUTES)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Enter a whole number from 1 minute to 1 day",
          path: ["heartbeatConfig_grace"],
        });
      }
      return;
    }

    // Target validation varies by monitor type
    if (data.type === "synthetic_test") {
      // For synthetic monitors, testId is required instead of target
      if (
        !data.syntheticConfig_testId ||
        data.syntheticConfig_testId.trim() === ""
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Please select a test to monitor",
          path: ["syntheticConfig_testId"],
        });
      }
    } else {
      // Target is required for all other monitor types
      if (!data.target || data.target.trim() === "") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Target is required for this monitor type",
          path: ["target"],
        });
      }

      // Validate target format based on type
      if (data.target && data.target.trim()) {
        const target = data.target.trim();

        if (data.type === "http_request" || data.type === "website" || data.type === "mcp_server") {
          // URL validation
          try {
            const { protocol } = new URL(target);
            if (protocol !== "http:" && protocol !== "https:") throw new Error();
          } catch {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: "Target must be a valid http:// or https:// URL (e.g., https://example.com)",
              path: ["target"],
            });
          }
        }

        if (data.type === "ping_host" || data.type === "port_check") {
          // Hostname or IP validation
          const hostnameRegex =
            /^[a-zA-Z0-9]([a-zA-Z0-9\-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9\-]{0,61}[a-zA-Z0-9])?)*\.?$/;
          const ipRegex =
            /^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/;

          // A bare IPv6 literal, as the server accepts it (bracketed forms are not dialled).
          const isIpv6 = target.includes(":") && /^[0-9a-fA-F:.]+$/.test(target) && ipv6Parses(target);
          if (!hostnameRegex.test(target) && !ipRegex.test(target) && !isIpv6) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: "Target must be a valid hostname or IP address",
              path: ["target"],
            });
          }
        }
      }
    }

    // Port is required for port_check
    if (data.type === "port_check") {
      if (!data.portConfig_port) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Port is required for port check monitors",
          path: ["portConfig_port"],
        });
      }

      if (!data.portConfig_protocol) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Protocol is required for port check monitors",
          path: ["portConfig_protocol"],
        });
      }
    }

    if (data.type === "mcp_server") addMcpIssues(data, ctx);

    // AI endpoint preset: its own fields replace the request settings, so authentication below does not apply
    const aiPreset = data.type === "http_request" && data.preset === "ai_endpoint";
    if (aiPreset) addAiEndpointIssues(data, ctx);
    // Same rule as the API. A blank or malformed value must not be saved as something the user did not type.
    if (!aiPreset && (data.type === "http_request" || data.type === "website")) {
      const codes = data.httpConfig_expectedStatusCodes;
      if (!codes.trim() || !isValidStatusCodes(codes)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Enter codes, ranges or wildcards separated by commas, for example 200-299, 404, 5xx",
          path: ["httpConfig_expectedStatusCodes"],
        });
      }
    }
    const authFromSecret = (data.httpConfig_authSource ?? "secret") === "secret";
    const secretMissing = !data.httpConfig_authSecretKey || data.httpConfig_authSecretKey.trim() === "";

    // Authentication validation
    if (!aiPreset && authFromSecret && data.httpConfig_authType !== "none" && secretMissing) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Select a project secret",
        path: ["httpConfig_authSecretKey"],
      });
    }
    if (!aiPreset && data.httpConfig_authType === "basic") {
      if (
        !data.httpConfig_authUsername ||
        data.httpConfig_authUsername.trim() === ""
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Username is required for Basic Authentication",
          path: ["httpConfig_authUsername"],
        });
      }
      if (
        !authFromSecret &&
        (!data.httpConfig_authPassword ||
          data.httpConfig_authPassword.trim() === "")
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Password is required for Basic Authentication",
          path: ["httpConfig_authPassword"],
        });
      }
    }

    if (!aiPreset && data.httpConfig_authType === "bearer") {
      if (
        !authFromSecret &&
        (!data.httpConfig_authToken ||
          data.httpConfig_authToken.trim() === "")
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Token is required for Bearer Authentication",
          path: ["httpConfig_authToken"],
        });
      }
    }

    // SSL warning days validation. The SSL section is hidden for a non-https target, so a hidden field must not block saving.
    if (data.websiteConfig_enableSslCheck && data.type === "website" && isHttpsTarget(data.target)) {
      if (
        !data.websiteConfig_sslDaysUntilExpirationWarning ||
        data.websiteConfig_sslDaysUntilExpirationWarning < 1
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "SSL warning days must be at least 1 when SSL check is enabled",
          path: ["websiteConfig_sslDaysUntilExpirationWarning"],
        });
      } else if (data.websiteConfig_sslDaysUntilExpirationWarning > 365) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "SSL warning days must be 365 or less",
          path: ["websiteConfig_sslDaysUntilExpirationWarning"],
        });
      }
    }
  });

// Some schema paths (heartbeat, MCP, synthetic test) render no FormMessage, so a failed submit would look like nothing happened.
function firstErrorMessage(errors: unknown): string | undefined {
  if (!errors || typeof errors !== "object") return undefined;
  for (const [key, error] of Object.entries(errors as Record<string, unknown>)) {
    // `ref` is the field's DOM element; walking it would follow React's circular fiber links.
    if (key === "ref" || !error || typeof error !== "object") continue;
    if ("message" in error && typeof error.message === "string") return error.message;
    const nested = firstErrorMessage(error);
    if (nested) return nested;
  }
  return undefined;
}

// Define the form values type
export type FormValues = z.infer<typeof formSchema>;

// Every hour with the default grace for that interval (20%, at least 5 minutes).
const HEARTBEAT_FORM_DEFAULTS = {
  heartbeatConfig_every: "1",
  heartbeatConfig_everyUnit: "hours",
  heartbeatConfig_grace: "12",
  heartbeatConfig_graceUnit: "minutes",
  heartbeatConfig_mode: "interval",
  heartbeatConfig_cron: "",
  heartbeatConfig_timezone: "UTC",
} satisfies Partial<FormValues>;

/** 5 minutes, which every plan allows. Synthetic monitors use browser minutes, so they start slower. */
const newMonitorInterval = (type: FormValues["type"]) => (type === "synthetic_test" ? "1800" : "300");

// Default values for creating a new monitor
const creationDefaultValues: FormValues = {
  name: "",
  target: "",
  type: "http_request",
  interval: newMonitorInterval("http_request"),
  httpConfig_authType: "none",
  httpConfig_method: "GET",
  httpConfig_headers: "",
  httpConfig_body: "",
  httpConfig_expectedStatusCodes: "200-299",
  httpConfig_keywordInBody: "",
  httpConfig_keywordShouldBePresent: true,
  httpConfig_authUsername: "",
  httpConfig_authPassword: "",
  httpConfig_authToken: "",
  portConfig_port: 80, // Default port instead of undefined
  portConfig_protocol: "tcp", // Default protocol instead of undefined
  portConfig_expectClosed: false, // Default expects port to be open
  websiteConfig_enableSslCheck: false, // Default to false instead of undefined
  websiteConfig_sslDaysUntilExpirationWarning: 30, // Default to 30 days instead of undefined
  syntheticConfig_testId: "", // Default for synthetic monitors
  mcpConfig_authType: "none",
  mcpConfig_protocol: "auto",
  mcpConfig_timeoutSeconds: MCP_DEFAULT_TIMEOUT,
  ...HEARTBEAT_FORM_DEFAULTS,
};

const mapApiTestToTest = (testData: Record<string, unknown>): Test => {
  const validTypes: Test["type"][] = [
    "browser",
    "api",
    "custom",
    "database",
    "agent",
    "performance",
  ];
  const validTestType: Test["type"] = validTypes.includes(
    testData.type as Test["type"]
  )
    ? (testData.type as Test["type"])
    : "browser";

  return {
    id: testData.id as string,
    name: (testData.title || testData.name || testData.id) as string,
    description: (testData.description as string) || null,
    type: validTestType,
    status: "running",
    lastRunAt: testData.updatedAt as string | undefined,
    duration: null,
    tags: (Array.isArray(testData.tags) ? testData.tags : []) as Array<{
      id: string;
      name: string;
      color: string | null;
    }>,
  };
};

// Add AlertConfiguration type
interface AlertConfiguration {
  enabled: boolean;
  notificationProviders: string[];
  alertOnFailure: boolean;
  alertOnRecovery?: boolean;
  alertOnSslExpiration?: boolean;
  alertOnSuccess?: boolean;
  alertOnTimeout?: boolean;
  failureThreshold: number;
  recoveryThreshold: number;
  customMessage?: string;
  incidentEnabled?: boolean;
  incidentSeverity?: "sev1" | "sev2" | "sev3" | "sev4";
  autoResolveIncident?: boolean;
  runbookUrl?: string;
  warnings?: Record<string, boolean>;
}

interface MonitorFormProps {
  initialData?: FormValues;
  editMode?: boolean;
  id?: string;
  monitorType?: FormValues["type"];
  /** New AI Endpoint Monitor: an http_request monitor whose preset is fixed and whose defaults are applied once. */
  aiEndpoint?: boolean;
  title?: string;
  description?: string;
  hideAlerts?: boolean;
  nextStepLabel?: string;
  onSave?: (data: Record<string, unknown>) => void;
  /** Wizard: saves from the first step, with the location and alert settings as they stand. */
  onCreate?: (data: Record<string, unknown>) => void;
  /** Wizard: opens the alert step. Gets no `apiData` while the form still has errors. */
  onChangeAlerts?: (data: Record<string, unknown>) => void;
  /** Wizard: the "When it fails" line, with the button that opens the alert step. */
  whenItFails?: (change: React.ReactNode, agentTest: boolean) => React.ReactNode;
  creating?: boolean;
  createDisabled?: boolean;
  onCancel?: () => void;
  alertConfig?: AlertConfiguration | null; // Use proper type
  initialConfig?: Record<string, unknown> | null; // Monitor config including locationConfig
  /** The updatedAt loaded with initialData, so a save over someone else's change is refused. */
  updatedAt?: string | null;
  setMonitorData?: (data: Record<string, unknown>) => void; // For wizard state management
}

/** Basic or bearer auth, from a project secret (default) or an inline value. */
function buildAuthConfig(data: MonitorFormData): Record<string, unknown> | undefined {
  const type = data.httpConfig_authType;
  if (type !== "basic" && type !== "bearer") return undefined;
  const fromSecret = (data.httpConfig_authSource ?? "secret") === "secret";
  if (fromSecret) {
    if (!data.httpConfig_authSecretKey) throw new Error("Select a project secret for authentication");
    return type === "basic"
      ? { type, username: data.httpConfig_authUsername, secretKey: data.httpConfig_authSecretKey }
      : { type, secretKey: data.httpConfig_authSecretKey };
  }
  if (type === "basic") {
    if (!data.httpConfig_authUsername || !data.httpConfig_authPassword) {
      throw new Error("Username and password are required for Basic Auth");
    }
    return { type, username: data.httpConfig_authUsername, password: data.httpConfig_authPassword };
  }
  if (!data.httpConfig_authToken) throw new Error("Token is required for Bearer Auth");
  return { type, token: data.httpConfig_authToken };
}

export function MonitorForm({
  initialData,
  editMode = false,
  id,
  monitorType,
  aiEndpoint = false,
  title,
  description,
  hideAlerts = false,
  nextStepLabel,
  onSave,
  onCreate,
  onChangeAlerts,
  whenItFails,
  creating = false,
  createDisabled = false,
  onCancel,
  alertConfig: initialAlertConfig,
  initialConfig,
  updatedAt,
  setMonitorData,
}: MonitorFormProps) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const searchParams = useSearchParams();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const { maxMonitorNotificationChannels, config: appConfig, isFetched: appConfigFetched, error: appConfigError } = useAppConfig();
  // Until the real config is known, the form does not block http:// MCP targets: the API decides.
  const allowInternalMonitorTargets =
    appConfigFetched && !appConfigError ? (appConfig?.monitors?.allowInternalTargets ?? false) : true;

  // Check if multiple locations are available — hide location settings when only one
  const { locations: dynamicLocations, isLoading: locationsLoading } =
    useAvailableLocations();
  const hasMultipleLocations =
    locationsLoading || dynamicLocations.length > 1;

  // Get user permissions
  const { currentProject } = useProjectContext();
  const openedProjectId = useOpenedProjectId();
  const normalizedRole = normalizeRole(currentProject?.userRole);
  const canCreate = canCreateMonitors(normalizedRole);
  const [isAuthSectionOpen, setIsAuthSectionOpen] = useState(false);
  const [isKeywordSectionOpen, setIsKeywordSectionOpen] = useState(false);
  const [isCustomStatusCode, setIsCustomStatusCode] = useState(false);
  // Store initial alert config for change detection
  const initialAlertConfigValue = useMemo(() => {
    return initialAlertConfig || {
      enabled: false,
      notificationProviders: [] as string[],
      alertOnFailure: true,
      alertOnRecovery: true,
      alertOnSslExpiration: false,
      // A saved monitor without alert settings alerts after 1 failure.
      failureThreshold: editMode ? 1 : newMonitorFailureThreshold(monitorType ?? ""),
      recoveryThreshold: 1,
      customMessage: "" as string,
    };
  }, [initialAlertConfig, editMode, monitorType]);

  const [alertConfig, setAlertConfig] = useState(initialAlertConfigValue);

  const [showAlerts, setShowAlerts] = useState(false);
  const [showLocationSettings, setShowLocationSettings] = useState(false);

  // Store initial configs for change detection
  const initialLocationConfig =
    (initialConfig?.locationConfig as LocationConfig) ||
    DEFAULT_LOCATION_CONFIG;
  const [locationConfig, setLocationConfig] = useState<LocationConfig>(
    initialLocationConfig
  );
  const [selectedTests, setSelectedTests] = useState<Test[]>([]);

  // Track previous selected test ID to prevent unnecessary updates
  const prevSelectedTestIdRef = React.useRef<string | null>(null);
  const formRef = React.useRef<HTMLFormElement>(null);
  // Which button sends the valid form; Next, also for the Enter key, unless one of the others was pressed.
  const sendToRef = React.useRef<MonitorFormProps["onSave"]>(undefined);
  const invalidSubmitMessageRef = React.useRef<string | null>(null);
  const loadedUpdatedAtRef = React.useRef(updatedAt);

  // Get current monitor type from URL params if not provided as prop
  // AI Endpoint is a UI type stored as an HTTP monitor with config.aiEndpoint
  const rawUrlType = searchParams.get("type");
  const urlType = (rawUrlType === "ai_endpoint" ? "http_request" : rawUrlType) as FormValues["type"];
  const fromTestId = searchParams.get("fromTest");
  const currentMonitorType = monitorType || urlType || "http_request";
  // "Monitor this" from the free tools; new monitors only.
  const prefill = useMemo(() => monitorPrefill(searchParams, currentMonitorType), [searchParams, currentMonitorType]);
  // Changes only when the hand-off content changes, not on unrelated query updates.
  const prefillKey = JSON.stringify(prefill);

  // (moved below after form initialization)

  // Handle alert config changes - but never auto-show alerts in edit mode
  useEffect(() => {
    // Only auto-show alerts for new monitor creation, never for edit mode
    if (alertConfig && !editMode) {
      setShowAlerts(alertConfig.enabled);
    }
  }, [alertConfig, editMode]);

  // Create default values based on monitor type if provided
  const getDefaultValues = useCallback((): FormValues => {
    // If we have initialData (edit mode), use it
    if (initialData) {
      return initialData;
    }

    // Otherwise, create defaults based on current monitor type
    const typeToUse = currentMonitorType;
    if (typeToUse) {
      return {
        name: "",
        target: "",
        type: typeToUse,
        interval: newMonitorInterval(typeToUse),
        httpConfig_authType: "none",
        httpConfig_method: "GET",
        httpConfig_headers: "",
        httpConfig_body: "",
        httpConfig_expectedStatusCodes: "200-299",
        httpConfig_keywordInBody: "",
        httpConfig_keywordShouldBePresent: true,
        httpConfig_authUsername: "",
        httpConfig_authPassword: "",
        httpConfig_authToken: "",
        portConfig_port: typeToUse === "port_check" ? 80 : 80, // Always provide default
        portConfig_protocol: typeToUse === "port_check" ? "tcp" : "tcp", // Always provide default
        portConfig_expectClosed: false, // Default to expecting port open
        websiteConfig_enableSslCheck: typeToUse === "website" ? false : false, // Always provide default
        websiteConfig_sslDaysUntilExpirationWarning:
          typeToUse === "website" ? 30 : 30, // Always provide default
        syntheticConfig_testId: fromTestId || "", // Pre-fill if coming from test page
        mcpConfig_authType: "none",
        mcpConfig_protocol: "auto",
        mcpConfig_timeoutSeconds: MCP_DEFAULT_TIMEOUT,
        ...HEARTBEAT_FORM_DEFAULTS,
        ...(aiEndpoint && {
          preset: "ai_endpoint" as const,
          target: AI_ENDPOINT_DEFAULT_URL,
          interval: AI_PRESET_INTERVAL,
          aiConfig_timeoutSeconds: "60",
        }),
        ...prefill,
      };
    }
    return creationDefaultValues;
  }, [currentMonitorType, initialData, fromTestId, prefill, aiEndpoint]);

  const baseResolver = (async (values, ctx, opts) => {
      let result = await (zodResolver(formSchema) as Resolver<FormValues>)(values, ctx, opts);
      // The AI preset hides the plain request fields and never sends them, so their errors must not block saving.
      const aiPresetActive = values.type === "http_request" && values.preset === "ai_endpoint";
      if (aiPresetActive && Object.keys(result.errors).some((k) => k.startsWith("httpConfig_"))) {
        const errors = Object.fromEntries(Object.entries(result.errors).filter(([k]) => !k.startsWith("httpConfig_")));
        result = Object.keys(errors).length
          ? ({ values: {}, errors } as typeof result)
          : await (zodResolver(formSchema) as Resolver<FormValues>)(
              { ...values, httpConfig_headers: "", httpConfig_body: "", httpConfig_expectedStatusCodes: "200-299" },
              ctx,
              opts,
            );
      }
      // A stored interval below the synthetic floor stays valid while it is left unchanged
      if (editMode && values.interval === initialData?.interval && result.errors?.interval) {
        const { interval: _ignored, ...rest } = result.errors;
        void _ignored;
        return Object.keys(rest).length ? { values: {}, errors: rest } : { values, errors: {} };
      }
      // The form has no timeout field, so a stored timeout is kept; an interval shorter than it is shown at the interval field.
      // The AI preset manages its own timeout (checked against the interval in the schema).
      // A stored preset timeout is not shown or kept once the user leaves the preset (the plain default replaces it), so it never errors at the interval.
      const storedTimeout = aiPresetActive || initialConfig?.aiEndpoint || values.type === "mcp_server" ? undefined : initialConfig?.timeoutSeconds;
      const intervalSeconds = parseInt(values.interval, 10);
      const priorSeconds = parseInt(initialData?.interval ?? "", 10);
      if (
        editMode && typeof storedTimeout === "number" && intervalSeconds < storedTimeout &&
        !(intervalSeconds >= priorSeconds) && !Object.keys(result.errors).includes("interval")
      ) {
        return {
          values: {},
          errors: {
            ...result.errors,
            interval: { type: "custom", message: `The check interval must be at least this monitor's timeout (${storedTimeout} seconds).` },
          },
        } as ReturnType<Resolver<FormValues>> extends Promise<infer R> ? R : never;
      }
      return result;
  }) as Resolver<FormValues>;

  const form = useForm<FormValues>({
    resolver: (async (values, ctx, opts) => {
      const checked = await baseResolver(values, ctx, opts);
      if (!mcpTargetNeedsHttps(values.type, values.target, allowInternalMonitorTargets)) return checked;
      return {
        values: {},
        errors: { ...checked.errors, target: { type: "custom", message: "Target must be a valid HTTPS URL" } },
      } as typeof checked;
    }) as Resolver<FormValues>,
    mode: "onSubmit", // Only validate on submit, not on every change
    defaultValues: {
      ...getDefaultValues(),
      type: currentMonitorType, // Ensure type is set correctly from URL
    },
  });

  // react-hook-form calls the invalid handler before it publishes the errors, so wait for the
  // submitCount render, where the inline messages are already in the DOM, and toast only if none shows.
  // shortcut: if another field already shows an inline error, an error without one surfaces on the next click; map fields to message ids if users trip on it.
  const submitCount = form.formState.submitCount;
  useEffect(() => {
    const message = invalidSubmitMessageRef.current;
    if (!message) return;
    invalidSubmitMessageRef.current = null;
    if (!formRef.current?.querySelector('[id$="-form-item-message"]')) {
      toast.error("Validation Error", { description: message });
    }
  }, [submitCount]);

  // Memoize the config change detection - must be after form initialization
  const hasAnyConfigChanged = useCallback((): boolean => {
    const formDirty = form.formState.isDirty;
    const locationChanged =
      JSON.stringify(locationConfig) !== JSON.stringify(initialLocationConfig);
    const alertChanged =
      JSON.stringify(alertConfig) !== JSON.stringify(initialAlertConfigValue);
    return formDirty || locationChanged || alertChanged;
  }, [
    form.formState.isDirty,
    locationConfig,
    initialLocationConfig,
    alertConfig,
    initialAlertConfigValue,
  ]);

  // The creation wizard keeps a draft instead.
  const leavePageDialog = useLeavePageDialog(editMode && hasAnyConfigChanged(), "This monitor");

  const type = form.watch("type");
  // A certificate needs an https:// target. A new website monitor shows the SSL card before the target is entered.
  const sslTargetIsHttps = isHttpsTarget(form.watch("target"));
  const httpMethod = form.watch("httpConfig_method");
  const authType = form.watch("httpConfig_authType");
  const expectedStatusCodes = form.watch("httpConfig_expectedStatusCodes");
  const syntheticTestId = form.watch("syntheticConfig_testId");
  const preset = form.watch("preset");
  const aiPreset = type === "http_request" && preset === "ai_endpoint";
  const aiLocationCount = locationConfig.enabled ? Math.max(1, locationConfig.locations.length) : 1;

  // Auto-adjust interval when switching to synthetic monitor
  useEffect(() => {
    if (type === "synthetic_test") {
      const currentInterval = parseInt(form.getValues("interval"), 10);
      if (currentInterval < 300 && !(editMode && form.getValues("interval") === initialData?.interval)) {
        // If current interval is less than 5 minutes, set to 5 minutes
        form.setValue("interval", "300");
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type]);

  // Keep custom-status-code UI state in sync with the field value
  useEffect(() => {
    const presetValues = ["200-299", "300-399", "400-499", "500-599"];
    const currentValue = expectedStatusCodes || "200-299";
    setIsCustomStatusCode(
      !presetValues.includes(currentValue) && currentValue !== ""
    );
  }, [expectedStatusCodes]);

  // Reset form when URL params change (for monitor type)
  useEffect(() => {
    // Always reset form when URL type changes, unless we're in edit mode
    if (!editMode && urlType && urlType !== type) {
      // Create fresh default values for the new monitor type
      // Reset form completely
      form.reset({ ...creationDefaultValues, ...getDefaultValues(), type: urlType });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlType, type, editMode, initialData]);

  // Handle initial form setup when component first mounts
  useEffect(() => {
    if (!editMode && !initialData && urlType) {
      // getDefaultValues carries the prefill and the AI Endpoint defaults
      form.reset({ ...creationDefaultValues, ...getDefaultValues(), type: urlType });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editMode, initialData, urlType, prefillKey]); // Run when these values change

  // Initialize form with initialData in edit mode. Once per monitor: the page passes a new object on each render.
  useEffect(() => {
    if (editMode && initialData) {
      form.reset(initialData);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editMode, id]);

  // Edit: the tag picker opens only once the monitor's tags have loaded, and the save sends the
  // difference from that set, so it never drops a tag it has not seen. Declared after the reset above.
  const monitorTags = useMonitorTags(editMode ? id ?? null : null);
  const saveMonitorTags = useSaveMonitorTags();
  const [loadedTags, setLoadedTags] = useState<NonNullable<FormValues["tags"]> | null>(null);
  useEffect(() => {
    // Wait for this visit's fetch: the detail page may have cached an older set.
    if (monitorTags.data && monitorTags.isFetchedAfterMount && monitorTags.isSuccess && !loadedTags) setLoadedTags(monitorTags.data);
  }, [monitorTags.data, monitorTags.isFetchedAfterMount, monitorTags.isSuccess, loadedTags]);
  useEffect(() => {
    // A reset, not resetField: the reset above unregisters fields, so resetField in the same pass does nothing.
    if (editMode && initialData && loadedTags) form.reset({ ...initialData, tags: loadedTags }, { keepDirtyValues: true });
  }, [editMode, initialData, loadedTags, form]);

  // Determine which test ID to fetch for synthetic monitors
  // Priority: initialData (edit mode) > syntheticTestId (form field) > fromTestId (URL param)
  const syntheticTestIdToFetch = useMemo(() => {
    if (type !== "synthetic_test") return null;

    // In edit mode, use the initial test ID
    if (editMode && initialData?.syntheticConfig_testId) {
      return initialData.syntheticConfig_testId;
    }

    // For new monitors or changed test ID
    const trimmedTestId = syntheticTestId?.trim();
    if (trimmedTestId) {
      return trimmedTestId;
    }

    return null;
  }, [type, editMode, initialData?.syntheticConfig_testId, syntheticTestId]);

  // Use React Query hook for test data - single source of truth, no duplicate calls
  const { data: fetchedTestData } = useTest(syntheticTestIdToFetch);

  // Sync selectedTests when test data is fetched via React Query
  useEffect(() => {
    // Clear selections when switching away from synthetic monitors
    if (type !== "synthetic_test") {
      if (prevSelectedTestIdRef.current !== null) {
        prevSelectedTestIdRef.current = null;
        setSelectedTests([]);
      }
      return;
    }

    // If we have fetched test data, update selectedTests
    // Use ref to track previous selection and avoid unnecessary re-renders
    if (fetchedTestData && syntheticTestIdToFetch) {
      if (prevSelectedTestIdRef.current !== syntheticTestIdToFetch) {
        prevSelectedTestIdRef.current = syntheticTestIdToFetch;
        // Type assertion is safe here as fetchedTestData matches the expected shape
        const testRecord: Record<string, unknown> = {
          id: fetchedTestData.id,
          title: fetchedTestData.title,
          name: fetchedTestData.name,
          description: fetchedTestData.description,
          type: fetchedTestData.type,
          updatedAt: fetchedTestData.updatedAt,
          tags: fetchedTestData.tags,
        };
        setSelectedTests([mapApiTestToTest(testRecord)]);
      }
    }
  }, [type, fetchedTestData, syntheticTestIdToFetch]);

  // An agent test replies slowly and unevenly, so a new monitor starts at 3 failures and sev3 (once, only over untouched values).
  const agentTest = type === "synthetic_test" && selectedTests[0]?.type === "agent";
  // Switching back to another test type restores what was there before, again only over untouched values.
  const agentDefaultsApplied = React.useRef<{ before: Pick<AlertConfiguration, "failureThreshold" | "incidentSeverity">; applied: Pick<AlertConfiguration, "failureThreshold" | "incidentSeverity"> } | null>(null);
  const latestAlertConfig = React.useRef(alertConfig);
  latestAlertConfig.current = alertConfig;
  useEffect(() => {
    if (editMode) return;
    const state = agentDefaultsApplied.current;
    if (agentTest && !state) {
      const { failureThreshold, incidentSeverity } = latestAlertConfig.current;
      const applied = {
        failureThreshold: failureThreshold === initialAlertConfigValue.failureThreshold ? 3 : failureThreshold,
        incidentSeverity: incidentSeverity ?? ("sev3" as const),
      };
      agentDefaultsApplied.current = { before: { failureThreshold, incidentSeverity }, applied };
      setAlertConfig((current) => ({ ...current, ...applied }));
    } else if (!agentTest && state) {
      agentDefaultsApplied.current = null;
      setAlertConfig((current) => ({
        ...current,
        failureThreshold: current.failureThreshold === state.applied.failureThreshold ? state.before.failureThreshold : current.failureThreshold,
        incidentSeverity: current.incidentSeverity === state.applied.incidentSeverity ? state.before.incidentSeverity : current.incidentSeverity,
      }));
    }
  }, [agentTest, editMode, initialAlertConfigValue.failureThreshold]);

  const targetPlaceholders: Record<FormValues["type"], string> = {
    http_request: "e.g., https://example.com or https://api.example.com/health",
    website: "e.g., https://example.com or https://mywebsite.com",
    ping_host: "e.g., example.com or 8.8.8.8 (IP address or hostname)",
    port_check: "e.g., example.com or 192.168.1.1 (hostname or IP address)",
    synthetic_test: "Select a test to monitor",
    mcp_server: "https://mcp.example.com/mcp",
    heartbeat: "",
  };

  async function onSubmit(data: FormValues) {
    setIsSubmitting(true);
    try {
    // Sanitize all input data before processing
    const sanitizedData = sanitizeMonitorFormData(data);

    // Convert form data to API format
    let config: Record<string, unknown> = {};
    const apiData: Record<string, unknown> = {
      name: sanitizedData.name,
      target: sanitizedData.target || "",
      type: sanitizedData.type,
      // Convert interval from seconds to minutes
      frequencyMinutes: Math.round(
        parseInt(sanitizedData.interval || "1800", 10) / 60
      ),
      config,
    };

    // Build config based on monitor type
    if (sanitizedData.type === "http_request" && sanitizedData.preset === "ai_endpoint") {
      config = buildAiEndpointConfig(sanitizedData);
    } else if (sanitizedData.type === "http_request") {
      config = {
        method: sanitizedData.httpConfig_method || "GET",
        expectedStatusCodes:
          sanitizedData.httpConfig_expectedStatusCodes || "200-299",
        timeoutSeconds: 30, // Default timeout
      };

      // Add headers if provided
      if (
        sanitizedData.httpConfig_headers &&
        sanitizedData.httpConfig_headers.trim()
      ) {
        try {
          const parsedHeaders = JSON.parse(sanitizedData.httpConfig_headers);
          if (typeof parsedHeaders === "object" && parsedHeaders !== null) {
            config.headers = parsedHeaders;
          }
        } catch (e) {
          console.warn("Failed to parse headers as JSON:", e);
          throw new Error(
            'Headers must be valid JSON format, e.g., {"Content-Type": "application/json"}'
          );
        }
      }

      // Add body if provided
      if (
        sanitizedData.httpConfig_body &&
        sanitizedData.httpConfig_body.trim()
      ) {
        config.body = sanitizedData.httpConfig_body;
      }

      const auth = buildAuthConfig(sanitizedData);
      if (auth) config.auth = auth;

      // Add keyword checking if configured, or explicitly remove if empty
      if (
        sanitizedData.httpConfig_keywordInBody &&
        sanitizedData.httpConfig_keywordInBody.trim()
      ) {
        config.keywordInBody = sanitizedData.httpConfig_keywordInBody;
        config.keywordInBodyShouldBePresent =
          sanitizedData.httpConfig_keywordShouldBePresent !== false;
      } else {
        // Explicitly remove keyword validation if field is empty
        delete config.keywordInBody;
        delete config.keywordInBodyShouldBePresent;
      }
    } else if (sanitizedData.type === "website") {
      // Website monitoring is essentially HTTP GET with simplified config
      config = {
        method: "GET",
        expectedStatusCodes:
          sanitizedData.httpConfig_expectedStatusCodes || "200-299",
        timeoutSeconds: 30, // Default timeout
      };

      // Add custom headers if provided (e.g., custom User-Agent to bypass Cloudflare)
      if (
        sanitizedData.httpConfig_headers &&
        sanitizedData.httpConfig_headers.trim()
      ) {
        try {
          const parsedHeaders = JSON.parse(sanitizedData.httpConfig_headers);
          if (typeof parsedHeaders === "object" && parsedHeaders !== null) {
            config.headers = parsedHeaders;
          }
        } catch (e) {
          console.warn("Failed to parse headers as JSON:", e);
          throw new Error(
            'Headers must be valid JSON format, e.g., {"User-Agent": "Custom Agent"}'
          );
        }
      }

      const auth = buildAuthConfig(sanitizedData);
      if (auth) config.auth = auth;

      // Add keyword checking if configured
      if (
        sanitizedData.httpConfig_keywordInBody &&
        sanitizedData.httpConfig_keywordInBody.trim()
      ) {
        config.keywordInBody = sanitizedData.httpConfig_keywordInBody;
        config.keywordInBodyShouldBePresent =
          sanitizedData.httpConfig_keywordShouldBePresent !== false;
      } else {
        // Explicitly remove keyword validation if field is empty
        delete config.keywordInBody;
        delete config.keywordInBodyShouldBePresent;
      }

      // Add SSL checking configuration - handle boolean properly
      // Only an https:// target has a certificate; an http:// target never saves the check as on.
      const sslCheckEnabled =
        Boolean(sanitizedData.websiteConfig_enableSslCheck) &&
        isHttpsTarget(sanitizedData.target);
      config.enableSslCheck = sslCheckEnabled;

      if (sslCheckEnabled) {
        config.sslDaysUntilExpirationWarning =
          sanitizedData.websiteConfig_sslDaysUntilExpirationWarning || 30;
      } else {
        // When SSL is disabled, still set the field explicitly but remove the warning days to clean up config
        delete config.sslDaysUntilExpirationWarning;
      }
    } else if (sanitizedData.type === "port_check") {
      config = {
        port: sanitizedData.portConfig_port,
        protocol: sanitizedData.portConfig_protocol || "tcp",
        expectClosed: sanitizedData.portConfig_expectClosed || false,
        timeoutSeconds: 10, // Default timeout for port checks
      };
    } else if (data.type === "ping_host") {
      config = {
        timeoutSeconds: 5, // Default timeout for ping
      };
    } else if (sanitizedData.type === "mcp_server") {
      config = buildMcpConfig(sanitizedData);
    } else if (data.type === "heartbeat") {
      apiData.target = "";
      // In cron mode the server derives the interval from the schedule; send any valid value (the hidden field may be blank).
      const every = heartbeatToMinutes(data.heartbeatConfig_every ?? "", data.heartbeatConfig_everyUnit ?? "hours");
      apiData.frequencyMinutes =
        data.heartbeatConfig_mode === "cron" && !(every >= 1 && every <= HEARTBEAT_MAX_INTERVAL_MINUTES) ? 60 : every;
      config = {
        heartbeat: {
          graceMinutes: heartbeatToMinutes(data.heartbeatConfig_grace ?? "", data.heartbeatConfig_graceUnit ?? "minutes"),
          ...(data.heartbeatConfig_mode === "cron"
            ? { cron: data.heartbeatConfig_cron?.trim(), timezone: data.heartbeatConfig_timezone?.trim() || "UTC" }
            : {}),
        },
      };
    } else if (sanitizedData.type === "synthetic_test") {
      // Synthetic monitor configuration
      if (!sanitizedData.syntheticConfig_testId) {
        throw new Error("Please select a test to monitor");
      }

      // Get the selected test details from selectedTests array
      const selectedTest = selectedTests.find(
        (test) => test.id === sanitizedData.syntheticConfig_testId
      );

      apiData.target = sanitizedData.syntheticConfig_testId; // Use testId as target
      config = {
        testId: sanitizedData.syntheticConfig_testId,
        testTitle: selectedTest?.name || sanitizedData.syntheticConfig_testId,
        playwrightOptions: {
          headless: true,
          timeout: 300000, // 5 minutes default
          retries: 0,
        },
      };
    }

    // Edit: keep stored keys the form does not manage (timeouts, retry strategy, regions...)
    if (editMode) config = mergeEditConfig(data.type, initialConfig, config);

    // Add location config to all monitor types except heartbeat, which runs nowhere
    if (data.type !== "heartbeat") config.locationConfig = locationConfig;
    apiData.config = config;

    // Unchanged interval is not re-sent, so legacy values the API would now reject still save
    const unchangedInterval =
      data.type === "heartbeat"
        ? apiData.frequencyMinutes ===
          heartbeatToMinutes(initialData?.heartbeatConfig_every ?? "", initialData?.heartbeatConfig_everyUnit ?? "hours")
        : sanitizedData.interval === initialData?.interval;
    if (editMode && unchangedInterval) {
      delete apiData.frequencyMinutes;
    }

      // If onSave callback is provided (wizard mode), pass the form data and API data
      if (onSave) {
        // Pass both the form values and the API data
        (sendToRef.current ?? onSave)({ formData: { ...data, agentTest }, apiData }); // Pass both for wizard state management
        setIsSubmitting(false);
        return;
      }

      // For edit mode, always go directly to save - never show alerts from form submission
      // Alerts can only be accessed via the "Configure Alerts" button in edit mode
      if (editMode) {
        // Turning SSL Check on turns its expiry alert on too, as the Alerts panel does; otherwise the settings are kept as stored.
        // The panel clears the alert while SSL Check is off, so a stored alert is put back when the check ends up on again.
        const sslAlertOn =
          config.enableSslCheck === true &&
          (initialConfig?.enableSslCheck !== true || initialAlertConfigValue.alertOnSslExpiration === true);
        await handleDirectSave({ ...apiData, alertConfig: sslAlertOn ? { ...alertConfig, alertOnSslExpiration: true } : alertConfig });
        return;
      }

      // For creation mode, check if we should show alerts or save directly
      if (!editMode && !hideAlerts && searchParams.get("tab") === "alerts") {
        if (setMonitorData) {
          setMonitorData({ formData: data, apiData });
        }
        setShowAlerts(true);
        setIsSubmitting(false);
        return;
      }

      // Direct save mode (creation without alerts)
      await handleDirectSave(apiData);
    } catch (error) {
      console.error("Error processing monitor:", error);
      toast.error(
        editMode ? "Failed to update monitor" : "Failed to create monitor",
        {
          description:
            error instanceof Error
              ? error.message
              : "An unknown error occurred",
        }
      );
      setIsSubmitting(false);
    }
  }

  const submitForm = form.handleSubmit(onSubmit, (errors) => {
    invalidSubmitMessageRef.current =
      firstErrorMessage(errors) ?? "Please fix the highlighted fields";
    // The fields to fix are in the form, not in the Alerts or Locations panel.
    setShowAlerts(false);
    setShowLocationSettings(false);
  });

  const submitTo = async (send: MonitorFormProps["onSave"], submit: () => Promise<void>) => {
    sendToRef.current = send;
    try {
      await submit();
    } finally {
      sendToRef.current = undefined;
    }
  };

  async function handleDirectSave(
    apiData: Record<string, unknown>
  ) {
    setIsSubmitting(true);

    try {
      const endpoint = editMode ? `/api/monitors/${id}` : "/api/monitors";
      const method = editMode ? "PUT" : "POST";

      // An omitted severity keeps the stored one, so Auto is sent as null.
      const alerts = apiData.alertConfig as AlertConfiguration | undefined;
      const body = editMode && alerts
        ? { ...apiData, alertConfig: { ...alerts, incidentSeverity: alerts.incidentSeverity ?? null } }
        : apiData;

      const response = await fetch(endpoint, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(openedProjectId ? { [PROJECT_HEADER]: openedProjectId } : {}),
        },
        body: JSON.stringify(editMode ? { ...body, expectedUpdatedAt: loadedUpdatedAtRef.current } : body),
      });

      if (!response.ok) {
        const errorData = await response.json();
        // Saved, but not scheduled: the retry builds on this save.
        if (errorData.updatedAt) loadedUpdatedAtRef.current = errorData.updatedAt;
        // A rejected field (for example the name) carries its reason in `details`.
        throw new Error((typeof errorData.details === "string" && errorData.details) || errorData.error || "Failed to save monitor");
      }

      const result = await response.json();

      toast.success(editMode ? "Monitor updated" : "Monitor created", {
        description: editMode
          ? `Monitor "${apiData.name ?? form.getValues("name")}" has been updated.`
          : `Monitor "${apiData.name}" has been created.`,
      });

      try {
        await saveMonitorTags.mutateAsync({
          monitorId: editMode ? id! : result.id,
          from: (loadedTags ?? []).map((tag) => tag.id),
          to: (form.getValues("tags") ?? []).map((tag) => tag.id),
        });
      } catch (error) {
        toast.error("Monitor saved, but its tags could not be saved", {
          description: error instanceof Error ? error.message : undefined,
        });
      }

      // Invalidate Monitors cache without blocking navigation
      invalidateMonitorCaches(queryClient, editMode ? id : result.id);

      if (editMode) {
        router.push(`/monitors/${id}`);
      } else {
        router.push(`/monitors/${result.id}`);
      }
    } catch (error) {
      console.error("Error saving monitor:", error);
      toast.error(
        editMode ? "Failed to update monitor" : "Failed to create monitor",
        {
          description:
            error instanceof Error
              ? error.message
              : "An unknown error occurred",
        }
      );
      // Only a failure re-enables the buttons: after a save the page navigates away, and a second click
      // before it does would create the monitor twice.
      setIsSubmitting(false);
    }
  }

  async function handleFinalSubmit() {
    // Validate alert configuration before proceeding
    if (alertConfig.enabled) {
      // Check if at least one notification provider is selected
      // Incidents need no channel, so incident-only monitors may have none.
      if (
        (!alertConfig.notificationProviders ||
          alertConfig.notificationProviders.length === 0) &&
        !channelsOptional(alertConfig)
      ) {
        toast.error("Validation Error", {
          description:
            "At least one notification channel must be selected when alerts are enabled",
        });
        return;
      }

      // Check notification channel limit
      if (
        (alertConfig.notificationProviders?.length ?? 0) >
        maxMonitorNotificationChannels
      ) {
        toast.error("Validation Error", {
          description: `You can only select up to ${maxMonitorNotificationChannels} notification channels`,
        });
        return;
      }

      // Check if at least one alert type is selected
      const alertTypesSelected = [
        alertConfig.alertOnFailure,
        alertConfig.alertOnRecovery,
        alertConfig.alertOnSslExpiration,
        hasWarningOn(type, alertConfig.warnings),
      ].some(Boolean);

      if (!alertTypesSelected) {
        toast.error("Validation Error", {
          description:
            "At least one alert type must be selected when alerts are enabled",
        });
        return;
      }
    }

    // Save alerts and/or location config
    // IMPORTANT: Merge with existing config to preserve fields like testId
    if (editMode && id) {
      // Unsaved edits in the form are saved too; without any, stored values are not validated again.
      if (form.formState.isDirty) {
        await submitForm();
        return;
      }
      const updateData = {
        alertConfig: alertConfig,
        config: {
          ...(initialConfig || {}), // Preserve existing config fields
          // Override only locationConfig (heartbeat monitors have none)
          ...(type === "heartbeat" ? {} : { locationConfig }),
        },
      };
      await handleDirectSave(updateData);
    }
  }

  if (showLocationSettings) {
    return (
      <div className="flex flex-1 flex-col p-4">
        {leavePageDialog}
        <Card className="flex-1">
          <CardHeader>
            <CardTitle>
              Location Settings{" "}
              <span className="text-xs text-muted-foreground bg-muted px-1.5 py-0.5 rounded">
                Optional
              </span>
            </CardTitle>
            <CardDescription>
              Configure multi-location monitoring for better reliability and
              global coverage
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            <LocationConfigSection
              value={locationConfig}
              onChange={setLocationConfig}
              disabled={isSubmitting}
              monitorType={type}
            />
            <div className="flex justify-end gap-4">
              <Button
                type="button"
                variant="outline"
                onClick={() => setShowLocationSettings(false)}
                disabled={isSubmitting}
              >
                Back
              </Button>
              <Button
                onClick={handleFinalSubmit}
                disabled={isSubmitting || !hasAnyConfigChanged()}
                className="flex items-center"
              >
                <SaveIcon className="mr-2 h-4 w-4" />
                {isSubmitting ? "Updating..." : "Update Monitor"}
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (showAlerts) {
    return (
      <div className="flex flex-1 flex-col p-4">
        {leavePageDialog}
        <Card className="flex-1">
          <CardHeader>
            <CardTitle>
              Alert Settings{" "}
              <span className="text-xs text-muted-foreground bg-muted px-1.5 py-0.5 rounded">
                Optional
              </span>
            </CardTitle>
            <CardDescription>
              Configure alert notifications for this monitor
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <AlertSettings
              value={alertConfig}
              onChange={(config) =>
                setAlertConfig({
                  enabled: config.enabled,
                  notificationProviders: config.notificationProviders,
                  alertOnFailure: config.alertOnFailure,
                  alertOnRecovery: config.alertOnRecovery || false,
                  alertOnSslExpiration: config.alertOnSslExpiration || false,
                  failureThreshold: config.failureThreshold,
                  recoveryThreshold: config.recoveryThreshold,
                  customMessage: config.customMessage || "",
                  incidentEnabled: config.incidentEnabled,
                  incidentSeverity: config.incidentSeverity,
                  autoResolveIncident: config.autoResolveIncident,
                  runbookUrl: config.runbookUrl,
                  warnings: config.warnings,
                })
              }
              context="monitor"
              monitorType={type}
              aiEndpoint={type === "http_request" && form.watch("preset") === "ai_endpoint"}
              agentTest={agentTest}
              sourceId={editMode ? id : undefined}
              sslCheckEnabled={
                type === "website" && form.watch("websiteConfig_enableSslCheck")
              }
            />
            <div className="flex justify-end gap-4">
              <Button
                type="button"
                variant="outline"
                onClick={() => setShowAlerts(false)}
                disabled={isSubmitting}
              >
                Back
              </Button>
              <Button
                onClick={handleFinalSubmit}
                disabled={isSubmitting || !hasAnyConfigChanged()}
                className="flex items-center"
              >
                <SaveIcon className="mr-2 h-4 w-4" />
                {isSubmitting ? "Updating..." : "Update Monitor"}
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col p-4">
      {leavePageDialog}
      <Card className="flex-1">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-x-4 gap-y-3 space-y-0 pb-4">
          <div>
            <div className="flex items-center gap-2">
              {monitorTypes.map(
                (type) =>
                  (aiPreset ? "ai_endpoint" : monitorType) === type.value && (
                    <type.icon
                      className={`h-6 w-6 ${type.color} mt-0.5 flex-shrink-0`}
                      key={type.value}
                    />
                  )
              )}
              <CardTitle className="text-2xl font-semibold">
                {title || (editMode ? "Edit Monitor" : "Create Monitor")}
              </CardTitle>
              <MonitorTypesPopover />
            </div>
            <CardDescription className="mt-1">
              {description ||
                (editMode
                  ? "Update monitor configuration"
                  : "Configure a new uptime monitor")}
            </CardDescription>
          </div>
          {editMode && (
            <div className="flex flex-wrap items-center gap-2">
              {hasMultipleLocations && type !== "heartbeat" && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setShowLocationSettings(true)}
                  disabled={isSubmitting}
                  className="flex items-center gap-2"
                >
                  <MapPin className="h-4 w-4" />
                  Configure Locations
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                onClick={() => setShowAlerts(true)}
                disabled={isSubmitting}
                className="flex items-center gap-2"
              >
                <BellIcon className="h-4 w-4" />
                Configure Alerts
              </Button>
            </div>
          )}
        </CardHeader>
        <CardContent className="space-y-4">
          <Form {...form}>
            <form
              onSubmit={submitForm}
              ref={formRef}
              // The schema validates every field with an inline message; the browser's own check (min on
              // number inputs) would block submit first with a bubble that is easy to miss.
              noValidate
              className="space-y-4"
            >
              {/* Monitor Name and Check Interval - aligned on same line */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* Left column - Monitor Name */}
                <FormField
                  control={form.control}
                  name="name"
                  render={({ field }) => (
                    <FormItem className="space-y-2">
                      <FormLabel>Title</FormLabel>
                      <FormControl>
                        <Input
                          placeholder={
                            type === "ping_host"
                              ? "Production server"
                              : type === "port_check"
                                ? "Database port"
                                : type === "heartbeat"
                                  ? "Nightly database backup"
                                  : "My Website"
                          }
                          {...field}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                {/* Right column - Check Interval with Info Icon (heartbeat sets its own interval below) */}
                {type !== "heartbeat" && (
                <FormField
                  control={form.control}
                  name="interval"
                  render={({ field }) => {
                    // Use different interval options based on monitor type
                    const checkIntervalOptions = withCurrentInterval(
                      type === "synthetic_test"
                        ? syntheticCheckIntervalOptions
                        : standardCheckIntervalOptions,
                      editMode ? initialData?.interval : undefined
                    );

                    return (
                      <FormItem className="space-y-2">
                        <div className="flex h-3.5 items-center gap-2">
                          <FormLabel>Check Interval</FormLabel>
                          <InfoPopover
                            label="Check interval tips"
                            title="Recommended intervals"
                            items={[
                              { title: "Critical", description: "5-10 min" },
                              { title: "Standard", description: "15-30 min" },
                              { title: "Low-priority", description: "1+ hour" },
                            ]}
                          />
                        </div>
                        <Select
                          onValueChange={field.onChange}
                          value={field.value}
                        >
                          <FormControl>
                            <SelectTrigger className="w-full">
                              <SelectValue placeholder="Select interval" />
                            </SelectTrigger>
                          </FormControl>
                          <SelectContent>
                            {checkIntervalOptions.map((option) => (
                              <SelectItem
                                key={option.value}
                                value={option.value}
                              >
                                {option.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <FormMessage />
                      </FormItem>
                    );
                  }}
                />
                )}

              </div>

              {/* Test Selector for synthetic monitors - full width */}
              {type === "synthetic_test" && (
                <TestSelector
                  selectedTests={selectedTests}
                  onTestsSelected={(tests) => {
                    setSelectedTests(tests);
                    // Update form field with first test ID
                    if (tests.length > 0) {
                      form.setValue("syntheticConfig_testId", tests[0].id, {
                        shouldDirty: true,
                        shouldValidate: true,
                      });
                      void form.trigger("syntheticConfig_testId");
                      // Auto-update monitor name if empty
                      const currentName = form.getValues("name");
                      if (!currentName) {
                        form.setValue("name", tests[0].name);
                      }
                    } else {
                      form.setValue("syntheticConfig_testId", "", {
                        shouldDirty: true,
                        shouldValidate: true,
                      });
                      void form.trigger("syntheticConfig_testId");
                    }
                  }}
                  buttonLabel="Select Test"
                  emptyStateMessage="No test selected"
                  required={true}
                  hideButton={selectedTests.length > 0}
                  singleSelection
                  excludeTypes={["performance"]}
                  dialogTitle="Select Test"
                  dialogDescription="Choose a test to monitor"
                  maxSelectionLabel="Select 1 playwright test"
                />
              )}

              {type === "heartbeat" && <HeartbeatFields form={form} editMode={editMode} />}

              {/* Target field for monitors that check something (not synthetic or heartbeat) */}
              {type !== "synthetic_test" && type !== "heartbeat" && (
                <div className={(type === "port_check" || type === "ping_host") ? "grid grid-cols-1 md:grid-cols-2 gap-4" : ""}>
                  <FormField
                    control={form.control}
                    name="target"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>{type === "mcp_server" ? "Server URL" : "Target"}</FormLabel>
                        <FormControl>
                          <Input
                            placeholder={
                              type
                                ? targetPlaceholders[type]
                                : "Select Check Type for target hint"
                            }
                            {...field}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  {/* Expected Status dropdown for port_check - same row as Target */}
                  {type === "port_check" && (
                    <FormField
                      control={form.control}
                      name="portConfig_expectClosed"
                      render={({ field }) => (
                        <FormItem>
                          <div className="flex items-center gap-2">
                            <FormLabel>Expected Status</FormLabel>
                            <InfoPopover
                              label="About port status monitoring"
                              title="Port Status Monitoring"
                              items={[
                                { title: "Port is Open", description: "Pass when port accepts connections." },
                                { title: "Port is Closed", description: "Pass when port refuses connections (security monitoring)." },
                              ]}
                            />
                          </div>
                          <FormControl>
                            <Select
                              onValueChange={(value) => field.onChange(value === "closed")}
                              value={field.value ? "closed" : "open"}
                            >
                              <FormControl>
                                <SelectTrigger>
                                  <SelectValue placeholder="Select expected status" />
                                </SelectTrigger>
                              </FormControl>
                              <SelectContent>
                                <SelectItem value="open">
                                  <div className="flex items-center gap-2">
                                    <span className="h-2 w-2 rounded-full bg-green-500" />
                                    <span>Port is Open</span>
                                  </div>
                                </SelectItem>
                                <SelectItem value="closed">
                                  <div className="flex items-center gap-2">
                                    <span className="h-2 w-2 rounded-full bg-red-500" />
                                    <span>Port is Closed</span>
                                  </div>
                                </SelectItem>
                              </SelectContent>
                            </Select>
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  )}
                </div>
              )}

              {/* Conditional fields based on type (formerly method) */}
              {type === "mcp_server" && <McpServerFields form={form} projectId={currentProject?.id} />}
              {aiPreset && (
                <AiEndpointFields form={form} projectId={currentProject?.id} locationCount={aiLocationCount} />
              )}
              {type === "http_request" && !aiPreset && (
                <div className="space-y-4 pt-4">
                  {/* <h3 className=" font-medium">HTTP Request Settings</h3> */}

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <FormField
                      control={form.control}
                      name="httpConfig_method"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>HTTP Method</FormLabel>
                          <FormControl>
                            <Select
                              onValueChange={field.onChange}
                              value={field.value}
                            >
                              <FormControl>
                                <SelectTrigger>
                                  <SelectValue placeholder="Select a method" />
                                </SelectTrigger>
                              </FormControl>
                              <SelectContent>
                                {[
                                  "GET",
                                  "POST",
                                  "PUT",
                                  "DELETE",
                                  "PATCH",
                                  "HEAD",
                                  "OPTIONS",
                                ].map((method) => (
                                  <SelectItem key={method} value={method}>
                                    <div className="flex items-center">
                                      <span>{method}</span>
                                    </div>
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />

                    {/* Expected Status Code */}
                    <FormField
                      control={form.control}
                      name="httpConfig_expectedStatusCodes"
                      render={({ field }) => {
                        const presetValues = [
                          "200-299",
                          "300-399",
                          "400-499",
                          "500-599",
                        ];
                        const currentValue = field.value || "200-299";

                        // Determine if current value is a preset or custom
                        // Determine if current value is a preset or custom

                        const handleDropdownChange = (value: string) => {
                          if (value === "custom") {
                            setIsCustomStatusCode(true);
                            // Don't clear the field, keep current value for editing
                            if (
                              !field.value ||
                              presetValues.includes(field.value)
                            ) {
                              field.onChange("200"); // Default to a single code for custom
                            }
                          } else {
                            setIsCustomStatusCode(false);
                            field.onChange(value);
                          }
                        };

                        const handleInputChange = (
                          e: React.ChangeEvent<HTMLInputElement>
                        ) => {
                          const newValue = e.target.value;
                          field.onChange(newValue);

                          // Auto-detect if the value matches a preset
                          if (presetValues.includes(newValue)) {
                            setIsCustomStatusCode(false);
                          } else if (newValue && !isCustomStatusCode) {
                            setIsCustomStatusCode(true);
                          }
                        };

                        // Determine dropdown value - ensure proper synchronization
                        const dropdownValue = isCustomStatusCode
                          ? "custom"
                          : presetValues.includes(currentValue)
                            ? currentValue
                            : "200-299";

                        return (
                          <FormItem>
                            <FormLabel>Expected Status Codes</FormLabel>
                            <div className="flex items-center space-x-2">
                              <FormControl className="flex-grow">
                                <Input
                                  placeholder="e.g., 200, 404, 500-599"
                                  value={currentValue}
                                  onChange={handleInputChange}
                                  disabled={!isCustomStatusCode}
                                  className={
                                    !isCustomStatusCode
                                      ? "bg-muted cursor-not-allowed"
                                      : ""
                                  }
                                />
                              </FormControl>
                              <Select
                                value={dropdownValue}
                                onValueChange={handleDropdownChange}
                              >
                                <SelectTrigger className="w-[180px]" aria-label="Expected status code range">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {statusCodePresets.map((preset) => (
                                    <SelectItem
                                      key={preset.value}
                                      value={preset.value}
                                    >
                                      {preset.label}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                            {/* <FormDescription>
                              {isCustomStatusCode ? "Enter specific status codes (e.g., 200, 404, 500-599)" : "Current selection: " + (statusCodePresets.find(p => p.value === currentValue)?.label || "Any 2xx (Success)")}
                            </FormDescription> */}
                            <FormMessage />
                          </FormItem>
                        );
                      }}
                    />
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4 ">
                    <FormField
                      control={form.control}
                      name="httpConfig_headers"
                      render={({ field }) => (
                        <FormItem
                          className={`${httpMethod === "POST" ||
                            httpMethod === "PUT" ||
                            httpMethod === "PATCH"
                            ? ""
                            : "md:col-span-2"
                            }`}
                        >
                          <div className="flex items-center gap-2">
                            <FormLabel>
                              HTTP Headers{" "}
                              <span className="text-xs text-muted-foreground bg-muted px-1.5 py-0.5 rounded">
                                Optional
                              </span>
                            </FormLabel>
                            <InfoPopover
                              label="About custom HTTP headers"
                              title="Custom HTTP Headers"
                              bullets={[
                                "Custom User-Agent to bypass bot detection",
                                "Accept headers for content negotiation",
                                "Custom API keys or tokens",
                              ]}
                            />
                          </div>
                          <FormControl>
                            <Textarea
                              placeholder='{ "Authorization": "Bearer ..." }'
                              {...field}
                              rows={3}
                            />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />

                    {(httpMethod === "POST" ||
                      httpMethod === "PUT" ||
                      httpMethod === "PATCH") && (
                        <FormField
                          control={form.control}
                          name="httpConfig_body"
                          render={({ field }) => (
                            <FormItem>
                              <FormLabel>HTTP Body</FormLabel>
                              <FormControl>
                                <Textarea
                                  placeholder="Request body (e.g., JSON)"
                                  {...field}
                                  rows={3}
                                />
                              </FormControl>
                              <FormMessage />
                            </FormItem>
                          )}
                        />
                      )}
                  </div>

                  {/* Authentication and Response Content Validation sections side by side */}
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mt-6">
                    {/* Authentication Section */}
                    <OptionalSection title="Authentication" description="Configure authentication credentials for protected endpoints" open={isAuthSectionOpen} onOpenChange={setIsAuthSectionOpen}>
                            <FormField
                              control={form.control}
                              name="httpConfig_authType"
                              render={({ field }) => (
                                <FormItem className="mb-4">
                                  <FormLabel>Authentication Type</FormLabel>
                                  <Select
                                    onValueChange={field.onChange}
                                    value={field.value || "none"}
                                  >
                                    <FormControl>
                                      <SelectTrigger>
                                        <SelectValue placeholder="Select authentication type" />
                                      </SelectTrigger>
                                    </FormControl>
                                    <SelectContent>
                                      <SelectItem value="none">None</SelectItem>
                                      <SelectItem value="basic">
                                        Basic Auth
                                      </SelectItem>
                                      <SelectItem value="bearer">
                                        Bearer Token
                                      </SelectItem>
                                    </SelectContent>
                                  </Select>
                                  <FormMessage />
                                </FormItem>
                              )}
                            />

                            {authType === "basic" && (
                              <div className="space-y-4 mb-4">
                                <FormField
                                  control={form.control}
                                  name="httpConfig_authUsername"
                                  render={({ field }) => (
                                    <FormItem>
                                      <FormLabel>Username</FormLabel>
                                      <FormControl>
                                        <Input
                                          placeholder="Enter username"
                                          {...field}
                                        />
                                      </FormControl>
                                      <FormMessage />
                                    </FormItem>
                                  )}
                                />
                                <CredentialField form={form} projectId={currentProject?.id} kind="password" hasStoredInline={Boolean(initialData?.httpConfig_authPassword)} />
                              </div>
                            )}

                            {authType === "bearer" && (
                              <div className="mb-4">
                                <CredentialField form={form} projectId={currentProject?.id} kind="token" hasStoredInline={Boolean(initialData?.httpConfig_authToken)} />
                              </div>
                            )}
                          </OptionalSection>

                    {/* Response Content Validation Section */}
                    <OptionalSection title="Response Content Validation" description="Validate response content by checking for specific keywords or text" open={isKeywordSectionOpen} onOpenChange={setIsKeywordSectionOpen}>
                            <FormField
                              control={form.control}
                              name="httpConfig_keywordInBody"
                              render={({ field }) => (
                                <FormItem>
                                  <FormLabel>Keyword</FormLabel>
                                  <FormControl>
                                    <Input
                                      placeholder="success"
                                      {...field}
                                      value={field.value || ""}
                                    />
                                  </FormControl>
                                  <FormMessage />
                                </FormItem>
                              )}
                            />

                            <FormField
                              control={form.control}
                              name="httpConfig_keywordShouldBePresent"
                              render={({ field }) => (
                                <FormItem>
                                  <FormLabel>Keyword Should Be</FormLabel>
                                  <FormControl>
                                    <Select
                                      onValueChange={(value) =>
                                        field.onChange(
                                          value === "true"
                                            ? true
                                            : value === "false"
                                              ? false
                                              : undefined
                                        )
                                      }
                                      value={
                                        typeof field.value === "boolean"
                                          ? field.value.toString()
                                          : "true"
                                      }
                                    >
                                      <FormControl>
                                        <SelectTrigger className="w-full">
                                          <SelectValue placeholder="Present or Absent?" />
                                        </SelectTrigger>
                                      </FormControl>
                                      <SelectContent>
                                        <SelectItem value="true">
                                          Present
                                        </SelectItem>
                                        <SelectItem value="false">
                                          Absent
                                        </SelectItem>
                                      </SelectContent>
                                    </Select>
                                  </FormControl>
                                  <FormMessage />
                                </FormItem>
                              )}
                            />
                          </OptionalSection>
                  </div>
                </div>
              )}

              {type === "website" && (
                <div className="space-y-4 pt-4">
                  {/* <h3 className="text-base font-medium">Website Check Settings</h3> */}

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {/* Expected Status Code */}
                    <FormField
                      control={form.control}
                      name="httpConfig_expectedStatusCodes"
                      render={({ field }) => {
                        const presetValues = [
                          "200-299",
                          "300-399",
                          "400-499",
                          "500-599",
                        ];
                        const currentValue = field.value || "200-299";

                        // Determine if current value is a preset or custom
                        // Determine if current value is a preset or custom

                        const handleDropdownChange = (value: string) => {
                          if (value === "custom") {
                            setIsCustomStatusCode(true);
                            // Don't clear the field, keep current value for editing
                            if (
                              !field.value ||
                              presetValues.includes(field.value)
                            ) {
                              field.onChange("200"); // Default to a single code for custom
                            }
                          } else {
                            setIsCustomStatusCode(false);
                            field.onChange(value);
                          }
                        };

                        const handleInputChange = (
                          e: React.ChangeEvent<HTMLInputElement>
                        ) => {
                          const newValue = e.target.value;
                          field.onChange(newValue);

                          // Auto-detect if the value matches a preset
                          if (presetValues.includes(newValue)) {
                            setIsCustomStatusCode(false);
                          } else if (newValue && !isCustomStatusCode) {
                            setIsCustomStatusCode(true);
                          }
                        };

                        // Determine dropdown value - ensure proper synchronization
                        const dropdownValue = isCustomStatusCode
                          ? "custom"
                          : presetValues.includes(currentValue)
                            ? currentValue
                            : "200-299";

                        return (
                          <FormItem>
                            <FormLabel>Expected Status Codes</FormLabel>
                            <div className="flex items-center space-x-2">
                              <FormControl className="flex-grow">
                                <Input
                                  placeholder="e.g., 200, 404, 500-599"
                                  value={currentValue}
                                  onChange={handleInputChange}
                                  disabled={!isCustomStatusCode}
                                  className={
                                    !isCustomStatusCode
                                      ? "bg-muted cursor-not-allowed"
                                      : ""
                                  }
                                />
                              </FormControl>
                              <Select
                                value={dropdownValue}
                                onValueChange={handleDropdownChange}
                              >
                                <SelectTrigger className="w-[180px]" aria-label="Expected status code range">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {statusCodePresets.map((preset) => (
                                    <SelectItem
                                      key={preset.value}
                                      value={preset.value}
                                    >
                                      {preset.label}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                            {/* <FormDescription>
                              {isCustomStatusCode
                                ? "Enter specific status codes (e.g., 200, 404, 500-599)"
                                : "Current selection: " +
                                (statusCodePresets.find(
                                  (p) => p.value === currentValue
                                )?.label || "Any 2xx (Success)")}
                            </FormDescription> */}
                            <FormMessage />
                          </FormItem>
                        );
                      }}
                    />

                    {/* SSL Certificate Check Section - Compact and Inline for Website.
                        A new website monitor shows it before the target is entered; only an https:// target can turn it on.
                        An already-enabled check stays visible so it can be turned off. */}
                    {(sslTargetIsHttps ||
                      form.watch("websiteConfig_enableSslCheck") ||
                      (!editMode && type === "website")) && (
                    <div className="p-3 border rounded-lg bg-muted/10">
                      <div className="space-y-3">
                        <div className="flex items-center justify-between">
                          <div className="flex items-center space-x-2">
                            <Shield className="h-4 w-4 text-green-500" />
                            <span className="text-sm font-medium">
                              SSL Check
                            </span>
                            <span className="text-xs text-muted-foreground bg-muted px-1.5 py-0.5 rounded">
                              Optional
                            </span>
                          </div>

                          <FormField
                            control={form.control}
                            name="websiteConfig_enableSslCheck"
                            render={({ field }) => (
                              <FormItem>
                                <FormControl>
                                  <Switch
                                    aria-label="SSL Check"
                                    checked={field.value}
                                    disabled={!sslTargetIsHttps && !field.value}
                                    onCheckedChange={(checked) => {
                                      field.onChange(checked);
                                    }}
                                  />
                                </FormControl>
                              </FormItem>
                            )}
                          />
                        </div>

                        {!sslTargetIsHttps && (
                          <p className="text-xs text-muted-foreground">
                            Available for https:// targets.
                          </p>
                        )}

                        {form.watch("websiteConfig_enableSslCheck") && (
                          <div className="flex items-center space-x-2 pt-2 border-t">
                            <span className="text-xs text-muted-foreground">
                              Alert in
                            </span>
                            <FormField
                              control={form.control}
                              name="websiteConfig_sslDaysUntilExpirationWarning"
                              render={({ field }) => (
                                <FormItem>
                                  <FormControl>
                                    <Input
                                      type="number"
                                      placeholder="30"
                                      className="w-16 h-7 text-xs"
                                      {...field}
                                      value={field.value || ""}
                                      onChange={(e) => {
                                        // Empty means the default; text the browser cannot parse (badInput) is reported, not replaced.
                                        const newValue = e.target.value
                                          ? parseInt(e.target.value)
                                          : e.target.validity?.badInput
                                            ? ""
                                            : 30;
                                        field.onChange(newValue);
                                      }}
                                    />
                                  </FormControl>
                                </FormItem>
                              )}
                            />
                            <span className="text-xs text-muted-foreground">
                              days
                            </span>
                          </div>
                        )}
                      </div>
                    </div>
                    )}
                  </div>

                  {/* HTTP Headers Section - Full width */}
                  <FormField
                    control={form.control}
                    name="httpConfig_headers"
                    render={({ field }) => (
                      <FormItem>
                        <div className="flex items-center gap-2">
                          <FormLabel>
                            HTTP Headers{" "}
                            <span className="text-xs text-muted-foreground bg-muted px-1.5 py-0.5 rounded">
                              Optional
                            </span>
                          </FormLabel>
                          <InfoPopover
                              label="About custom HTTP headers"
                              title="Custom HTTP Headers"
                              bullets={[
                                "Custom User-Agent to bypass bot detection",
                                "Accept headers for content negotiation",
                                "Custom API keys or tokens",
                              ]}
                            />
                        </div>
                        <FormControl>
                          <Textarea
                            placeholder='{ "User-Agent": "Custom Agent" }'
                            {...field}
                            rows={2}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  {/* Authentication and Content Validation sections side by side for Website */}
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mt-4">
                    {/* Authentication Section */}
                    <OptionalSection title="Authentication" description="Configure authentication credentials for protected websites" open={isAuthSectionOpen} onOpenChange={setIsAuthSectionOpen}>
                            <FormField
                              control={form.control}
                              name="httpConfig_authType"
                              render={({ field }) => (
                                <FormItem className="mb-4">
                                  <FormLabel>Authentication Type</FormLabel>
                                  <Select
                                    onValueChange={field.onChange}
                                    value={field.value || "none"}
                                  >
                                    <FormControl>
                                      <SelectTrigger>
                                        <SelectValue placeholder="Select authentication type" />
                                      </SelectTrigger>
                                    </FormControl>
                                    <SelectContent>
                                      <SelectItem value="none">None</SelectItem>
                                      <SelectItem value="basic">
                                        Basic Auth
                                      </SelectItem>
                                      <SelectItem value="bearer">
                                        Bearer Token
                                      </SelectItem>
                                    </SelectContent>
                                  </Select>
                                  <FormMessage />
                                </FormItem>
                              )}
                            />

                            {authType === "basic" && (
                              <div className="space-y-4 mb-4">
                                <FormField
                                  control={form.control}
                                  name="httpConfig_authUsername"
                                  render={({ field }) => (
                                    <FormItem>
                                      <FormLabel>Username</FormLabel>
                                      <FormControl>
                                        <Input
                                          placeholder="Enter username"
                                          {...field}
                                        />
                                      </FormControl>
                                      <FormMessage />
                                    </FormItem>
                                  )}
                                />
                                <CredentialField form={form} projectId={currentProject?.id} kind="password" hasStoredInline={Boolean(initialData?.httpConfig_authPassword)} />
                              </div>
                            )}

                            {authType === "bearer" && (
                              <div className="mb-4">
                                <CredentialField form={form} projectId={currentProject?.id} kind="token" hasStoredInline={Boolean(initialData?.httpConfig_authToken)} />
                              </div>
                            )}
                          </OptionalSection>

                    {/* Content Validation Section */}
                    <OptionalSection title="Content Validation" description="Check if specific text or keywords exist on your website" open={isKeywordSectionOpen} onOpenChange={setIsKeywordSectionOpen}>
                            <FormField
                              control={form.control}
                              name="httpConfig_keywordInBody"
                              render={({ field }) => (
                                <FormItem>
                                  <FormLabel>Keyword</FormLabel>
                                  <FormControl>
                                    <Input
                                      placeholder="Welcome"
                                      {...field}
                                      value={field.value || ""}
                                    />
                                  </FormControl>
                                  <FormMessage />
                                </FormItem>
                              )}
                            />

                            <FormField
                              control={form.control}
                              name="httpConfig_keywordShouldBePresent"
                              render={({ field }) => (
                                <FormItem>
                                  <FormLabel>Keyword Should Be</FormLabel>
                                  <FormControl>
                                    <Select
                                      onValueChange={(value) =>
                                        field.onChange(
                                          value === "true"
                                            ? true
                                            : value === "false"
                                              ? false
                                              : undefined
                                        )
                                      }
                                      value={
                                        typeof field.value === "boolean"
                                          ? field.value.toString()
                                          : "true"
                                      }
                                    >
                                      <FormControl>
                                        <SelectTrigger className="w-full">
                                          <SelectValue placeholder="Present or Absent?" />
                                        </SelectTrigger>
                                      </FormControl>
                                      <SelectContent>
                                        <SelectItem value="true">
                                          Present
                                        </SelectItem>
                                        <SelectItem value="false">
                                          Absent
                                        </SelectItem>
                                      </SelectContent>
                                    </Select>
                                  </FormControl>
                                  <FormMessage />
                                </FormItem>
                              )}
                            />
                          </OptionalSection>
                  </div>
                </div>
              )}

              {type === "port_check" && (
                <div className="space-y-4 pt-4">
                  {/* Port and Protocol row */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <FormField
                      control={form.control}
                      name="portConfig_port"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Port</FormLabel>
                          <FormControl>
                            <Input
                              type="number"
                              placeholder="443"
                              {...field}
                              onChange={(e) => {
                                const value = parseInt(e.target.value);
                                // Unparseable input stays empty so the schema reports it, instead of saving a guessed port.
                                field.onChange(isNaN(value) ? "" : value);
                              }}
                            />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />

                    <FormField
                      control={form.control}
                      name="portConfig_protocol"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Protocol</FormLabel>
                          <FormControl>
                            <Select
                              onValueChange={field.onChange}
                              value={field.value}
                            >
                              <FormControl>
                                <SelectTrigger>
                                  <SelectValue placeholder="Select a protocol" />
                                </SelectTrigger>
                              </FormControl>
                              <SelectContent>
                                {["tcp", "udp"].map((protocol) => (
                                  <SelectItem key={protocol} value={protocol}>
                                    <div className="flex items-center">
                                      <span>{protocol.toUpperCase()}</span>
                                    </div>
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                </div>
              )}

              <FormField
                control={form.control}
                name="tags"
                render={({ field }) => (
                  <FormItem className="space-y-2">
                    <FormLabel>Tags</FormLabel>
                    <MonitorTagsField
                      value={field.value ?? []}
                      onChange={field.onChange}
                      disabled={isSubmitting || (editMode && !loadedTags)}
                    />
                    {editMode && monitorTags.isError && !loadedTags && (
                      <p className="text-sm text-muted-foreground">Tags could not be loaded. Reload the page to change them.</p>
                    )}
                    <FormMessage />
                  </FormItem>
                )}
              />

              {whenItFails?.(
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label="Change what happens when it fails"
                  disabled={isSubmitting || creating || !canCreate}
                  onClick={() => void submitTo(onChangeAlerts, form.handleSubmit(onSubmit, () => onChangeAlerts?.({ formData: { ...form.getValues(), agentTest } })))}
                >
                  Change
                </Button>,
                agentTest,
              )}

              <div className="flex flex-wrap justify-end gap-x-2 gap-y-3 sm:gap-x-4">
                <Button
                  type="button"
                  variant="outline"
                  onClick={onCancel || (() => router.push("/monitors"))}
                  disabled={isSubmitting || creating}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant={onCreate ? "outline" : "default"}
                  className={cn("flex items-center", onCreate && "max-sm:grow")}
                  disabled={
                    isSubmitting ||
                    creating ||
                    (editMode && !hasAnyConfigChanged()) ||
                    (!editMode && !canCreate)
                  }
                >
                  {isSubmitting ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : (
                    !hideAlerts && <SaveIcon className="mr-2 h-4 w-4" />
                  )}
                  {hideAlerts
                    ? (nextStepLabel ?? "Next: Location Settings")
                    : type === "mcp_server"
                      ? "Save and test"
                      : editMode
                        ? "Update Monitor"
                        : "Create"}
                </Button>
                {onCreate && (
                  <Button
                    type="button"
                    className="max-sm:w-full"
                    disabled={isSubmitting || creating || createDisabled || !canCreate}
                    onClick={() => void submitTo(onCreate, submitForm)}
                  >
                    {creating ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <SaveIcon className="mr-2 h-4 w-4" />}
                    {creating ? "Creating..." : "Create monitor"}
                  </Button>
                )}
              </div>
            </form>
          </Form>
        </CardContent>
      </Card>
    </div>
  );
}
