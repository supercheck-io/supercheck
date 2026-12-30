import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { logAuditEvent } from "@/lib/audit-logger";
import { collectNativeEvidence } from "./native-evidence-collector";
import { runSreEvidenceBriefGeneration, selectBriefEvidence } from "./evidence-brief-orchestrator";
import { SreOrgConcurrencyError } from "@/sre/lib/run-insert";

const mockWhere = jest.fn();
const mockLock = jest.fn();
const mockLimit = jest.fn();
const mockCompleted = jest.fn(() => Promise.resolve([{ id: "brief-run" }]));
const mockUpdateWhere = jest.fn((_condition: SQL) => Object.assign(Promise.resolve(undefined), { returning: () => mockCompleted() }));
const mockSet = jest.fn((_values: unknown) => ({ where: mockUpdateWhere }));
const mockTxValues = jest.fn((_row?: unknown) => Promise.resolve(undefined));
const mockValues = jest.fn((_row?: unknown) => ({ returning: jest.fn().mockResolvedValue([{ id: "brief-run" }]) }));
jest.mock("@/utils/db", () => ({ db: {
  select: () => {
    const from = { where: (condition: unknown) => {
      mockWhere(condition);
      return { orderBy: () => ({ limit: mockLimit }), limit: mockLimit };
    } };
    return { from: () => ({ ...from, innerJoin: () => from }) };
  },
  insert: () => ({ values: mockValues }),
  update: () => ({ set: mockSet }),
  transaction: async (callback: (tx: unknown) => unknown) => callback({
    select: () => ({ from: () => ({ where: () => ({ for: (mode: string) => { mockLock(mode); return Promise.resolve([]); } }) }) }),
    update: () => ({ set: mockSet }),
    insert: () => ({ values: mockTxValues }),
  }),
} }));
// Runs are admitted through insertSreRun (the organization's in-flight cap); the cap itself is tested in run-insert.
const mockInsertRun = jest.fn((_db: unknown, row: unknown) => mockValues(row).returning());
jest.mock("@/sre/lib/run-insert", () => ({
  ...jest.requireActual("@/sre/lib/run-insert"),
  insertSreRun: (database: unknown, row: unknown) => mockInsertRun(database, row),
}));
jest.mock("./native-evidence-collector", () => ({ collectNativeEvidence: jest.fn() }));
const mockFailStale = jest.fn(async () => 0);
jest.mock("@/sre/lib/stale-run-recovery", () => ({
  ...jest.requireActual("@/sre/lib/stale-run-recovery"),
  failStaleSreInvestigationRunsForIncident: () => mockFailStale(),
}));
jest.mock("@/lib/ai/ai-provider", () => ({ getActualModelName: () => "test-model" }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));

const observedAt = new Date("2026-09-08T09:00:00Z");
const row = {
  id: "direct-evidence", sourceType: "prometheus", title: "Checkout errors",
  summary: "5 errors", evidenceType: "metric", severity: null, confidence: "0.8",
  sourceUri: "https://metrics.example/graph", rawContentExcerpt: null, observedAt,
};

