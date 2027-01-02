/** @jest-environment node */

// The organization run cap needs a real transaction; it is covered in auto-investigate.db.spec.ts.
jest.mock("@/sre/lib/run-insert", () => ({
  ...jest.requireActual("@/sre/lib/run-insert"),
  insertSreRun: (database: { insert: (table: unknown) => { values: (row: unknown) => { returning: () => unknown } } }, values: unknown) =>
    database.insert(jest.requireActual("@/db/schema").sreInvestigationRuns).values(values).returning(),
}));
jest.mock("@/utils/db", () => ({ db: { select: jest.fn(), insert: jest.fn(), update: jest.fn() } }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
// The real one opens a Redis connection that keeps Jest running where there is no Redis.
jest.mock("@/lib/sre/incident-notifier", () => ({ notifyIncidentEvent: jest.fn() }));
jest.mock("@/lib/ai/ai-provider", () => ({ getActualModelName: () => "test-model" }));
jest.mock("@/sre/lib/agent-runner", () => ({ runSreAgent: jest.fn() }));
jest.mock("@/sre/tools/evidence-tools", () => ({ createSreEvidenceTools: jest.fn() }));
jest.mock("@/lib/sre/native-evidence-bounded", () => ({ persistNativeEvidenceWithin: jest.fn(), countStoredIncidentEvidence: jest.fn() }));
const withSreTriageAdmission = jest.fn();
let admissionTier: "paid" | "trial" = "paid";
jest.mock("@/lib/sre/investigation-billing", () => ({
  ...jest.requireActual("@/lib/sre/investigation-billing"),
  withSreTriageAdmission: (...args: unknown[]) => withSreTriageAdmission(...args),
}));

import { db } from "@/utils/db";
import { runSreAgent } from "./agent-runner";
import { SreInvestigationBillingError } from "@/lib/sre/investigation-billing";
import { countStoredIncidentEvidence, persistNativeEvidenceWithin } from "@/lib/sre/native-evidence-bounded";
import { runSreIncidentTriage, startSreIncidentTriage } from "./triage-runner";

describe("incident triage admission", () => {
  const input = { organizationId: "org", projectId: "project", userId: "user", incidentId: "incident" };
  beforeEach(() => {
    jest.clearAllMocks();
    // Run the insert callback the way the real admission would, under the chosen tier.
    admissionTier = "paid";
    withSreTriageAdmission.mockImplementation(async (_org: string, create: (database: typeof db, tier: "paid" | "trial") => unknown) => create(db, admissionTier));
    const chain = {
      from: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([{ id: input.incidentId }]),
    };
    (db.select as jest.Mock).mockReturnValue(chain);
    (db.update as jest.Mock).mockReturnValue({ set: () => ({ where: () => ({ returning: async () => [] }) }) });
  });

  it("returns 409 for the active-incident database constraint before calling the provider", async () => {
    (db.insert as jest.Mock).mockReturnValue({ values: () => ({ returning: async () => {
      throw { cause: { code: "23505", constraint_name: "sre_investigation_runs_active_incident_unique" } };
    } }) });
    await expect(runSreIncidentTriage(input)).resolves.toMatchObject({ success: false, status: 409 });
    expect(runSreAgent).not.toHaveBeenCalled();
  });

  it("does not hide unrelated database failures as conflicts", async () => {
    const error = new Error("database unavailable");
    (db.insert as jest.Mock).mockReturnValue({ values: () => ({ returning: async () => { throw error; } }) });
    await expect(runSreIncidentTriage(input)).rejects.toBe(error);
    expect(runSreAgent).not.toHaveBeenCalled();
  });

  it("answers 402 without starting a run once a trial has used its triage runs", async () => {
    withSreTriageAdmission.mockRejectedValue(new SreInvestigationBillingError("Your trial includes 20 AI triage runs and they are used. Subscribe to continue.", "trial_limit"));
    await expect(runSreIncidentTriage(input)).resolves.toMatchObject({ success: false, status: 402 });
    expect(db.insert).not.toHaveBeenCalled();
    expect(jest.requireMock("@/lib/audit-logger").logAuditEvent).not.toHaveBeenCalled();
    expect(runSreAgent).not.toHaveBeenCalled();
  });

  it("starts on a resolved incident only for a person", async () => {
    (db.select as jest.Mock)().limit.mockResolvedValue([{ id: input.incidentId, status: "resolved" }]);
    (db.insert as jest.Mock).mockReturnValue({ values: () => ({ returning: async () => [{ id: "run-1" }] }) });
    await expect(startSreIncidentTriage({ ...input, userId: null, origin: "auto" })).resolves.toMatchObject({ success: false, status: 409, reason: "resolved_incident" });
    expect(db.insert).not.toHaveBeenCalled();
    await expect(startSreIncidentTriage(input)).resolves.toMatchObject({ success: true, investigationRunId: "run-1" });
  });

  it("start inserts the run row and returns before the agent runs", async () => {
    (db.insert as jest.Mock).mockReturnValue({ values: () => ({ returning: async () => [{ id: "run-1" }] }) });
    await expect(startSreIncidentTriage(input)).resolves.toMatchObject({ success: true, investigationRunId: "run-1" });
    expect(runSreAgent).not.toHaveBeenCalled();
    expect(jest.requireMock("@/lib/audit-logger").logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: "sre_triage_started",
      resource: "sre_incident",
      resourceId: input.incidentId,
      metadata: expect.objectContaining({ investigationRunId: "run-1", origin: "manual" }),
      success: true,
    }));
  });

  it("dates the run before the incident is read, so a reopen meanwhile leaves it on the old outage", async () => {
    let readAt = 0;
    const chain: Record<string, unknown> = {};
    for (const name of ["from", "leftJoin", "where", "groupBy"]) chain[name] = () => chain;
    chain.limit = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      readAt = Date.now();
      return [{ id: input.incidentId }];
    };
    (db.select as jest.Mock).mockReturnValue(chain);
    const values = jest.fn(() => ({ returning: async () => [{ id: "run-1" }] }));
    (db.insert as jest.Mock).mockReturnValue({ values });
    await startSreIncidentTriage(input);
    const [[row]] = values.mock.calls as unknown as [[{ createdAt: Date }]];
    expect(row.createdAt.getTime()).toBeLessThan(readAt);
  });

  it("records the tier the run was admitted under", async () => {
    admissionTier = "trial";
    const values = jest.fn(() => ({ returning: async () => { throw new Error("stop after insert"); } }));
    (db.insert as jest.Mock).mockReturnValue({ values });
    await expect(runSreIncidentTriage(input)).rejects.toThrow("stop after insert");
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ agentType: "triage", billingTier: "trial" }));
  });

  it("records a triage_failed timeline event when the agent fails", async () => {
    const values = jest.fn((row: unknown) => Object.assign(Promise.resolve(row), { returning: async () => [{ id: "run-1" }] }));
    (db.insert as jest.Mock).mockReturnValue({ values });
    (runSreAgent as jest.Mock).mockRejectedValue(Object.assign(new Error("secret provider text"), { finishReason: "length" }));
    await expect(runSreIncidentTriage(input)).resolves.toMatchObject({ success: false, status: 502, investigationRunId: "run-1" });
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({
        incidentId: "incident",
        eventType: "state_change",
        eventData: expect.objectContaining({ state: "triage_failed", errorCode: "length" }),
      }),
    );
    expect(JSON.stringify(values.mock.calls)).not.toContain("secret provider text");
  });

  it("stores the model's token usage on the completed triage run", async () => {
    const values = jest.fn(() => ({ returning: async () => [{ id: "run-1" }] }));
    (db.insert as jest.Mock).mockReturnValue({ values });
    (runSreAgent as jest.Mock).mockResolvedValue({ text: "done", modelId: "m", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } });
    const set = jest.fn(() => ({ where: () => ({ returning: async () => [] }) }));
    (db as unknown as { transaction: unknown }).transaction = async (cb: (tx: unknown) => unknown) => cb({ update: () => ({ set }), insert: jest.fn() });
    await runSreIncidentTriage(input);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ promptTokens: 10, completionTokens: 5, totalTokens: 15 }));
  });

  it("marks a clipped hypothesis and keeps the full answer in the summary", async () => {
    const values = jest.fn(() => ({ returning: async () => [{ id: "run-1" }] }));
    (db.insert as jest.Mock).mockReturnValue({ values });
    const text = "x".repeat(2500);
    (runSreAgent as jest.Mock).mockResolvedValue({ text, modelId: "m", finishReason: "stop", usage: {} });
    const set = jest.fn(() => ({ where: () => ({ returning: async () => [] }) }));
    (db as unknown as { transaction: unknown }).transaction = async (cb: (tx: unknown) => unknown) => cb({ update: () => ({ set }), insert: jest.fn() });
    await runSreIncidentTriage(input);
    const stored = (set.mock.calls[0] as unknown as [{ rootCauseHypothesis: string; agentStateSnapshot: { summary: string } }])[0];
    expect(stored.rootCauseHypothesis.length).toBeLessThanOrEqual(2000);
    expect(stored.rootCauseHypothesis.endsWith("… [truncated]")).toBe(true);
    expect(stored.agentStateSnapshot.summary).toBe(text);
  });

  it("says that a triage that reached its step limit is partial", async () => {
    (db.insert as jest.Mock).mockReturnValue({ values: () => ({ returning: async () => [{ id: "run-1" }] }) });
    (runSreAgent as jest.Mock).mockResolvedValue({ text: "## Summary\nLikely the database.", modelId: "m", finishReason: "stop", usage: {}, stepLimitReached: true });
    const set = jest.fn(() => ({ where: () => ({ returning: async () => [{ id: "x" }] }) }));
    const values = jest.fn();
    (db as unknown as { transaction: unknown }).transaction = async (cb: (tx: unknown) => unknown) => cb({ update: () => ({ set }), insert: () => ({ values }) });
    const summary = "Partial: step limit reached. Likely the database.";
    await expect(runSreIncidentTriage(input)).resolves.toMatchObject({ success: true, summary });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ rootCauseHypothesis: summary, agentStateSnapshot: expect.objectContaining({ summary, stepLimitReached: true }) }));
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ eventData: expect.objectContaining({ summary, partial: true }) }));
    expect(runSreAgent).toHaveBeenCalledWith(expect.objectContaining({ finalStepNotice: expect.stringContaining("was not checked") }));
  });

  it("stores the token usage of a triage run that hit its output limit", async () => {
    const values = jest.fn((row: unknown) => Object.assign(Promise.resolve(row), { returning: async () => [{ id: "run-1" }] }));
    (db.insert as jest.Mock).mockReturnValue({ values });
    // Shaped like SreAgentIncompleteResponseError, which carries the run's usage.
    (runSreAgent as jest.Mock).mockRejectedValue(
      Object.assign(new Error("incomplete"), { finishReason: "length", usage: { inputTokens: 900, outputTokens: 1200, totalTokens: 2100 } }),
    );
    const set = jest.fn(() => ({ where: () => Object.assign(Promise.resolve(), { returning: async () => [] }) }));
    (db.update as jest.Mock).mockReturnValue({ set });
    await expect(runSreIncidentTriage(input)).resolves.toMatchObject({ success: false, status: 502 });
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", promptTokens: 900, completionTokens: 1200, totalTokens: 2100 }),
    );
  });

  it("writes no finding when the run was already closed before completion", async () => {
    const values = jest.fn(() => ({ returning: async () => [{ id: "run-1" }] }));
    (db.insert as jest.Mock).mockReturnValue({ values });
    (runSreAgent as jest.Mock).mockResolvedValue({ text: "done", modelId: "m", finishReason: "stop", usage: {} });
    const txInsert = jest.fn();
    const txUpdate = jest.fn().mockReturnValue({ set: () => ({ where: () => ({ returning: async () => [] }) }) });
    (db as unknown as { transaction: unknown }).transaction = async (cb: (tx: unknown) => unknown) => cb({ update: txUpdate, insert: txInsert });
    await expect(runSreIncidentTriage(input)).resolves.toMatchObject({ success: false, status: 409, investigationRunId: "run-1" });
    expect(txUpdate).toHaveBeenCalledTimes(1);
    expect(txInsert).not.toHaveBeenCalled();
  });

  describe("native evidence", () => {
    const agentPrompt = () => String((runSreAgent as jest.Mock).mock.calls[0][0].prompt);
    const snapshotValues = jest.fn();
    beforeEach(() => {
      (db.insert as jest.Mock).mockReturnValue({ values: () => Object.assign(Promise.resolve(), { returning: async () => [{ id: "run-1" }] }) });
      (runSreAgent as jest.Mock).mockResolvedValue({ text: "done", modelId: "m", finishReason: "stop", usage: {} });
      (db as unknown as { transaction: unknown }).transaction = async (cb: (tx: unknown) => unknown) => cb({
        update: () => ({ set: (v: unknown) => { snapshotValues(v); return { where: () => ({ returning: async () => [] }) }; } }),
        insert: jest.fn(),
      });
      (countStoredIncidentEvidence as jest.Mock).mockResolvedValue({ total: 4, connector: 0 });
    });

    it("keeps the last step for the answer, so four tool steps in a row do not fail the run", async () => {
      await runSreIncidentTriage(input);
      expect(runSreAgent).toHaveBeenCalledWith(expect.objectContaining({ finalStepWithoutTools: true }));
    });

    it("collects when none is stored, then uses the recounted total in the prompt and the stored run", async () => {
      await runSreIncidentTriage(input);
      expect(persistNativeEvidenceWithin).toHaveBeenCalledWith(expect.objectContaining({ incidentId: "incident", investigationRunId: "run-1" }), 15_000);
      expect(agentPrompt()).toContain("Stored evidence items: 4");
      expect(snapshotValues).toHaveBeenCalledWith(expect.objectContaining({ agentStateSnapshot: expect.objectContaining({ evidenceCount: 4 }) }));
    });

    it("recounts after a timeout, because rows written before it still commit", async () => {
      (persistNativeEvidenceWithin as jest.Mock).mockRejectedValue(new Error("native evidence collection timed out"));
      (countStoredIncidentEvidence as jest.Mock).mockResolvedValue({ total: 2, connector: 0 });
      await runSreIncidentTriage(input);
      expect(agentPrompt()).toContain("Stored evidence items: 2");
    });

    it("skips collection when evidence is already stored", async () => {
      (db.select as jest.Mock).mockReturnValue({
        from: jest.fn().mockReturnThis(), leftJoin: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), groupBy: jest.fn().mockReturnThis(),
        limit: jest.fn().mockResolvedValue([{ id: input.incidentId, evidenceCount: 3, latestNativeEvidenceAt: "2026-12-01 10:00:00.123+00" }]),
      });
      await runSreIncidentTriage(input);
      expect(persistNativeEvidenceWithin).not.toHaveBeenCalled();
      expect(agentPrompt()).toContain("Stored evidence items: 3");
    });

    it.each([
      ["the incident was reopened after it was stored", { evidenceCount: 3, latestNativeEvidenceAt: "2026-12-01 10:00:00.123+00", reopenedAt: new Date("2026-12-01T10:05:00Z") }],
      ["only connector evidence is stored", { evidenceCount: 1, connectorEvidenceCount: 1 }],
    ])("collects monitor and run evidence when %s", async (_name, row) => {
      (db.select as jest.Mock).mockReturnValue({
        from: jest.fn().mockReturnThis(), leftJoin: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), groupBy: jest.fn().mockReturnThis(),
        limit: jest.fn().mockResolvedValue([{ id: input.incidentId, ...row }]),
      });
      await runSreIncidentTriage(input);
      expect(runSreAgent).toHaveBeenCalledTimes(1);
      expect(persistNativeEvidenceWithin).toHaveBeenCalledTimes(1);
    });

    it("still triages when collection and the recount fail", async () => {
      (persistNativeEvidenceWithin as jest.Mock).mockRejectedValue(new Error("db down"));
      (countStoredIncidentEvidence as jest.Mock).mockRejectedValue(new Error("db down"));
      await runSreIncidentTriage(input);
      expect(agentPrompt()).toContain("Stored evidence items: 0");
    });
  });
});
