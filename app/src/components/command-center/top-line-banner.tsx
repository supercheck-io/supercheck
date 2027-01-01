"use client";

import { useRef } from "react";
import Link from "next/link";
import { CircleCheck, CircleX, Clock, Eye, Globe, Loader2, Megaphone, Siren, Sparkles, TriangleAlert, WifiOff, Wrench, type LucideIcon } from "lucide-react";

import { AcknowledgeSreIncidentButton } from "@/components/sre/incidents/acknowledge-sre-incident-button";
import { NewIncidentAction } from "@/components/sre/incidents/new-incident-action";
import { CLOUD_STATUS_LINK } from "@/components/sidebar-help-menu";
import { Button } from "@/components/ui/button";
import { UserAvatar } from "@/components/ui/user-cell";
import { sentence } from "@/lib/command-center/format";
import type { CommandCenter } from "@/lib/command-center/types";
import type { TopLine, TopLineAction, TopLineKind, TopLineTone } from "@/lib/command-center/top-line";
import { cn } from "@/lib/utils";
import { RunAgainButton } from "./run-again-button";

const TONE: Record<TopLineTone, { box: string; state: string }> = {
  failure: { box: "border-failure/30 bg-failure/10", state: "text-failure" },
  warning: { box: "border-warning/30 bg-warning/10", state: "text-warning" },
  success: { box: "border-success/30 bg-success/10", state: "text-success" },
  planned: { box: "border-type-purple/30 bg-type-purple/10", state: "text-type-purple" },
  neutral: { box: "bg-muted/50", state: "text-muted-foreground" },
};
const ICON: Record<TopLineKind, LucideIcon> = {
  not_live: WifiOff, checks_stopped: Clock, incident: Siren, watching: Eye, down: CircleX, service: CircleX, unknown: TriangleAlert, nothing_watched: Globe,
  pending: Clock, planned: Wrench, nobody_on_call: TriangleAlert, job_failed: TriangleAlert, unchecked: Clock, open_update: Megaphone, clear: CircleCheck,
};

function ActionButton({ action, main, setupHref, onAcknowledged }: { action: TopLineAction; main: boolean; setupHref: string; onAcknowledged: () => void }) {
  if (action.type === "acknowledge") return <AcknowledgeSreIncidentButton incident={{ id: action.incidentId, number: action.number, runId: action.runId ?? undefined, opening: action.openingAt }} onAcknowledged={onAcknowledged} />;
  if (action.type === "declare") return <NewIncidentAction variant="detail" defaults={{ monitorId: action.monitorId }} />;
  if (action.type === "run_again") return <RunAgainButton jobId={action.jobId} jobName={action.jobName} />;
  if (action.type === "system_status") {
    return (
      <Button size="sm" variant="outline" asChild>
        <a href={CLOUD_STATUS_LINK.url} target="_blank" rel="noopener noreferrer">
          See Supercheck system status<span className="sr-only"> (opens in a new tab)</span>
        </a>
      </Button>
    );
  }
  const [label, href] = ((): [string, string] => {
    switch (action.type) {
      case "open_incident": return ["Open incident", `/incidents/${action.incidentId}`];
      case "open_monitor": return ["Open the monitor", `/monitors/${action.monitorId}`];
      case "open_monitors": return ["Open monitors", "/monitors"];
      case "open_service": return ["Open the service", `/services/${action.serviceId}`];
      case "open_services": return ["Open services", "/services"];
      case "open_status_page": return ["Open the status page", `/status-pages/${action.statusPageId}?tab=incidents`];
      case "open_status_pages": return ["Open status pages", "/status-pages"];
      case "open_run": return ["Open the run", `/runs/${action.runId}`];
      case "open_maintenance": return ["Open maintenance", "/monitors?tab=maintenance"];
      case "add_cover": return ["Add cover", `/on-call/schedules/${action.scheduleId}`];
      case "open_schedule": return ["Open the schedule", `/on-call/schedules/${action.scheduleId}`];
      case "add_website": return ["Add a website", setupHref];
      case "add_other": return ["Something else", "/monitors/create"];
    }
  })();
  return (
    <Button size="sm" variant={main ? "default" : "outline"} asChild>
      <Link href={href}>{label}</Link>
    </Button>
  );
}

/** The one sentence that says if something needs you: what, how long, who has it, and what to do. */
export function TopLineBanner({ line, pictures, now, userId, setupHref = "/monitors/create?type=website", retry }: {
  line: TopLine; pictures?: CommandCenter["pagerPictures"]; now: number; userId: string | null; setupHref?: string;
  /** Shown while the page gets no answer. */
  retry?: { busy: boolean; run: () => void };
}) {
  const title = useRef<HTMLHeadingElement>(null);
  const Icon = ICON[line.kind];
  const tone = TONE[line.tone];
  const actions = line.actions.length > 0 || retry;
  return (
    <section
      aria-labelledby="top-line"
      data-testid="top-line"
      data-kind={line.kind}
      className={cn("flex flex-wrap items-center justify-between gap-x-8 gap-y-3 rounded-xl border px-5 py-4 max-sm:-mx-6 max-sm:rounded-none max-sm:border-x-0 max-sm:px-6", tone.box)}
    >
      <div className="min-w-0 flex-1 basis-80 space-y-1">
        <p className={cn("flex items-center gap-1.5 text-sm font-medium", tone.state)}>
          <Icon aria-hidden="true" className="h-4 w-4 shrink-0" />
          {sentence(line.state, now)}
        </p>
        {/* Takes the focus when the Acknowledge button goes away. */}
        <h2 id="top-line" ref={title} tabIndex={-1} className="text-xl font-semibold [overflow-wrap:anywhere] focus:outline-none">
          {sentence(line.title, now)}
        </h2>
        <p className="text-sm text-muted-foreground">{sentence(line.text, now)}</p>
      </div>
      {Boolean(line.pager?.length) && (
        <ul aria-label="Who has it" className="space-y-2 max-sm:w-full">
          {line.pager!.map((person, index) => (
            <li key={index} className="flex items-center gap-2.5 text-sm">
              <UserAvatar name={person.name} userId={pictures?.[index]?.userId ?? person.id} image={pictures?.[index]?.image} className="h-8 w-8" />
              <span className="min-w-0">
                <span className="block truncate font-medium">{person.id !== null && person.id === userId ? "You" : person.name}</span>
                <span className="block text-muted-foreground">{sentence(person.note, now)}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      {actions && (
        <div className="flex flex-wrap gap-2 max-sm:w-full max-sm:[&_a]:h-10 max-sm:[&_button]:h-10">
          {line.actions.map((action, index) => (
            <ActionButton key={action.type} action={action} main={index === 0} setupHref={setupHref} onAcknowledged={() => title.current?.focus()} />
          ))}
          {retry && (
            <Button size="sm" variant="outline" onClick={retry.run} disabled={retry.busy}>
              {retry.busy && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />}Try again
            </Button>
          )}
        </div>
      )}
      {line.cause && (
        <p className="flex w-full gap-1.5 text-sm">
          <Sparkles aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-ai" />
          <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere] max-sm:line-clamp-3" title={line.cause}><span className="font-medium">Likely cause, from AI:</span> {line.cause}</span>
        </p>
      )}
    </section>
  );
}
