/** @jest-environment node */

jest.mock("@/lib/sre/manual-incident", () => ({ createManualIncident: jest.fn() }));
const lapsedWriteBlock = jest.fn();
jest.mock("@/lib/sre/lapsed-org-gate", () => ({ lapsedWriteBlock: (...a: unknown[]) => lapsedWriteBlock(...a) }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/utils/db", () => ({
  db: { select: jest.fn(), transaction: jest.fn(), query: {
    sreIncidents: { findFirst: jest.fn() },
    sreInvestigationReports: { findFirst: jest.fn().mockResolvedValue(null) },
    sreServices: { findFirst: jest.fn() },
  } },
}));
jest.mock("@/sre/lib/stale-run-recovery", () => ({ failStaleSreInvestigationRunsForIncident: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@/lib/project-context", () => ({ requireProjectContext: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn() }));
jest.mock("@/lib/sre/incident-lifecycle", () => ({
  ...jest.requireActual("@/lib/sre/incident-lifecycle"),
  lockLiveSource: jest.fn().mockResolvedValue(true),
  reopenRecentlyAutoResolved: jest.fn().mockResolvedValue(null),
  findOpenIncidentForSource: jest.fn().mockResolvedValue(null),
  noteFailureReturned: jest.fn().mockResolvedValue(false),
  announceSystemTransition: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkSreIncidentUpdateRateLimit: jest.fn(async () => ({ allowed: true })) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/sre/incident-notifier", () => ({ notifyIncidentEvent: jest.fn(async () => undefined) }));
jest.mock("@/lib/sre/incident-watchers", () => ({ watchIncident: jest.fn(async () => undefined), isWatchingIncident: jest.fn(async () => false) }));
jest.mock("@/sre/lib/session-store", () => ({ listSreConversations: jest.fn().mockResolvedValue([]) }));
jest.mock("@/sre/lib/auto-investigate", () => ({ maybeAutoInvestigateOnOpen: jest.fn(async () => ({ handled: false })) }));
jest.mock("@/sre/lib/triage-skipped", () => ({ recordAutoInvestigationRefused: jest.fn(async () => undefined), getTriageSkippedReason: jest.fn(async () => null) }));
jest.mock("@/sre/lib/triage-automation", () => ({ maybeRunAutomaticSreTriage: jest.fn(async () => ({ attempted: false, reason: "disabled" })) }));
jest.mock("@/sre/lib/feature-gates", () => ({ isSreInvestigationAgentEnabled: jest.fn(() => true), isSreAlertCorrelationEnabled: jest.fn(() => false) }));

import { sreEvidenceItems } from "@/db/schema";
import { db } from "@/utils/db";
import { requireProjectContext } from "@/lib/project-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { failStaleSreInvestigationRunsForIncident } from "@/sre/lib/stale-run-recovery";
import { announceSystemTransition, findOpenIncidentForSource, lockLiveSource, reopenRecentlyAutoResolved } from "@/lib/sre/incident-lifecycle";
import { classifyLoadError } from "@/components/shared/page-error-state";
import { createManualSreIncident, createSreIncidentFromAlert, getSreIncidentDetails, getSreIncidents, updateSreIncident } from "./sre-incidents";

function selectRows(rows: unknown[]) {
  return Object.assign(Promise.resolve(rows), {
    from: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    innerJoin: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    groupBy: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
  });
}

describe("getSreIncidentDetails investigation summary", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(requireProjectContext).mockResolvedValue({
      userId: "user-1", organizationId: "org-1", orgPendingDeletion: false,
      project: { id: "project-1", name: "Prod", organizationId: "org-1", isDefault: true, userRole: "project_editor" },
    });
    jest.mocked(checkPermissionWithContext).mockReturnValue(true);
  });

  it("treats a malformed id as not found without querying the incident", async () => {
    const result = await getSreIncidentDetails("not-a-uuid");
    expect(result).toEqual({ success: false, error: "Incident not found or access denied", detail: null });
    expect(db.select).not.toHaveBeenCalled();
    expect(requireProjectContext).not.toHaveBeenCalled();
    if (!result.success) expect(classifyLoadError(result.error)).toBe("not_found");
  });

  it.each(["failed", "aborted", "timed_out"])("shows the safe error for %s instead of partial findings", async (status) => {
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([{ id: "00000000-0000-4000-8000-000000000001" }]))
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([{
        id: "run-1", status, rootCauseHypothesis: "Unconfirmed hypothesis",
        agentStateSnapshot: { summary: "Partial report", error: "Investigation did not finish" },
      }]))
      .mockReturnValue(selectRows([]));
    const result = await getSreIncidentDetails("00000000-0000-4000-8000-000000000001");
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.detail.latestInvestigation?.summary).toBe("Investigation did not finish");
    }
  });

  it("returns the triage finding when no full investigation exists", async () => {
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([{ id: "00000000-0000-4000-8000-000000000001" }]))
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([{ rootCauseHypothesis: "truncated", agentStateSnapshot: { summary: "Triage: pool exhausted" } }]))
      .mockReturnValue(selectRows([]));
    const result = await getSreIncidentDetails("00000000-0000-4000-8000-000000000001");
    expect(result.success && result.detail.triageSummary).toBe("Triage: pool exhausted");
  });

  it.each([
    [null, "Daily AI usage limit reached."],
    ["Triage: pool exhausted", null],
  ])("returns why AI was skipped unless it analysed the incident (summary: %s)", async (summary, expected) => {
    jest.requireMock("@/sre/lib/triage-skipped").getTriageSkippedReason.mockResolvedValueOnce("Daily AI usage limit reached.");
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([{ id: "00000000-0000-4000-8000-000000000001", status: "triggered" }]))
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows(summary ? [{ rootCauseHypothesis: null, agentStateSnapshot: { summary } }] : []))
      .mockReturnValue(selectRows([]));
    const result = await getSreIncidentDetails("00000000-0000-4000-8000-000000000001");
    expect(result.success && result.detail.aiSkippedReason).toBe(expected);
  });

  it.each([
    ["failed", "Daily AI usage limit reached."],
    ["completed", null],
  ])("still returns why AI was skipped when the last investigation, from before a reopen, %s", async (status, expected) => {
    const skipped = jest.requireMock("@/sre/lib/triage-skipped").getTriageSkippedReason;
    skipped.mockResolvedValue("Daily AI usage limit reached.");
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([{ id: "00000000-0000-4000-8000-000000000001", status: "triggered" }]))
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([{ id: "run-1", status, agentStateSnapshot: {}, hypotheses: [], steps: [], createdAt: new Date() }]))
      .mockReturnValue(selectRows([]));
    const result = await getSreIncidentDetails("00000000-0000-4000-8000-000000000001");
    skipped.mockResolvedValue(null);
    expect(result.success && result.detail.aiSkippedReason).toBe(expected);
  });

  it.each([true, false])("says whether the latest investigation hit its step limit (%s)", async (stepLimitReached) => {
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([{ id: "00000000-0000-4000-8000-000000000001" }]))
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([{ id: "run-1", status: "completed", agentStateSnapshot: { summary: "s", stepLimitReached } }]))
      .mockReturnValue(selectRows([]));
    const result = await getSreIncidentDetails("00000000-0000-4000-8000-000000000001");
    expect(result.success && result.detail.latestInvestigation?.partial).toBe(stepLimitReached);
  });

  it("does not show a run from the previous outage as current when it finished after the reopen", async () => {
    const run = { status: "completed", createdAt: new Date("2026-10-01T10:00:00Z"), completedAt: new Date("2026-10-01T10:00:30Z"), agentStateSnapshot: { summary: "Old cause" } };
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([{ id: "00000000-0000-4000-8000-000000000001", reopenedAt: new Date("2026-10-01T10:00:20Z") }]))
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([run]))
      .mockReturnValue(selectRows([]));
    const result = await getSreIncidentDetails("00000000-0000-4000-8000-000000000001");
    expect(result.success && result.detail).toMatchObject({ triageSummary: "Old cause", triageBeforeReopen: true });
  });

  it("hides secrets in evidence that was saved before redaction knew them", async () => {
    const applied = JSON.stringify({ env: [{ name: "DB_PASSWORD", value: "hunter2-saved" }] });
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([{ id: "00000000-0000-4000-8000-000000000001" }]))
      .mockReturnValue({ ...selectRows([]), from: (table: unknown) => selectRows(table === sreEvidenceItems ? [{
        id: "ev-1", title: "Pod checkout", summary: "password=hunter2-summary",
        citationQuery: "logs | client_secret=hunter2-query", sourceUri: "https://logs.example.com/q?range=1h&api_key=hunter2-link",
        rawContentExcerpt: JSON.stringify({ metadata: { annotations: { "last-applied": applied } }, phase: "Running" }),
      }] : []) });
    const result = await getSreIncidentDetails("00000000-0000-4000-8000-000000000001");
    expect(result.success).toBe(true);
    expect(JSON.stringify(result)).not.toContain("hunter2");
    expect(result.success && result.detail.evidence[0]).toMatchObject({
      title: "Pod checkout", rawContentExcerpt: expect.stringContaining("Running"), citationQuery: expect.stringContaining("logs | "),
      sourceUri: expect.stringContaining("https://logs.example.com/q?range=1h&"),
    });
  });

  it("releases a stale running investigation (scoped) before reading the latest run", async () => {
    (db.select as jest.Mock).mockReturnValueOnce(selectRows([{ id: "00000000-0000-4000-8000-000000000001" }])).mockReturnValue(selectRows([]));
    await getSreIncidentDetails("00000000-0000-4000-8000-000000000001");
    expect(failStaleSreInvestigationRunsForIncident).toHaveBeenCalledWith({
      organizationId: "org-1", projectId: "project-1", incidentId: "00000000-0000-4000-8000-000000000001",
    });
  });

  it.each([
    ["timed_out", {}, "SRE investigation did not complete. Please try again."],
    ["completed", {}, "Confirmed hypothesis"],
    ["completed", { summary: "Completed report" }, "Completed report"],
  ])("preserves the appropriate fallback for %s with %j", async (status, agentStateSnapshot, summary) => {
    (db.select as jest.Mock)
      .mockReturnValueOnce(selectRows([{ id: "00000000-0000-4000-8000-000000000001" }]))
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([{
        id: "run-1", status, rootCauseHypothesis: "Confirmed hypothesis", agentStateSnapshot,
      }]))
      .mockReturnValue(selectRows([]));
    const result = await getSreIncidentDetails("00000000-0000-4000-8000-000000000001");
    expect(result.success).toBe(true);
    if (result.success) expect(result.detail.latestInvestigation?.summary).toBe(summary);
  });

  // SC-441: tab B loaded the old title, tab A saved a new one; B's save must not overwrite it.
  it("refuses a save whose loaded values no longer match the incident", async () => {
    const incidentId = "00000000-0000-4000-8000-000000000001";
    (db.query.sreIncidents.findFirst as jest.Mock).mockResolvedValue({ id: incidentId, status: "investigating", title: "Saved by tab A", severity: "sev2", primaryServiceId: null });
    await expect(updateSreIncident({
      id: incidentId, title: "Saved by tab B", severity: "sev2", primaryServiceId: null,
      expected: { title: "Original", severity: "sev2", primaryServiceId: null },
    })).resolves.toEqual({ success: false, error: "This incident was changed by someone else. Refresh and try again.", stale: true });
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("reports a lost update race without adding timeline or audit events", async () => {
    const incidentId = "00000000-0000-4000-8000-000000000001";
    (db.query.sreIncidents.findFirst as jest.Mock).mockResolvedValue({ id: incidentId, status: "investigating" });
    const insert = jest.fn();
    (db.transaction as jest.Mock).mockImplementation(async (callback) => callback({
      update: () => ({ set: () => ({ where: () => ({ returning: async () => [] }) }) }),
      insert,
    }));
    await expect(updateSreIncident({
      id: incidentId, title: "Updated title", severity: "sev2", status: "identified", primaryServiceId: null,
    })).resolves.toEqual({ success: false, error: "This incident was changed by someone else. Refresh and try again.", stale: true });
    expect(insert).not.toHaveBeenCalled();
    expect(jest.requireMock("@/lib/audit-logger").logAuditEvent).not.toHaveBeenCalled();
  });

  it("reopening from the editor clears the acknowledgement, records the reopen and notifies", async () => {
    const incidentId = "00000000-0000-4000-8000-000000000001";
    const resolvedAt = new Date("2026-01-01T10:00:00.000Z");
    (db.query.sreIncidents.findFirst as jest.Mock).mockResolvedValue({ id: incidentId, status: "resolved", severity: "sev2", resolvedAt });
    const sets: Array<Record<string, unknown>> = [];
    const inserted: Array<Record<string, unknown>> = [];
    (db.transaction as jest.Mock).mockImplementation(async (callback) => callback({
      update: () => ({ set: (values: Record<string, unknown>) => {
        sets.push(values);
        return { where: () => ({ returning: async () => [{ id: incidentId, incidentNumber: 4, title: "t" }] }) };
      } }),
      insert: () => ({ values: async (values: Record<string, unknown>) => { inserted.push(values); } }),
    }));
    const result = await updateSreIncident({
      id: incidentId, title: "Checkout down", severity: "sev2", status: "investigating", primaryServiceId: null,
    });
    expect(result).toMatchObject({ success: true });
    expect(sets[0]).toMatchObject({ acknowledgedAt: null, acknowledgedByUserId: null, renotifiedAt: null, renotifyCount: 0, renotifyStoppedAt: null, escalatedAt: null, resolvedAt: null });
    // A new open period: its own alert count, and late failures from the closed period are not counted in it.
    expect(sets[0]).toMatchObject({ alertCount: 0 });
    expect(inserted[1].eventData).toMatchObject({ state: "reopened", previousResolvedAt: resolvedAt.toISOString() });
    // The old resolution, root cause and confidence are cleared.
    expect(sets[0]).toMatchObject({ resolutionSummary: null, rootCauseSummary: null, confidenceScore: null });
    expect(inserted.map((row) => (row.eventData as { state: string }).state)).toEqual(["incident_updated", "reopened"]);
    expect(jest.requireMock("@/lib/sre/incident-notifier").notifyIncidentEvent).toHaveBeenCalledWith(
      expect.objectContaining({ incidentId, event: "reopened" }),
    );
  });

  it("tells the person when a reopen would make a second open incident for the source, and keeps the generic failure otherwise", async () => {
    const incidentId = "00000000-0000-4000-8000-000000000001";
    const unique = Object.assign(new Error("duplicate key"), { code: "23505" });
    (db.query.sreIncidents.findFirst as jest.Mock).mockResolvedValue({ id: incidentId, status: "resolved", severity: "sev2", resolvedAt: new Date() });
    (db.transaction as jest.Mock).mockImplementation(async () => { throw unique; });
    await expect(updateSreIncident({
      id: incidentId, title: "Checkout down", severity: "sev2", status: "investigating", primaryServiceId: null,
    })).resolves.toEqual({ success: false, error: "Another incident is already open for the same source. Resolve or use that one instead.", conflict: true });
    expect(jest.requireMock("@/lib/audit-logger").logAuditEvent).not.toHaveBeenCalled();

    // Not a reopen: the same violation is gets the generic failure.
    (db.query.sreIncidents.findFirst as jest.Mock).mockResolvedValue({ id: incidentId, status: "investigating", severity: "sev2" });
    await expect(updateSreIncident({
      id: incidentId, title: "Checkout down", severity: "sev2", status: "identified", primaryServiceId: null,
    })).resolves.toEqual({ success: false, error: "Failed to update incident" });
  });

  it.each([
    ["sev1", "sev3", true],
    ["sev2", "sev4", true],
    ["sev3", "sev1", false],
    ["sev2", "sev2", false],
  ])("severity %s to %s stops reminders: %s", async (from, to, stops) => {
    const incidentId = "00000000-0000-4000-8000-000000000001";
    (db.query.sreIncidents.findFirst as jest.Mock).mockResolvedValue({ id: incidentId, status: "investigating", severity: from, title: "t", primaryServiceId: null });
    const sets: Array<Record<string, unknown>> = [];
    (db.transaction as jest.Mock).mockImplementation(async (callback) => callback({
      update: () => ({ set: (values: Record<string, unknown>) => {
        sets.push(values);
        return { where: () => ({ returning: async () => [{ id: incidentId, incidentNumber: 4, title: "t" }] }) };
      } }),
      insert: () => ({ values: async () => undefined }),
    }));
    await updateSreIncident({ id: incidentId, title: "Checkout down", severity: to as "sev1", status: "investigating", primaryServiceId: null });
    if (stops) expect(sets[0].renotifyStoppedAt).toBeInstanceOf(Date);
    else expect(sets[0]).not.toHaveProperty("renotifyStoppedAt");
  });

  it("writes no timeline event or audit entry when the edit changes nothing", async () => {
    const incidentId = "00000000-0000-4000-8000-000000000001";
    (db.query.sreIncidents.findFirst as jest.Mock).mockResolvedValue({
      id: incidentId, incidentNumber: 4, title: "t", status: "investigating", severity: "sev2", primaryServiceId: null,
    });
    (db.transaction as jest.Mock).mockClear();
    const audit = jest.requireMock("@/lib/audit-logger").logAuditEvent as jest.Mock;
    audit.mockClear();
    const result = await updateSreIncident({ id: incidentId, title: "t", severity: "sev2", status: "investigating", primaryServiceId: null });
    expect(result).toMatchObject({ success: true, changed: false });
    expect(db.transaction).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("saves an edit that only changes the primary service", async () => {
    const incidentId = "00000000-0000-4000-8000-000000000001";
    const serviceId = "00000000-0000-4000-8000-0000000000aa";
    (db.query.sreIncidents.findFirst as jest.Mock).mockResolvedValue({
      id: incidentId, incidentNumber: 4, title: "t", status: "investigating", severity: "sev2", primaryServiceId: null,
    });
    (db.query.sreServices.findFirst as jest.Mock).mockResolvedValue({ id: serviceId, status: "active" });
    const sets: Array<Record<string, unknown>> = [];
    (db.transaction as jest.Mock).mockClear().mockImplementation(async (callback) => callback({
      update: () => ({ set: (values: Record<string, unknown>) => {
        sets.push(values);
        return { where: () => ({ returning: async () => [{ id: incidentId, incidentNumber: 4, title: "t" }] }) };
      } }),
      insert: () => ({ values: async () => undefined }),
    }));
    const result = await updateSreIncident({ id: incidentId, title: "t", severity: "sev2", status: "investigating", primaryServiceId: serviceId });
    expect(result).not.toMatchObject({ changed: false });
    expect(result).toMatchObject({ success: true });
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(sets[0]).toMatchObject({ primaryServiceId: serviceId });
  });

  it("keeps the stored status when an edit omits it", async () => {
    const incidentId = "00000000-0000-4000-8000-000000000001";
    (db.query.sreIncidents.findFirst as jest.Mock).mockResolvedValue({
      id: incidentId, incidentNumber: 4, title: "t", status: "triggered", severity: "sev2", primaryServiceId: null,
    });
    const sets: Array<Record<string, unknown>> = [];
    (db.transaction as jest.Mock).mockClear().mockImplementation(async (callback) => callback({
      update: () => ({ set: (values: Record<string, unknown>) => {
        sets.push(values);
        return { where: () => ({ returning: async () => [{ id: incidentId, incidentNumber: 4, title: "t" }] }) };
      } }),
      insert: () => ({ values: async () => undefined }),
    }));
    const result = await updateSreIncident({ id: incidentId, title: "New title", severity: "sev2", primaryServiceId: null });
    expect(result).toMatchObject({ success: true });
    expect(sets[0]).toMatchObject({ title: "New title", status: "triggered", resolvedAt: null });
    expect(sets[0]).not.toHaveProperty("acknowledgedAt");
  });

  it("does not reopen a resolved incident when an edit omits the status", async () => {
    const incidentId = "00000000-0000-4000-8000-000000000001";
    const resolvedAt = new Date("2026-01-01T00:00:00Z");
    (db.query.sreIncidents.findFirst as jest.Mock).mockResolvedValue({
      id: incidentId, incidentNumber: 4, title: "t", status: "resolved", severity: "sev2", primaryServiceId: null, resolvedAt,
    });
    const sets: Array<Record<string, unknown>> = [];
    (db.transaction as jest.Mock).mockClear().mockImplementation(async (callback) => callback({
      update: () => ({ set: (values: Record<string, unknown>) => {
        sets.push(values);
        return { where: () => ({ returning: async () => [{ id: incidentId, incidentNumber: 4, title: "t" }] }) };
      } }),
      insert: () => ({ values: async () => undefined }),
    }));
    await updateSreIncident({ id: incidentId, title: "New title", severity: "sev2", primaryServiceId: null });
    expect(sets[0]).toMatchObject({ status: "resolved", resolvedAt });
    expect(sets[0]).not.toHaveProperty("acknowledgedAt");
  });

  it("refuses a rate-limited incident edit before reading or writing anything", async () => {
    jest.mocked(jest.requireMock("@/lib/sre/sre-rate-limiter").checkSreIncidentUpdateRateLimit).mockResolvedValueOnce({ allowed: false });
    (db.query.sreIncidents.findFirst as jest.Mock).mockClear();
    const result = await updateSreIncident({ id: "00000000-0000-4000-8000-000000000001", title: "t", severity: "sev1", status: "investigating", primaryServiceId: null });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("Too many") });
    expect(db.query.sreIncidents.findFirst).not.toHaveBeenCalled();
  });

  it("guards the edit on the severity that was read, so a stale read loses with the conflict error", async () => {
    const { PgDialect } = jest.requireActual("drizzle-orm/pg-core");
    const incidentId = "00000000-0000-4000-8000-000000000001";
    (db.query.sreIncidents.findFirst as jest.Mock).mockResolvedValue({ id: incidentId, status: "investigating", severity: "sev3", title: "old", primaryServiceId: null });
    let guard: unknown;
    (db.transaction as jest.Mock).mockImplementation(async (callback) => callback({
      update: () => ({ set: () => ({ where: (condition: unknown) => { guard = condition; return { returning: async () => [] }; } }) }),
      insert: () => ({ values: async () => undefined }),
    }));
    const result = await updateSreIncident({ id: incidentId, title: "t", severity: "sev1", status: "investigating", primaryServiceId: null });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("changed by someone else") });
    const query = new PgDialect().sqlToQuery(guard as never);
    expect(query.sql).toContain('"severity" = $');
    expect(query.params).toContain("sev3");
    // Title and (null-safe) service are guarded too; updatedAt is not.
    expect(query.sql).toContain('"title" = $');
    expect(query.sql).toContain('"primary_service_id" is null');
    expect(query.sql).not.toContain('"updated_at" =');
  });

  it("notifies watchers only when the severity actually changes", async () => {
    const incidentId = "00000000-0000-4000-8000-000000000001";
    (db.query.sreIncidents.findFirst as jest.Mock).mockResolvedValue({ id: incidentId, status: "investigating", severity: "sev3", title: "old", primaryServiceId: null });
    (db.transaction as jest.Mock).mockImplementation(async (callback) => callback({
      update: () => ({ set: () => ({ where: () => ({ returning: async () => [{ id: incidentId, incidentNumber: 4, title: "t" }] }) }) }),
      insert: () => ({ values: async () => undefined }),
    }));
    const notify = jest.requireMock("@/lib/sre/incident-notifier").notifyIncidentEvent as jest.Mock;
    await updateSreIncident({ id: incidentId, title: "t", severity: "sev3", status: "investigating", primaryServiceId: null });
    expect(notify).not.toHaveBeenCalled();
    await updateSreIncident({ id: incidentId, title: "t", severity: "sev1", status: "investigating", primaryServiceId: null });
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ incidentId, event: "severity_changed", detail: "SEV3 to SEV1" }));
  });

  it("reopening straight to Monitoring records mitigation", async () => {
    const incidentId = "00000000-0000-4000-8000-000000000001";
    (db.query.sreIncidents.findFirst as jest.Mock).mockResolvedValue({ id: incidentId, status: "resolved", severity: "sev2", mitigatedAt: null });
    const sets: Array<Record<string, unknown>> = [];
    (db.transaction as jest.Mock).mockImplementation(async (callback) => callback({
      update: () => ({ set: (values: Record<string, unknown>) => {
        sets.push(values);
        return { where: () => ({ returning: async () => [{ id: incidentId, incidentNumber: 4, title: "t" }] }) };
      } }),
      insert: () => ({ values: async () => undefined }),
    }));
    await updateSreIncident({ id: incidentId, title: "Checkout down", severity: "sev2", status: "verifying", primaryServiceId: null });
    expect(sets[0].mitigatedAt).toBeInstanceOf(Date);
  });

  it("groups by every plain column the detail query selects (Postgres rejects the rest)", async () => {
    const { Column, sql } = jest.requireActual("drizzle-orm");
    const { PgDialect } = jest.requireActual("drizzle-orm/pg-core");
    const dialect = new PgDialect();
    const render = (column: unknown) => dialect.sqlToQuery(sql`${column}`).sql;
    const query = selectRows([]);
    (db.select as jest.Mock).mockReturnValueOnce(query).mockReturnValue(selectRows([]));
    await getSreIncidentDetails("00000000-0000-4000-8000-000000000001");
    const selected = (db.select as jest.Mock).mock.calls[0][0] as Record<string, unknown>;
    const grouped = new Set(query.groupBy.mock.calls[0].map(render));
    // sre_incidents is grouped by its primary key, so its own columns are functionally dependent.
    const missing = Object.entries(selected)
      .filter(([, column]) => column instanceof Column)
      .map(([, column]) => render(column))
      .filter((name) => !name.startsWith('"sre_incidents".') && !grouped.has(name));
    expect(missing).toEqual([]);
  });
});

