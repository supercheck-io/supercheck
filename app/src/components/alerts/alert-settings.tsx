"use client";

import React, { useState, useEffect, useCallback, useId } from "react";
import { channelsOptional, incidentsEnabled } from "@/lib/incident-settings";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Plus, Bell, ChevronLeft, ChevronRight, Mail, PhoneCall, Siren, TriangleAlert, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  FormSheet,
  FormSheetContent,
  FormSheetDescription,
  FormSheetHeader,
  FormSheetTitle,
  FormSheetTrigger,
} from "@/components/ui/form-sheet";
import { NotificationProviderForm } from "@/components/alerts/notification-provider-form";
import { incidentTriggers, PagingLine } from "@/components/alerts/paging-line";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { Label } from "@/components/ui/label";
import { InfoPopover } from "@/components/ui/info-popover";
import { Checkbox } from "@/components/ui/checkbox";
import { getNotificationProviderConfig } from "@/components/alerts/data";
import { toast } from "sonner";
import {
  type NotificationProviderType,
  type NotificationProviderConfig,
  type AlertConfig,
  type MonitorType,
} from "@/db/schema";
import { useOpenedProjectId, useProjectContext } from "@/hooks/use-project-context";
import { PROJECT_HEADER } from "@/lib/project-header";
import { canConfigureOnCall, canCreateNotifications } from "@/lib/rbac/client-permissions";
import { normalizeRole } from "@/lib/rbac/role-normalizer";
import { useAppConfig } from "@/hooks/use-app-config";
import { alertSeverity } from "@/lib/sre/alert-severity";
import { WARNING_KINDS, hasWarningOn, warningKindsForMonitorType, type WarningKind } from "@/lib/alerts/warning-kinds";
import { parseRunbookUrl, RUNBOOK_URL_ERROR, RUNBOOK_URL_MAX } from "@/lib/runbook-url";
import { Input } from "@/components/ui/input";
import { OptionalSection } from "@/components/monitors/optional-section";
import { newMonitorFailureThreshold } from "@/lib/alert-thresholds";

interface AlertSettingsProps {
  value?: AlertConfig;
  onChange?: (config: AlertConfig) => void;
  title?: string;
  description?: string;
  hideTitle?: boolean;
  context?: "monitor" | "job";
  monitorType?: MonitorType;
  /** HTTP monitor using the AI endpoint preset: also lists the AI endpoint warnings. */
  aiEndpoint?: boolean;
  /** Synthetic monitor on an agent test: also lists the agent warning. */
  agentTest?: boolean;
  sslCheckEnabled?: boolean;
  /** The saved monitor or job: its service can have its own escalation policy. */
  sourceId?: string;
  onChannelAdded?: () => void;
}

interface NotificationProvider {
  id: string;
  name?: string;
  type: NotificationProviderType;
  config: NotificationProviderConfig;
  isEnabled?: boolean;
  configUnavailable?: boolean;
}

const defaultConfig: AlertConfig = {
  enabled: false,
  notificationProviders: [],
  alertOnFailure: true,
  alertOnRecovery: true,
  alertOnSslExpiration: false,
  alertOnSuccess: false,
  alertOnTimeout: false,
  failureThreshold: 1,
  recoveryThreshold: 1,
  customMessage: "",
};

function RunbookLinkField({ value, onChange }: { value?: string; onChange: (value: string) => void }) {
  const invalid = parseRunbookUrl(value) === null;
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        <Label htmlFor="runbook-url" className="text-sm">
          Runbook link
        </Label>
        <InfoPopover label="About the runbook link" title="Runbook link" description="The page with the steps to fix this. Alerts, pages and the incident show it as Open runbook." contentClassName="w-80" />
      </div>
      <Input
        id="runbook-url"
        type="url"
        inputMode="url"
        placeholder="https://wiki.example.com/runbooks/checkout (optional)"
        maxLength={RUNBOOK_URL_MAX}
        value={value ?? ""}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={invalid}
        aria-describedby={invalid ? "runbook-url-error" : undefined}
      />
      {invalid && (
        <p id="runbook-url-error" className="text-sm text-destructive">
          {RUNBOOK_URL_ERROR}
        </p>
      )}
    </div>
  );
}

