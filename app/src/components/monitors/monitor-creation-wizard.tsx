"use client";

import { monitorTypes } from "@/components/monitors/data";
import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { MonitorForm } from "./monitor-form";
import { draftForHandoff, draftForUiType } from "./monitor-prefill";
import { channelsOptional } from "@/lib/incident-settings";
import { AlertSettings } from "@/components/alerts/alert-settings";
import { LocationConfigSection } from "./location-config-section";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useSearchParams, useRouter } from "next/navigation";
import { toast } from "sonner";
import { MonitorType, AlertConfig } from "@/db/schema";
import { FormValues } from "./monitor-form";
import { DEFAULT_LOCATION_CONFIG } from "@/lib/location-service";
import type { LocationConfig } from "@/lib/location-service";
import { useAppConfig } from "@/hooks/use-app-config";
import { useAvailableLocations } from "@/hooks/use-locations";
import { useQueryClient } from "@tanstack/react-query";
import { invalidateMonitorCaches } from "./monitor-actions";
import { Loader2, SaveIcon } from "lucide-react";
import { presetFailureThreshold } from "./ai-endpoint-fields";
import { rememberCreatedPingUrl } from "./heartbeat-ping-url-panel";
import { hasWarningOn } from "@/lib/alerts/warning-kinds";
import { useHydrated } from "@/hooks/use-hydrated";
import { useOpenedProjectId } from "@/hooks/use-project-context";
import { PROJECT_HEADER } from "@/lib/project-header";
import { SupercheckLoading } from "@/components/shared/supercheck-loading";
import { useSaveMonitorTags } from "@/hooks/use-tags";
import { track } from "@/lib/analytics/track";

type WizardStep = "monitor" | "location" | "alerts";

// Drafts are per project, so a draft from another project never seeds this one.
const storageKeys = (projectId: string | undefined) => ({
  MONITOR_DATA: `monitor-draft-data:${projectId}`,
  API_DATA: `monitor-draft-api:${projectId}`,
  LOCATION: `monitor-draft-location:${projectId}`,
  ALERT: `monitor-draft-alert:${projectId}`,
});

/**
 * The wizard starts from a draft in sessionStorage and from saved locations, neither of which the server has,
 * so it renders only after hydration; the server HTML and the first client render show the same loader (#418).
 */
export function MonitorCreationWizard() {
  const hydrated = useHydrated();
  if (!hydrated) {
    return (
      <div className="flex min-h-[400px] items-center justify-center">
        <SupercheckLoading size="md" message="Loading monitor wizard..." />
      </div>
    );
  }
  return <MonitorCreationWizardContent />;
}

