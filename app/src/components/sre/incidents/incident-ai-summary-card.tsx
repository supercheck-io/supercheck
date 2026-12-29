"use client";

import { ArrowRight, CircleAlert, Sparkles } from "lucide-react";

import type { SreIncidentDetail } from "@/actions/sre-incidents";
import { Button } from "@/components/ui/button";
import { TableBadge, type TableBadgeTone } from "@/components/ui/table-badge";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { IconTile } from "@/components/sre/incidents/incident-ui";
import { reportHeadline } from "@/lib/sre/evidence-brief-summary";
import { beforeReopen } from "@/lib/sre/incident-open-period";
import { stripEvidenceIdLists } from "@/sre/lib/investigation-output";

type IncidentAiSummaryCardProps = {
  rootCauseSummary: string | null;
  /** Decimal string from the database (0-1). */
  confidenceScore: string | null;
  investigationStatus: "running" | "completed" | "failed" | "aborted" | "timed_out" | null;
  /** Latest investigation run; enables live progress and failure details. */
  investigation?: SreIncidentDetail["latestInvestigation"];
  /** Whole-investigation feedback control, shown at the right of the footer. */
  feedback?: React.ReactNode;
  /** Switches to the Investigation tab. */
  onOpenInvestigation?: () => void;
  /** Run controls shown when nothing has been analysed yet, so the first run starts from the card. */
  runControls?: React.ReactNode;
  /** Why no AI run started by itself, shown while nothing has been analysed yet. */
  skippedReason?: string | null;
  /** The text is from before the incident was last reopened. */
  beforeReopen?: boolean;
  /** What produced the text: only an investigation carries a confidence rating. */
  source?: "investigation" | "brief" | "triage";
  /** A resolved incident has no next step to take; the checks stay on the Investigation tab. */
  resolved?: boolean;
  /** What evidence the last run lacked and the fix, when it could not conclude. */
  inconclusiveHint?: React.ReactNode;
};

const SOURCE_LABEL = { brief: "From the evidence brief", triage: "From AI triage" } as const;

export function confidenceLabel(score: string | null): {
  label: "High" | "Medium" | "Low" | "Inconclusive";
  tone: TableBadgeTone;
} {
  const value = score === null ? NaN : Number(score);
  if (!Number.isFinite(value)) return { label: "Inconclusive", tone: "slate" };
  if (value >= 0.75) return { label: "High", tone: "success" };
  if (value >= 0.5) return { label: "Medium", tone: "warning" };
  if (value > 0) return { label: "Low", tone: "danger" };
  return { label: "Inconclusive", tone: "slate" };
}


// Older free-text reports open with a title or Overview heading, then field lines that repeat the page header.
const REPORT_TITLE = /^\s*(?:#{1,4}\s*)?(?:\*\*)?(?:incident (?:investigation )?report|overview|report details)(?:\*\*)?:?\s*$/i;
const HEADER_FIELD =
  /^\s*[-*]?\s*\*\*(?:incident(?: title)?|title|severity|status|primary service|evidence source|evidence items|primary signal)(?::\*\*|\*\*:).*$|^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/i;

/** Drops a leading report header (title, severity, status, service); a summary that starts with a finding is kept whole. */
export function stripReportBoilerplate(text: string) {
  const lines = text.split("\n");
  let start = 0;
  while (start < lines.length && !lines[start]!.trim()) start += 1;
  if (start >= lines.length || !REPORT_TITLE.test(lines[start]!)) return text.trim();
  while (start < lines.length && (!lines[start]!.trim() || REPORT_TITLE.test(lines[start]!) || HEADER_FIELD.test(lines[start]!))) start += 1;
  return lines.slice(start).join("\n").trim();
}

const RAW_UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
// The lookbehind skips Markdown link and image destinations: "](...)".
const ID_ASIDE = /\s*(?<!\])\(([^()]*\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b[^()]*)\)/gi;
// Asides that are only a label for an id, such as "(for example, <uuid>)" or "(id: <uuid>)".
const ID_LABEL_ONLY = /^\s*(?:(?:for example|e\.g\.|eg|id|ids|ref|see|monitor|run|evidence)\s*[,:]?\s*)?(?:[0-9a-f-]{36}[\s,;]*)+$/i;

