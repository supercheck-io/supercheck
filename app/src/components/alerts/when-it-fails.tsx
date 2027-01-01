"use client";

import type { ReactNode } from "react";
import { BellOff, Mail, PhoneCall, PhoneOff, Siren } from "lucide-react";

import { incidentTriggers, PoliciesLink } from "@/components/alerts/paging-line";
import { IconFact } from "@/components/shared/icon-fact";
import type { AlertConfig } from "@/db/schema";
import { useWhoIsPaged } from "@/hooks/use-on-call";
import { incidentsEnabled, jobIncidentsEnabled } from "@/lib/incident-settings";
import { alertSeverity } from "@/lib/sre/alert-severity";
import { cn } from "@/lib/utils";

export type AlertChannel = { id: string; name?: string; isEnabled?: boolean; configUnavailable?: boolean };

/** Two names, then a number: the line stays one line. */
function names(all: string[]) {
  return all.length > 2 ? `${all.slice(0, 2).join(", ")} and ${all.length - 2} more` : all.join(" and ");
}

/** What a failure of this monitor or job does with the settings as they are: who is told, the incident, and who is paged. */
export function WhenItFails({ context = "monitor", config, channels, state, newEmail, mayNotAddChannel = false, canConfigureOnCall = false, sourceId, action }: {
  context?: "monitor" | "job";
  config: Partial<AlertConfig>;
  /** All channels of the project. */
  channels: AlertChannel[];
  state: "ready" | "loading" | "failed";
  /** The address that becomes the first channel when the monitor or job is saved. */
  newEmail?: string;
  mayNotAddChannel?: boolean;
  canConfigureOnCall?: boolean;
  sourceId?: string;
  action?: ReactNode;
}) {
  const chosen = channels.filter(({ id }) => config.notificationProviders?.includes(id));
  const job = context === "job";
  const failure = incidentTriggers(config, context, false, chosen)[0];
  const autoSeverity = alertSeverity(failure?.type ?? "monitor_failure");
  // Which channels can be read decides whether an incident opens, so nothing is claimed before they are known.
  const known = state === "ready" || !config.enabled;
  const severity = known && (job ? jobIncidentsEnabled(config) : incidentsEnabled(config)) && failure && !failure.blocked
    ? (config.incidentSeverity ?? autoSeverity)
    : undefined;
  const loading = !known && state === "loading";
  // Asked while the channels still load, so the line fills in once instead of growing twice.
  const paged = useWhoIsPaged(severity ?? (loading ? (config.incidentSeverity ?? autoSeverity) : undefined), job ? { jobId: sourceId } : { monitorId: sourceId });
  const who = paged.data?.who;

  // A job can alert on timeouts alone.
  const timeoutOnly = job && config.alertOnFailure === false && Boolean(config.alertOnTimeout);
  const alerting = Boolean(config.enabled && (config.alertOnFailure !== false || timeoutOnly));
  // One channel that cannot be read stops the whole alert of a job.
  const told = alerting && failure?.blocked !== "unreadable" ? [...chosen.filter((channel) => channel.isEnabled && !channel.configUnavailable).map(({ name }) => name || "Unnamed channel"), ...(newEmail ? [newEmail] : [])] : [];
  const silent = known && !told.length && !severity;

  const noAlerts = !alerting
    ? "No channel: failure alerts are off"
    : chosen.length
      ? job && failure?.blocked === "unreadable" ? "No channel: a selected one cannot be read" : "No channel: the selected ones do not work"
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

  const fix = !canConfigureOnCall || !who || who.paged || paged.isError ? null : { no_policy: "Set up on-call", severity_not_paged: "Change severities", nobody_reachable: "Edit the policy", not_in_plan: null }[who.reason];

  const title = timeoutOnly ? "When it times out" : "When it fails";

  return (
    <section
      aria-label={title}
      data-testid="when-it-fails"
      className={cn("flex flex-col gap-3 rounded-lg border px-4 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-7", silent ? "border-warning/40 bg-warning/5" : "bg-muted/40")}
    >
      <p className="text-sm font-semibold">{title}</p>
      <dl className="flex min-w-0 flex-1 flex-col gap-3 sm:min-h-9 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-7">
        {silent ? (
          <IconFact icon={BellOff} tone="text-warning" label="Nobody is told">{alerting ? "No working channel, and no incident opens" : `Failure alerts are off for this ${context}`}</IconFact>
        ) : (
          <>
            <IconFact icon={told.length || !known ? Mail : BellOff} tone={told.length || !known ? "text-communicate" : "text-warning"} label="Tells">
              {!known ? (state === "loading" ? "Checking..." : "Could not load your channels. Reload the page to try again") : told.length ? names(told) : noAlerts}
            </IconFact>
            {(known || loading) && <IconFact icon={Siren} tone="text-respond" label="Opens">{loading ? "Checking..." : severity ? `${severity.toUpperCase()} incident` : "No incident"}</IconFact>}
            {(severity || loading) && !(who && !who.paged && who.reason === "not_in_plan") && (
              <IconFact icon={who && !who.paged ? PhoneOff : PhoneCall} tone={who && !who.paged ? "text-warning" : "text-respond"} label="Pages">{loading ? "Checking..." : <>{pages}{fix && <>. <PoliciesLink href={who?.paged === false && who.reason === "no_policy" ? "/on-call" : undefined}>{fix}</PoliciesLink></>}</>}</IconFact>
            )}
          </>
        )}
      </dl>
      {action}
    </section>
  );
}
