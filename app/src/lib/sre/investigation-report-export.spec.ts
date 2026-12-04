import {
  buildSreInvestigationReportExport,
  type SreInvestigationExportEvidence,
  type SreInvestigationExportRecommendation,
  type SreInvestigationExportToolCall,
  type SreInvestigationHistoryReportSource,
} from "./investigation-report-export";

const item: SreInvestigationHistoryReportSource = {
  id: "run-1",
  incidentId: "incident-1",
  incidentNumber: 7,
  incidentTitle: "Checkout down",
  serviceName: "checkout-api",
  severity: "sev1",
  incidentStatus: "investigating",
  agentType: "investigation",
  status: "completed",
  modelId: "model-x",
  rootCauseHypothesis: "  Connection\tpool\u0000 exhausted  ",
  confidenceScore: "0.9000",
  evidenceCount: 1,
  toolCallCount: 1,
  recommendationCount: 1,
  estimatedCostCents: 42,
  durationMs: 3000,
  createdAt: new Date("2026-07-01T10:00:00.000Z"),
  completedAt: new Date("2026-07-01T10:00:03.000Z"),
};

function evidence(overrides: Partial<SreInvestigationExportEvidence> = {}): SreInvestigationExportEvidence {
  return {
    id: "ev-1",
    investigationRunId: item.id,
    title: "Latency spike",
    summary: "p99 rose",
    sourceType: "prometheus",
    evidenceType: "metric",
    severity: "sev1",
    citationResultHash: "hash-1",
    observedAt: new Date("2026-07-01T09:59:00.000Z"),
    createdAt: new Date("2026-07-01T10:00:01.000Z"),
    ...overrides,
  };
}

function toolCall(overrides: Partial<SreInvestigationExportToolCall> = {}): SreInvestigationExportToolCall {
  return {
    id: "tc-1",
    investigationRunId: item.id,
    connectorType: "prometheus",
    toolName: "query_range",
    status: "success",
    inputHash: "in-hash",
    outputHash: "out-hash",
    evidenceItemId: "ev-1",
    durationMs: 120,
    executedAt: new Date("2026-07-01T10:00:02.000Z"),
    ...overrides,
  };
}

function recommendation(
  overrides: Partial<SreInvestigationExportRecommendation> = {},
): SreInvestigationExportRecommendation {
  return {
    id: "rec-1",
    investigationRunId: item.id,
    recommendationText: "Resize the pool",
    stepCount: 3,
    confidenceScore: "0.7000",
    applicationStatus: "pending",
    createdAt: new Date("2026-07-01T10:00:03.000Z"),
    ...overrides,
  };
}

