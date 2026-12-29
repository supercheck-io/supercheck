/** @jest-environment node */
import { PgDialect } from "drizzle-orm/pg-core";

const ctx = {
  userId: "018f0000-0000-7000-8000-00000000000c",
  organizationId: "018f0000-0000-7000-8000-00000000000a",
  project: { id: "018f0000-0000-7000-8000-00000000000b" },
};
jest.mock("@/lib/project-context", () => ({ requireProjectContext: jest.fn(async () => ctx) }));
const perm = jest.fn();
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: (...a: unknown[]) => perm(...a) }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
const audit = jest.fn();
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: (...a: unknown[]) => audit(...a) }));
jest.mock("@/lib/logger/index", () => ({ createLogger: () => ({ error: jest.fn() }) }));
const rate = jest.fn();
const updateRate = jest.fn();
jest.mock("@/lib/sre/sre-rate-limiter", () => ({
  checkSrePostmortemRateLimit: (...a: unknown[]) => rate(...a),
  checkSreIncidentUpdateRateLimit: (...a: unknown[]) => updateRate(...a),
}));
const subscription = jest.fn();
jest.mock("@/app/api/sre/_auth", () => ({ requireSreSubscription: (...a: unknown[]) => subscription(...a) }));
const generate = jest.fn();
jest.mock("@/lib/sre/postmortem", () => ({
  ...jest.requireActual("@/lib/sre/postmortem"),
  generatePostmortemDraft: (...a: unknown[]) => generate(...a),
}));

let refsOverride: unknown = null;
jest.mock("@/lib/sre/timeline-refs", () => {
  const actual = jest.requireActual("@/lib/sre/timeline-refs");
  return { loadTimelineRefs: (...a: unknown[]) => (refsOverride ? Promise.resolve(refsOverride) : actual.loadTimelineRefs(...a)) };
});

const queue: unknown[][] = [];
const wheres: unknown[] = [];
const updates: unknown[] = [];
let updateRows: unknown[] = [{ id: "row" }];
const limits: unknown[] = [];
function chain(result: unknown[]) {
  const c: Record<string, unknown> = {};
  for (const n of ["from", "leftJoin", "orderBy"]) c[n] = () => c;
  c.where = (w: unknown) => { wheres.push(w); return c; };
  c.limit = (n: unknown) => { limits.push(n); return Promise.resolve(result); };
  c.then = (r: (v: unknown[]) => unknown) => Promise.resolve(result).then(r);
  return c;
}
const txConfigs: unknown[] = [];
jest.mock("@/utils/db", () => ({
  db: {
    select: () => chain(queue.shift() ?? []),
    transaction: (fn: (tx: unknown) => unknown, config: unknown) => { txConfigs.push(config); return fn({ select: () => chain(queue.shift() ?? []) }); },
    update: () => ({ set: (v: unknown) => { updates.push(v); return { where: (w: unknown) => { wheres.push(w); return Object.assign(Promise.resolve(), { returning: () => Promise.resolve(updateRows) }); } }; } }),
  },
}));

import { generateSrePostmortem, saveSrePostmortem } from "./sre-postmortem";

const incidentId = "018f0000-0000-7000-8000-0000000000d1";
const resolved = {
  id: incidentId, incidentNumber: 4, title: "T", severity: "sev2", status: "resolved",
  createdAt: new Date("2026-10-01T10:00:00Z"), resolvedAt: new Date("2026-10-01T11:00:00Z"),
  resolutionSummary: "fixed", rootCauseSummary: "cause", confidenceScore: "0.8000", postmortem: null, serviceName: "svc",
};
const sections = { summary: "S", impact: "", timeline: "", root_cause: "", contributing_factors: "", follow_ups: "" };

beforeEach(() => {
  jest.clearAllMocks();
  queue.length = 0; wheres.length = 0; updates.length = 0; updateRows = [{ id: "row" }];
  perm.mockReturnValue(true);
  rate.mockResolvedValue({ allowed: true, remaining: 4 });
  updateRate.mockResolvedValue({ allowed: true, remaining: 29 });
  generate.mockResolvedValue({ sections, source: "template" });
  subscription.mockResolvedValue(null);
});