describe("getSreIncidents scope and cap", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(requireProjectContext).mockResolvedValue({
      userId: "user-1", organizationId: "org-1", orgPendingDeletion: false,
      project: { id: "project-1", name: "Prod", organizationId: "org-1", isDefault: true, userRole: "project_editor" },
    });
    jest.mocked(checkPermissionWithContext).mockReturnValue(true);
  });

  async function whereSql(scope?: "active" | "all") {
    const { sql } = jest.requireActual("drizzle-orm");
    const { PgDialect } = jest.requireActual("drizzle-orm/pg-core");
    const query = selectRows([]);
    (db.select as jest.Mock).mockReturnValueOnce(query);
    await getSreIncidents(scope ? { scope } : undefined);
    return new PgDialect().sqlToQuery(sql`${query.where.mock.calls[0][0]}`).params as unknown[];
  }

  it("filters resolved incidents in SQL only for the active scope", async () => {
    expect(await whereSql("active")).toContain("resolved");
    expect(await whereSql("all")).not.toContain("resolved");
  });

  it("caps at 500 rows and reports truncation", async () => {
    const row = (i: number) => ({ id: `incident-${i}` });
    const many = Array.from({ length: 501 }, (_, i) => row(i));
    const query = selectRows(many);
    (db.select as jest.Mock).mockReturnValueOnce(query).mockReturnValue(selectRows([]));
    const result = await getSreIncidents({ scope: "all" });
    expect(query.limit).toHaveBeenCalledWith(501);
    expect(result).toMatchObject({ success: true, truncated: true });
    if (result.success) expect(result.incidents).toHaveLength(500);

    (db.select as jest.Mock).mockReturnValueOnce(selectRows(many.slice(0, 3))).mockReturnValue(selectRows([]));
    expect(await getSreIncidents({ scope: "all" })).toMatchObject({ truncated: false });
  });

  it("tells an all-resolved project apart from an empty one when the active list is empty", async () => {
    (db.select as jest.Mock).mockReturnValueOnce(selectRows([])).mockReturnValueOnce(selectRows([{ id: "i1" }]));
    expect(await getSreIncidents({ scope: "active" })).toMatchObject({ incidents: [], hasIncidents: true });
    (db.select as jest.Mock).mockReturnValueOnce(selectRows([])).mockReturnValueOnce(selectRows([]));
    expect(await getSreIncidents({ scope: "active" })).toMatchObject({ hasIncidents: false });
  });
});

