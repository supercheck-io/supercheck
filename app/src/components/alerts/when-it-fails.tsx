"use client";

import type { ReactNode } from "react";
import { BellOff, Mail, PhoneCall, Siren, type LucideIcon } from "lucide-react";

import { incidentTriggers } from "@/components/alerts/paging-line";
import type { AlertConfig } from "@/db/schema";
import { useWhoIsPaged } from "@/hooks/use-on-call";
import { incidentsEnabled } from "@/lib/incident-settings";
import { alertSeverity } from "@/lib/sre/alert-severity";
import { cn } from "@/lib/utils";

export type AlertChannel = { id: string; name?: string; isEnabled?: boolean; configUnavailable?: boolean };

function Part({ icon: Icon, tone, label, children }: { icon: LucideIcon; tone: string; label: string; children: ReactNode }) {
  return (
    // A group inside a list may hold only dt and dd, so the icon sits in the dt.
    <div className="relative min-w-0 pl-6.5">
      <dt className="text-xs text-muted-foreground">
        <Icon aria-hidden="true" className={cn("absolute left-0 top-1/2 h-4 w-4 -translate-y-1/2", tone)} />
        {label}
      </dt>
      <dd className="text-sm [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/** Two names, then a number: the line stays one line. */
function names(all: string[]) {
  return all.length > 2 ? `${all.slice(0, 2).join(", ")} and ${all.length - 2} more` : all.join(" and ");
}

/** What a failure of this monitor does with the settings as they are: who is told, the incident, and who is paged. */
export function WhenItFails({ config, channels, state, newEmail, mayNotAddChannel = false, sourceId, action }: {
  config: Partial<AlertConfig>;
  /** All channels of the project. */
  channels: AlertChannel[];
  state: "ready" | "loading" | "failed";
  /** The address that becomes the first channel when the monitor is saved. */
  newEmail?: string;
  mayNotAddChannel?: boolean;
  sourceId?: string;
  action?: ReactNode;
}) {
  const chosen = channels.filter(({ id }) => config.notificationProviders?.includes(id));
  const failure = incidentTriggers(config, "monitor", false, chosen)[0];
  // Which channels can be read decides whether an incident opens, so nothing is claimed before they are known.
  const known = state === "ready" || !config.enabled;
  const severity = known && incidentsEnabled(config) && failure && !failure.blocked
    ? (config.incidentSeverity ?? alertSeverity("monitor_failure"))
    : undefined;
  const loading = !known && state === "loading";
  // Asked while the channels still load, so the line fills in once instead of growing twice.
  const paged = useWhoIsPaged(severity ?? (loading ? (config.incidentSeverity ?? alertSeverity("monitor_failure")) : undefined), { monitorId: sourceId });
  const who = paged.data?.who;

  const alerting = Boolean(config.enabled && config.alertOnFailure !== false);
  const told = alerting ? [...chosen.filter((channel) => channel.isEnabled && !channel.configUnavailable).map(({ name }) => name || "Unnamed channel"), ...(newEmail ? [newEmail] : [])] : [];
  const silent = known && !told.length && !severity;

  const noAlerts = !alerting
    ? "No channel: failure alerts are off"
    : chosen.length
      ? "No channel: the selected ones do not work"
      : mayNotAddChannel && !channels.length
        ? "No channel yet. An admin can add one"
        : "No channel";
  const pages = paged.isError
    ? "Could not check"
    : !who
      ? "Checking..."
      : who.paged
        ? who.person ? `${who.person} (${who.target})` : who.target
        : who.reason === "nobody_reachable" ? "Nobody can be reached, so only project admins" : who.reason === "severity_not_paged" ? `Nobody for ${severity?.toUpperCase()}` : "Nobody: no escalation policy";

  return (
    <section
      aria-label="When it fails"
      data-testid="when-it-fails"
      className={cn("flex flex-col gap-3 rounded-lg border px-4 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-7", silent ? "border-warning/40 bg-warning/5" : "bg-muted/40")}
    >
      <p className="text-sm font-semibold">When it fails</p>
      <dl className="flex min-w-0 flex-1 flex-col gap-3 sm:min-h-9 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-7">
        {silent ? (
          <Part icon={BellOff} tone="text-warning" label="Nobody is told">{alerting ? "No working channel, and no incident opens" : "Failure alerts are off for this monitor"}</Part>
        ) : (
          <>
            <Part icon={told.length || !known ? Mail : BellOff} tone={told.length || !known ? "text-communicate" : "text-warning"} label="Tells">
              {!known ? (state === "loading" ? "Checking..." : "Could not load your channels. Reload the page to try again") : told.length ? names(told) : noAlerts}
            </Part>
            {(known || loading) && <Part icon={Siren} tone="text-respond" label="Opens">{loading ? "Checking..." : severity ? `${severity.toUpperCase()} incident` : "No incident"}</Part>}
            {(severity || loading) && !(who && !who.paged && who.reason === "not_in_plan") && (
              <Part icon={PhoneCall} tone="text-respond" label="Pages">{loading ? "Checking..." : pages}</Part>
            )}
          </>
        )}
      </dl>
      {action}
    </section>
  );
}