describe("evidence brief stored evidence", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCompleted.mockResolvedValue([{ id: "brief-run" }]);
    jest.mocked(collectNativeEvidence).mockResolvedValue({
      incident: { id: "incident-a", title: "Checkout", severity: "sev2", status: "investigating", primaryServiceId: null, createdAt: observedAt, reopenedAt: null },
      window: { since: new Date("2026-09-08T08:00:00Z"), until: new Date("2026-09-08T09:10:00Z"), source: "incident.createdAt", confidence: 0.5 },
      evidence: [],
    });
  });

  it("includes saved direct connector evidence with tenant, incident, time and row bounds", async () => {
    mockLimit.mockResolvedValue([row, row]);
    const generateBrief = jest.fn().mockResolvedValue({ provider: "fallback", summary: "Brief", modelId: "test-model", confidenceScore: 0.5, suspectedFailureDomain: "Unknown", citedEvidenceIds: [row.id] });
    const result = await runSreEvidenceBriefGeneration({ userId: "user-a", organizationId: "org-a", projectId: "project-a", incidentId: "incident-a", generateBrief });
    expect(generateBrief.mock.calls[0][0].evidence).toHaveLength(1);
    expect(generateBrief.mock.calls[0][0].evidence[0].id).toBe(row.id);
    expect(result).toMatchObject({ success: true, evidenceCount: 1, connectorEvidenceCount: 1 });
    expect(mockLimit).toHaveBeenCalledWith(100);
    const query = new PgDialect().sqlToQuery(mockWhere.mock.calls[0][0]);
    expect(query.params).toEqual(["org-a", "project-a", "incident-a", "2026-09-08T08:00:00.000Z", "2026-09-08T09:10:00.000Z"]);
  });

  it("releases a stale run first and reports a brief that is already running instead of failing", async () => {
    mockValues.mockReturnValueOnce({
      returning: jest.fn().mockRejectedValue(Object.assign(new Error("duplicate"), { code: "23505", constraint_name: "sre_investigation_runs_active_incident_unique" })),
    });
    const generateBrief = jest.fn();
    const result = await runSreEvidenceBriefGeneration({ userId: "user-a", organizationId: "org-a", projectId: "project-a", incidentId: "incident-a", generateBrief });
    expect(mockFailStale).toHaveBeenCalled();
    expect(result).toEqual({ success: false, conflict: true, error: expect.stringContaining("already being generated") });
    expect(generateBrief).not.toHaveBeenCalled();
  });

  it("reports zero used items when no evidence qualifies for the incident window", async () => {
    mockLimit.mockResolvedValue([]);
    const generateBrief = jest.fn().mockResolvedValue({ provider: "fallback", summary: "No evidence", modelId: "test-model", confidenceScore: 0.2, suspectedFailureDomain: "Unknown", citedEvidenceIds: [] });
    expect(await runSreEvidenceBriefGeneration({ userId: "user-a", organizationId: "org-a", projectId: "project-a", incidentId: "incident-a", generateBrief })).toMatchObject({ success: true, evidenceCount: 0, connectorEvidenceCount: 0 });
    expect(generateBrief.mock.calls[0][0].evidence).toEqual([]);
  });

  it("filters private agent jobs by service and window in SQL before the row cap", async () => {
    jest.mocked(collectNativeEvidence).mockResolvedValue({
      incident: { id: "incident-a", title: "Checkout", severity: "sev2", status: "investigating", primaryServiceId: "service-a", createdAt: observedAt, reopenedAt: null },
      window: { since: new Date("2026-09-08T08:00:00Z"), until: new Date("2026-09-08T09:10:00Z"), source: "incident.createdAt", confidence: 0.5 },
      evidence: [],
    });
    mockLimit.mockResolvedValue([]);
    const generateBrief = jest.fn().mockResolvedValue({ provider: "fallback", summary: "Brief", modelId: "test-model", confidenceScore: 0.5, suspectedFailureDomain: "Unknown", citedEvidenceIds: [] });
    await runSreEvidenceBriefGeneration({ userId: "user-a", organizationId: "org-a", projectId: "project-a", incidentId: "incident-a", generateBrief });
    const jobQuery = new PgDialect().sqlToQuery(mockWhere.mock.calls[0][0]);
    expect(jobQuery.sql).toContain("->>'serviceId'");
    expect(jobQuery.params).toEqual(expect.arrayContaining(["service-a", "2026-09-08T08:00:00.000Z"]));
    expect(mockLimit).toHaveBeenCalledWith(25);
  });

  it("stores only the brief headline on the incident and never over a completed investigation", async () => {
    mockLimit.mockResolvedValue([]);
    const summary = "## Summary\nThe checkout job timed out.\n\n## Impact\nUnknown.";
    const generateBrief = jest.fn().mockResolvedValue({ provider: "ai", summary, modelId: "test-model", confidenceScore: 0.6, suspectedFailureDomain: "job", citedEvidenceIds: [] });
    await runSreEvidenceBriefGeneration({ userId: "user-a", organizationId: "org-a", projectId: "project-a", incidentId: "incident-a", generateBrief });
    const incidentCall = mockSet.mock.calls.findIndex(([v]) => "rootCauseSummary" in (v as object));
    expect(mockSet.mock.calls[incidentCall][0]).toMatchObject({ rootCauseSummary: "The checkout job timed out.", confidenceScore: null });
    const q = new PgDialect().sqlToQuery(mockUpdateWhere.mock.calls[incidentCall][0]);
    // Only one that published a conclusion, started since the incident was last reopened, counts.
    expect(q.sql).toMatch(/not exists \(select 1 from "sre_investigation_runs".*'investigation'.*'completed' and "sre_investigation_runs"."confidence_score" is not null and \("sre_incidents"."reopened_at" is null or "sre_investigation_runs"."created_at" >= "sre_incidents"."reopened_at"\)\)/);
    expect(q.params).toEqual(expect.arrayContaining(["incident-a", "org-a", "project-a"]));
    // The incident row is locked before the guarded update reads the run status.
    expect(mockLock).toHaveBeenCalledWith("update");
    // The full brief stays on the run for the Investigation tab.
    expect(mockSet.mock.calls.some(([v]) => (v as { agentStateSnapshot?: { summary?: string } }).agentStateSnapshot?.summary === summary)).toBe(true);
  });

  it("is refused with the cap message, and generates nothing, when the organization is at its in-flight run cap", async () => {
    mockInsertRun.mockRejectedValueOnce(new SreOrgConcurrencyError("manual"));
    const generateBrief = jest.fn();
    const result = await runSreEvidenceBriefGeneration({ userId: "user-a", organizationId: "org-a", projectId: "project-a", incidentId: "incident-a", generateBrief });
    expect(result).toEqual({ success: false, conflict: true, error: expect.stringContaining("Too many AI runs are in progress") });
    expect(generateBrief).not.toHaveBeenCalled();
    expect(mockInsertRun).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ organizationId: "org-a", status: "running" }));
  });

  it("only moves a triggered incident to investigating, never over a resolved one", async () => {
    mockLimit.mockResolvedValue([]);
    const generateBrief = jest.fn().mockResolvedValue({ provider: "fallback", summary: "Brief", modelId: "test-model", confidenceScore: 0.5, suspectedFailureDomain: "Unknown", citedEvidenceIds: [] });
    jest.mocked(collectNativeEvidence).mockResolvedValue({
      incident: { id: "incident-a", title: "Checkout", severity: "sev2", status: "triggered", primaryServiceId: null, createdAt: observedAt, reopenedAt: null },
      window: { since: new Date("2026-09-08T08:00:00Z"), until: new Date("2026-09-08T09:10:00Z"), source: "incident.createdAt", confidence: 0.5 },
      evidence: [],
    });
    await runSreEvidenceBriefGeneration({ userId: "user-a", organizationId: "org-a", projectId: "project-a", incidentId: "incident-a", generateBrief });
    const statusCall = mockSet.mock.calls.findIndex(([v]) => (v as { status?: string }).status === "investigating");
    expect(statusCall).toBeGreaterThanOrEqual(0);
    const q = new PgDialect().sqlToQuery(mockUpdateWhere.mock.calls[statusCall][0]);
    expect(q.params).toContain("triggered");
  });

  it("records the move to investigating in the Activity feed, and nothing when the incident was not triggered", async () => {
    mockLimit.mockResolvedValue([]);
    const generateBrief = jest.fn().mockResolvedValue({ provider: "fallback", summary: "Brief", modelId: "test-model", confidenceScore: 0.5, suspectedFailureDomain: "Unknown", citedEvidenceIds: [] });
    jest.mocked(collectNativeEvidence).mockResolvedValue({
      incident: { id: "incident-a", title: "Checkout", severity: "sev2", status: "triggered", primaryServiceId: null, createdAt: observedAt, reopenedAt: null },
      window: { since: new Date("2026-09-08T08:00:00Z"), until: new Date("2026-09-08T09:10:00Z"), source: "incident.createdAt", confidence: 0.5 },
      evidence: [],
    });
    const statusEvents = () => mockTxValues.mock.calls.filter(([v]) => (v as { eventType?: string }).eventType === "state_change");

    mockTxValues.mockClear();
    await runSreEvidenceBriefGeneration({ userId: "user-a", organizationId: "org-a", projectId: "project-a", incidentId: "incident-a", generateBrief });
    expect(statusEvents()).toEqual([[expect.objectContaining({ eventData: expect.objectContaining({ state: "incident_updated", previous: { status: "triggered" }, current: { status: "investigating" } }) })]]);

    // The guarded update matched no row: already investigating, acknowledged into another status, or resolved.
    mockTxValues.mockClear();
    mockUpdateWhere.mockImplementation((_condition: SQL) => Object.assign(Promise.resolve(undefined), {
      returning: () => (mockSet.mock.lastCall?.[0] as { status?: string }).status === "investigating" ? Promise.resolve([]) : mockCompleted(),
    }));
    try {
      await runSreEvidenceBriefGeneration({ userId: "user-a", organizationId: "org-a", projectId: "project-a", incidentId: "incident-a", generateBrief });
      expect(statusEvents()).toEqual([]);
    } finally {
      mockUpdateWhere.mockImplementation((_condition: SQL) => Object.assign(Promise.resolve(undefined), { returning: () => mockCompleted() }));
    }
  });

  it("leaves a run the stale sweep already failed untouched: no status overwrite, timeline row or audit event", async () => {
    mockLimit.mockResolvedValue([row]);
    mockCompleted.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const generateBrief = jest.fn().mockResolvedValue({ provider: "fallback", summary: "Brief", modelId: "test-model", confidenceScore: 0.5, suspectedFailureDomain: "Unknown", citedEvidenceIds: [row.id] });
    const result = await runSreEvidenceBriefGeneration({ userId: "user-a", organizationId: "org-a", projectId: "project-a", incidentId: "incident-a", generateBrief });
    expect(result).toEqual({ success: false, error: "Failed to generate evidence brief" });
    expect(mockLock).not.toHaveBeenCalled();
    // Every status write is guarded on status = running, and none of them matched.
    const statusWrites = mockSet.mock.calls.map((c) => c[0] as { status?: string }).filter((v) => v.status);
    expect(statusWrites.map((v) => v.status)).toEqual(["completed", "failed"]);
    for (const [condition] of mockUpdateWhere.mock.calls.filter((_c, i) => mockSet.mock.calls[i] && (mockSet.mock.calls[i][0] as { status?: string }).status)) {
      expect(new PgDialect().sqlToQuery(condition).params).toContain("running");
    }
    expect(mockValues.mock.calls.some(([v]) => (v as { eventType?: string }).eventType)).toBe(false);
    expect(logAuditEvent).not.toHaveBeenCalled();
  });
});