describe("createSreIncidentFromAlert severity", () => {
  beforeEach(() => lapsedWriteBlock.mockResolvedValue(null));
  it("refuses a lapsed organization before reading the alert", async () => {
    jest.mocked(requireProjectContext).mockResolvedValue({
      userId: "user-1", organizationId: "org-1", orgPendingDeletion: false,
      project: { id: "project-1", name: "Prod", organizationId: "org-1", isDefault: true, userRole: "project_editor" },
    });
    jest.mocked(checkPermissionWithContext).mockReturnValue(true);
    lapsedWriteBlock.mockResolvedValue({ ok: false, code: "subscription_required", error: "Active subscription required." });
    (db.select as jest.Mock).mockClear();
    await expect(createSreIncidentFromAlert({ alertHistoryId: "00000000-0000-4000-8000-000000000009" })).resolves.toEqual({ success: false, error: "Active subscription required." });
    expect(db.select).not.toHaveBeenCalled();
  });
  it("honours the monitor's configured incident severity", async () => {
    jest.mocked(requireProjectContext).mockResolvedValue({
      userId: "user-1", organizationId: "org-1", orgPendingDeletion: false,
      project: { id: "project-1", name: "Prod", organizationId: "org-1", isDefault: true, userRole: "project_editor" },
    });
    jest.mocked(checkPermissionWithContext).mockReturnValue(true);
    (db.select as jest.Mock).mockReturnValueOnce(selectRows([{
      id: "alert-1", targetType: "monitor", target: "API", monitorId: "mon-1", jobId: null, type: "monitor_failure",
      message: "down", status: "sent", provider: "slack", sentAt: new Date(), monitorName: "API", jobName: null,
      monitorAlertConfig: { incidentSeverity: "sev1" }, jobAlertConfig: null,
    }]));
    const values: unknown[] = [];
    const chain = (rows: unknown[]) => Object.assign(Promise.resolve(rows), {
      from: () => chain(rows), where: () => chain(rows), innerJoin: () => chain(rows), leftJoin: () => chain(rows),
      orderBy: () => chain(rows), limit: () => chain(rows), for: () => chain(rows),
      values: (v: unknown) => { values.push(v); return chain([{ id: "new-id", assigneeUserId: null, incidentNumber: 1 }]); },
      returning: () => chain([{ id: "new-id", assigneeUserId: null, incidentNumber: 1 }]),
      set: () => chain([]),
    });
    (db.transaction as jest.Mock).mockImplementation(async (cb) => cb({
      execute: jest.fn(), select: () => chain([]), insert: () => chain([]), update: () => chain([]),
    }));
    jest.requireMock("@/sre/lib/auto-investigate").maybeAutoInvestigateOnOpen.mockResolvedValueOnce({ handled: false, reason: "daily_limit" });
    const result = await createSreIncidentFromAlert({ alertHistoryId: "00000000-0000-4000-8000-000000000009" });
    expect(result.success).toBe(true);
    expect(values).toContainEqual(expect.objectContaining({ title: expect.any(String), severity: "sev1" }));
    // A new incident is offered to the project's automatic investigation (a no-op unless the project opted in).
    expect(jest.requireMock("@/sre/lib/auto-investigate").maybeAutoInvestigateOnOpen).toHaveBeenCalled();
    // Refused, and no triage ran either: the incident says why.
    expect(jest.requireMock("@/sre/lib/triage-skipped").recordAutoInvestigationRefused).toHaveBeenCalledWith("new-id", { handled: false, reason: "daily_limit" });
  });
});

