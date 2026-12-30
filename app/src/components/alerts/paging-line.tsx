"use client";

import type { ReactNode } from "react";

import type { AlertConfig, AlertType } from "@/db/schema";
import { useWhoIsPaged } from "@/hooks/use-on-call";
import { alertSeverity, type SreSeverity } from "@/lib/sre/alert-severity";

type Channel = { isEnabled?: boolean; configUnavailable?: boolean };
type Blocked = "no_channel" | "channels_off" | "unreadable";
export type IncidentTrigger = { type: AlertType; severity: SreSeverity; blocked?: Blocked };

/** Why the worker opens no incident for this alert with these selected channels. */
function blockedBy(type: AlertType, channels: Channel[]): Blocked | undefined {
  const on = channels.filter((channel) => channel.isEnabled);
  if (type === "ssl_expiring" && !on.length) return channels.length ? "channels_off" : "no_channel";
  // One unreadable channel fails the whole alert of a job; a monitor skips it.
  const unreadable = on.filter((channel) => channel.configUnavailable).length;
  return unreadable && (type.startsWith("job_") || unreadable === on.length) ? "unreadable" : undefined;
}

/** The alerts that are on, each with its Auto severity. Those not `blocked` open an incident, by the rules of the worker. */
export function incidentTriggers(
  config: Partial<AlertConfig>,
  context: "monitor" | "job",
  sslChecked: boolean,
  channels: Channel[],
): IncidentTrigger[] {
  const types: Array<[AlertType, boolean | undefined]> = context === "job"
    ? [["job_failed", config.alertOnFailure], ["job_timeout", config.alertOnTimeout]]
    : [
        // With alerts off, a monitor that opens incidents does so for every failure, and uses no channel.
        ["monitor_failure", !config.enabled || config.alertOnFailure],
        ["ssl_expiring", sslChecked && config.enabled && config.alertOnSslExpiration],
      ];
  return types.filter(([, on]) => on).map(([type]) => ({ type, severity: alertSeverity(type), blocked: config.enabled ? blockedBy(type, channels) : undefined }));
}

function blockedText({ blocked }: IncidentTrigger) {
  if (blocked === "unreadable") return "a selected channel cannot be read, so no incident opens. Remove it, or save it again.";
  return blocked === "no_channel"
    ? "an SSL certificate alert opens no incident without a channel. Select one above."
    : "every selected channel is switched off, and an SSL certificate alert opens no incident without one. Select another channel.";
}

const list = (severities: SreSeverity[]) => [...severities].sort().map((severity) => severity.toUpperCase()).join(" and ");

export function PoliciesLink({ children, href = "/on-call?tab=policies" }: { children: ReactNode; href?: string }) {
  return (
    // A new tab, so unsaved settings stay.
    <a href={href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-foreground">
      {children}
    </a>
  );
}

/** Who the incidents of this monitor or job would page, following the choices in the form. Never guesses: while it is not known, it says so. */
export function PagingLine({ incidentsOn, triggers, severity, channels, context, sourceId, canConfigure }: {
  incidentsOn: boolean;
  triggers: IncidentTrigger[];
  /** The fixed level, if one is chosen. */
  severity?: SreSeverity;
  /** Whether the selected channels, which `triggers` depends on, are known. */
  channels: "ready" | "loading" | "failed";
  context: "monitor" | "job";
  sourceId?: string;
  canConfigure: boolean;
}) {
  const open = triggers.filter(({ blocked }) => !blocked);
  const asked = incidentsOn && channels === "ready" ? [...new Set(open.map((trigger) => severity ?? trigger.severity))] : [];
  const source = context === "job" ? { jobId: sourceId } : { monitorId: sourceId };
  const answers = [useWhoIsPaged(asked[0], source), useWhoIsPaged(asked[1], source)].slice(0, asked.length);

  const text = () => {
    if (!incidentsOn) return "Nobody is paged without an incident.";
    if (!triggers.length) return "Nobody is paged: failure alerts are off, so no incident opens.";
    if (channels === "failed" || answers.some((answer) => answer.isError)) return "Could not check who would be paged. Open On-call to see it.";
    if (channels === "loading") return "Checking who would be paged...";
    if (!open.length) return `Nobody is paged: ${blockedText(triggers[0]!)}`;
    const who = answers.flatMap(({ data }) => (data ? [data.who] : []));
    if (who.length < asked.length) return "Checking who would be paged...";
    if (who.some((answer) => !answer.paged && answer.reason === "not_in_plan")) return "Nobody will be paged. On-call is not in your plan.";
    if (who.some((answer) => !answer.paged && answer.reason === "no_policy")) {
      return <>Nobody will be paged. No escalation policy covers this {context}.{canConfigure && <> <PoliciesLink href="/on-call">Set up on-call</PoliciesLink></>}</>;
    }
    const paged = who.find((answer) => answer.paged);
    const unreachable = who.find((answer) => !answer.paged && answer.reason === "nobody_reachable");
    const levels = (outcome: "paged" | "nobody_reachable" | "severity_not_paged") =>
      asked.filter((_, index) => { const answer = who[index]!; return (answer.paged ? "paged" : answer.reason) === outcome; });
    const forLevels = (some: SreSeverity[]) => (some.length < asked.length ? ` for ${list(some)}` : "");
    const silent = levels("severity_not_paged");
    return (
      <>
        {paged && <>Pages: <PoliciesLink>{paged.target}</PoliciesLink>{forLevels(levels("paged"))}. </>}
        {unreachable && "policy" in unreachable && <>No step of {unreachable.policy.name} reaches anyone{forLevels(levels("nobody_reachable"))}, so only project admins are told. {canConfigure && <><PoliciesLink>Edit the policy</PoliciesLink> </>}</>}
        {silent.length > 0 && <>{list(silent)} incidents don&apos;t page anyone. {canConfigure && !paged && <PoliciesLink>Change severities</PoliciesLink>}</>}
        {open.length < triggers.length && "An SSL certificate alert opens no incident without a working channel."}
      </>
    );
  };
  return <p role="status" className="break-words text-sm text-muted-foreground" data-testid="paging-line">{text()}</p>;
}