/** One question of the form with its answer: side by side, stacked on phones. */
function Question({
  icon: Icon,
  tone,
  title,
  info,
  children,
  testId,
}: {
  icon: LucideIcon;
  tone: string;
  title: React.ReactNode;
  info?: React.ReactNode;
  children: React.ReactNode;
  testId?: string;
}) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      data-testid={testId}
      className="grid gap-x-6 gap-y-3 border-t pt-5 sm:grid-cols-[12rem_minmax(0,1fr)]"
    >
      <div className="flex items-center gap-2 self-start sm:min-h-9">
        <Icon aria-hidden="true" className={cn("h-4 w-4 shrink-0", tone)} />
        <h2 id={id} className="text-sm font-medium">
          {title}
        </h2>
        {info}
      </div>
      <div className="min-w-0 space-y-3">{children}</div>
    </section>
  );
}

const count = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/** What the Advanced section holds right now, as one line, and whether any of it is not the default of a new monitor or job. */
function describeAdvanced(
  config: AlertConfig,
  {
    job,
    monitorType,
    agentTest,
    warningKinds,
    thresholds,
    autoResolve,
    runbook,
  }: {
    job: boolean;
    monitorType?: MonitorType;
    agentTest: boolean;
    warningKinds: WarningKind[];
    thresholds: boolean;
    autoResolve: boolean;
    runbook: boolean;
  },
): { text: string; changed: boolean } {
  const parts: string[] = [];
  let changed = false;
  const add = (text: string | false | undefined, isChanged: boolean) => {
    if (text) parts.push(text);
    changed ||= isChanged;
  };
  const failures = config.failureThreshold || 1;
  const successes = config.recoveryThreshold || 1;
  if (config.enabled) {
    add(
      config.alertOnFailure
        ? thresholds
          ? `after ${count(failures, "failure")}`
          : "when a run is missed or fails"
        : "not on failure",
      !config.alertOnFailure,
    );
    if (job) {
      add(
        config.alertOnTimeout
          ? config.alertOnFailure
            ? "on timeout"
            : `on timeout after ${count(failures, "failure")}`
          : config.alertOnFailure
            ? "timeouts count as failures"
            : "not on timeout",
        !config.alertOnTimeout,
      );
      add(
        config.alertOnSuccess
          ? successes > 1
            ? `on success after ${count(successes, "success", "successes")}`
            : "on success"
          : "not on success",
        !config.alertOnSuccess,
      );
    } else {
      add(
        config.alertOnRecovery
          ? `${config.alertOnFailure ? "also " : ""}on recovery${thresholds && successes > 1 ? ` after ${count(successes, "success", "successes")}` : ""}`
          : "not on recovery",
        !config.alertOnRecovery,
      );
      add(config.alertOnSslExpiration && "on SSL expiry", false);
    }
    const on = warningKinds.filter(
      (kind) => config.warnings?.[kind] ?? WARNING_KINDS[kind].defaultOn,
    ).length;
    add(
      warningKinds.length > 0 &&
        (on === 0
          ? "warnings off"
          : on === warningKinds.length
            ? "warnings on"
            : "some warnings on"),
      warningKinds.some(
        (kind) =>
          (config.warnings?.[kind] ?? WARNING_KINDS[kind].defaultOn) !==
          WARNING_KINDS[kind].defaultOn,
      ),
    );
    const usual = job
      ? 1
      : agentTest
        ? 3
        : newMonitorFailureThreshold(monitorType ?? "");
    add(false, thresholds && (failures !== usual || successes !== 1));
  }
  if (autoResolve)
    add(
      `automatic resolve ${config.autoResolveIncident === false ? "off" : "on"}`,
      config.autoResolveIncident === false,
    );
  if (runbook)
    add(
      config.runbookUrl ? "runbook link" : !config.enabled && "no runbook link",
      Boolean(config.runbookUrl),
    );
  const text = parts.join(", ");
  return { text: text.charAt(0).toUpperCase() + text.slice(1), changed };
}

