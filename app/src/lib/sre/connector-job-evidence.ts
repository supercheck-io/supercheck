import { z } from "zod";

import { safeEvidenceSourceUri } from "@/lib/sre/evidence-source-uri";
import { redactConnectorText } from "@/lib/sre/connectors/output-sanitizer";
import { formatSeen, normalizeLogMessage } from "@/lib/sre/connectors/log-compaction";

const evidenceTypes = ["metric", "log", "trace", "artifact", "deployment", "event", "document", "topology"] as const;

const privateAgentEvidenceSummarySchema = z.object({
  id: z.string().trim().min(1).max(200),
  sourceUri: z.string().trim().min(1).max(1000),
  title: z.string().trim().min(1).max(500),
  summary: z.string().max(2000),
  evidenceType: z.enum(evidenceTypes),
  observedAt: z.string().datetime({ offset: true }),
  resultHash: z.string().regex(/^[a-f0-9]{64}$/i),
});

export type PrivateAgentEvidenceSummary = z.infer<typeof privateAgentEvidenceSummarySchema> & {
  observedAtDate: Date;
};

export function normalizePrivateAgentEvidenceSummaries(
  resultSummary: Record<string, unknown> | null | undefined,
  maxItems = 100
): PrivateAgentEvidenceSummary[] {
  return compactPrivateAgentLogs(parsePrivateAgentEvidenceSummaries(resultSummary, maxItems));
}

/** The rows that passed the schema, redacted, before repeated log lines are grouped. */
export function parsePrivateAgentEvidenceSummaries(
  resultSummary: Record<string, unknown> | null | undefined,
  maxItems = 100
): PrivateAgentEvidenceSummary[] {
  const evidence = Array.isArray(resultSummary?.evidence) ? resultSummary.evidence : [];

  return evidence.slice(0, maxItems).flatMap((item) => {
    const parsed = privateAgentEvidenceSummarySchema.safeParse(item);
    if (!parsed.success) {
      return [];
    }

    const observedAtDate = new Date(parsed.data.observedAt);
    if (Number.isNaN(observedAtDate.getTime())) {
      return [];
    }

    // Private Agents run customer-side executors that do not redact, so scrub here for every consumer.
    const { sourceUri, title, summary } = parsed.data;
    return [{
      ...parsed.data,
      sourceUri: safeEvidenceSourceUri(redactConnectorText(sourceUri)),
      title: redactConnectorText(title),
      summary: redactConnectorText(summary),
      observedAtDate,
    }];
  });
}

// The Private Agent cuts a log line at 160 characters; lines that differ only after the cut look identical.
const AGENT_LOG_LINE_CHARS = 160;
const isCutLogTitle = (title: string) => title.slice(title.indexOf(":") + 1).trim().length >= AGENT_LOG_LINE_CHARS;

/**
 * Repeated log lines of one result become one item, like direct connectors: lines that are the same after masking
 * volatile values, with the same labels (the search score is ignored). The newest line represents the group.
 * Private Agent summaries carry no severity or raw line, so the title and summary are what is compared.
 */
export function compactPrivateAgentLogs(items: PrivateAgentEvidenceSummary[]): PrivateAgentEvidenceSummary[] {
  const groups = new Map<string, PrivateAgentEvidenceSummary[]>();
  const out: Array<PrivateAgentEvidenceSummary[]> = [];
  for (const item of items) {
    if (item.evidenceType !== "log") {
      out.push([item]);
      continue;
    }
    const key = JSON.stringify([normalizeLogMessage(item.title), item.summary.replace(/ [-·] score \d+(?:\.\d+)?$/, "")]);
    const group = groups.get(key);
    if (group) group.push(item);
    else {
      const created = [item];
      groups.set(key, created);
      out.push(created);
    }
  }
  return out.map((group) => {
    if (group.length === 1) return group[0];
    const time = (item: PrivateAgentEvidenceSummary) => item.observedAtDate.getTime();
    const newest = group.reduce((latest, item) => (time(item) > time(latest) ? item : latest));
    const first = group.reduce((oldest, item) => (time(item) < time(oldest) ? item : oldest));
    const cut = group.some((item) => isCutLogTitle(item.title));
    const seen = `×${group.length} · ${formatSeen(first.observedAtDate, newest.observedAtDate)}${cut ? " · other fields may differ" : ""}`;
    return { ...newest, summary: (newest.summary ? `${seen} · ${newest.summary}` : seen).slice(0, 2000) };
  });
}