function MonitorCreationWizardContent() {
  const openedProjectId = useOpenedProjectId();
  const STORAGE_KEYS = useMemo(() => storageKeys(openedProjectId), [openedProjectId]);
  const router = useRouter();
  const queryClient = useQueryClient();
  const saveMonitorTags = useSaveMonitorTags();
  const searchParams = useSearchParams();
  const stepFromUrl = searchParams?.get("wizardStep") as WizardStep | null;
  // A heartbeat runs nowhere: no location step, and its alert defaults differ (spec 4.5).
  const isHeartbeat = searchParams?.get("type") === "heartbeat";
  // The AI Endpoint Monitor is a UI type only: it is saved as an http_request monitor with the AI preset.
  const isAiEndpoint = searchParams?.get("type") === "ai_endpoint";
  // Alert defaults differ by type (heartbeat pins sev2), so a draft for one type never seeds another.
  const alertDraftKey = `${STORAGE_KEYS.ALERT}:${searchParams?.get("type") || "http_request"}`;
  const { maxMonitorNotificationChannels } = useAppConfig();

  // Check if multiple locations are available — skip location step when only one
  const { locations: dynamicLocations, isLoading: locationsLoading } =
    useAvailableLocations();
  const hasMultipleLocations = dynamicLocations.length > 1;

  // Track if component is mounted to avoid state updates after unmount
  const isMountedRef = useRef(true);
  // Track if we're in the process of creating a monitor (to skip cleanup)
  const isCreatingRef = useRef(false);

  // Restore draft data from sessionStorage - wrapped in useCallback for stability
  const getInitialMonitorData = useCallback(() => {
    if (typeof window !== "undefined") {
      const saved = sessionStorage.getItem(STORAGE_KEYS.MONITOR_DATA);
      if (saved) {
        try {
          // An explicit hand-off ("Monitor this") wins over an older draft for another target.
          const handoff = draftForHandoff(JSON.parse(saved), searchParams?.get("url"));
          // AI Endpoint and HTTP share the stored type; drop a draft made for the other one.
          const wantsAi = searchParams?.get("type") === "ai_endpoint";
          const draft = draftForUiType(handoff, wantsAi);
          if (!draft) sessionStorage.removeItem(STORAGE_KEYS.MONITOR_DATA);
          return draft;
        } catch {
          return undefined;
        }
      }
    }
    return undefined;
  }, [searchParams, STORAGE_KEYS]);

  const getInitialApiData = useCallback(() => {
    if (typeof window !== "undefined") {
      const saved = sessionStorage.getItem(STORAGE_KEYS.API_DATA);
      if (saved) {
        try {
          return JSON.parse(saved);
        } catch {
          return undefined;
        }
      }
    }
    return undefined;
  }, [STORAGE_KEYS]);

  const getInitialLocationConfig = useCallback(() => {
    if (typeof window !== "undefined") {
      const saved = sessionStorage.getItem(STORAGE_KEYS.LOCATION);
      if (saved) {
        try {
          return JSON.parse(saved);
        } catch {
          return DEFAULT_LOCATION_CONFIG;
        }
      }
    }
    return DEFAULT_LOCATION_CONFIG;
  }, [STORAGE_KEYS]);

  const getInitialAlertConfig = useCallback((): AlertConfig => {
    if (typeof window !== "undefined") {
      const saved = sessionStorage.getItem(alertDraftKey);
      if (saved) {
        try {
          return JSON.parse(saved);
        } catch {
          // Return default config on parse error
        }
      }
    }
    return {
      enabled: false,
      notificationProviders: [],
      alertOnFailure: true,
      alertOnRecovery: true,
      alertOnSslExpiration: false,
      failureThreshold: 1,
      recoveryThreshold: 1,
      ...(isHeartbeat && {
        incidentEnabled: true,
        incidentSeverity: "sev2" as const,
        autoResolveIncident: true,
        warnings: { heartbeat_late: false },
      }),
    };
  }, [isHeartbeat, alertDraftKey]);

  // Restore the monitor draft and its API payload together: when the draft is dropped (another UI type
  // or another hand-off target), its payload goes too and the wizard starts at the monitor step.
  const [initialDraft] = useState(() => {
    const monitor = getInitialMonitorData();
    if (!monitor && typeof window !== "undefined") sessionStorage.removeItem(STORAGE_KEYS.API_DATA);
    return { monitor, api: monitor ? getInitialApiData() : undefined };
  });
  // Same initial step on server and client (sessionStorage is client-only); Create sends a step
  // without a restored payload back to the monitor step.
  const [currentStep, setCurrentStep] = useState<WizardStep>(stepFromUrl || "monitor");
  const [monitorData, setMonitorData] = useState<FormValues | undefined>(initialDraft.monitor);
  const [apiData, setApiData] = useState<Record<string, unknown> | undefined>(initialDraft.api);
  const [locationConfig, setLocationConfig] = useState<LocationConfig>(
    getInitialLocationConfig
  );
  const [alertConfig, setAlertConfig] = useState<AlertConfig>(
    getInitialAlertConfig
  );
  const [isCreating, setIsCreating] = useState(false);
  // Restored wizard state (sessionStorage) already carries the preset default, so it is not applied again.
  // MCP monitors start with a 2-failure threshold and sev2 incidents; applied once, later edits are never overwritten.
  const mcpDefaultsAppliedRef = useRef((monitorData as { type?: string } | undefined)?.type === "mcp_server");
  const presetThresholdAppliedRef = useRef((monitorData as { preset?: string } | undefined)?.preset === "ai_endpoint");

  // Cleanup on unmount - only if not creating
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Persist data to sessionStorage with debounce
  useEffect(() => {
    if (typeof window === "undefined" || !isMountedRef.current) return;

    const timeoutId = setTimeout(() => {
      if (monitorData) {
        sessionStorage.setItem(
          STORAGE_KEYS.MONITOR_DATA,
          JSON.stringify(monitorData)
        );
      }
    }, 300);

    return () => clearTimeout(timeoutId);
  }, [monitorData, STORAGE_KEYS]);

  useEffect(() => {
    if (typeof window === "undefined" || !isMountedRef.current) return;

    const timeoutId = setTimeout(() => {
      if (apiData) {
        sessionStorage.setItem(STORAGE_KEYS.API_DATA, JSON.stringify(apiData));
      }
    }, 300);

    return () => clearTimeout(timeoutId);
  }, [apiData, STORAGE_KEYS]);

  useEffect(() => {
    if (typeof window === "undefined" || !isMountedRef.current) return;

    const timeoutId = setTimeout(() => {
      sessionStorage.setItem(
        STORAGE_KEYS.LOCATION,
        JSON.stringify(locationConfig)
      );
    }, 300);

    return () => clearTimeout(timeoutId);
  }, [locationConfig, STORAGE_KEYS]);

  useEffect(() => {
    if (typeof window === "undefined" || !isMountedRef.current) return;

    const timeoutId = setTimeout(() => {
      sessionStorage.setItem(alertDraftKey, JSON.stringify(alertConfig));
    }, 300);

    return () => clearTimeout(timeoutId);
  }, [alertConfig, alertDraftKey]);

  // Sync URL with current step
  useEffect(() => {
    // Skip location step if only 1 location is available.
    // Wait until locations have loaded to avoid premature skip.
    if (
      currentStep === "location" &&
      !locationsLoading &&
      !hasMultipleLocations
    ) {
      const timeoutId = window.setTimeout(() => {
        setCurrentStep("alerts");
      }, 0);
      return () => clearTimeout(timeoutId);
    }
    const params = new URLSearchParams(window.location.search);
    if (currentStep === "monitor") {
      params.delete("wizardStep");
    } else {
      params.set("wizardStep", currentStep);
    }
    const newUrl = params.toString()
      ? `?${params.toString()}`
      : window.location.pathname;
    router.replace(newUrl, { scroll: false });
  }, [currentStep, locationsLoading, hasMultipleLocations, router]);

  // Clear draft data
  const clearDraft = useCallback(() => {
    if (typeof window !== "undefined") {
      sessionStorage.removeItem(STORAGE_KEYS.MONITOR_DATA);
      sessionStorage.removeItem(STORAGE_KEYS.API_DATA);
      sessionStorage.removeItem(STORAGE_KEYS.LOCATION);
      sessionStorage.removeItem(alertDraftKey);
    }
  }, [alertDraftKey, STORAGE_KEYS]);

  // Get monitor type from URL for dynamic title
  const urlType = searchParams?.get("type") || "http_request";
  const validTypes: MonitorType[] = [
    "http_request",
    "website",
    "ping_host",
    "port_check",
    "synthetic_test",
    "mcp_server",
    "heartbeat",
  ];
  const type = validTypes.includes(urlType as MonitorType)
    ? (urlType as MonitorType)
    : "http_request";
  // Same label as the monitor type picker and breadcrumbs (e.g. "HTTP Monitor")
  const typeTitle =
    monitorTypes.find((monitorType) => monitorType.value === (isAiEndpoint ? "ai_endpoint" : type))?.label ??
    "Monitor";

  // Don't clear monitor data when URL changes - preserve form state
  // This was causing the form to lose data when navigating between pages

  const handleMonitorNext = (data: Record<string, unknown>) => {
    // Extract form data and API data from the passed object
    const { formData, apiData: monitorApiData } = data as {
      formData: FormValues;
      apiData: Record<string, unknown>;
    };

    // Store the form data for state persistence and API data for creation
    setMonitorData(formData);
    setApiData(monitorApiData);

    const preset = presetFailureThreshold({
      aiPreset: (formData as { preset?: string }).preset === "ai_endpoint",
      applied: presetThresholdAppliedRef.current,
      threshold: alertConfig.failureThreshold,
    });
    presetThresholdAppliedRef.current = preset.applied;
    if (preset.threshold !== alertConfig.failureThreshold) setAlertConfig({ ...alertConfig, failureThreshold: preset.threshold });

    if (formData.type === "mcp_server" && !mcpDefaultsAppliedRef.current) {
      mcpDefaultsAppliedRef.current = true;
      setAlertConfig((current) => ({
        ...current,
        failureThreshold: current.failureThreshold === 1 ? 2 : current.failureThreshold,
        incidentEnabled: current.incidentEnabled ?? true,
        incidentSeverity: current.incidentSeverity ?? "sev2",
      }));
    }

    if (formData.type === "heartbeat") {
      setCurrentStep("alerts");
      return;
    }

    // When skipping the location step (single location), auto-set the
    // locationConfig to the actual available location. DEFAULT_LOCATION_CONFIG
    // has an empty locations array; this ensures the DB config contains the
    // real location code for the single-location case.
    if (!locationsLoading && !hasMultipleLocations && dynamicLocations.length === 1) {
      setLocationConfig({
        enabled: false,
        locations: [dynamicLocations[0].code],
        threshold: 50,
        strategy: "majority",
      });
    }

    setCurrentStep(
      locationsLoading || hasMultipleLocations ? "location" : "alerts"
    );
  };

  const handleLocationNext = () => {
    setCurrentStep("alerts");
  };

  const handleBackFromLocation = () => {
    setCurrentStep("monitor");
  };

  const handleBackFromAlerts = () => {
    setCurrentStep(hasMultipleLocations && !isHeartbeat ? "location" : "monitor");
  };

  const handleCancel = () => {
    router.push("/monitors");
  };

  const handleCreateMonitor = async () => {
    // Prevent multiple submissions
    if (isCreating) return;
    setIsCreating(true);

    // Mark that we're creating to prevent premature cleanup
    isCreatingRef.current = true;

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
        isCreatingRef.current = false;
        setIsCreating(false);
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
        isCreatingRef.current = false;
        setIsCreating(false);
        return;
      }

      // Check if at least one alert type is selected
      const alertTypesSelected = [
        alertConfig.alertOnFailure,
        alertConfig.alertOnRecovery,
        alertConfig.alertOnSslExpiration,
        hasWarningOn(monitorData?.type || type, alertConfig.warnings),
      ].some(Boolean);

      if (!alertTypesSelected) {
        toast.error("Validation Error", {
          description:
            "At least one alert type must be selected when alerts are enabled",
        });
        isCreatingRef.current = false;
        setIsCreating(false);
        return;
      }
    }

    if (!apiData) {
      // The restored draft was dropped (other UI type or hand-off): never post another monitor's payload.
      toast.error("Fill in the monitor details first");
      isCreatingRef.current = false;
      setIsCreating(false);
      setCurrentStep("monitor");
      return;
    }

    try {
      // Include location config in the monitor config
      const configWithLocation = {
        ...(apiData?.config || {}),
        ...(isHeartbeat ? {} : { locationConfig }),
      };

      const finalData = {
        ...apiData,
        config: configWithLocation,
        alertConfig: alertConfig,
      };

      // Create monitor via API
      const response = await fetch("/api/monitors", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(openedProjectId ? { [PROJECT_HEADER]: openedProjectId } : {}),
        },
        body: JSON.stringify(finalData),
      });

      if (response.ok) {
        const result = await response.json();
        toast.success("Monitor created successfully");
        track("check_created", { kind: "monitor" });
        // The full ping URL is returned once, on create; the detail page shows it without a reveal.
        rememberCreatedPingUrl(result.id, result.heartbeat?.pingUrl);

        try {
          await saveMonitorTags.mutateAsync({ monitorId: result.id, from: [], to: (monitorData?.tags ?? []).map((tag) => tag.id) });
        } catch (error) {
          toast.error("Monitor created, but its tags could not be saved", {
            description: error instanceof Error ? error.message : undefined,
          });
        }

        // Clear draft data
        clearDraft();

        // Invalidate Monitors cache to ensure fresh data on monitors page
        invalidateMonitorCaches(queryClient, result.id);

        // Redirect to monitor details page using router
        router.push(`/monitors/${result.id}`);
      } else {
        const errorData = await response.json();
        console.error("Failed to create monitor:", errorData);

        // Show error as toast
        toast.error("Failed to create monitor", {
          description: (typeof errorData.details === "string" && errorData.details) || errorData.error || "An unknown error occurred",
        });
        isCreatingRef.current = false;
        setIsCreating(false);
      }
    } catch (error) {
      console.error("Failed to create monitor:", error);

      // Show error as toast
      toast.error("Failed to create monitor", {
        description:
          error instanceof Error ? error.message : "An unknown error occurred",
      });
      isCreatingRef.current = false;
      setIsCreating(false);
    }
  };

  // Step 1: Monitor Configuration
  if (currentStep === "monitor") {
    return (
      <div className="flex flex-1 flex-col">
        <MonitorForm
          onSave={handleMonitorNext}
          onCancel={handleCancel}
          hideAlerts={true}
          nextStepLabel={hasMultipleLocations && !isHeartbeat ? "Next: Location Settings" : "Next: Alert Settings"}
          monitorType={type as MonitorType}
          aiEndpoint={isAiEndpoint}
          title={typeTitle}
          description="Configure a new uptime monitor"
          // Pass monitorData to preserve state when navigating back
          initialData={monitorData}
        />
      </div>
    );
  }

  // Step 2: Location Configuration
  if (currentStep === "location") {
    return (
      <div className="flex flex-1 flex-col p-4">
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
              monitorType={monitorData?.type || type}
            />
            <div className="flex justify-end gap-4 pt-4">
              <Button variant="outline" onClick={handleBackFromLocation}>
                Back
              </Button>
              <Button onClick={handleLocationNext}>Next: Alert Settings</Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  // Step 3: Alert Configuration
  return (
    <div className="flex flex-1 flex-col p-4">
      <Card className="flex-1">
        <CardHeader>
          <CardTitle>
            Alert Settings{" "}
            <span className="text-xs text-muted-foreground bg-muted px-1.5 py-0.5 rounded">
              Optional
            </span>
          </CardTitle>
          <CardDescription>
            Configure notifications for this monitor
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
                customMessage: config.customMessage,
              incidentEnabled: config.incidentEnabled,
              incidentSeverity: config.incidentSeverity,
              autoResolveIncident: config.autoResolveIncident,
              runbookUrl: config.runbookUrl,
              warnings: config.warnings,
              })
            }
            context="monitor"
            monitorType={monitorData?.type || type}
            aiEndpoint={(monitorData as { preset?: string } | undefined)?.preset === "ai_endpoint"}
            sslCheckEnabled={
              monitorData?.type === "website" &&
              !!monitorData?.websiteConfig_enableSslCheck
            }
          />
          <div className="flex justify-end gap-4 pt-4">
            <Button variant="outline" onClick={handleBackFromAlerts} disabled={isCreating}>
              Back
            </Button>
            <Button onClick={handleCreateMonitor} disabled={isCreating}>
              {isCreating ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <SaveIcon className="mr-2 h-4 w-4" />
              )}
              {isCreating ? (type === "mcp_server" ? "Saving..." : "Creating...") : type === "mcp_server" ? "Save and test" : "Create Monitor"}
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
