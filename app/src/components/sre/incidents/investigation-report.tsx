"use client";

import { useEffect, useState } from "react";
import {
  Activity,
  CircleAlert,
  ArrowRight,
  Bell,
  ChevronRight,
  CircleCheck,
  Clock,
  Database,
  FileText,
  GitCommitHorizontal,
  MoreHorizontal,
  Network,
  Paperclip,
  ScrollText,
  Sparkles,
  Waypoints,
  type LucideIcon,
} from "lucide-react";

import type { SreIncidentDetail } from "@/actions/sre-incidents";
import { evidenceSourceLabel } from "@/components/sre/connectors/connector-catalog";
import { EvidenceDetailsDialog } from "@/components/sre/incidents/evidence-details-dialog";
import { GenerateEvidenceBriefButton } from "@/components/sre/incidents/generate-evidence-brief-button";
import { formatAgo } from "@/components/sre/incidents/incident-age";
import { confidenceLabel, getInvestigationConclusion, PARTIAL_RESULT, PREVIOUS_CONCLUSION, rootCauseFromBrief, shownInvestigation } from "@/components/sre/incidents/incident-ai-summary-card";
import { IconTile, SectionTitle, type IconTone } from "@/components/sre/incidents/incident-ui";
import { InconclusiveHint, inconclusiveReason } from "@/components/sre/incidents/inconclusive-hint";
import { InvestigationHypotheses } from "@/components/sre/incidents/investigation-hypotheses";
import { InvestigationStepTrace } from "@/components/sre/incidents/investigation-step-trace";
import { SreIncidentBriefReportActions } from "@/components/sre/incidents/sre-incident-brief-report";
import { SreInvestigationPanel, SreReportSnapshotMenuItem } from "@/components/sre/incidents/sre-investigation-panel";
import { SreMessageContent } from "@/components/sre/sre-message-content";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { TableBadge } from "@/components/ui/table-badge";
import { beforeReopen } from "@/lib/sre/incident-open-period";

/** Where the Investigation tab scrolls to when it opens. `n` makes a repeated request fire again. */
export type ReportFocus = { target: string; n: number };

const SECTION_ID = "sre-report-";
const NEXT_STEPS_COLLAPSED = 3;

function Section({
  id,
  title,
  icon,
  tone,
  count,
  action,
  children,
}: {
  id: string;
  title: string;
  icon: LucideIcon;
  tone: IconTone;
  count?: number;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section id={`${SECTION_ID}${id}`} aria-labelledby={`${SECTION_ID}${id}-title`} className="scroll-mt-4 space-y-3">
      <SectionTitle id={`${SECTION_ID}${id}-title`} icon={icon} tone={tone} count={count} action={action}>
        {title}
      </SectionTitle>
      {children}
    </section>
  );
}

const EVIDENCE_TYPE: Record<string, { label: string; icon: LucideIcon; tone: IconTone }> = {
  metric: { label: "Metric", icon: Activity, tone: "blue" },
  log: { label: "Log", icon: ScrollText, tone: "slate" },
  trace: { label: "Trace", icon: Waypoints, tone: "blue" },
  artifact: { label: "Artifact", icon: Paperclip, tone: "slate" },
  deployment: { label: "Deployment", icon: GitCommitHorizontal, tone: "sky" },
  event: { label: "Event", icon: Bell, tone: "amber" },
  document: { label: "Document", icon: FileText, tone: "sky" },
  topology: { label: "Topology", icon: Network, tone: "emerald" },
};
const OTHER_EVIDENCE = { label: "Evidence", icon: Database, tone: "slate" } as const;

function formatTime(value: Date | string | null) {
  if (!value) return null;
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(value));
}

type EvidenceItem = SreIncidentDetail["evidence"][number];

/**
 * Groups evidence by source, then folds results with the same type and title into one row.
 * Input order (newest first) is kept, so each row opens its newest result.
 */
export function groupEvidence(evidence: EvidenceItem[]) {
  const groups = new Map<string, { source: string; label: string; rows: Map<string, EvidenceItem[]> }>();
  for (const item of evidence) {
    const source = item.sourceType || "other";
    const group = groups.get(source) ?? { source, label: evidenceSourceLabel(source), rows: new Map() };
    const key = `${item.evidenceType}\u0000${item.title.trim().toLowerCase()}`;
    group.rows.set(key, [...(group.rows.get(key) ?? []), item]);
    groups.set(source, group);
  }
  return [...groups.values()].map((group) => ({ ...group, rows: [...group.rows.values()] }));
}