describe("generateSrePostmortem", () => {
  it("requires update permission before any data access", async () => {
    perm.mockReturnValue(false);
    expect(await generateSrePostmortem({ incidentId })).toEqual({ success: false, error: expect.stringContaining("Insufficient permissions") });
    expect(rate).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("is tenancy scoped and rejects unknown incidents and unresolved incidents", async () => {
    queue.push([]);
    expect((await generateSrePostmortem({ incidentId })).success).toBe(false);
    const params = new PgDialect().sqlToQuery(wheres[0] as never).params;
    expect(params).toEqual(expect.arrayContaining([incidentId, ctx.organizationId, ctx.project.id]));
    queue.push([{ ...resolved, status: "investigating" }]);
    expect(await generateSrePostmortem({ incidentId })).toEqual({ success: false, error: expect.stringContaining("Resolve the incident") });
    expect(generate).not.toHaveBeenCalled();
  });

  it("rate limits, then stores the generated draft", async () => {
    queue.push([resolved]);
    rate.mockResolvedValueOnce({ allowed: false, remaining: 0 });
    expect(await generateSrePostmortem({ incidentId })).toEqual({ success: false, error: expect.stringContaining("Too many drafts") });

    queue.push([resolved], [], [], [{ count: 0 }], []);
    const result = await generateSrePostmortem({ incidentId });
    expect(result).toMatchObject({ success: true, source: "template" });
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      userId: ctx.userId, organizationId: ctx.organizationId, action: "sre_postmortem_generated", resourceId: incidentId,
      metadata: expect.objectContaining({ projectId: ctx.project.id, source: "template" }),
    }));
    expect(updates[0]).toEqual(expect.objectContaining({ postmortem: expect.objectContaining({ generatedAt: expect.any(String) }) }));
  });

  // The token is derived from the version read, so a save landing mid-generation makes the write re-derive it from the new row.
  it("re-reads and retries when the post-mortem changed during generation, then gives up", async () => {
    updateRows = [];
    queue.push([resolved], [], [], [{ count: 0 }], [], [], [resolved], [resolved], [resolved]);
    const result = await generateSrePostmortem({ incidentId });
    expect(result).toEqual({ success: false, error: expect.stringContaining("changed while") });
    expect(updates).toHaveLength(3);
    expect(audit).not.toHaveBeenCalled();
  });
});

describe("generateSrePostmortem stale guard", () => {
  const edited = { sections: {}, updatedAt: "2026-10-01T12:00:00.000Z" };
  it("keeps a human edit saved after the version the caller read, before spending a draft", async () => {
    queue.push([{ ...resolved, postmortem: edited }]);
    const result = await generateSrePostmortem({ incidentId, expectedUpdatedAt: "2026-10-01T11:00:00.000Z" });
    expect(result).toEqual({ success: false, stale: true, error: expect.stringContaining("Reload") });
    expect(rate).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(updates).toHaveLength(0);
  });

  it("answers stale instead of re-deriving when a save lands during generation", async () => {
    updateRows = [];
    queue.push([{ ...resolved, postmortem: edited }], [], [], [{ count: 0 }], [], [], [{ ...resolved, postmortem: edited }]);
    const result = await generateSrePostmortem({ incidentId, expectedUpdatedAt: edited.updatedAt });
    expect(result).toMatchObject({ success: false, stale: true });
    expect(updates).toHaveLength(1);
    expect(new PgDialect().sqlToQuery(wheres.at(-2) as never).params).toContain(edited.updatedAt);
    expect(audit).not.toHaveBeenCalled();
  });

  it("regenerates when the caller read the stored version, or no post-mortem", async () => {
    queue.push([{ ...resolved, postmortem: edited }], [], [], [{ count: 0 }], []);
    expect(await generateSrePostmortem({ incidentId, expectedUpdatedAt: edited.updatedAt })).toMatchObject({ success: true });
    queue.push([resolved], [], [], [{ count: 0 }], []);
    expect(await generateSrePostmortem({ incidentId, expectedUpdatedAt: null })).toMatchObject({ success: true });
  });
});