describe("brief evidence selection", () => {
  const rows = (count: number, sourceType: string) => Array.from({ length: count }, (_, i) => ({ id: `${sourceType}-${i}`, sourceType }));
  const counts = (picked: Array<{ sourceType: string }>) => [picked.filter((r) => r.sourceType === "native").length, picked.filter((r) => r.sourceType !== "native").length];

  it.each([
    [24, 5, [15, 5]],
    [24, 30, [12, 8]],
    [3, 30, [3, 17]],
    [30, 0, [20, 0]],
    [2, 1, [2, 1]],
  ])("keeps places for connector evidence: %s native and %s connector items", (native, connector, expected) => {
    expect(counts(selectBriefEvidence([...rows(native, "native"), ...rows(connector, "loki")]))).toEqual(expected);
  });

  it("removes credentials from rows an older version stored before they reach the AI provider", async () => {
    mockLimit.mockResolvedValue([{ ...row, title: "Alert: postgres://app:Sup3rS3cret@db:5432/shop", summary: "password=hunter2secret", rawContentExcerpt: `aws AKIA${"ABCD1234".repeat(2)}` }]);
    const generateBrief = jest.fn().mockResolvedValue({ provider: "ai", summary: "Brief", modelId: "test-model", confidenceScore: null, suspectedFailureDomain: "x", citedEvidenceIds: [] });
    await runSreEvidenceBriefGeneration({ userId: "user-a", organizationId: "org-a", projectId: "project-a", incidentId: "incident-a", generateBrief });
    const sent = JSON.stringify(generateBrief.mock.calls[0][0].evidence);
    expect(sent).toContain("[REDACTED]");
    for (const secret of ["Sup3rS3cret", "hunter2secret", "AKIAABCD"]) expect(sent).not.toContain(secret);
  });
});