/** Every result folded into a row, each openable on its own: same titles can hide different resources or failures. */
export function FoldedResults({ items }: { items: EvidenceItem[] }) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="group/fold ml-12 mb-2 inline-flex items-center gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronRight className="size-3.5 transition-transform group-data-[state=open]/fold:rotate-90" aria-hidden="true" />
        Show all {items.length} results
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="mb-2 ml-12 mr-3 divide-y rounded-md border text-xs">
          {items.map((entry) => (
            <li key={entry.id}>
              <EvidenceDetailsDialog item={entry}>
                <button
                  type="button"
                  aria-label={`View evidence: ${entry.title}, ${formatTime(entry.observedAt) ?? "time not recorded"}`}
                  className="flex w-full min-w-0 items-center gap-3 px-2.5 py-1.5 text-left hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">{entry.summary || entry.title}</span>
                  <span className="shrink-0 tabular-nums text-muted-foreground" suppressHydrationWarning>
                    {formatTime(entry.observedAt)}
                  </span>
                </button>
              </EvidenceDetailsDialog>
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}

function EvidenceList({
  evidence,
  citedInConclusion,
  hypothesisTitles,
}: {
  evidence: EvidenceItem[];
  /** Evidence ids the conclusion relies on. */
  citedInConclusion: Set<string>;
  /** Evidence id to the hypotheses that cite it. */
  hypothesisTitles: Map<string, string[]>;
}) {
  if (evidence.length === 0) {
    return <p className="text-sm text-muted-foreground">No evidence gathered yet.</p>;
  }
  return (
    <div className="space-y-4">
      {groupEvidence(evidence).map((group) => {
        const count = group.rows.reduce((total, row) => total + row.length, 0);
        return (
          <section key={group.source} aria-label={`${group.label} evidence`} className="space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground">
              {group.label} <span className="tabular-nums">· {count} {count === 1 ? "result" : "results"}</span>
            </p>
            <ul className="divide-y rounded-lg border">
              {group.rows.map((items) => {
                // The row opens the cited result when there is one, else the newest.
                const item = items.find((entry) => citedInConclusion.has(entry.id)) ?? items[0]!;
                const type = EVIDENCE_TYPE[item.evidenceType] ?? OTHER_EVIDENCE;
                const cited = items.some((entry) => citedInConclusion.has(entry.id));
                const hypotheses = [...new Set(items.flatMap((entry) => hypothesisTitles.get(entry.id) ?? []))];
                const why = cited
                  ? "Cited in the conclusion"
                  : hypotheses.length > 0
                    ? `Supports: ${hypotheses.join("; ")}`
                    : null;
                return (
                  <li key={item.id} className="relative">
                    {/* Every folded result keeps its anchor, so links to any of them land on this row. */}
                    {items.map((entry) => (
                      <span key={entry.id} id={entry.id === item.id ? undefined : `sre-evidence-${entry.id}`} className="absolute top-0 scroll-mt-4" aria-hidden="true" />
                    ))}
                    <EvidenceDetailsDialog item={item}>
                      <button
                        type="button"
                        id={`sre-evidence-${item.id}`}
                        aria-label={`View evidence: ${item.title}${items.length > 1 ? ` (${items.length} similar results)` : ""}`}
                        className="flex w-full min-w-0 scroll-mt-4 items-start gap-3 px-3 py-2.5 text-left hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        <IconTile icon={type.icon} tone={type.tone} />
                        <span className="min-w-0 flex-1 space-y-0.5">
                          <span className="flex min-w-0 items-center gap-2">
                            <span className="truncate text-sm font-medium">{item.title}</span>
                            {items.length > 1 && (
                              <TableBadge tone="slate" compact className="shrink-0 tabular-nums">
                                ×{items.length}
                              </TableBadge>
                            )}
                          </span>
                          {why && <span className="block text-xs font-medium text-ai">{why}</span>}
                          <span className="line-clamp-2 break-words text-xs text-muted-foreground">
                            {item.summary || type.label}
                          </span>
                        </span>
                        <span className="shrink-0 pt-0.5 text-xs tabular-nums text-muted-foreground" suppressHydrationWarning>
                          {formatTime(item.observedAt)}
                        </span>
                      </button>
                    </EvidenceDetailsDialog>
                    {items.length > 1 && <FoldedResults items={items} />}
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function hypothesisTitlesByEvidence(hypotheses: NonNullable<SreIncidentDetail["latestInvestigation"]>["hypotheses"]) {
  const titles = new Map<string, string[]>();
  for (const hypothesis of hypotheses) {
    if (hypothesis.state === "ruled_out") continue;
    for (const id of hypothesis.evidenceIds) titles.set(id, [...(titles.get(id) ?? []), hypothesis.title]);
  }
  return titles;
}

/**
 * The Investigation tab: one report. Conclusion first (the AI investigation, or the evidence brief until
 * one has run), then hypotheses, evidence and the step trace. Similar incidents are in the page's right-hand column.
 */
export function InvestigationReport({
  detail,
  focus,
  serviceMappingHref,
}: {
  detail: SreIncidentDetail;
  focus: ReportFocus | null;
  serviceMappingHref: string;
}) {
  const { incident, permissions, latestInvestigation: investigation } = detail;

  const savedSummary =
    typeof detail.latestBrief?.agentStateSnapshot?.summary === "string" ? detail.latestBrief.agentStateSnapshot.summary : "";
  const savedProvider = detail.latestBrief?.agentStateSnapshot?.provider;
  const [briefSummary, setBriefSummary] = useState(savedSummary);
  const [briefIsAi, setBriefIsAi] = useState<boolean | null>(
    savedProvider === "ai" ? true : savedProvider === "fallback" ? false : null,
  );
  const [streaming, setStreaming] = useState(false);
  // A failed regeneration puts the saved brief back instead of leaving the section blank or half-written.
  const restoreSavedBrief = () => {
    setBriefSummary(savedSummary);
    setBriefIsAi(savedProvider === "ai" ? true : savedProvider === "fallback" ? false : null);
    setStreaming(false);
  };

  useEffect(() => {
    if (!focus) return;
    const target = focus.target.startsWith("sre-evidence-") ? focus.target : `${SECTION_ID}${focus.target}`;
    document.getElementById(target)?.scrollIntoView?.({ block: "start" });
  }, [focus]);

  const running = investigation?.status === "running";
  // What the conclusion, hypotheses and steps come from; `previous` marks a run from before the incident was reopened.
  const { run, previous } = shownInvestigation(detail);
  const failed = run?.status === "failed" || run?.status === "aborted" || run?.status === "timed_out";
  const structured = run?.structured ?? null;
  // Before any investigation the stored root cause is only the brief's headline, so the brief itself is shown.
  // A stored root cause that is only the brief's headline is not an investigation conclusion: show the full brief.
  // A brief written just now is about the current outage, so it replaces a previous conclusion at once.
  const newBrief = streaming || briefSummary !== savedSummary;
  const investigationConclusion = previous && newBrief ? null : getInvestigationConclusion(
    run,
    run && !rootCauseFromBrief({ ...detail, latestInvestigation: run }) ? incident.rootCauseSummary : null,
  );
  const previousBrief = !newBrief && beforeReopen(incident, detail.latestBrief);
  // The brief stands in only until an investigation has produced something to read.
  const useBrief =
    !investigationConclusion &&
    (Boolean(briefSummary) || streaming) &&
    !(previousBrief && detail.triageSummary && !detail.triageBeforeReopen);
  // With neither, the triage finding is the conclusion (same order as the Overview summary card).
  const triageConclusion =
    !run && !useBrief ? getInvestigationConclusion(null, detail.triageSummary ?? null) : null;
  const conclusion = investigationConclusion ?? triageConclusion;
  const inconclusive = structured ? structured.outcome === "inconclusive" : false;
  const confidence = confidenceLabel(structured ? String(structured.confidence) : incident.confidenceScore);
  // Runs before structured output stored no score; show no rating rather than a misleading one.
  const unrated = !structured && incident.confidenceScore === null;
  // Only a completed investigation is rated; a brief, a triage summary or a failed run's earlier text is not.
  const showConfidence = !previous && run?.status === "completed" && !run.partial && Boolean(investigationConclusion) && !unrated;
  const nextChecks = structured?.nextChecks ?? [];
  const staleBrief = detail.latestBrief?.agentStateSnapshot?.evidenceCount;
  const briefOutdated = typeof staleBrief === "number" && staleBrief < detail.evidence.length;

  // The brief is the quick look before an investigation completes; after that the investigation is the report
  // (the server also stops a brief from replacing a completed investigation's result).
  const briefButton = permissions.canInvestigate && (previous || run?.status !== "completed") ? (
    <GenerateEvidenceBriefButton
      incidentId={incident.id}
      hasBrief={Boolean(detail.latestBrief) || Boolean(briefSummary)}
      variant="outline"
      // Streams into the conclusion only while the brief is what the conclusion shows.
      {...(previous || !investigationConclusion
        ? {
            onStreamStart: () => {
              setBriefSummary("");
              setBriefIsAi(null);
              setStreaming(true);
            },
            onStreamContent: (chunk: string) => setBriefSummary((current) => current + chunk),
            onStreamDone: (result: { brief?: { summary: string; provider: "ai" | "fallback" } }) => {
              if (result.brief) {
                setBriefSummary(result.brief.summary);
                setBriefIsAi(result.brief.provider === "ai");
              }
              setStreaming(false);
            },
            onStreamError: restoreSavedBrief,
          }
        : {})}
    />
  ) : null;

  const gap = previous ? null : inconclusiveReason({ ...detail, latestInvestigation: run }, serviceMappingHref);
  const stepsDone = investigation?.steps.length ?? 0;
  const [allSteps, setAllSteps] = useState(false);
  const shownChecks = allSteps ? nextChecks : nextChecks.slice(0, NEXT_STEPS_COLLAPSED);
  const lastRun = investigation
    ? running
      ? "Investigation in progress"
      : `Last run ${investigation.status === "completed" ? "completed" : "ended"} ${formatAgo(investigation.completedAt ?? investigation.createdAt)}`
    : "No investigation has run yet";
  const snapshotSaved = detail.latestReportSnapshot && investigation && detail.latestReportSnapshot.investigationRunId === investigation.id;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 pt-1.5 text-xs text-muted-foreground">
          {running ? (
            <span role="status" className="inline-flex items-center gap-2 font-medium text-ai">
              <span aria-hidden="true" className="relative flex size-2">
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-violet-500 opacity-60" />
                <span className="relative inline-flex size-2 rounded-full bg-violet-500" />
              </span>
              {stepsDone > 0 ? `Investigating: ${stepsDone} ${stepsDone === 1 ? "check" : "checks"} done` : "Investigating"}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5">
              <Clock className="size-3.5" aria-hidden="true" />
              {lastRun}
            </span>
          )}
          {snapshotSaved && (
            <span className="inline-flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400">
              <CircleCheck className="size-3.5" aria-hidden="true" />
              Snapshot saved
            </span>
          )}
        </p>
        {permissions.canInvestigate && (
          <SreInvestigationPanel
            key={`${incident.id}:${investigation?.id ?? "no-investigation"}`}
            incidentId={incident.id}
            hasPrimaryService={Boolean(incident.primaryServiceId)}
            serviceMappingHref={serviceMappingHref}
            canMapService={permissions.canUpdate}
            latestInvestigation={investigation}
            canInvestigate={permissions.canInvestigate}
            canUseLiveConnectors={permissions.canUseLiveConnectors}
            hasValidConnector={detail.capabilities.hasValidConnector}
            investigationEnabled={detail.capabilities.investigationEnabled}
          >
            {investigation?.status === "completed" && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="icon" className="h-8 w-8" aria-label="More investigation actions">
                    <MoreHorizontal className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <SreReportSnapshotMenuItem incidentId={incident.id} latestInvestigation={investigation} />
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </SreInvestigationPanel>
        )}
      </div>

      <Section
        id="conclusion"
        title="Conclusion"
        icon={Sparkles}
        tone="violet"
        action={
          showConfidence &&
          (inconclusive || confidence.label === "Inconclusive" ? (
            <TableBadge tone="warning" compact aria-label="Confidence: Inconclusive">
              Inconclusive
            </TableBadge>
          ) : (
            <TableBadge tone={confidence.tone} compact aria-label={`Confidence: ${confidence.label}`}>
              Confidence: {confidence.label}
            </TableBadge>
          ))
        }
      >
        {failed && (
          // A resolved incident needs no attention, so its note stays neutral.
          <Alert variant={incident.status === "resolved" ? "default" : "warning"} role="status">
            <CircleAlert aria-hidden="true" />
            <AlertTitle>Last investigation did not finish</AlertTitle>
            <AlertDescription className="break-words text-muted-foreground">
              {investigation?.summary || "No completed report is available. Review the saved evidence before trying again."}
            </AlertDescription>
          </Alert>
        )}
        {conclusion ? (
          <div className="space-y-3">
            {triageConclusion && <p className="text-xs text-muted-foreground">From AI triage. Run an investigation for a full analysis.</p>}
            {previous || (triageConclusion && detail.triageBeforeReopen)
              ? <p className="text-xs text-muted-foreground">{PREVIOUS_CONCLUSION}</p>
              : (failed || running) && <p className="text-xs text-muted-foreground">Previous conclusion</p>}
            <div className="break-words rounded-lg border-l-2 border-violet-500/60 bg-muted/30 px-4 py-3 text-sm leading-relaxed">
              <SreMessageContent content={conclusion} />
            </div>
            {investigationConclusion && run?.partial && <p className="text-xs text-muted-foreground">{PARTIAL_RESULT}</p>}
            {structured?.downgraded && (
              <p className="text-xs text-muted-foreground">
                The model suggested a cause, but the cited evidence did not support it, so this is reported as inconclusive.
              </p>
            )}
            {gap && <InconclusiveHint reason={gap} />}
            {nextChecks.length > 0 && !running && (
              <div className="space-y-1.5">
                <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {incident.status === "resolved" ? "Suggested checks" : "Next steps"}
                </p>
                <ul className="space-y-1.5 text-sm">
                  {shownChecks.map((step, index) => (
                    <li key={index} className="flex gap-2 break-words">
                      <ArrowRight className="mt-0.5 size-4 shrink-0 text-violet-500" aria-hidden="true" />
                      <span className="min-w-0">{step}</span>
                    </li>
                  ))}
                </ul>
                {nextChecks.length > NEXT_STEPS_COLLAPSED && (
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    className="h-auto px-0 text-xs text-muted-foreground"
                    aria-expanded={allSteps}
                    onClick={() => setAllSteps((value) => !value)}
                  >
                    {allSteps ? "Show fewer" : `Show all ${nextChecks.length} steps`}
                  </Button>
                )}
              </div>
            )}
            {!streaming && briefButton}
          </div>
        ) : useBrief ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">
                {streaming
                  ? "Generating the evidence brief..."
                  : briefIsAi === false
                    ? "Basic summary of the saved evidence (AI unavailable). Run an investigation for a full analysis."
                    : "Summary of the saved evidence. Run an investigation for a full analysis."}
                {previousBrief && " It is from before this incident was reopened."}
              </p>
              {briefSummary && (
                <SreIncidentBriefReportActions
                  incidentNumber={incident.incidentNumber}
                  incidentTitle={incident.title}
                  content={briefSummary}
                  disabled={streaming}
                />
              )}
            </div>
            <div aria-busy={streaming} className="break-words text-sm leading-relaxed">
              <SreMessageContent content={briefSummary} />
            </div>
            {briefOutdated && !streaming && (
              <p className="text-xs text-muted-foreground">Newer evidence has been collected since this brief. Regenerate it to include that.</p>
            )}
            {!streaming && briefButton}
          </div>
        ) : (
          running ? (
            // Decorative: the status line at the top of the tab already announces progress.
            <div aria-hidden="true" data-testid="conclusion-placeholder" className="space-y-2 rounded-lg bg-muted/30 px-4 py-3">
              <Skeleton className="h-3.5 w-11/12" />
              <Skeleton className="h-3.5 w-4/5" />
              <Skeleton className="h-3.5 w-2/3" />
              <p className="pt-1 text-xs text-muted-foreground">The conclusion appears here when the run finishes.</p>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm text-muted-foreground">
                {permissions.canInvestigate
                  ? "No conclusion yet. Run an investigation, or generate a brief from the saved evidence."
                  : "No conclusion yet."}
              </p>
              {briefButton}
            </div>
          )
        )}
      </Section>

      {run && (
        <InvestigationHypotheses
          incidentId={incident.id}
          investigation={run}
          evidence={detail.evidence}
          canGiveFeedback={permissions.canUpdate}
        />
      )}

      <Section id="evidence" title="Evidence" icon={Database} tone="blue" count={detail.evidence.length || undefined}>
        <EvidenceList
          evidence={detail.evidence}
          citedInConclusion={new Set(structured?.topEvidenceIds ?? [])}
          hypothesisTitles={hypothesisTitlesByEvidence(run?.hypotheses ?? [])}
        />
      </Section>

      {run && (
        <InvestigationStepTrace key={run.id} steps={run.steps} running={running} />
      )}

    </div>
  );
}