describe("generateSrePostmortem timeline", () => {
  it("labels lifecycle events and keeps the opening events of a long incident", async () => {
    const at = (n: number) => new Date(`2026-10-01T10:0${n}:00Z`);
    const tail = [
      { id: "e3", at: at(3), eventType: "state_change", data: { state: "resolved", comment: "rolled back" } },
      { id: "e4", at: at(4), eventType: "created", data: { state: "triggered", summary: "opening note" } },
      { id: "e2", at: at(2), eventType: "ai_finding", data: { summary: "bad deploy" } },
    ];
    const head = [{ id: "e1", at: at(1), eventType: "created", data: null }, { id: "e2", at: at(2), eventType: "ai_finding", data: { summary: "bad deploy" } }];
    queue.push([resolved], tail, head, [{ count: 4 }], [], []);
    await generateSrePostmortem({ incidentId });
    const labels = (generate.mock.calls[0][0] as { timeline: { label: string }[] }).timeline.map((e) => e.label);
    // Deduplicated across the head and tail windows, oldest first, named as in the Activity feed.
    expect(labels).toEqual(["created", "AI finding: bad deploy", "Resolved: rolled back", "created"]);
    // A wide window (newest 150, oldest 50), because curation drops many rows afterwards.
    expect(limits).toEqual(expect.arrayContaining([150, 50]));
  });
});

describe("generateSrePostmortem channel names", () => {
  afterEach(() => { refsOverride = null; });

  it("keeps notification channel names out of the draft context (it goes to the model)", async () => {
    const providerId = "018f0000-0000-7000-8000-0000000000f1";
    refsOverride = { users: {}, alerts: {}, providers: { [providerId]: "#ops-alerts" } };
    const rows = [{ id: "e1", at: new Date("2026-10-01T10:01:00Z"), eventType: "notification", data: { kind: "escalation", channels: [{ providerId, type: "slack", ok: true }], emailed: 0, reached: 1 } }];
    queue.push([resolved], rows, rows, [{ count: 1 }], [], []);
    await generateSrePostmortem({ incidentId });
    const labels = (generate.mock.calls[0][0] as { timeline: { label: string }[] }).timeline.map((e) => e.label);
    expect(labels).toEqual(["Escalated: Sent to 1 channel"]);
    expect(JSON.stringify(generate.mock.calls[0][0])).not.toContain("#ops-alerts");
  });
});