describe("createSreIncidentFromAlert join/reopen rules", () => {
  beforeEach(() => lapsedWriteBlock.mockResolvedValue(null));
  const arrange = (sentAt = new Date()) => {
    jest.mocked(announceSystemTransition).mockClear();
    jest.mocked(reopenRecentlyAutoResolved).mockClear();
    jest.mocked(requireProjectContext).mockResolvedValue({
      userId: "user-1", organizationId: "org-1", orgPendingDeletion: false,
      project: { id: "project-1", name: "Prod", organizationId: "org-1", isDefault: true, userRole: "project_editor" },
    });
    jest.mocked(checkPermissionWithContext).mockReturnValue(true);
    (db.select as jest.Mock).mockReturnValueOnce(selectRows([{
      id: "alert-1", targetType: "monitor", target: "API", monitorId: "mon-1", jobId: null, type: "monitor_failure",
      message: "down", status: "sent", provider: "slack", sentAt, monitorName: "API", jobName: null,
      monitorAlertConfig: null, jobAlertConfig: null,
    }]));
    const inserted: unknown[] = [];
    const chain = (rows: unknown[]) => Object.assign(Promise.resolve(rows), {
      from: () => chain(rows), where: () => chain(rows), innerJoin: () => chain(rows), leftJoin: () => chain(rows),
      orderBy: () => chain(rows), limit: () => chain(rows), for: () => chain(rows),
      values: (v: unknown) => { inserted.push(v); return chain([{ id: "alert-event-1" }]); },
      returning: () => chain([{ id: "alert-event-1" }]), set: () => chain([]), onConflictDoNothing: () => chain([]),
    });
    (db.transaction as jest.Mock).mockImplementation(async (cb) => cb({
      execute: jest.fn(), select: () => chain([]), insert: () => chain([]), update: () => chain([]),
    }));
    return inserted;
  };
  const ref = { incidentNumber: 4, title: "API down" };

  it("opens nothing when the monitor was deleted after the alert was read", async () => {
    const inserted = arrange();
    jest.mocked(lockLiveSource).mockResolvedValueOnce(false);
    await expect(createSreIncidentFromAlert({ alertHistoryId: "00000000-0000-4000-8000-000000000009" })).resolves.toEqual({ success: false, error: "Alert not found or access denied" });
    expect(lockLiveSource).toHaveBeenCalledWith(expect.anything(), { organizationId: "org-1", projectId: "project-1", sourceType: "monitor", sourceId: "mon-1" });
    expect(inserted).toEqual([]);
  });

  it("does not wait for, or fail on, the reopen announcement", async () => {
    arrange();
    jest.mocked(reopenRecentlyAutoResolved).mockResolvedValueOnce({ incidentId: "inc-old", ...ref, assigneeUserId: "u-9", alreadyTriaged: false, stale: false });
    jest.mocked(announceSystemTransition).mockReturnValueOnce(new Promise(() => undefined));
    await expect(createSreIncidentFromAlert({ alertHistoryId: "00000000-0000-4000-8000-000000000009" })).resolves.toMatchObject({ success: true, existing: true });
    arrange();
    jest.mocked(reopenRecentlyAutoResolved).mockResolvedValueOnce({ incidentId: "inc-old", ...ref, assigneeUserId: "u-9", alreadyTriaged: false, stale: false });
    jest.mocked(announceSystemTransition).mockRejectedValueOnce(new Error("provider down"));
    await expect(createSreIncidentFromAlert({ alertHistoryId: "00000000-0000-4000-8000-000000000009" })).resolves.toMatchObject({ success: true });
  });

  it("reopens a recently auto-resolved incident instead of creating one, and announces it", async () => {
    arrange();
    jest.mocked(reopenRecentlyAutoResolved).mockResolvedValueOnce({ incidentId: "inc-old", ...ref, assigneeUserId: "u-9", alreadyTriaged: false, stale: false });
    const result = await createSreIncidentFromAlert({ alertHistoryId: "00000000-0000-4000-8000-000000000009" });
    expect(result).toMatchObject({ success: true, existing: true, incident: { id: "inc-old", incidentNumber: 4 } });
    expect(announceSystemTransition).toHaveBeenCalledWith("org-1", "project-1", "inc-old", "reopened", expect.objectContaining({ assigneeUserId: "u-9", triggerAlertHistoryId: "alert-1", triggerAlertType: "monitor_failure" }));
  });

  it("does not reopen for an alert older than the reopen window, but still joins an open incident", async () => {
    arrange(new Date(Date.now() - 2 * 60 * 60 * 1000));
    jest.mocked(findOpenIncidentForSource).mockResolvedValueOnce({ id: "inc-open", ...ref, triageInvestigationRunId: null });
    const result = await createSreIncidentFromAlert({ alertHistoryId: "00000000-0000-4000-8000-000000000009" });
    expect(reopenRecentlyAutoResolved).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ allowReopen: false }));
    expect(announceSystemTransition).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: true, existing: true, incident: { id: "inc-open" } });
  });

  it("still joins the resolved incident an old alert fired before (stale join)", async () => {
    arrange(new Date(Date.now() - 2 * 60 * 60 * 1000));
    jest.mocked(reopenRecentlyAutoResolved).mockResolvedValueOnce({ incidentId: "inc-resolved", ...ref, assigneeUserId: null, alreadyTriaged: true, stale: true });
    const result = await createSreIncidentFromAlert({ alertHistoryId: "00000000-0000-4000-8000-000000000009" });
    expect(result).toMatchObject({ success: true, existing: true, incident: { id: "inc-resolved" } });
    expect(announceSystemTransition).not.toHaveBeenCalled();
  });

  it("notes a returned failure when the alert is already linked to an open incident", async () => {
    arrange();
    const rows = [{ id: "inc-linked", incidentNumber: 4, title: "API down" }];
    const chain = (): unknown => Object.assign(Promise.resolve(rows), {
      from: chain, where: chain, innerJoin: chain, leftJoin: chain, orderBy: chain, limit: chain, for: chain,
      set: chain, values: chain, returning: chain, onConflictDoNothing: chain,
    });
    (db.transaction as jest.Mock).mockImplementation(async (cb) => cb({ execute: jest.fn(), select: chain, insert: chain, update: chain }));
    const { noteFailureReturned } = jest.requireMock("@/lib/sre/incident-lifecycle");
    noteFailureReturned.mockClear();
    const result = await createSreIncidentFromAlert({ alertHistoryId: "00000000-0000-4000-8000-000000000009" });
    expect(result).toMatchObject({ success: true, existing: true, incident: { id: "inc-linked" } });
    expect(noteFailureReturned).toHaveBeenCalledWith(expect.anything(), "inc-linked", expect.any(Date), { sourceType: "monitor", sourceId: expect.any(String) });
  });

  it("runs the project's automatic investigation before instance-wide triage and skips triage when it started", async () => {
    arrange();
    const auto = jest.requireMock("@/sre/lib/auto-investigate").maybeAutoInvestigateOnOpen as jest.Mock;
    const triage = jest.requireMock("@/sre/lib/triage-automation").maybeRunAutomaticSreTriage as jest.Mock;
    auto.mockClear().mockResolvedValueOnce({ handled: true });
    triage.mockClear();
    const result = await createSreIncidentFromAlert({ alertHistoryId: "00000000-0000-4000-8000-000000000009" });
    expect(result).toMatchObject({ success: true, triage: { attempted: false, reason: "auto_investigation" } });
    expect(auto).toHaveBeenCalled();
    expect(triage).not.toHaveBeenCalled();
  });

  it.each([
    ["triage refused by billing", "subscription_required", { attempted: true, success: false, status: 402, error: "Trial used." }, { reason: "billing", message: "Trial used." }],
    ["triage refused by the run limit", "disabled", { attempted: true, success: false, status: 409, reason: "org_concurrency_limit", error: "Busy" }, { reason: "org_concurrency_limit" }],
    ["no AI provider for triage", "disabled", { attempted: false, reason: "ai_not_configured" }, { reason: "ai_not_configured" }],
    ["triage that ran", "daily_limit", { attempted: true, success: true }, null],
  ])("leaves the reason on the incident: %s", async (_name, reason, triage, recorded) => {
    arrange();
    jest.requireMock("@/sre/lib/auto-investigate").maybeAutoInvestigateOnOpen.mockResolvedValueOnce({ handled: false, reason });
    jest.requireMock("@/sre/lib/triage-automation").maybeRunAutomaticSreTriage.mockResolvedValueOnce(triage);
    const record = jest.requireMock("@/sre/lib/triage-skipped").recordAutoInvestigationRefused as jest.Mock;
    record.mockClear();
    await createSreIncidentFromAlert({ alertHistoryId: "00000000-0000-4000-8000-000000000009" });
    if (recorded) expect(record).toHaveBeenCalledWith(expect.any(String), expect.objectContaining(recorded));
    else expect(record).not.toHaveBeenCalled();
  });

  it("joins the source's open incident instead of creating a duplicate", async () => {
    arrange();
    jest.mocked(findOpenIncidentForSource).mockResolvedValueOnce({ id: "inc-open", ...ref, triageInvestigationRunId: null });
    const result = await createSreIncidentFromAlert({ alertHistoryId: "00000000-0000-4000-8000-000000000009" });
    expect(result).toMatchObject({ success: true, existing: true, incident: { id: "inc-open" } });
    expect(announceSystemTransition).not.toHaveBeenCalled();
  });
});

