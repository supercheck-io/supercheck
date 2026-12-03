import type { ConnectorEvidenceItem } from "@/lib/sre/connectors/connector-base";
import { logFetchRows } from "@/lib/sre/connectors/log-compaction";
import { sanitizeConnectorEvidence } from "@/lib/sre/connectors/output-sanitizer";

import { getSreEvalFixture } from "./fixtures";
import { scoreSreEvalResult, type SreEvalAgentResult } from "./scoring";

// The tool path keeps at most 10 rows per search (MAX_TOOL_ROWS in connector-tools.ts).
const TOOL_MAX_ROWS = 10;
const incidentStart = Date.parse("2026-12-03T10:02:11Z");

function lokiLine(id: string, line: string, at: number): ConnectorEvidenceItem {
  return {
    id,
    source: "loki",
    sourceUri: `https://loki.example.test/loki/api/v1/query_range?ts=${at}`,
    title: `Loki log: ${line}`,
    summary: "service=checkout",
    rawContent: line,
    evidenceType: "log",
    metadata: { timestamp: new Date(at), severity: "error", tags: ["loki", "service:checkout"] },
    citation: { connectorId: "loki-1", query: '{service="checkout"} |= "error"', resultHash: `hash-${id}` },
  };
}

/** Newest first, as Loki returns a backward search: 90 repeated timeouts, then the older error that started it. */
function noisyCheckoutLogs(): ConnectorEvidenceItem[] {
  const burst = Array.from({ length: 90 }, (_, i) => {
    const at = incidentStart + (90 - i) * 9_000;
    return lokiLine(
      `ev-noisy-logs-upstream-timeout-${i}`,
      `${new Date(at).toISOString()} ERROR checkout upstream timeout calling payments request_id=${String(i).padStart(8, "0")}-1c2d-4e5f-8a9b-0c1d2e3f4a5b after ${5000 + i}ms`,
      at,
    );
  });
  const rootCause = lokiLine(
    "ev-noisy-logs-db-pool-exhausted",
    `${new Date(incidentStart).toISOString()} ERROR checkout db connection pool exhausted (max=20, waiting=57)`,
    incidentStart,
  );
  return [...burst, rootCause];
}

/** Deterministic stand-in for the investigator: the oldest error it can see started the incident. */
function investigate(evidence: ConnectorEvidenceItem[]): SreEvalAgentResult {
  const oldest = [...evidence].sort((a, b) => a.metadata.timestamp.getTime() - b.metadata.timestamp.getTime())[0];
  const message = (oldest.rawContent ?? oldest.title).replace(/^\S+ ERROR /, "");
  return {
    answer: `Root cause: ${message}. The repeated lines are the symptom. Citations: ${oldest.id}.`,
    outcome: "identified",
    evidenceIds: [oldest.id],
    toolCalls: [{ name: "searchLiveConnectorEvidence", callId: "call-1" }],
  };
}

describe("noisy logs eval fixture", () => {
  const fixture = getSreEvalFixture("connector-investigation-loki-noisy-logs");
  const raw = noisyCheckoutLogs();

  it("finds the older root cause when repeated lines are grouped", () => {
    const fetched = raw.slice(0, logFetchRows(TOOL_MAX_ROWS));
    const { items } = sanitizeConnectorEvidence(fetched, { maxRows: TOOL_MAX_ROWS });

    expect(items.map((item) => item.id)).toEqual(["ev-noisy-logs-db-pool-exhausted", "ev-noisy-logs-upstream-timeout-0"]);
    const score = scoreSreEvalResult(fixture, investigate(items));
    expect(score.findings).toEqual([]);
    expect(score.passed).toBe(true);
  });

  it("misses it without grouping, when only the newest rows are fetched", () => {
    // Before grouping, a log search fetched only maxRows lines, newest first.
    const items = raw.slice(0, TOOL_MAX_ROWS);

    expect(items.some((item) => item.id === "ev-noisy-logs-db-pool-exhausted")).toBe(false);
    const score = scoreSreEvalResult(fixture, investigate(items));
    expect(score.passed).toBe(false);
    expect(score.findings.map((finding) => finding.message)).toContain(
      "Missing required evidence citations: ev-noisy-logs-db-pool-exhausted",
    );
  });
});