describe("generateSrePostmortem root cause", () => {
  it("marks the events between the oldest 50 and newest 150 with one gap row", async () => {
    const at = (n: number) => new Date(Date.UTC(2026, 9, 1, 10, n));
    const head = [{ id: "h1", at: at(1), eventType: "state_change", data: { state: "manual_incident_created", summary: "start" } }];
    const tail = [{ id: "t1", at: at(50), eventType: "state_change", data: { state: "resolved", comment: "fixed" } }];
    queue.push([resolved], tail, head, [{ count: 414 }], [], []);
    await generateSrePostmortem({ incidentId });
    const labels = (generate.mock.calls[0][0] as { timeline: Array<{ label: string }> }).timeline.map((e) => e.label);
    expect(labels).toEqual(["Incident created: start", "… 214 events not shown …", "Resolved: fixed"]);
    // Both windows and the count come from one snapshot.
    expect(txConfigs.at(-1)).toEqual({ isolationLevel: "repeatable read", accessMode: "read only" });
  });

  it("rates the root cause only when an investigation completed, and reduces a stored report to its summary", async () => {
    const legacy = { ...resolved, rootCauseSummary: "# Incident Investigation Report\n\n## Report Details\n- **Severity**: sev2\n\n## Executive Summary\nThe job failed." };
    queue.push([legacy], [], [], [{ count: 0 }], [], []);
    await generateSrePostmortem({ incidentId });
    expect(generate.mock.calls[0][0]).toMatchObject({ rootCauseSummary: "Unverified, from the evidence brief: The job failed.", confidenceLabel: null });

    queue.push([resolved], [], [], [{ count: 0 }], [], [{ hypotheses: null, snapshot: null }]);
    await generateSrePostmortem({ incidentId });
    expect(generate.mock.calls[1][0]).toMatchObject({ rootCauseSummary: "cause", confidenceLabel: "High" });
  });

  it.each([
    ["a plain-text run", { structured: null }],
    ["a partial run", { structured: { nextChecks: [] }, stepLimitReached: true }],
  ])("keeps the brief's cause unverified after %s", async (_, snapshot) => {
    queue.push([{ ...resolved, confidenceScore: null }], [], [], [{ count: 0 }], [], [{ hypotheses: null, snapshot }]);
    await generateSrePostmortem({ incidentId });
    expect(generate.mock.calls[0][0]).toMatchObject({ rootCauseSummary: "Unverified, from the evidence brief: cause", confidenceLabel: null });
  });

  it("reads the hypotheses and next checks from the run that supplied the cause, never from a partial one", async () => {
    const run = {
      hypotheses: [{ key: "h1", title: "Database outage", state: "validated", rationale: "DB unavailable" }],
      snapshot: { structured: { nextChecks: ["Check DB"] }, stepLimitReached: true },
    };
    queue.push([{ ...resolved, confidenceScore: null }], [], [], [{ count: 0 }], [], [run]);
    await generateSrePostmortem({ incidentId });
    expect(generate.mock.calls[0][0]).toMatchObject({ hypotheses: [], nextChecks: [] });
    // Only a run that set the incident's cause has a score, so a later partial re-run is not picked.
    const queries = wheres.map((where) => new PgDialect().sqlToQuery(where as never));
    expect(queries.find(({ params }) => params.includes("investigation"))?.sql).toContain('"confidence_score" is not null');
  });

  it("hides a secret in an evidence title that was saved before it was recognized", async () => {
    queue.push([resolved], [], [], [{ count: 0 }], [{ id: "ev", title: "env DB_PASSWORD=hunter2" }], []);
    await generateSrePostmortem({ incidentId });
    expect(generate.mock.calls[0][0].evidence).toEqual([{ id: "ev", title: expect.stringContaining("DB_PASSWORD") }]);
    expect(JSON.stringify(generate.mock.calls[0][0])).not.toContain("hunter2");
  });

  it("does not credit an investigation from before a reopen with the root cause a later brief stored", async () => {
    const run = { hypotheses: null, snapshot: null, createdAt: new Date("2026-10-01T10:08:00Z"), completedAt: new Date("2026-10-01T10:10:00Z") };
    queue.push([{ ...resolved, confidenceScore: null, reopenedAt: new Date("2026-10-01T10:30:00Z") }], [], [], [{ count: 0 }], [], [run]);
    await generateSrePostmortem({ incidentId });
    expect(generate.mock.calls[0][0]).toMatchObject({ rootCauseSummary: "Unverified, from the evidence brief: cause", confidenceLabel: null });
    queue.push([{ ...resolved, reopenedAt: new Date("2026-10-01T10:05:00Z") }], [], [], [{ count: 0 }], [], [run]);
    await generateSrePostmortem({ incidentId });
    expect(generate.mock.calls[1][0]).toMatchObject({ rootCauseSummary: "cause", confidenceLabel: "High" });
  });

  it.each([
    ["before the reopen", "2026-10-01T10:10:00Z"],
    ["after the reopen", "2026-10-01T10:35:00Z"],
  ])("leaves out the hypotheses and next checks of an investigation of the previous outage that finished %s", async (_when, completedAt) => {
    const run = {
      hypotheses: [{ key: "h1", title: "Database outage", state: "validated", rationale: "DB unavailable" }],
      snapshot: { structured: { nextChecks: ["Check DB"] } },
      createdAt: new Date("2026-10-01T10:08:00Z"), completedAt: new Date(completedAt),
    };
    queue.push([{ ...resolved, confidenceScore: null, reopenedAt: new Date("2026-10-01T10:30:00Z") }], [], [], [{ count: 0 }], [], [run]);
    await generateSrePostmortem({ incidentId });
    expect(generate.mock.calls[0][0]).toMatchObject({ hypotheses: [], nextChecks: [] });
    queue.push([resolved], [], [], [{ count: 0 }], [], [run]);
    await generateSrePostmortem({ incidentId });
    expect(generate.mock.calls[1][0]).toMatchObject({ hypotheses: [{ title: "Database outage" }], nextChecks: ["Check DB"] });
  });
});

