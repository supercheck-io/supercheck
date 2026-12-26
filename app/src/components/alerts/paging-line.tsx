"use client";

import type { ReactNode } from "react";

import type { AlertConfig, AlertType } from "@/db/schema";
import { useWhoIsPaged } from "@/hooks/use-on-call";
import { alertSeverity, type SreSeverity } from "@/lib/sre/alert-severity";

/** The alerts that open an incident with these settings, each with its Auto severity. */
export function incidentTriggers(
  config: Partial<AlertConfig>,
  context: "monitor" | "job",
  sslChecked: boolean,
): Array<{ type: AlertType; severity: SreSeverity }> {
  const types: Array<[AlertType, boolean | undefined]> = context === "job"
    ? [["job_failed", config.alertOnFailure], ["job_timeout", config.alertOnTimeout]]
    : [
        // With alerts off, a monitor that opens incidents does so for every failure.
        ["monitor_failure", !config.enabled || config.alertOnFailure],
        // A certificate alert opens its incident only when a channel gets it.
        ["ssl_expiring", sslChecked && config.enabled && config.alertOnSslExpiration && Boolean(config.notificationProviders?.length)],
      ];
  return types.filter(([, on]) => on).map(([type]) => ({ type, severity: alertSeverity(type) }));
}

const list = (severities: SreSeverity[]) => [...severities].sort().map((severity) => severity.toUpperCase()).join(" and ");

function PoliciesLink({ children }: { children: ReactNode }) {
  return (
    // A new tab, so unsaved settings stay.
    <a href="/on-call?tab=policies" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-foreground">
      {children}
    </a>
  );
}

/** Who the incidents of this monitor or job would page, following the choices in the form. Never guesses: while it is not known, it says so. */
export function PagingLine({ incidentsOn, severities, context, sourceId, canConfigure }: {
  incidentsOn: boolean;
  /** One, or two when Auto gives failures and timeouts (or an SSL certificate) different levels. */
  severities: SreSeverity[];
  context: "monitor" | "job";
  sourceId?: string;
  canConfigure: boolean;
}) {
  const asked = incidentsOn ? severities : [];
  const source = context === "job" ? { jobId: sourceId } : { monitorId: sourceId };
  const answers = [useWhoIsPaged(asked[0], source), useWhoIsPaged(asked[1], source)].slice(0, asked.length);

  const text = () => {
    if (!incidentsOn) return "Nobody is paged without an incident.";
    if (!asked.length) return "Nobody is paged: failure alerts are off, so no incident opens.";
    if (answers.some((answer) => answer.isError)) return "Could not check who would be paged. Open On-call to see it.";
    const who = answers.flatMap(({ data }) => (data ? [data.who] : []));
    if (who.length < asked.length) return "Checking who would be paged...";
    if (who.some((answer) => !answer.paged && answer.reason === "no_policy")) {
      return <>Nobody will be paged. No escalation policy covers this {context}.{canConfigure && <> <PoliciesLink>Set up on-call</PoliciesLink></>}</>;
    }
    const unreachable = who.find((answer) => !answer.paged && answer.reason === "nobody_reachable");
    if (unreachable && "policy" in unreachable) {
      return <>No step of {unreachable.policy.name} reaches anyone, so only project admins are told.{canConfigure && <> <PoliciesLink>Edit the policy</PoliciesLink></>}</>;
    }
    const paged = who.find((answer) => answer.paged);
    const silent = asked.filter((_, index) => !who[index]!.paged);
    return (
      <>
        {paged && <>Pages: <PoliciesLink>{paged.target}</PoliciesLink>{silent.length > 0 && ` for ${list(asked.filter((severity) => !silent.includes(severity)))}`}. </>}
        {silent.length > 0 && <>{list(silent)} incidents don&apos;t page anyone.{canConfigure && !paged && <> <PoliciesLink>Change severities</PoliciesLink></>}</>}
      </>
    );
  };
  return <p role="status" className="break-words text-sm text-muted-foreground" data-testid="paging-line">{text()}</p>;
}
