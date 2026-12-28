"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Check, ChevronLeft, CircleCheck, ExternalLink, FileText, LayoutDashboard, Loader2, MoreHorizontal, Sparkles } from "lucide-react";

import type { SreIncidentDetail } from "@/actions/sre-incidents";
import type { SreServiceListItem } from "@/actions/sre-services";
import { IncidentPagingCard } from "@/components/on-call/incident-paging-card";
import { AcknowledgeSreIncidentButton } from "@/components/sre/incidents/acknowledge-sre-incident-button";
import { EditSreIncidentDialog } from "@/components/sre/incidents/edit-sre-incident-dialog";
import { IncidentAiSummaryCard, rootCauseFromBrief, shownInvestigation } from "@/components/sre/incidents/incident-ai-summary-card";
import { IncidentSidebar, SEVERITY_TONES } from "@/components/sre/incidents/incident-sidebar";
import { IncidentTimeline } from "@/components/sre/incidents/incident-timeline";
import { InvestigationFeedback } from "@/components/sre/incidents/investigation-feedback";
import { InconclusiveHint, inconclusiveReason } from "@/components/sre/incidents/inconclusive-hint";
import { InvestigationReport, type ReportFocus } from "@/components/sre/incidents/investigation-report";
import { PostmortemCard } from "@/components/sre/incidents/postmortem-card";
import { OPEN_POSTMORTEM_EVENT, ResolveSreIncidentDialog } from "@/components/sre/incidents/resolve-sre-incident-dialog";
import { SimilarIncidentsCard } from "@/components/sre/incidents/similar-incidents-card";
import { SreInvestigationPanel } from "@/components/sre/incidents/sre-investigation-panel";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { TableBadge } from "@/components/ui/table-badge";
import { isNoEvidenceBrief, reportHeadline } from "@/lib/sre/evidence-brief-summary";
import { getDisplayStatus } from "@/lib/sre/incident-status-display";
import { COLUMN_SCROLL, TAB_TRIGGER } from "@/components/sre/incidents/incident-ui";
import { runbookLabel } from "@/lib/runbook-url";

type IncidentTab = "overview" | "investigation" | "postmortem";
/** The `?tab=` values the page accepts: the three tabs plus the legacy `evidence` and `brief` links. */
export type IncidentTabParam = IncidentTab | "evidence" | "brief";

type SreIncidentDetailViewProps = {
  detail: SreIncidentDetail;
  services: SreServiceListItem[];
  initialTab?: IncidentTabParam;
};

// Legacy ?tab= links open the Investigation tab on the matching section.
const FOCUS_FOR_LINK: Partial<Record<IncidentTabParam, string>> = {
  evidence: "evidence",
  brief: "conclusion",
};

/** Pre-fills the resolve dialog with one paragraph; the person still reads and confirms it. The no-evidence notice is not a cause. */
export function defaultResolutionNote(recoveredAt: string | null | undefined, rootCause: string | null) {
  const recovery = recoveredAt
    ? `The checks that raised this incident recovered on ${new Date(recoveredAt).toUTCString()} and are passing again.`
    : "";
  return [recovery, isNoEvidenceBrief(rootCause) ? "" : (reportHeadline(rootCause) ?? "")].filter(Boolean).join("\n\n");
}

/** Keeps the open tab in the URL so it survives a reload and can be shared. */
function writeTabToUrl(tab: IncidentTab) {
  const url = new URL(window.location.href);
  if (tab === "overview") url.searchParams.delete("tab");
  else url.searchParams.set("tab", tab);
  url.hash = "";
  // null, not history.state: Next.js skips its own sync when it sees its markers, and its next refresh would restore the old tab.
  window.history.replaceState(null, "", url);
}