describe("generateSrePostmortem no-evidence notice", () => {
  it("does not present the no-evidence notice as a root cause or resolution", async () => {
    const notice = "No stored incident evidence was available for this incident yet. Generate or link evidence.";
    queue.push([{ ...resolved, rootCauseSummary: `## Summary\n${notice}`, resolutionSummary: notice }], [], [], [], []);
    await generateSrePostmortem({ incidentId });
    expect(generate.mock.calls[0][0]).toMatchObject({ rootCauseSummary: null, resolutionSummary: null });
  });
});

describe("generateSrePostmortem usage gate", () => {
  it("skips the model call (template only) when the usage gate is closed", async () => {
    queue.push([resolved], [], [], [{ count: 0 }], []);
    subscription.mockResolvedValue({ status: 402 });
    const result = await generateSrePostmortem({ incidentId });
    expect(result.success).toBe(true);
    expect(generate).toHaveBeenCalledWith(expect.anything(), { useAi: false, organizationId: ctx.organizationId });
    expect(subscription).toHaveBeenCalledWith(ctx.organizationId, { allowTrial: false });
  });
  it("uses the model when the gate is open", async () => {
    queue.push([resolved], [], [], [{ count: 0 }], []);
    await generateSrePostmortem({ incidentId });
    expect(generate).toHaveBeenCalledWith(expect.anything(), { useAi: true, organizationId: ctx.organizationId });
  });
});

describe("saveSrePostmortem", () => {
  it("shares the incident update limit with the REST route", async () => {
    updateRate.mockResolvedValue({ allowed: false, remaining: 0 });
    expect(await saveSrePostmortem({ incidentId, sections })).toEqual({ success: false, error: expect.stringContaining("Too many incident updates") });
    expect(updateRate).toHaveBeenCalledWith(ctx.userId, incidentId);
    expect(updates).toEqual([]);
  });

  it("rejects oversized sections and unresolved incidents", async () => {
    expect((await saveSrePostmortem({ incidentId, sections: { ...sections, summary: "x".repeat(4001) } })).success).toBe(false);
    queue.push([{ ...resolved, status: "triggered" }]);
    expect((await saveSrePostmortem({ incidentId, sections })).success).toBe(false);
    expect(updates).toHaveLength(0);
    expect(audit).not.toHaveBeenCalled();
  });

  it("saves edited sections within the caller's tenancy", async () => {
    queue.push([resolved]);
    const result = await saveSrePostmortem({ incidentId, sections: { ...sections, follow_ups: "- a" } });
    expect(result.success).toBe(true);
    expect(updates[0]).toEqual(expect.objectContaining({ postmortem: expect.objectContaining({ sections: expect.objectContaining({ follow_ups: "- a" }) }) }));
    const updateWhere = new PgDialect().sqlToQuery(wheres.at(-1) as never).params;
    expect(updateWhere).toEqual(expect.arrayContaining([incidentId, ctx.organizationId, ctx.project.id]));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: "sre_postmortem_saved", userId: ctx.userId, resourceId: incidentId }));
  });

  it("sends the version it read and reports a stale save with a reload message", async () => {
    queue.push([{ ...resolved, postmortem: { sections: {}, updatedAt: "2026-10-01T12:00:00.000Z" } }]);
    updateRows = [];
    const result = await saveSrePostmortem({ incidentId, sections, expectedUpdatedAt: "2026-10-01T11:00:00.000Z" });
    expect(result).toEqual({ success: false, stale: true, error: expect.stringContaining("Reload") });
    const params = new PgDialect().sqlToQuery(wheres.at(-1) as never).params;
    expect(params).toContain("2026-10-01T11:00:00.000Z");
    expect(audit).not.toHaveBeenCalled();
  });
});
