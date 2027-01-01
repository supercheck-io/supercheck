import { useEffect, useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";

import { AlertSettings } from "@/components/alerts/alert-settings";
import { WhenItFails } from "@/components/alerts/when-it-fails";
import { emailChannel } from "@/components/first-run/first-monitor";
import type { AlertConfig } from "@/db/schema";
import { useNotificationProviders } from "@/hooks/use-alerts";
import { useAppConfig } from "@/hooks/use-app-config";
import { useOpenedProjectId, useProjectContext } from "@/hooks/use-project-context";
import { channelsOptional } from "@/lib/incident-settings";
import { canConfigureOnCall, canCreateNotifications } from "@/lib/rbac/client-permissions";
import { normalizeRole } from "@/lib/rbac/role-normalizer";
import { useSession } from "@/utils/auth-client";

function readEdit(draftKey: string): AlertConfig | null {
  try {
    const { edited, ...draft } = JSON.parse(sessionStorage.getItem(draftKey) ?? "null") as AlertConfig & { edited?: boolean };
    // shortcut: `edited` can go once no tab is left open from before alerts started on, when the form stored its switched-off default.
    return edited || draft.enabled ? draft : null;
  } catch {
    return null;
  }
}

/** Alerts of a new job: on, to the channels of the project, until someone changes them in the alert step. */
export function useNewJobAlerts(draftKey: string, restoreDraft: boolean) {
  const openedProjectId = useOpenedProjectId();
  const { maxJobNotificationChannels } = useAppConfig();
  const { providers, isLoading, isFetching, isFetchedAfterMount, error, invalidate: refreshChannels } = useNotificationProviders();
  const role = normalizeRole(useProjectContext().currentProject?.userRole);
  const mayAddChannel = canCreateNotifications(role);
  const session = useSession();
  // Null until someone changes the alert step: until then the defaults follow the channels of the project.
  const [edit, setEdit] = useState<AlertConfig | null>(() => (restoreDraft ? readEdit(draftKey) : null));

  useEffect(() => {
    if (edit) sessionStorage.setItem(draftKey, JSON.stringify({ ...edit, edited: true }));
    else sessionStorage.removeItem(draftKey);
  }, [edit, draftKey]);

  const config: AlertConfig = edit ?? {
    enabled: true,
    notificationProviders: providers.filter((channel) => channel.isEnabled && !(channel as { configUnavailable?: boolean }).configUnavailable).slice(0, maxJobNotificationChannels).map(({ id }) => id),
    alertOnFailure: true,
    // Off: it sends a message after every passing run, which nobody asked for by saving a job.
    alertOnSuccess: false,
    alertOnTimeout: true,
    failureThreshold: 1,
    recoveryThreshold: 1,
  };
  // An empty list can be an old copy: someone may have added a channel since.
  const state = isLoading || (!providers.length && isFetching) || (!error && !providers.length && mayAddChannel && session.isPending) ? "loading" as const : error ? "failed" as const : "ready" as const;
  // The first channel of the project is made when the job is saved, and only when the form names it.
  const newEmail = state === "ready" && !providers.length && mayAddChannel && config.enabled && config.alertOnFailure ? session.data?.user?.email : undefined;
  // Never save as "nobody is told" only because the list could not be read.
  const unknown = state === "loading" || (state === "failed" && config.enabled && !config.notificationProviders?.length);

  /** Why the job cannot be saved with these settings, else null. */
  const invalid = (): string | null => {
    if (!config.enabled) return null;
    if (!config.notificationProviders?.length && !newEmail && !channelsOptional(config, "job")) return "Select a notification channel or enable incidents for failures or timeouts";
    if ((config.notificationProviders?.length ?? 0) > maxJobNotificationChannels) return `You can only select up to ${maxJobNotificationChannels} notification channels`;
    if (![config.alertOnFailure, config.alertOnSuccess, config.alertOnTimeout].some(Boolean)) return "At least one alert type must be selected when alerts are enabled";
    return null;
  };

  /** The settings to save. Makes the first channel when the form named it. */
  const resolve = async (): Promise<AlertConfig> => {
    if (!newEmail || !openedProjectId) return config;
    const saved = { ...config, notificationProviders: [await emailChannel(openedProjectId, newEmail)] };
    // A second try after a failure keeps using it.
    if (edit) setEdit(saved);
    void refreshChannels();
    return saved;
  };

  return {
    unknown,
    invalid,
    resolve,
    line: (change: ReactNode) => (
      <WhenItFails context="job" config={config} channels={providers} state={state} newEmail={newEmail} mayNotAddChannel={!mayAddChannel} canConfigureOnCall={canConfigureOnCall(role)} action={change} />
    ),
    // Stays open while the list is read again after a channel was added here.
    settings: state === "loading" && !isFetchedAfterMount ? (
      // An edit made before the channels are known would save none of them.
      <p role="status" className="flex min-h-40 items-center justify-center gap-2 text-sm text-muted-foreground"><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />Loading your channels...</p>
    ) : state === "failed" && !providers.length ? (
      <p role="alert" className="text-sm text-destructive">Could not load your channels. Reload the page to try again.</p>
    ) : (
      <AlertSettings value={config} onChange={setEdit} context="job" onChannelAdded={refreshChannels} />
    ),
  };
}