export function AlertSettings({
  value = defaultConfig,
  onChange,
  title = "Alert Settings",
  description = "Configure how you want to be notified when this check fails or recovers",
  hideTitle = true,
  context = "monitor",
  monitorType,
  aiEndpoint = false,
  agentTest = false,
  sslCheckEnabled = false,
  sourceId,
  onChannelAdded,
}: AlertSettingsProps) {
  const { maxJobNotificationChannels, maxMonitorNotificationChannels } =
    useAppConfig();
  const [providers, setProviders] = useState<NotificationProvider[]>([]);
  const [loading, setLoading] = useState(true);
  const [providersFailed, setProvidersFailed] = useState(false);
  const [isProviderDialogOpen, setIsProviderDialogOpen] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 8;
  const [config, setConfig] = useState<AlertConfig>({
    ...defaultConfig,
    ...value,
    notificationProviders: value?.notificationProviders || [],
    // Auto-enable SSL alerts if SSL checking is enabled, force disable if SSL checking is disabled
    alertOnSslExpiration:
      monitorType === "website" && sslCheckEnabled
        ? true
        : monitorType === "website" && !sslCheckEnabled
          ? false
          : value?.alertOnSslExpiration || false,
    // Jobs default success alerts on only when nothing is stored
    alertOnSuccess: value?.alertOnSuccess ?? context === "job",
  });

  // Validation state
  const [validationErrors, setValidationErrors] = useState<{
    notificationProviders?: string;
    alertTypes?: string;
  }>({});

  // Get user permissions
  const { currentProject } = useProjectContext();
  const openedProjectId = useOpenedProjectId();
  const normalizedRole = normalizeRole(currentProject?.userRole);
  const canCreate = canCreateNotifications(normalizedRole);

  useEffect(() => {
    // Load providers from API
    const loadProviders = async () => {
      try {
        const response = await fetch("/api/notification-providers");
        if (response.ok) {
          const data = await response.json();
          setProviders(data);
        } else {
          console.error("Failed to fetch notification providers");
          setProviders([]);
          setProvidersFailed(true);
        }
      } catch (error) {
        console.error("Error loading notification providers:", error);
        setProviders([]);
        setProvidersFailed(true);
      } finally {
        setLoading(false);
      }
    };

    loadProviders();
  }, []);

  // Reset to first page when providers change
  useEffect(() => {
    setCurrentPage(1);
  }, [providers.length]);

  useEffect(() => {
    // Ensure the config always has required properties with defaults
    const safeConfig = {
      ...defaultConfig,
      ...value,
      notificationProviders: value?.notificationProviders || [],
      // Auto-enable SSL alerts if SSL checking is enabled, force disable if SSL checking is disabled
      alertOnSslExpiration:
        monitorType === "website" && sslCheckEnabled
          ? true
          : monitorType === "website" && !sslCheckEnabled
            ? false
            : value?.alertOnSslExpiration || false,
      // Jobs default success alerts on only when nothing is stored
      alertOnSuccess: value?.alertOnSuccess ?? context === "job",
    };
    setConfig(safeConfig);
  }, [value, monitorType, sslCheckEnabled, context]);

  const updateConfig = useCallback(
    (updates: Partial<AlertConfig>) => {
      const newConfig = { ...config, ...updates };
      setConfig(newConfig);
      // Validation is handled by the useEffect below
      onChange?.(newConfig);
    },
    [config, onChange]
  );

  // Auto-enable SSL alerts when SSL checking is enabled, disable when disabled
  useEffect(() => {
    if (monitorType === "website") {
      if (sslCheckEnabled && !config.alertOnSslExpiration) {
        // Auto-enable SSL alerts when SSL checking is enabled
        updateConfig({ alertOnSslExpiration: true });
      } else if (!sslCheckEnabled && config.alertOnSslExpiration) {
        // Auto-disable SSL alerts when SSL checking is disabled
        updateConfig({ alertOnSslExpiration: false });
      }
    }
  }, [monitorType, sslCheckEnabled, config.alertOnSslExpiration, updateConfig]);

  // The SSL alert box is locked on, so a stored false must reach the parent too (local config already says true).
  useEffect(() => {
    if (monitorType === "website" && sslCheckEnabled && value && !value.alertOnSslExpiration) {
      onChange?.({ ...config, alertOnSslExpiration: true });
    }
  }, [monitorType, sslCheckEnabled, value, config, onChange]);

  // Validate config whenever it changes - using stable reference to avoid loops
  useEffect(() => {
    const errors: { notificationProviders?: string; alertTypes?: string } = {};

    if (config.enabled) {
      if (
        (!config.notificationProviders ||
          config.notificationProviders.length === 0) &&
        !channelsOptional(config, context)
      ) {
        errors.notificationProviders =
          context === "job"
            ? "Select a notification channel or enable incidents for failures or timeouts"
            : "At least one notification channel must be selected when alerts are enabled";
      }

      const alertTypesSelected = [
        config.alertOnFailure,
        // A job has no recovery or SSL alert to choose, but its stored settings can hold one.
        context === "monitor" && config.alertOnRecovery,
        config.alertOnSuccess,
        config.alertOnTimeout,
        context === "monitor" && config.alertOnSslExpiration,
        context === "monitor" && !!monitorType && hasWarningOn(monitorType, config.warnings),
      ].some(Boolean);

      if (!alertTypesSelected) {
        errors.alertTypes =
          "At least one alert type must be selected when alerts are enabled";
      }
    }

    setValidationErrors(errors);
  }, [config, monitorType, context]);

  // Every chosen channel is a paging preset: a vendor outage would leave nothing to fall back on.
  const chosen = providers.filter((provider) => (config.notificationProviders || []).includes(provider.id));
  const pagingOnly =
    chosen.length > 0 &&
    chosen.every((provider) => {
      const preset = (provider.config as Record<string, unknown> | undefined)?.preset;
      return provider.type === "webhook" && typeof preset === "string" && preset !== "custom";
    });

  const toggleProvider = (providerId: string) => {
    const currentProviders = config.notificationProviders || [];
    const maxChannels =
      context === "job"
        ? maxJobNotificationChannels
        : maxMonitorNotificationChannels;

    if (currentProviders.includes(providerId)) {
      // Remove provider
      const newProviders = currentProviders.filter((id) => id !== providerId);
      updateConfig({ notificationProviders: newProviders });
    } else {
      // Add provider - check limit
      if (currentProviders.length >= maxChannels) {
        toast.error("Channel limit reached", {
          description: `You can only select up to ${maxChannels} notification channels.`,
        });
        return;
      }

      const newProviders = [...currentProviders, providerId];
      updateConfig({ notificationProviders: newProviders });
    }
  };

  // Monitors follow the shared rule (opt-in with alerts off); jobs keep their own default.
  // A job opens incidents only from a failure or timeout alert: without one the toggle is hidden (its stored value
  // cannot fire, and is kept so turning the alert back on restores it).
  const jobHasNoIncidentTrigger = context === "job" && !config.alertOnFailure && !config.alertOnTimeout;
  const incidentsOn =
    context === "monitor"
      ? incidentsEnabled(config)
      : config.incidentEnabled !== false;
  const triggers = incidentTriggers(config, context, monitorType === "website" && sslCheckEnabled, chosen);
  const autoSeverities = [...new Set(triggers.map(({ severity }) => severity))];
  // A timeout counts as a failure while its own alert is off.
  const failures = context === "job" && !config.alertOnTimeout ? "failures, timeouts included" : "failures";
  const autoHelp = triggers
    .map(({ type, severity }) => `${severity.toUpperCase()} for ${type === "job_timeout" ? "timeouts" : type === "ssl_expiring" ? "an SSL certificate that is about to expire" : failures}`)
    .join(" and ") || `${alertSeverity("monitor_failure").toUpperCase()} for failures`;
  const worksWithoutChannel = context === "monitor" && channelsOptional(config);
  const warningKinds = context === "monitor" && monitorType ? warningKindsForMonitorType(monitorType, { aiEndpoint, agentTest }) : [];
  // A heartbeat counts one missed run as one failure, so thresholds do not apply.
  const showThresholds = monitorType !== "heartbeat";

  const pagingLine = (
    <PagingLine
      incidentsOn={incidentsOn}
      triggers={triggers}
      severity={config.incidentSeverity}
      channels={!config.enabled || !config.notificationProviders?.length ? "ready" : loading ? "loading" : providersFailed ? "failed" : "ready"}
      context={context}
      sourceId={sourceId}
      canConfigure={canConfigureOnCall(normalizedRole)}
    />
  );

  const incidentsShown =
    (config.enabled || context === "monitor") && !jobHasNoIncidentTrigger;
  // A job's incident settings can be hidden: a set link stays reachable, so a bad one can be fixed.
  const runbookShown = incidentsShown || Boolean(config.runbookUrl);
  const advanced = describeAdvanced(config, {
    job: context === "job",
    monitorType,
    agentTest,
    warningKinds,
    thresholds: showThresholds,
    autoResolve: incidentsShown && incidentsOn,
    runbook: runbookShown,
  });
  const advancedError =
    validationErrors.alertTypes ??
    (runbookShown && parseRunbookUrl(config.runbookUrl) === null
      ? RUNBOOK_URL_ERROR
      : undefined);
  const [advancedOpen, setAdvancedOpen] = useState(advanced.changed);
  // Opens when an error appears and then leaves it to the person, so fixing it never closes the section.
  const [hadAdvancedError, setHadAdvancedError] = useState(false);
  if (hadAdvancedError !== Boolean(advancedError)) {
    setHadAdvancedError(Boolean(advancedError));
    if (advancedError) setAdvancedOpen(true);
  }

  return (
    <Card>
      {!hideTitle && (
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Bell className="h-5 w-5" />
            {title}
          </CardTitle>
          <CardDescription>{description}</CardDescription>
        </CardHeader>
      )}
      <CardContent className="space-y-5">
        {/* Enable/Disable Alerts */}
        <div className="flex items-center justify-between mt-6">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2">
              <Bell className="h-5 w-5" />
              <Label htmlFor="alerts-enabled"> Enable Alerts</Label>
            </div>
            <p className="text-sm text-muted-foreground">
              {`Turn on notifications for this ${context === "job" ? "job" : "check"}`}
            </p>
          </div>
          <Switch
            id="alerts-enabled"
            checked={config.enabled}
            onCheckedChange={(enabled) => updateConfig({ enabled })}
          />
        </div>

        {config.enabled && (
          <Question icon={Mail} tone="text-communicate" title="Who is told?">
            {loading ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
                {/* One card per chosen channel, so little moves once they are loaded */}
                {[
                  ...Array(
                    Math.min(
                      itemsPerPage,
                      config.notificationProviders?.length || 1,
                    ),
                  ),
                ].map((_, i) => (
                  <div
                    key={i}
                    className="flex items-center p-3 rounded-lg bg-secondary"
                  >
                    <Skeleton className="w-8 h-8 rounded-full mr-3 shrink-0" />
                    <div className="flex-1 min-w-0 space-y-1.5">
                      <Skeleton className="h-4 w-20" />
                      <Skeleton className="h-3 w-12" />
                    </div>
                    <Skeleton className="ml-2 h-4 w-4 shrink-0" />
                  </div>
                ))}
              </div>
            ) : (
              <div>
                {providers.length === 0 ? (
                  <div className="text-center px-4 py-6 border-2 border-dashed border-muted-foreground/25 rounded-lg">
                    <div className="flex flex-col items-center space-y-3">
                      <Bell className="h-8 w-8 text-muted-foreground" />
                      <div>
                        <p className="text-sm font-medium">
                          No notification channels configured
                        </p>
                        <p className="text-xs text-muted-foreground mt-1 mb-4 text-center">
                          {worksWithoutChannel
                            ? "Incidents and paging work without a channel. Create one to also get alerts by email or chat."
                            : "Create a notification channel first to receive alerts"}
                        </p>
                      </div>
                      {/* <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setIsProviderDialogOpen(true)}
                        >
                          <Plus className="h-4 w-4 mr-2" />
                          Create Channel
                        </Button> */}
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
                      {providers
                        .slice(
                          (currentPage - 1) * itemsPerPage,
                          currentPage * itemsPerPage,
                        )
                        .map((provider) => {
                          const providerConfig = getNotificationProviderConfig(
                            provider.type,
                          );
                          const IconComponent = providerConfig.icon;
                          const isSelected = (
                            config.notificationProviders || []
                          ).includes(provider.id);
                          // config is {} when it cannot be decrypted, so prefer the stored name.
                          const providerName =
                            provider.name ??
                            ((provider.config as Record<string, unknown>)
                              .name as string | undefined);

                          return (
                            <div
                              key={provider.id}
                              onClick={() => toggleProvider(provider.id)}
                              className={
                                "flex items-center p-3 rounded-lg transition-all duration-200 cursor-pointer bg-secondary hover:shadow-sm hover:bg-muted/50"
                              }
                            >
                              <div className="flex items-center justify-center w-8 h-8 rounded-full mr-3 shrink-0 bg-muted/50">
                                <IconComponent
                                  className={`h-4 w-4 ${providerConfig.color}`}
                                />
                              </div>
                              <div className="flex-1 min-w-0">
                                <p className="font-medium text-sm truncate">
                                  {providerName}
                                </p>
                                <p className="text-xs text-muted-foreground capitalize truncate">
                                  {provider.type}
                                </p>
                              </div>
                              <Checkbox
                                checked={isSelected}
                                aria-label={providerName}
                                onCheckedChange={() =>
                                  toggleProvider(provider.id)
                                }
                                className="ml-2 shrink-0"
                                onClick={(e) => e.stopPropagation()} // Prevent double toggle
                              />
                            </div>
                          );
                        })}
                    </div>

                    {/* Pagination */}
                    {providers.length > itemsPerPage && (
                      <div className="flex items-center justify-center space-x-2 mt-4">
                        <Button
                          aria-label="Previous page"
                          variant="outline"
                          size="sm"
                          onClick={() =>
                            setCurrentPage((prev) => Math.max(1, prev - 1))
                          }
                          disabled={currentPage === 1}
                        >
                          <ChevronLeft className="h-4 w-4" />
                        </Button>
                        <span className="text-sm text-muted-foreground">
                          Page {currentPage} of{" "}
                          {Math.ceil(providers.length / itemsPerPage)}
                        </span>
                        <Button
                          aria-label="Next page"
                          variant="outline"
                          size="sm"
                          onClick={() =>
                            setCurrentPage((prev) =>
                              Math.min(
                                Math.ceil(providers.length / itemsPerPage),
                                prev + 1,
                              ),
                            )
                          }
                          disabled={
                            currentPage ===
                            Math.ceil(providers.length / itemsPerPage)
                          }
                        >
                          <ChevronRight className="h-4 w-4" />
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
            {validationErrors.notificationProviders && (
              <p className="text-sm text-destructive">
                {validationErrors.notificationProviders}
              </p>
            )}

            {pagingOnly && (
              <p
                className="text-xs text-warning"
                data-testid="paging-only-hint"
              >
                Add an email or chat channel so alerts still arrive if the
                paging service is down.
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-xs text-muted-foreground">
                {config.notificationProviders?.length || 0} of{" "}
                {context === "job"
                  ? maxJobNotificationChannels
                  : maxMonitorNotificationChannels}{" "}
                channels selected
              </span>
              <FormSheet
                open={isProviderDialogOpen}
                onOpenChange={setIsProviderDialogOpen}
              >
                <FormSheetTrigger asChild>
                  <Button variant="outline" size="sm" disabled={!canCreate}>
                    <Plus className="h-4 w-4 mr-2" />
                    Add Channel
                  </Button>
                </FormSheetTrigger>
                <FormSheetContent>
                  <FormSheetHeader>
                    <FormSheetTitle>Add notification channel</FormSheetTitle>
                    <FormSheetDescription>
                      Configure a new notification channel for alerts
                    </FormSheetDescription>
                  </FormSheetHeader>
                  <NotificationProviderForm
                    onSuccess={async (newProvider) => {
                      try {
                        const response = await fetch(
                          "/api/notification-providers",
                          {
                            method: "POST",
                            headers: {
                              "Content-Type": "application/json",
                              ...(openedProjectId
                                ? { [PROJECT_HEADER]: openedProjectId }
                                : {}),
                            },
                            body: JSON.stringify({
                              type: newProvider.type,
                              config: newProvider.config,
                            }),
                          },
                        );

                        if (response.ok) {
                          const createdProvider = await response.json();
                          setProviders((prev) => [...prev, createdProvider]);
                          onChannelAdded?.();
                          toast.success(
                            "Notification channel created successfully",
                          );
                          setIsProviderDialogOpen(false);
                        } else {
                          const errorData = await response
                            .json()
                            .catch(() => ({}));
                          const errorMessage =
                            errorData.error ||
                            "Failed to create notification channel";
                          toast.error(errorMessage);
                          console.error(
                            "Failed to create notification provider:",
                            errorMessage,
                          );
                        }
                      } catch (error) {
                        const errorMessage =
                          error instanceof Error
                            ? error.message
                            : "An unexpected error occurred";
                        toast.error(errorMessage);
                        console.error(
                          "Error creating notification provider:",
                          error,
                        );
                      }
                    }}
                    onCancel={() => setIsProviderDialogOpen(false)}
                  />
                </FormSheetContent>
              </FormSheet>
            </div>
          </Question>
        )}

        {/* A monitor opens incidents without alerts or channels, so this shows even with alerts off. */}
        {incidentsShown && (
          <>
            <Question
              icon={Siren}
              tone="text-respond"
              testId="alert-incident-settings"
              title={
                <Label htmlFor="incident-enabled">Open an incident?</Label>
              }
              info={
                <InfoPopover
                  label="About incidents"
                  title="Incidents"
                  description="Track the problem in Incidents so it can be assigned, acknowledged and resolved."
                  contentClassName="w-80"
                />
              }
            >
              <div className="flex min-h-9 flex-wrap items-center gap-x-8 gap-y-2">
                <Switch
                  id="incident-enabled"
                  aria-label="Open an incident when this alerts"
                  checked={incidentsOn}
                  onCheckedChange={(incidentEnabled) =>
                    updateConfig({ incidentEnabled })
                  }
                />
                {incidentsOn && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Label htmlFor="incident-severity" className="text-sm">
                      Severity
                    </Label>
                    <InfoPopover
                      label="About incident severity"
                      title="Severity"
                      description={`Auto uses ${autoHelp}. Choose a level to always use it.`}
                      contentClassName="w-80"
                    />
                    <Select
                      value={config.incidentSeverity ?? "auto"}
                      onValueChange={(value) =>
                        updateConfig({
                          incidentSeverity:
                            value === "auto"
                              ? undefined
                              : (value as AlertConfig["incidentSeverity"]),
                        })
                      }
                    >
                      <SelectTrigger
                        id="incident-severity"
                        className="w-auto min-w-32"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="auto">
                          Auto
                          {autoSeverities.length > 0 &&
                            ` (${autoSeverities.map((severity) => severity.toUpperCase()).join(" or ")})`}
                        </SelectItem>
                        <SelectItem value="sev1">SEV1</SelectItem>
                        <SelectItem value="sev2">SEV2</SelectItem>
                        <SelectItem value="sev3">SEV3</SelectItem>
                        <SelectItem value="sev4">SEV4</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                )}
              </div>
            </Question>
            <Question icon={PhoneCall} tone="text-respond" title="Who is paged?">
              <div className="flex items-center sm:min-h-9">{pagingLine}</div>
            </Question>
          </>
        )}

        {advanced.text && (
          <OptionalSection
            title="Advanced"
            description={
              !advancedOpen && advancedError ? (
                <span className="text-destructive">{advancedError}</span>
              ) : (
                advanced.text
              )
            }
            open={advancedOpen}
            onOpenChange={setAdvancedOpen}
            testId="alert-advanced-toggle"
          >
            {config.enabled && (
              <>
                {/* Alert Types */}
                <div className="space-y-3">
                  <Label className="text-sm font-medium">Alert Types</Label>
                  {/* Side by side, wrapping on narrow screens, so the form fits the window without scrolling. */}
                  <div className="flex flex-wrap items-start gap-x-8 gap-y-3">
                    <div className="flex items-center space-x-2">
                      <Checkbox
                        id="alert-failure"
                        checked={config.alertOnFailure}
                        onCheckedChange={(checked) =>
                          updateConfig({ alertOnFailure: checked as boolean })
                        }
                      />
                      <Label htmlFor="alert-failure" className="text-sm">
                        {context === "job"
                          ? "Job failures"
                          : monitorType === "heartbeat"
                            ? "Alert when a run is missed or fails"
                            : "Alert on failure"}
                      </Label>
                    </div>

                    {context === "monitor" && (
                      <>
                        <div className="flex items-center space-x-2">
                          <Checkbox
                            id="alert-recovery"
                            checked={config.alertOnRecovery || false}
                            onCheckedChange={(checked) =>
                              updateConfig({
                                alertOnRecovery: checked as boolean,
                              })
                            }
                          />
                          <Label htmlFor="alert-recovery" className="text-sm">
                            Alert on recovery
                          </Label>
                        </div>
                        {/* Only show SSL alerts for website monitors with SSL checking enabled */}
                        {monitorType === "website" && sslCheckEnabled && (
                          <div className="space-y-1">
                            <div className="flex items-center space-x-2">
                              <Checkbox
                                id="alert-ssl"
                                checked
                                disabled
                                aria-describedby="alert-ssl-help"
                              />
                              <Label htmlFor="alert-ssl" className="text-sm">
                                Alert on SSL certificate expiration
                              </Label>
                            </div>
                            <p
                              id="alert-ssl-help"
                              className="text-xs text-muted-foreground"
                            >
                              Always on while SSL checks are on.
                            </p>
                          </div>
                        )}
                      </>
                    )}

                    {context === "job" && (
                      <>
                        <div className="flex items-center space-x-2">
                          <Checkbox
                            id="alert-success"
                            checked={config.alertOnSuccess || false}
                            onCheckedChange={(checked) =>
                              updateConfig({
                                alertOnSuccess: checked as boolean,
                              })
                            }
                          />
                          <Label htmlFor="alert-success" className="text-sm">
                            Job success{" "}
                            <span className="text-xs text-muted-foreground bg-muted px-1.5 py-0.5 rounded">
                              completion
                            </span>
                          </Label>
                        </div>
                        <div className="flex items-center space-x-2">
                          <Checkbox
                            id="alert-timeout"
                            checked={config.alertOnTimeout || false}
                            onCheckedChange={(checked) =>
                              updateConfig({
                                alertOnTimeout: checked as boolean,
                              })
                            }
                          />
                          <Label htmlFor="alert-timeout" className="text-sm">
                            Job timeouts
                          </Label>
                        </div>
                      </>
                    )}
                  </div>
                  {validationErrors.alertTypes && (
                    <p className="text-sm text-destructive">
                      {validationErrors.alertTypes}
                    </p>
                  )}
                </div>

                {warningKinds.length > 0 && (
                  <fieldset
                    className="space-y-3 rounded-lg border p-4"
                    data-testid="alert-warnings-group"
                  >
                    <legend className="flex items-center gap-2 px-1 text-sm font-medium">
                      <TriangleAlert
                        className="h-4 w-4 shrink-0 text-warning"
                        aria-hidden="true"
                      />
                      Warnings
                    </legend>
                    <p className="text-xs text-muted-foreground">
                      Warnings notify your channels. They never open an
                      incident.
                    </p>
                    {warningKinds.map((kind) => (
                      <div key={kind} className="flex items-start gap-2">
                        <Checkbox
                          id={`alert-warning-${kind}`}
                          checked={
                            config.warnings?.[kind] ??
                            WARNING_KINDS[kind].defaultOn
                          }
                          onCheckedChange={(checked) =>
                            updateConfig({
                              warnings: {
                                ...config.warnings,
                                [kind]: checked === true,
                              },
                            })
                          }
                          aria-describedby={`alert-warning-${kind}-help`}
                          data-testid={`alert-warning-${kind}`}
                        />
                        <div className="space-y-0.5">
                          <Label
                            htmlFor={`alert-warning-${kind}`}
                            className="text-sm"
                          >
                            {WARNING_KINDS[kind].label}
                          </Label>
                          <p
                            id={`alert-warning-${kind}-help`}
                            className="text-xs text-muted-foreground"
                          >
                            {WARNING_KINDS[kind].help}
                          </p>
                        </div>
                      </div>
                    ))}
                    <p className="text-xs text-muted-foreground">
                      Warnings are not sent to paging services (PagerDuty and
                      similar).{" "}
                      <a
                        href="https://supercheck.io/docs/app/communicate/alerts#warnings"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="underline underline-offset-2 hover:text-foreground"
                      >
                        About warnings
                      </a>
                    </p>
                  </fieldset>
                )}

                {/* Thresholds */}
                {showThresholds && (
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div className="space-y-2">
                      <Label
                        htmlFor="failure-threshold"
                        className="text-sm font-medium"
                      >
                        Failure Threshold
                      </Label>
                      <p className="text-sm text-muted-foreground">
                        Alert after this many consecutive failures
                      </p>
                      <Select
                        value={(config.failureThreshold || 1).toString()}
                        onValueChange={(value) =>
                          updateConfig({ failureThreshold: parseInt(value) })
                        }
                      >
                        <SelectTrigger
                          id="failure-threshold"
                          aria-describedby={
                            context === "monitor"
                              ? "failure-threshold-help"
                              : undefined
                          }
                        >
                          <SelectValue placeholder="Select threshold" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="1">1 failure</SelectItem>
                          <SelectItem value="2">2 failures</SelectItem>
                          <SelectItem value="3">3 failures</SelectItem>
                          <SelectItem value="4">4 failures</SelectItem>
                          <SelectItem value="5">5 failures</SelectItem>
                        </SelectContent>
                      </Select>
                      {context === "monitor" && (
                        <p
                          id="failure-threshold-help"
                          className="text-xs text-muted-foreground"
                        >
                          2 avoids alerts for short blips, but alerts one check
                          later than 1.
                        </p>
                      )}
                    </div>
                    <div className="space-y-2">
                      <Label
                        htmlFor="recovery-threshold"
                        className="text-sm font-medium"
                      >
                        Recovery Threshold
                      </Label>
                      <p className="text-sm text-muted-foreground">
                        Alert after this many consecutive successes
                      </p>
                      <Select
                        value={(config.recoveryThreshold || 1).toString()}
                        onValueChange={(value) =>
                          updateConfig({ recoveryThreshold: parseInt(value) })
                        }
                      >
                        <SelectTrigger id="recovery-threshold">
                          <SelectValue placeholder="Select threshold" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="1">1 success</SelectItem>
                          <SelectItem value="2">2 successes</SelectItem>
                          <SelectItem value="3">3 successes</SelectItem>
                          <SelectItem value="4">4 successes</SelectItem>
                          <SelectItem value="5">5 successes</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                )}
              </>
            )}
            {incidentsShown && incidentsOn && (
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-4">
                  <div className="flex items-center gap-2">
                    <Label htmlFor="incident-auto-resolve" className="text-sm">
                      Resolve automatically on recovery if nobody acknowledged
                      it
                    </Label>
                    <InfoPopover
                      label="About automatic resolution"
                      title="Automatic resolution"
                      description="When the check recovers and nobody acknowledged the incident, it resolves itself; acknowledged incidents wait for you."
                      contentClassName="w-80"
                    />
                  </div>
                  <Switch
                    className="shrink-0"
                    id="incident-auto-resolve"
                    checked={config.autoResolveIncident !== false}
                    onCheckedChange={(autoResolveIncident) =>
                      updateConfig({ autoResolveIncident })
                    }
                  />
                </div>
              </div>
            )}
            {runbookShown && (
              <RunbookLinkField
                value={config.runbookUrl}
                onChange={(runbookUrl) => updateConfig({ runbookUrl })}
              />
            )}
          </OptionalSection>
        )}
      </CardContent>
    </Card>
  );
}