/** Drops an aside that only labels a raw id; any other aside keeps its words and loses only the id. */
function dropRawIds(text: string) {
  return text.replace(ID_ASIDE, (match, inner: string) => {
    if (ID_LABEL_ONLY.test(inner)) return "";
    return match.replace(RAW_UUID, "").replace(/\(\s+/, "(").replace(/\s+([,.;:)])/g, "$1").replace(/\s{2,}/g, " ");
  });
}

/** The text shown as the conclusion: structured conclusion, else a legacy full report, else the stored headline. */
export function getInvestigationConclusion(
  investigation: SreIncidentDetail["latestInvestigation"] | undefined,
  rootCauseSummary: string | null,
) {
  const structured = investigation?.structured ?? null;
  // Runs without structured output keep their full report, which is longer than the stored headline.
  const fullReport = !structured && investigation?.status === "completed" ? investigation.summary : null;
  const raw = structured?.conclusion ?? fullReport ?? rootCauseSummary;
  // Runs stored before ids were stripped at parse time still carry inline id lists.
  // An aside that only carries a raw id, like "(for example, 01a1f039-…)", means nothing to a reader.
  const stripped = raw ? dropRawIds(stripEvidenceIdLists(raw)) : raw;
  return stripped ? stripReportBoilerplate(stripped) || stripped : stripped;
}

/**
 * True when the incident's stored root cause is the evidence brief's headline, not an investigation's conclusion.
 * Before any investigation everything stored came from a brief; after one, only an exact match with the brief counts.
 */
export function rootCauseFromBrief(detail: Pick<SreIncidentDetail, "incident" | "latestBrief" | "latestInvestigation">) {
  const stored = detail.incident.rootCauseSummary;
  if (!stored) return false;
  const brief = detail.latestBrief?.agentStateSnapshot?.summary;
  if (typeof brief === "string" && (stored === brief || stored === reportHeadline(brief, 2000))) return true;
  return !detail.latestInvestigation;
}

type Analysis = Pick<SreIncidentDetail, "incident" | "latestInvestigation" | "triageSummary" | "triageBeforeReopen">;

/**
 * The investigation whose result the page shows. After a reopen, an earlier one stays as the previous conclusion
 * (`previous`) until the new outage has a result of its own; one that never finished is not worth keeping.
 */
export function shownInvestigation(detail: Analysis): { run: SreIncidentDetail["latestInvestigation"]; previous: boolean } {
  const run = detail.latestInvestigation;
  if (!run || !beforeReopen(detail.incident, run)) return { run, previous: false };
  const newer = detail.incident.rootCauseSummary || (detail.triageSummary && !detail.triageBeforeReopen);
  return run.status === "completed" && !newer ? { run, previous: true } : { run: null, previous: false };
}

export const PARTIAL_RESULT = "Partial result: the investigation reached its step limit before it finished.";
export const PREVIOUS_CONCLUSION = "Previous conclusion, from before this incident was reopened";