export function SreIncidentDetailView({
  detail,
  services,
  initialTab = "overview",
}: SreIncidentDetailViewProps) {
  const { incident, permissions } = detail;
  const open = incident.status !== "resolved";
  const investigation = detail.latestInvestigation;
  const display = getDisplayStatus(incident.status, incident.acknowledgedAt);

  // #sre-evidence-<id> links open the Investigation tab on that evidence item. The view mounts client-side only.
  const [hashTarget] = useState(() =>
    typeof window !== "undefined" && window.location.hash.startsWith("#sre-evidence-") ? window.location.hash.slice(1) : null,
  );
  const [tab, setTab] = useState<IncidentTab>(
    hashTarget || initialTab === "evidence" || initialTab === "brief" ? "investigation" : initialTab,
  );
  const [focus, setFocus] = useState<ReportFocus | null>(
    hashTarget ? { target: hashTarget, n: 0 } : FOCUS_FOR_LINK[initialTab] ? { target: FOCUS_FOR_LINK[initialTab]!, n: 0 } : null,
  );
  const [editOpen, setEditOpen] = useState(false);
  /** The opening the resolve form was opened for. Kept while the page refreshes: the form is about that outage only. */
  const [resolving, setResolving] = useState<string | null>(null);
  // Resolved by someone else meanwhile: the form must not come back when it opens again.
  if (resolving && detail.incident.status === "resolved") setResolving(null);
  const [showCommander, setShowCommander] = useState(false);

  // The post-mortem tab exists once the incident is resolved; asking for it earlier shows the overview.
  const activeTab: IncidentTab = tab === "postmortem" && open ? "overview" : tab;

  const mainColumn = useRef<HTMLDivElement>(null);

  const changeTab = (value: string) => {
    const next = value as IncidentTab;
    setTab(next);
    setFocus(null);
    // Each tab starts at its top; the column would otherwise keep the previous tab's scroll position.
    if (mainColumn.current) mainColumn.current.scrollTop = 0;
    writeTabToUrl(next);
  };

  useEffect(() => {
    // Back and Forward change ?tab= without remounting the view (it is keyed by incident), so follow the URL.
    const onPopState = () => {
      const param = new URL(window.location.href).searchParams.get("tab") as IncidentTabParam | null;
      setTab(param === "investigation" || param === "evidence" || param === "brief" ? "investigation" : param === "postmortem" ? "postmortem" : "overview");
      const target = param ? FOCUS_FOR_LINK[param] : undefined;
      setFocus((current) => (target ? { target, n: (current?.n ?? 0) + 1 } : null));
      // Same as changeTab: the tab starts at its top.
      if (mainColumn.current) mainColumn.current.scrollTop = 0;
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    // The resolve toast's Post-mortem action; the detail refetch after resolving makes the tab appear.
    const onOpenPostmortem = () => {
      setTab("postmortem");
      writeTabToUrl("postmortem");
    };
    window.addEventListener(OPEN_POSTMORTEM_EVENT, onOpenPostmortem);
    return () => window.removeEventListener(OPEN_POSTMORTEM_EVENT, onOpenPostmortem);
  }, []);

  const opening = new Date(incident.reopenedAt ?? incident.createdAt).toISOString();
  const needsAck = permissions.canUpdate && open && !incident.acknowledgedAt;
  const needsResolve = permissions.canUpdate && open && Boolean(incident.acknowledgedAt);
  const canAddCommander = permissions.canUpdate && open && !incident.commanderUserId && !showCommander;
  const { run: shownRun, previous } = shownInvestigation(detail);
  const fromBrief = rootCauseFromBrief({ ...detail, latestInvestigation: shownRun });
  const summarySource = fromBrief ? "brief" : shownRun ? "investigation" : "triage";
  const overviewGap = previous ? null : inconclusiveReason({ ...detail, latestInvestigation: shownRun }, `/incidents/${incident.id}?edit=service`);
  const publicIncidents = detail.publicIncidents ?? [];
  const openPublicIncidents = publicIncidents.filter((post) => ["investigating", "identified", "monitoring"].includes(post.status));
  // The public side is over but the incident is still open: prompt, never close it automatically (a resolve needs a summary).
  // After a reopen, posts resolved before it belong to the closed period and say nothing about the new one.
  const publicAllResolved =
    open &&
    permissions.canUpdate &&
    publicIncidents.length > 0 &&
    publicIncidents.every((post) => post.status === "resolved") &&
    (!incident.reopenedAt || publicIncidents.some((post) => post.resolvedAt && post.resolvedAt > incident.reopenedAt!));
  const statusPagePosts = permissions.canPostToStatusPage ? openPublicIncidents : [];

  const runControls = permissions.canInvestigate ? (
    <SreInvestigationPanel
      key={`${incident.id}:${investigation?.id ?? "no-investigation"}`}
      incidentId={incident.id}
      hasPrimaryService={Boolean(incident.primaryServiceId)}
      serviceMappingHref={`/incidents/${incident.id}?edit=service`}
      canMapService={permissions.canUpdate}
      latestInvestigation={investigation}
      canInvestigate={permissions.canInvestigate}
      canUseLiveConnectors={permissions.canUseLiveConnectors}
      hasValidConnector={detail.capabilities.hasValidConnector}
      investigationEnabled={detail.capabilities.investigationEnabled}
    />
  ) : null;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-5">
      <header className="shrink-0 border-b pb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <Button asChild variant="outline" size="icon" className="h-8 w-8 shrink-0">
              <Link href="/incidents">
                <ChevronLeft className="h-4 w-4" />
                <span className="sr-only">Back to incidents</span>
              </Link>
            </Button>
            <h1 className="min-w-0 break-words text-xl font-semibold leading-tight sm:text-2xl">
              <span className="mr-2 text-muted-foreground">#{incident.incidentNumber}</span>
              {incident.title}
            </h1>
            <div className="flex shrink-0 items-center gap-2">
              <Tooltip>
                <TooltipTrigger asChild>
                  <span tabIndex={0} className="rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    <TableBadge tone={display.tone} compact>
                      {display.label}
                    </TableBadge>
                  </span>
                </TooltipTrigger>
                <TooltipContent className="max-w-xs text-xs">{display.description}</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span tabIndex={0} className="rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    <TableBadge tone={SEVERITY_TONES[incident.severity]} compact className="uppercase">
                      {incident.severity}
                    </TableBadge>
                  </span>
                </TooltipTrigger>
                <TooltipContent className="max-w-xs text-xs">
                  SEV1 is a customer-facing outage; SEV4 is minor with no customer impact.
                </TooltipContent>
              </Tooltip>
            </div>
          </div>
          <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
            {needsAck && <AcknowledgeSreIncidentButton incident={{ id: incident.id, number: incident.incidentNumber, runId: incident.runId ?? undefined, opening }} />}
            {needsResolve && (
              <Button size="sm" onClick={() => setResolving(opening)}>
                <Check className="h-4 w-4" />
                Resolve incident
              </Button>
            )}
            {detail.runbooks?.map((link) => (
              <Button key={link.url} asChild variant="outline" size="sm" className="max-w-full">
                <a href={link.url} target="_blank" rel="noopener noreferrer">
                  <ExternalLink className="h-4 w-4" aria-hidden="true" />
                  <span className="max-w-64 truncate">{runbookLabel(link, detail.runbooks!.length)}</span>
                </a>
              </Button>
            ))}
            {/* Always offered: every project role may ask Copilot (read-only chat). */}
            <Button asChild variant="outline" size="sm">
              <Link href={`/copilot?incident=${incident.id}`}>
                <Sparkles className="h-4 w-4 text-ai" aria-hidden="true" />
                Ask Copilot
              </Link>
            </Button>
            {permissions.canUpdate && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="icon" className="h-8 w-8" aria-label="More actions">
                    <MoreHorizontal className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => setEditOpen(true)}>Edit incident</DropdownMenuItem>
                  {canAddCommander && (
                    <DropdownMenuItem onSelect={() => setShowCommander(true)}>Add commander</DropdownMenuItem>
                  )}
                  {needsAck && <DropdownMenuItem onSelect={() => setResolving(opening)}>Resolve incident</DropdownMenuItem>}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>
      </header>

      {publicAllResolved && (
        <Alert variant="success" role="status" className="shrink-0" data-testid="public-resolved-banner">
          <CircleCheck className="h-4 w-4" />
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <AlertDescription>
              {publicIncidents.length === 1 ? "The public post is resolved." : "All public posts are resolved."} Resolve this incident too?
            </AlertDescription>
            <Button size="sm" variant="outline" onClick={() => setResolving(opening)}>
              Resolve incident
            </Button>
          </div>
        </Alert>
      )}

      {/* Tabs sit above both columns so the first card on each side starts on the same line. */}
      <Tabs value={activeTab} onValueChange={changeTab} className="flex min-h-0 min-w-0 flex-1 flex-col gap-4">
        <TabsList className="h-auto w-full shrink-0 flex-wrap justify-start self-start sm:w-auto">
          <TabsTrigger value="overview" className={TAB_TRIGGER}>
            <LayoutDashboard aria-hidden="true" />
            Overview
          </TabsTrigger>
          <TabsTrigger value="investigation" className={TAB_TRIGGER}>
            <Sparkles aria-hidden="true" />
            Investigation
            {investigation?.status === "running" && (
              <Loader2 className="animate-spin" aria-hidden="true" />
            )}
          </TabsTrigger>
          {!open && (
            <TabsTrigger value="postmortem" className={TAB_TRIGGER}>
              <FileText aria-hidden="true" />
              Post-mortem
            </TabsTrigger>
          )}
        </TabsList>

        <div className="grid min-h-0 min-w-0 flex-1 gap-4 lg:grid-cols-[minmax(0,1fr)_22rem] lg:grid-rows-[minmax(0,1fr)]">
          <div ref={mainColumn} className={`flex min-w-0 flex-col ${COLUMN_SCROLL}`}>

            {/* Kept mounted while hidden so an unsent note or a draft survives a tab switch. */}
            <TabsContent
              value="overview"
              forceMount
              hidden={activeTab !== "overview"}
              className="mt-0 flex min-w-0 flex-col gap-4 focus-visible:ring-inset focus-visible:ring-offset-0 data-[state=inactive]:hidden"
            >
              <IncidentPagingCard incidentId={incident.id} number={incident.incidentNumber} runId={incident.runId ?? undefined} open={open} needsSomeone={open && !incident.acknowledgedAt} canUpdate={permissions.canUpdate} canConfigure={permissions.canConfigureOnCall} />
              {/* The resolution is in the Resolved activity row and the post-mortem; the Summary card is the one paragraph here. */}
              <IncidentAiSummaryCard
                rootCauseSummary={incident.rootCauseSummary ?? detail.triageSummary ?? null}
                confidenceScore={incident.confidenceScore}
                investigationStatus={shownRun?.status ?? null}
                investigation={shownRun}
                beforeReopen={previous || (summarySource === "triage" && Boolean(detail.triageBeforeReopen))}
                onOpenInvestigation={() => changeTab("investigation")}
                runControls={runControls}
                skippedReason={detail.aiSkippedReason}
                source={summarySource}
                resolved={!open}
                // Only an open incident with a completed, inconclusive run gets the hint here; failed runs keep details on the Investigation tab.
                inconclusiveHint={overviewGap && open && shownRun?.status === "completed" ? <InconclusiveHint reason={overviewGap} /> : null}
                feedback={
                  permissions.canUpdate && shownRun?.status === "completed" ? (
                    <InvestigationFeedback
                      key={`feedback:${shownRun.id}`}
                      incidentId={incident.id}
                      investigationRunId={shownRun.id}
                      initial={shownRun.myFeedback.find((entry) => entry.hypothesisKey === null) ?? null}
                      label="this investigation"
                      compact
                    />
                  ) : null
                }
              />
              <IncidentTimeline
                incidentId={incident.id}
                canUpdate={permissions.canUpdate && open}
                live={open || investigation?.status === "running"}
                statusPagePosts={statusPagePosts}
              />
            </TabsContent>

            {/* Kept mounted while hidden so a streaming brief and the run options survive a tab switch. */}
            <TabsContent
              value="investigation"
              forceMount
              hidden={activeTab !== "investigation"}
              className="mt-0 min-w-0 rounded-md focus-visible:ring-inset focus-visible:ring-offset-0 data-[state=inactive]:hidden"
            >
              <InvestigationReport
                key={detail.latestBrief?.id ?? "no-brief"}
                detail={detail}
                focus={focus}
                serviceMappingHref={`/incidents/${incident.id}?edit=service`}
              />
            </TabsContent>

            {!open && (
              // Kept mounted while hidden so unsaved post-mortem edits survive a tab switch.
              <TabsContent
                value="postmortem"
                forceMount
                hidden={activeTab !== "postmortem"}
                className="mt-0 min-w-0 rounded-md focus-visible:ring-inset focus-visible:ring-offset-0 data-[state=inactive]:hidden"
              >
                {/* Not keyed by version: the card follows newer saves itself, so focus and an open edit survive a refetch. */}
                <PostmortemCard
                  incidentId={incident.id}
                  incidentNumber={incident.incidentNumber}
                  title={incident.title}
                  postmortem={incident.postmortem}
                  canEdit={permissions.canUpdate}
                />
              </TabsContent>
            )}
          </div>
          {/* Not sticky: with alerts and similar incidents the column can be taller than the window. */}
          <aside aria-label="Incident details" className={`flex min-w-0 flex-col gap-4 ${COLUMN_SCROLL}`}>
            <IncidentSidebar detail={detail} showCommander={showCommander} />
            <SimilarIncidentsCard incidentId={incident.id} />
          </aside>
        </div>
      </Tabs>

      <EditSreIncidentDialog
        incident={incident}
        services={services}
        canUpdate={permissions.canUpdate}
        open={editOpen}
        onOpenChange={setEditOpen}
      />
      {/* One dialog for both entry points: the header button once acknowledged, the menu before. */}
      {(needsAck || needsResolve) && (
        <ResolveSreIncidentDialog
          incidentId={incident.id}
          defaultSummary={defaultResolutionNote(detail.recoveredAt, incident.rootCauseSummary)}
          open={resolving !== null}
          opening={resolving ?? undefined}
          onOpenChange={(value) => setResolving(value ? opening : null)}
          statusPages={statusPagePosts.map((post) => post.statusPageName)}
        />
      )}
    </div>
  );
}
