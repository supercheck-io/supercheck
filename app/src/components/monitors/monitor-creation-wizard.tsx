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
import { DEFAULT_LOCATION_CONFIG, withoutGoneLocations } from "@/lib/location-service";
import type { LocationConfig } from "@/lib/location-service";
import { useAppConfig } from "@/hooks/use-app-config";
import { useAvailableLocations } from "@/hooks/use-locations";
import { useQueryClient } from "@tanstack/react-query";
import { invalidateMonitorCaches } from "./monitor-actions";
import { Loader2, SaveIcon } from "lucide-react";
import { newMonitorFailureThreshold } from "@/lib/alert-thresholds";
import { rememberCreatedPingUrl } from "./heartbeat-ping-url-panel";
import { hasWarningOn } from "@/lib/alerts/warning-kinds";
import { WhenItFails } from "@/components/alerts/when-it-fails";
import { emailChannel } from "@/components/first-run/first-monitor";
import { useNotificationProviders } from "@/hooks/use-alerts";
import { canConfigureOnCall, canCreateNotifications } from "@/lib/rbac/client-permissions";
import { normalizeRole } from "@/lib/rbac/role-normalizer";
import { useSession } from "@/utils/auth-client";
import { useHydrated } from "@/hooks/use-hydrated";
import { useDraftScope } from "@/hooks/use-draft-scope";
import { useOpenedProjectId, useProjectContext } from "@/hooks/use-project-context";
import { PROJECT_HEADER } from "@/lib/project-header";
import { SupercheckLoading } from "@/components/shared/supercheck-loading";
import { useSaveMonitorTags } from "@/hooks/use-tags";
import { track } from "@/lib/analytics/track";

type WizardStep = "monitor" | "location" | "alerts";

/** Without a threshold or severity, that one was not changed and follows the defaults; a null severity is a chosen "Auto". */
type AlertEdit = Omit<AlertConfig, "failureThreshold" | "incidentSeverity"> & {
  failureThreshold?: number;
  incidentSeverity?: AlertConfig["incidentSeverity"] | null;
};

// Drafts are per project, so a draft from another project never seeds this one.
const storageKeys = (scope: string | undefined) => ({
  MONITOR_DATA: `monitor-draft-data:${scope}`,
  API_DATA: `monitor-draft-api:${scope}`,
  LOCATION: `monitor-draft-location:${scope}`,
  ALERT: `monitor-draft-alert:${scope}`,
});

/**
 * The wizard starts from a draft in sessionStorage and from saved locations, neither of which the server has,
 * so it renders only after hydration; the server HTML and the first client render show the same loader (#418).
 */
// shortcut: can go once no tab is left open from before 1.9.0.
/** Before alerts started on, the form stored its switched-off default without anyone choosing it: every type, MCP server, heartbeat. */
const OLD_DEFAULT = { enabled: false, notificationProviders: [], alertOnFailure: true, alertOnRecovery: true, alertOnSslExpiration: false };
const OLD_DEFAULTS = [
  { ...OLD_DEFAULT, failureThreshold: 2, recoveryThreshold: 1 },
  { ...OLD_DEFAULT, failureThreshold: 2, recoveryThreshold: 1, incidentEnabled: true, incidentSeverity: "sev2" },
  { ...OLD_DEFAULT, failureThreshold: 1, recoveryThreshold: 1, incidentEnabled: true, incidentSeverity: "sev2", autoResolveIncident: true, warnings: { heartbeat_late: false } },
].map((config) => JSON.stringify(config));

export function MonitorCreationWizard() {
  const hydrated = useHydrated();
  const searchParams = useSearchParams();
  const type = searchParams?.get("type") || "http_request";
  if (!hydrated) {
    return (
      <div className="flex min-h-[400px] items-center justify-center">
        <SupercheckLoading size="md" message="Loading monitor wizard..." />
      </div>
    );
  }
  // The Create menu and the browser history can switch the type or the handed-over test while the wizard is open: start over.
  return <MonitorCreationWizardContent key={`${type}:${searchParams?.get("fromTest") ?? ""}`} />;
}