describe("buildSreInvestigationReportExport", () => {
  it("maps a full investigation without leaking raw fields", () => {
    const report = buildSreInvestigationReportExport({
      item,
      evidence: [evidence()],
      toolCalls: [toolCall()],
      recommendations: [recommendation()],
      exportedAt: new Date("2026-07-01T10:05:00.000Z"),
    });

    expect(report).toMatchObject({
      version: "sre-investigation-report.v1",
      exportedAt: "2026-07-01T10:05:00.000Z",
      run: {
        id: "run-1",
        agentType: "investigation",
        status: "completed",
        modelId: "model-x",
        confidenceScore: "0.9000",
        // control characters collapse to single spaces and the value is trimmed
        rootCauseHypothesis: "Connection pool exhausted",
        durationMs: 3000,
        estimatedCostCents: 42,
        createdAt: "2026-07-01T10:00:00.000Z",
        completedAt: "2026-07-01T10:00:03.000Z",
      },
      incident: {
        id: "incident-1",
        number: 7,
        title: "Checkout down",
        severity: "sev1",
        status: "investigating",
      },
      service: { name: "checkout-api" },
      evidence: [
        {
          id: "ev-1",
          title: "Latency spike",
          summary: "p99 rose",
          observedAt: "2026-07-01T09:59:00.000Z",
          createdAt: "2026-07-01T10:00:01.000Z",
        },
      ],
      toolCalls: [
        {
          id: "tc-1",
          connectorType: "prometheus",
          toolName: "query_range",
          inputHash: "in-hash",
          outputHash: "out-hash",
          executedAt: "2026-07-01T10:00:02.000Z",
        },
      ],
      recommendations: [
        {
          id: "rec-1",
          recommendationText: "Resize the pool",
          stepCount: 3,
          confidenceScore: "0.7000",
          applicationStatus: "pending",
          createdAt: "2026-07-01T10:00:03.000Z",
        },
      ],
    });
    expect(report.provenance).toEqual({
      evidenceCount: 1,
      toolCallCount: 1,
      recommendationCount: 1,
      truncation: {
        evidence: { shown: 1, total: 1, truncated: false },
        toolCalls: { shown: 1, total: 1, truncated: false },
        recommendations: { shown: 1, total: 1, truncated: false },
      },
      rawFieldsExcluded: expect.arrayContaining([
        "promptInput",
        "agentStateSnapshot",
        "rawInputS3Path",
        "rawOutputS3Path",
        "rawContentS3Path",
        "rawContentExcerpt",
        "sourceUri",
        "inputSummary",
        "outputSummary",
      ]),
    });
    expect(JSON.stringify(report)).not.toContain("rawInputS3PathValue");
  });

  it("preserves nulls for an investigation that has no incident or completion", () => {
    const report = buildSreInvestigationReportExport({
      item: {
        ...item,
        incidentId: null,
        incidentNumber: null,
        incidentTitle: null,
        serviceName: null,
        severity: null,
        incidentStatus: null,
        confidenceScore: null,
        rootCauseHypothesis: null,
        estimatedCostCents: null,
        durationMs: null,
        completedAt: null,
      },
      evidence: [],
      toolCalls: [],
      recommendations: [],
      exportedAt: new Date("2026-07-01T10:05:00.000Z"),
    });

    expect(report.run.rootCauseHypothesis).toBeNull();
    expect(report.run.completedAt).toBeNull();
    expect(report.run.confidenceScore).toBeNull();
    expect(report.incident).toEqual({
      id: null,
      number: null,
      title: null,
      severity: null,
      status: null,
    });
    expect(report.service.name).toBeNull();
    expect(report.evidence).toEqual([]);
    expect(report.provenance.truncation).toEqual({
      evidence: { shown: 0, total: 0, truncated: false },
      toolCalls: { shown: 0, total: 0, truncated: false },
      recommendations: { shown: 0, total: 0, truncated: false },
    });
  });

  it("truncates text fields and marks the truncation with an ellipsis", () => {
    const report = buildSreInvestigationReportExport({
      item: { ...item, rootCauseHypothesis: "a".repeat(1300) },
      evidence: [
        evidence({ title: "t".repeat(600), summary: "s".repeat(1300) }),
      ],
      toolCalls: [],
      recommendations: [recommendation({ recommendationText: "r".repeat(1700) })],
      exportedAt: new Date("2026-07-01T10:05:00.000Z"),
    });

    expect(report.run.rootCauseHypothesis).toHaveLength(1200);
    expect(report.run.rootCauseHypothesis?.endsWith("...")).toBe(true);
    expect(report.evidence[0].title).toHaveLength(500);
    expect(report.evidence[0].summary).toHaveLength(1200);
    expect(report.recommendations[0].recommendationText).toHaveLength(1600);
  });

  it("falls back for missing evidence titles and recommendation text", () => {
    const report = buildSreInvestigationReportExport({
      item,
      evidence: [evidence({ title: "", summary: null, observedAt: null })],
      toolCalls: [toolCall({ outputHash: null, evidenceItemId: null, durationMs: null })],
      recommendations: [recommendation({ recommendationText: "", stepCount: null, confidenceScore: null })],
      exportedAt: new Date("2026-07-01T10:05:00.000Z"),
    });

    expect(report.evidence[0].title).toBe("Untitled evidence");
    expect(report.evidence[0].summary).toBeNull();
    expect(report.evidence[0].observedAt).toBeNull();
    expect(report.toolCalls[0]).toMatchObject({
      outputHash: null,
      evidenceItemId: null,
      durationMs: null,
    });
    expect(report.recommendations[0].recommendationText).toBe("");
  });

  it("bounds evidence at 50, tool calls at 80 and recommendations at 25", () => {
    const evidenceRows = Array.from({ length: 51 }, (_, index) =>
      evidence({ id: `ev-${index}` }),
    );
    const toolCallRows = Array.from({ length: 81 }, (_, index) =>
      toolCall({ id: `tc-${index}` }),
    );
    const recommendationRows = Array.from({ length: 26 }, (_, index) =>
      recommendation({ id: `rec-${index}` }),
    );

    const report = buildSreInvestigationReportExport({
      item,
      evidence: evidenceRows,
      toolCalls: toolCallRows,
      recommendations: recommendationRows,
      exportedAt: new Date("2026-07-01T10:05:00.000Z"),
    });

    expect(report.evidence).toHaveLength(50);
    expect(report.toolCalls).toHaveLength(80);
    expect(report.recommendations).toHaveLength(25);
    expect(report.provenance.truncation).toEqual({
      evidence: { shown: 50, total: 51, truncated: true },
      toolCalls: { shown: 80, total: 81, truncated: true },
      recommendations: { shown: 25, total: 26, truncated: true },
    });
  });

  it("uses supplied database totals when only a bounded page was loaded", () => {
    const report = buildSreInvestigationReportExport({
      item,
      evidence: [evidence()],
      toolCalls: [],
      recommendations: [],
      totals: { evidence: 210, toolCalls: 0, recommendations: 0 },
      exportedAt: new Date("2026-07-01T10:05:00.000Z"),
    });

    expect(report.provenance.evidenceCount).toBe(210);
    expect(report.provenance.truncation.evidence).toEqual({
      shown: 1,
      total: 210,
      truncated: true,
    });
    expect(report.provenance.truncation.toolCalls).toEqual({
      shown: 0,
      total: 0,
      truncated: false,
    });
  });
});