describe("createManualSreIncident", () => {
  const context = {
    userId: "creator-1", organizationId: "org-1", orgPendingDeletion: false,
    project: { id: "project-1", name: "Prod", organizationId: "org-1", isDefault: true, userRole: "project_editor" },
  };
  it("delegates to the shared core with source ui and keeps the action result shape", async () => {
    jest.mocked(requireProjectContext).mockResolvedValue(context);
    const core = jest.requireMock("@/lib/sre/manual-incident").createManualIncident as jest.Mock;
    core.mockResolvedValueOnce({ ok: true, incident: { id: "incident-1", incidentNumber: 4, title: "t" }, warning: "status_page_failed" });
    const result = await createManualSreIncident({ title: "Checkout down", severity: "sev2" });
    expect(core).toHaveBeenCalledWith(context, { title: "Checkout down", severity: "sev2" }, "ui");
    expect(result).toEqual({ success: true, incident: { id: "incident-1", incidentNumber: 4, title: "t" }, warning: "status_page_failed", message: "Incident #4 created" });
  });
  it("declares nothing when another tab switched the project after the form opened", async () => {
    jest.mocked(requireProjectContext).mockResolvedValue(context);
    const core = jest.requireMock("@/lib/sre/manual-incident").createManualIncident as jest.Mock;
    core.mockClear();
    expect((await createManualSreIncident({ title: "x" }, "project-2")).success).toBe(false);
    expect(core).not.toHaveBeenCalled();
  });
  it("maps core failures to the action's error shape", async () => {
    jest.mocked(requireProjectContext).mockResolvedValue(context);
    const core = jest.requireMock("@/lib/sre/manual-incident").createManualIncident as jest.Mock;
    core.mockResolvedValueOnce({ ok: false, code: "invalid", error: "Incident title is required", fieldErrors: { title: ["Incident title is required"] } });
    expect(await createManualSreIncident({ title: "" })).toEqual({ success: false, error: "Invalid incident details", fieldErrors: { title: ["Incident title is required"] } });
    core.mockResolvedValueOnce({ ok: false, code: "rate_limited", error: "Too many incidents declared. Try again shortly.", retryAfterSeconds: 9 });
    expect(await createManualSreIncident({ title: "x" })).toEqual({ success: false, error: "Too many incidents declared. Try again shortly." });
    core.mockResolvedValueOnce({ ok: false, code: "forbidden", error: "no" });
    expect(await createManualSreIncident({ title: "x" })).toMatchObject({ success: false });
    core.mockRejectedValueOnce(new Error("db down"));
    expect(await createManualSreIncident({ title: "x" })).toEqual({ success: false, error: "Failed to create incident" });
  });
});