export function IncidentAiSummaryCard({
  rootCauseSummary,
  confidenceScore,
  investigationStatus,
  investigation = null,
  feedback,
  onOpenInvestigation,
  runControls,
  skippedReason = null,
  source = "investigation",
  resolved = false,
  inconclusiveHint,
  beforeReopen: previous = false,
}: IncidentAiSummaryCardProps) {
  const running = investigationStatus === "running";
  const structured = investigation?.structured ?? null;
  // The card shows one paragraph; the full report is on the Investigation tab.
  const headline = reportHeadline(getInvestigationConclusion(investigation, rootCauseSummary));
  // With a skip reason, the unfinished run is from before the incident was reopened.
  const failed =
    !(skippedReason && !headline) &&
    (investigationStatus === "failed" || investigationStatus === "aborted" || investigationStatus === "timed_out");
  const inconclusive = structured ? structured.outcome === "inconclusive" : false;
  // The run's own score first: the incident row can lag behind a run that just completed.
  const confidence = confidenceLabel(structured ? String(structured.confidence) : rootCauseSummary ? confidenceScore : null);
  // Runs before structured output stored no score; show no rating rather than a misleading one.
  const unrated = !structured && (!rootCauseSummary || confidenceScore === null);
  const rated = !previous && source === "investigation" && investigationStatus === "completed" && !investigation?.partial && !unrated;
  const stepCount = investigation?.steps.length ?? 0;
  const nextCheck = resolved || previous ? null : (structured?.nextChecks[0] ?? null);

  return (
    <Card data-testid="incident-ai-summary" className="flex shrink-0 flex-col gap-3 py-4 shadow-none">
      <CardHeader className="flex flex-row items-center justify-between gap-3 space-y-0 px-4 py-0">
        <CardTitle id="incident-ai-summary-title" className="flex items-center gap-2 text-sm font-semibold">
          <IconTile icon={Sparkles} tone="violet" />
          Summary
        </CardTitle>
        {headline && source !== "investigation" && (
          <span className="text-xs text-muted-foreground">{SOURCE_LABEL[source]}</span>
        )}
        {headline && rated && (
          inconclusive || confidence.label === "Inconclusive" ? (
            <TableBadge tone="warning" compact aria-label="Confidence: Inconclusive">
              Inconclusive
            </TableBadge>
          ) : (
            <TableBadge tone={confidence.tone} compact aria-label={`Confidence: ${confidence.label}`}>
              Confidence: {confidence.label}
            </TableBadge>
          )
        )}
      </CardHeader>
      <CardContent className="space-y-3 px-4 pb-0">
        {running && (
          <p role="status" className="text-sm text-muted-foreground">
            {stepCount > 0
              ? `Working: ${stepCount} ${stepCount === 1 ? "check" : "checks"} done so far.`
              : "Waiting for the first findings."}
          </p>
        )}
        {failed && (
          // One calm line here; the reason is shown once, on the Investigation tab.
          <p role="status" className="flex items-start gap-2 text-sm text-muted-foreground">
            <CircleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
            <span>
              The last investigation did not finish.
              {headline && source === "investigation" ? " Showing the previous conclusion." : ""}
            </span>
          </p>
        )}
        {headline ? (
          <div className="space-y-1.5">
            {/* The Inconclusive badge says the same when the run is rated. */}
            {previous && <p className="text-xs text-muted-foreground">{PREVIOUS_CONCLUSION}</p>}
            {inconclusive && !rated && (
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                No root cause established
              </p>
            )}
            {running && source === "investigation" && (
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Previous conclusion</p>
            )}
            <p data-testid="ai-summary-body" className="break-words text-[15px] leading-relaxed">
              {headline}
            </p>
            {investigation?.partial && <p className="text-xs text-muted-foreground">{PARTIAL_RESULT}</p>}
            {structured?.downgraded && (
              <p className="text-xs text-muted-foreground">
                The model suggested a cause, but the cited evidence did not support it, so this is reported as inconclusive.
              </p>
            )}
          </div>
        ) : (
          !running && !failed && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="min-w-0 text-sm text-muted-foreground">
                {skippedReason ? `AI did not start automatically. ${skippedReason}` : "No AI analysis yet."}
              </p>
              {runControls}
            </div>
          )
        )}
        {!running && inconclusiveHint}
        {nextCheck && !running && (
          <p className="flex gap-2 rounded-md bg-violet-500/5 px-3 py-2 text-sm">
            <ArrowRight className="mt-0.5 size-4 shrink-0 text-violet-500" aria-hidden="true" />
            <span className="min-w-0 break-words">
              <span className="font-medium">Next step: </span>
              <span className="text-muted-foreground">{nextCheck}</span>
            </span>
          </p>
        )}
        {(headline || running || failed) && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
            {onOpenInvestigation && (
              <Button type="button" variant="ghost" size="sm" className="-ml-2 h-7 text-muted-foreground" onClick={onOpenInvestigation}>
                View investigation
                <ArrowRight className="h-4 w-4" />
              </Button>
            )}
            {feedback}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
