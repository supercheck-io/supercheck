"use client";

import type { ReactNode } from "react";
import { BellOff, Mail, PhoneCall, PhoneOff, Siren } from "lucide-react";

import { incidentTriggers, PoliciesLink } from "@/components/alerts/paging-line";
import { IconFact } from "@/components/shared/icon-fact";
import { TruncatedTextWithTooltip } from "@/components/ui/truncated-text-with-tooltip";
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
export function WhenItFails({ config, channels, state, newEmail, mayNotAddChannel = false, canConfigureOnCall = false, context = "monitor", sourceId, action, oneLine = false, hideChannels = false, hideIncidents = false, more }: {
  config: Partial<AlertConfig>;
  /** All channels of the project. */
  channels: AlertChannel[];
  state: "ready" | "loading" | "failed";
  /** The address that becomes the first channel when the monitor is saved. */
  newEmail?: string;
  mayNotAddChannel?: boolean;
  canConfigureOnCall?: boolean;
  context?: "monitor" | "job";
  sourceId?: string;
  action?: ReactNode;
  /** For a page that fits the window: one line from `xl` up. Long values are cut off, so they never change the height, and it names who is paged next. */
  oneLine?: boolean;
  /** The person may not see the channels, or the incidents and who is paged: those parts are left out, and nothing is said about them. */
  hideChannels?: boolean;
  hideIncidents?: boolean;
  /** More facts (`IconFact`) at the end of the list. */
  more?: ReactNode;
}) {
  const chosen = channels.filter(({ id }) => config.notificationProviders?.includes(id));
  const failure = incidentTriggers(config, context, false, chosen).find(({ type }) => type !== "job_timeout");
  const autoSeverity = alertSeverity(context === "job" ? "job_failed" : "monitor_failure");
  // Which channels can be read decides whether an incident opens, so nothing is claimed before they are known.
  const known = state === "ready" || !config.enabled;
  const severity = known && (context === "job" ? jobIncidentsEnabled(config) : incidentsEnabled(config)) && failure && !failure.blocked
    ? (config.incidentSeverity ?? autoSeverity)
    : undefined;
  const loading = !known && state === "loading";
  // With incidents off nobody is paged, whatever the channels: no part that goes away again once they are there.
  const mayPage = loading && !(oneLine && !incidentsEnabled(config));
  // Asked while the channels still load, so the line fills in once instead of growing twice.
  const paged = useWhoIsPaged(hideIncidents ? undefined : severity ?? (mayPage ? (config.incidentSeverity ?? autoSeverity) : undefined), { ...(context === "job" ? { jobId: sourceId } : { monitorId: sourceId }), ...(oneLine && { next: "true" as const }) });
  const who = paged.data?.who;

  const alerting = Boolean(config.enabled && config.alertOnFailure !== false);
  // One unreadable channel fails the whole alert of a job.
  const told = alerting && !(context === "job" && failure?.blocked) ? [...chosen.filter((channel) => channel.isEnabled && !channel.configUnavailable).map(({ name }) => name || "Unnamed channel"), ...(newEmail ? [newEmail] : [])] : [];
  // Channels that are left out may well tell someone.
  const tellsHidden = hideChannels && alerting;
  const silent = known && !told.length && !severity && !tellsHidden;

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
        ? who.next ? `${who.person ?? who.target}, then ${who.next}` : who.person ? `${who.person} (${who.target})` : who.target
        : who.reason === "nobody_reachable" ? "Nobody can be reached, so only project admins" : who.reason === "severity_not_paged" ? `Nobody for ${severity?.toUpperCase()}` : "Nobody: no escalation policy";

  const fix = !canConfigureOnCall || !who || who.paged || paged.isError ? null : { no_policy: "Set up on-call", severity_not_paged: "Change severities", nobody_reachable: "Edit the policy", not_in_plan: null }[who.reason];

  const value = (text: string) => oneLine ? <TruncatedTextWithTooltip text={text} maxLength={text.length} maxWidth="100%" /> : text;

  return (
    <section
      aria-label="When it fails"
      data-testid="when-it-fails"
      className={cn("flex flex-col gap-3 rounded-lg border px-4 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-7", oneLine && "xl:flex-nowrap xl:gap-x-3", silent ? "border-warning/40 bg-warning/5" : "bg-muted/40")}
    >
      <p className="shrink-0 text-sm font-semibold">When it fails</p>
      <dl className={cn("flex min-w-0 flex-1 flex-col gap-3 sm:min-h-9 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-7", oneLine && "sm:max-xl:grid sm:max-xl:basis-full sm:max-xl:grid-cols-3 xl:flex-nowrap xl:gap-x-3")}>
        {silent ? (
          <IconFact icon={BellOff} tone="text-warning" label="Nobody is told">{value(alerting ? "No working channel, and no incident opens" : `Failure alerts are off for this ${context}`)}</IconFact>
        ) : (
          <>
            {!tellsHidden && <IconFact icon={told.length || !known ? Mail : BellOff} tone={told.length || !known ? "text-communicate" : "text-warning"} label="Tells">
              {value(!known ? (state === "loading" ? "Checking..." : "Could not load your channels. Reload the page to try again") : told.length ? names(told) : noAlerts)}
            </IconFact>}
            {!hideIncidents && (known || loading) && <IconFact icon={Siren} tone="text-respond" label="Opens" className={oneLine ? "xl:shrink-0" : undefined}>{loading ? "Checking..." : severity ? `${severity.toUpperCase()} incident` : "No incident"}</IconFact>}
            {!hideIncidents && (severity || mayPage) && !(who && !who.paged && who.reason === "not_in_plan") && (
              <IconFact icon={who && !who.paged ? PhoneOff : PhoneCall} tone={who && !who.paged ? "text-warning" : "text-respond"} label="Pages">{loading ? "Checking..." : !fix ? value(pages) : <span className={oneLine ? "flex gap-1 [&>a]:shrink-0" : undefined}>{value(`${pages}.`)} <PoliciesLink href={who?.paged === false && who.reason === "no_policy" ? "/on-call" : undefined}>{fix}</PoliciesLink></span>}</IconFact>
            )}
          </>
        )}
        {more}
      </dl>
      {action}
    </section>
  );
}