function MonitorCreationWizardContent() {
  const openedProjectId = useOpenedProjectId();
  const draftScope = useDraftScope();
  const STORAGE_KEYS = useMemo(() => storageKeys(draftScope), [draftScope]);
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
          const handoff = draftForHandoff(JSON.parse(saved), searchParams?.get("url"), searchParams?.get("fromTest"));
          const draft = draftForUiType(handoff, searchParams?.get("type") || "http_request");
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

  const getInitialAlertEdit = useCallback((): AlertEdit | null => {
    if (typeof window !== "undefined") {
      const saved = sessionStorage.getItem(alertDraftKey);
      if (saved) {
        try {
          const { edited, ...draft } = JSON.parse(saved) as AlertEdit & { edited?: boolean };
          return edited || !OLD_DEFAULTS.includes(saved) ? draft : null;
        } catch {
          // Start from the defaults
        }
      }
    }
    return null;
  }, [alertDraftKey]);

  // Restore the monitor draft and its API payload together: when the draft is dropped (another UI type
  // or another hand-off target), its payload goes too and the wizard starts at the monitor step.
  const [initialDraft] = useState(() => {
    const saved = typeof window !== "undefined" && sessionStorage.getItem(STORAGE_KEYS.MONITOR_DATA) !== null;
    const monitor = getInitialMonitorData();
    if (!monitor && typeof window !== "undefined") {
      sessionStorage.removeItem(STORAGE_KEYS.API_DATA);
      sessionStorage.removeItem(STORAGE_KEYS.LOCATION);
      if (saved) sessionStorage.removeItem(alertDraftKey);
    }
    return { monitor, api: monitor ? getInitialApiData() : undefined, dropped: saved && !monitor };
  });
  const [currentStep, setCurrentStep] = useState<WizardStep>((!initialDraft.dropped && stepFromUrl) || "monitor");
  const [monitorData, setMonitorData] = useState<FormValues | undefined>(initialDraft.monitor);
  const [apiData, setApiData] = useState<Record<string, unknown> | undefined>(initialDraft.api);
  const [locationConfig, setLocationConfig] = useState<LocationConfig>(
    getInitialLocationConfig
  );
  // Null until someone changes the alert step: until then the defaults follow the channels of the project.
  const [alertEdit, setAlertEdit] = useState<AlertEdit | null>(getInitialAlertEdit);
  const { providers, isLoading: channelsLoading, isFetching: channelsFetching, isFetchedAfterMount: channelsFetched, error: channelsError, invalidate: refreshChannels } = useNotificationProviders();
  const { currentProject } = useProjectContext();
  const mayAddChannel = canCreateNotifications(normalizeRole(currentProject?.userRole));
  const session = useSession();
  const myEmail = session.data?.user?.email;
  // An empty list can be an old copy: someone may have added a channel since.
  const channelsState = channelsLoading || (!providers.length && channelsFetching) || (!channelsError && !providers.length && mayAddChannel && session.isPending) ? "loading" as const : channelsError ? "failed" as const : "ready" as const;
  const isMcp = searchParams?.get("type") === "mcp_server";
  /** Off for an http:// target, although the switch may still be on. */
  const sslChecked = (form: FormValues | undefined, payload: Record<string, unknown> | undefined) =>
    form?.type === "website" && Boolean(form.websiteConfig_enableSslCheck) && (payload?.config as { enableSslCheck?: boolean } | undefined)?.enableSslCheck !== false;
  /** The form adds this to its values: an agent test replies slowly and unevenly, so its defaults are milder. */
  const onAgentTest = (form: FormValues | undefined) => Boolean((form as { agentTest?: boolean } | undefined)?.agentTest);
  const alertConfigFor = (form: FormValues | undefined, payload: Record<string, unknown> | undefined, agentTest = onAgentTest(form)): AlertConfig => {
    const defaults: AlertConfig = {
      enabled: true,
      notificationProviders: providers.filter((channel) => channel.isEnabled && !(channel as { configUnavailable?: boolean }).configUnavailable).slice(0, maxMonitorNotificationChannels).map(({ id }) => id),
      alertOnFailure: true,
      alertOnRecovery: true,
      alertOnSslExpiration: false,
      failureThreshold: agentTest ? 3 : newMonitorFailureThreshold(isHeartbeat ? "heartbeat" : ""),
      recoveryThreshold: 1,
      ...(agentTest && { incidentSeverity: "sev3" as const }),
      // Left out for the other types: switching their alerts off then also stops the incident.
      ...((isHeartbeat || isMcp) && { incidentEnabled: true, incidentSeverity: "sev2" as const }),
      ...(isHeartbeat && { autoResolveIncident: true, warnings: { heartbeat_late: false } }),
    };
    return {
      ...(alertEdit ? {
        ...alertEdit,
        failureThreshold: alertEdit.failureThreshold ?? defaults.failureThreshold,
        incidentSeverity: alertEdit.incidentSeverity === undefined ? defaults.incidentSeverity : alertEdit.incidentSeverity ?? undefined,
      } : defaults),
      // Follows the SSL check that is saved, also when the alert step was never opened.
      ...(form?.type === "website" && { alertOnSslExpiration: sslChecked(form, payload) }),
    };
  };
  const alertConfig = alertConfigFor(monitorData, apiData);
  // The first channel of the project is made when the monitor is saved, and only when the form names it.
  const newEmail = channelsState === "ready" && !providers.length && mayAddChannel && alertConfig.enabled && alertConfig.alertOnFailure ? myEmail : undefined;
  // Never save as "nobody is told" only because the list could not be read.
  const channelsUnknown = channelsState === "loading" || (channelsState === "failed" && alertConfig.enabled && !alertConfig.notificationProviders?.length);
  const [isCreating, setIsCreating] = useState(false);
  // A draft timer still running must not bring a created or cancelled monitor back.
  const isFinishedRef = useRef(false);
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
      if (isFinishedRef.current) return;
      if (monitorData) {
        sessionStorage.setItem(
          STORAGE_KEYS.MONITOR_DATA,
          // The test it started from, so a refresh keeps the draft after another test is picked.
          JSON.stringify({ ...monitorData, fromTest: searchParams?.get("fromTest") ?? undefined, handoffUrl: searchParams?.get("url") ?? undefined })
        );
      }
    }, 300);

    return () => clearTimeout(timeoutId);
  }, [monitorData, searchParams, STORAGE_KEYS]);

  useEffect(() => {
    if (typeof window === "undefined" || !isMountedRef.current) return;

    const timeoutId = setTimeout(() => {
      if (isFinishedRef.current) return;
      if (apiData) {
        sessionStorage.setItem(STORAGE_KEYS.API_DATA, JSON.stringify(apiData));
      }
    }, 300);

    return () => clearTimeout(timeoutId);
  }, [apiData, STORAGE_KEYS]);

  useEffect(() => {
    if (typeof window === "undefined" || !isMountedRef.current) return;

    const timeoutId = setTimeout(() => {
      if (isFinishedRef.current) return;
      sessionStorage.setItem(
        STORAGE_KEYS.LOCATION,
        JSON.stringify(locationConfig)
      );
    }, 300);

    return () => clearTimeout(timeoutId);
  }, [locationConfig, STORAGE_KEYS]);

  useEffect(() => {
    if (typeof window === "undefined" || !isMountedRef.current || !alertEdit) return;

    const timeoutId = setTimeout(() => {
      if (isFinishedRef.current) return;
      sessionStorage.setItem(alertDraftKey, JSON.stringify({ ...alertEdit, edited: true }));
    }, 300);

    return () => clearTimeout(timeoutId);
  }, [alertEdit, alertDraftKey]);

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

  // The location step is skipped when there is one location. DEFAULT_LOCATION_CONFIG has an empty locations
  // array, so the config then names the real one.
  const locationsToSave = (): LocationConfig =>
    !locationsLoading && dynamicLocations.length === 1
      ? { enabled: false, locations: [dynamicLocations[0].code], threshold: 50, strategy: "majority" }
      : locationsLoading ? locationConfig : withoutGoneLocations(locationConfig, dynamicLocations.map(({ code }) => code));

  /** From the first step: straight to the alerts, also when the form is not finished. */
  const handleChangeAlerts = (data: Record<string, unknown>) => {
    setMonitorData(data.formData as FormValues);
    // Never keep the payload of an earlier, valid version.
    setApiData(data.apiData as Record<string, unknown> | undefined);
    if (!data.apiData) sessionStorage.removeItem(STORAGE_KEYS.API_DATA);
    if (!isHeartbeat) setLocationConfig(locationsToSave());
    setCurrentStep("alerts");
  };

  /** A reload of the first step. The payload of an earlier, valid version goes, as in handleChangeAlerts. */
  const keepTyped = (formData: FormValues) => {
    if (isFinishedRef.current) return;
    sessionStorage.setItem(STORAGE_KEYS.MONITOR_DATA, JSON.stringify({ ...formData, fromTest: searchParams?.get("fromTest") ?? undefined, handoffUrl: searchParams?.get("url") ?? undefined }));
    sessionStorage.removeItem(STORAGE_KEYS.API_DATA);
  };

  const handleCreateNow = (data: Record<string, unknown>) => {
    const { formData, apiData: payload } = data as { formData: FormValues; apiData: Record<string, unknown> };
    setMonitorData(formData);
    setApiData(payload);
    void createMonitor(formData, payload, locationsToSave());
  };

  const handleMonitorNext = (data: Record<string, unknown>) => {
    // Extract form data and API data from the passed object
    const { formData, apiData: monitorApiData } = data as {
      formData: FormValues;
      apiData: Record<string, unknown>;
    };

    // Store the form data for state persistence and API data for creation
    setMonitorData(formData);
    setApiData(monitorApiData);

    if (formData.type === "heartbeat") {
      setCurrentStep("alerts");
      return;
    }

    setLocationConfig(locationsToSave());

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
    isFinishedRef.current = true;
    clearDraft();
    router.push("/monitors");
  };

  const createMonitor = async (
    monitorData: FormValues | undefined,
    apiData: Record<string, unknown> | undefined,
    locationConfig: LocationConfig,
  ) => {
    const alertConfig = alertConfigFor(monitorData, apiData);
    // Prevent multiple submissions
    if (isCreatingRef.current) return;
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
        !newEmail &&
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
      if (newEmail && openedProjectId) {
        const channelId = await emailChannel(openedProjectId, newEmail);
        alertConfig.notificationProviders = [channelId];
        // A second try after a failure keeps using it.
        if (alertEdit) setAlertEdit({ ...alertEdit, notificationProviders: [channelId] });
        void refreshChannels();
      }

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
        isFinishedRef.current = true;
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
          onCreate={handleCreateNow}
          onChangeAlerts={handleChangeAlerts}
          onKeep={keepTyped}
          wizardLocations={locationsToSave()}
          creating={isCreating}
          createDisabled={channelsUnknown || (locationsLoading && !isHeartbeat)}
          whenItFails={(change, agentTest) => (
            <WhenItFails config={alertConfigFor(monitorData, apiData, agentTest)} channels={providers} state={channelsState} newEmail={newEmail} mayNotAddChannel={!mayAddChannel} canConfigureOnCall={canConfigureOnCall(normalizeRole(currentProject?.userRole))} action={change} />
          )}
          onCancel={handleCancel}
          hideAlerts={true}
          // "When it fails" already leads to the alerts, so without a location step this is the only step.
          nextStepLabel={(locationsLoading || hasMultipleLocations) && !isHeartbeat ? "Next: location settings" : null}
          monitorType={type as MonitorType}
          aiEndpoint={isAiEndpoint}
          title={typeTitle}
          description={type === "website" ? "Check a page and get told when it is down" : "Get told when it fails"}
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
              Location settings{" "}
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
              <Button onClick={handleLocationNext}>Next: alert settings</Button>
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
            Alert settings{" "}
            <span className="text-xs text-muted-foreground bg-muted px-1.5 py-0.5 rounded">
              Optional
            </span>
          </CardTitle>
          <CardDescription>
            Configure notifications for this monitor
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* Stays open while the list is read again after a channel was added here. */}
          {channelsState === "loading" && !channelsFetched ? (
            // An edit made before the channels are known would save none of them.
            <p role="status" className="flex min-h-40 items-center justify-center gap-2 text-sm text-muted-foreground"><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />Loading your channels...</p>
          ) : channelsState === "failed" && !providers.length ? null : (
          <AlertSettings
            value={alertConfig}
            onChange={(config) =>
              setAlertEdit({
                enabled: config.enabled,
                notificationProviders: config.notificationProviders,
                alertOnFailure: config.alertOnFailure,
                alertOnRecovery: config.alertOnRecovery || false,
                alertOnSslExpiration: config.alertOnSslExpiration || false,
                failureThreshold: config.failureThreshold === alertConfig.failureThreshold ? alertEdit?.failureThreshold : config.failureThreshold,
                recoveryThreshold: config.recoveryThreshold,
                customMessage: config.customMessage,
              incidentEnabled: config.incidentEnabled,
              incidentSeverity: config.incidentSeverity === alertConfig.incidentSeverity ? alertEdit?.incidentSeverity : config.incidentSeverity ?? null,
              autoResolveIncident: config.autoResolveIncident,
              runbookUrl: config.runbookUrl,
              warnings: config.warnings,
              })
            }
            context="monitor"
            onChannelAdded={refreshChannels}
            monitorType={monitorData?.type || type}
            aiEndpoint={(monitorData as { preset?: string } | undefined)?.preset === "ai_endpoint"}
            agentTest={onAgentTest(monitorData)}
            sslCheckEnabled={sslChecked(monitorData, apiData)}
          />
          )}
          {channelsState === "failed" && (channelsUnknown || !providers.length) && (
            <p role="alert" className="text-sm text-destructive">Could not load your channels. Reload the page to try again.</p>
          )}
          <div className="flex justify-end gap-4 pt-4">
            <Button variant="outline" onClick={handleBackFromAlerts} disabled={isCreating}>
              Back
            </Button>
            <Button onClick={() => void createMonitor(monitorData, apiData, locationsToSave())} disabled={isCreating || channelsUnknown}>
              {isCreating ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <SaveIcon className="mr-2 h-4 w-4" />
              )}
              {isCreating ? (type === "mcp_server" ? "Saving..." : "Creating...") : type === "mcp_server" ? "Save and test" : "Create monitor"}
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
