/** @jest-environment node */

const selectQueue: unknown[][] = [];
const updateQueue: unknown[][] = [];
const inserts: unknown[] = [];
const locks: unknown[] = [];

function chain(result: unknown[]) {
  const node: Record<string, unknown> = {};
  for (const name of ["from", "where", "limit", "leftJoin", "innerJoin", "orderBy", "set", "returning", "onConflictDoNothing", "for"]) {
    node[name] = jest.fn(() => node);
  }
  node.for = jest.fn((mode: unknown) => {
    locks.push(mode);
    return node;
  });
  node.values = jest.fn((value: unknown) => {
    inserts.push(value);
    return node;
  });
  node.then = (resolve: (value: unknown[]) => unknown) => resolve(result);
  return node;
}

const executor = {
  select: jest.fn(() => chain(selectQueue.shift() ?? [])),
  update: jest.fn(() => chain(updateQueue.shift() ?? [])),
  insert: jest.fn(() => chain([{ id: "event-1" }])),
  // The organization lock.
  execute: jest.fn(async () => []),
  // Savepoint: runs against the same mock.
  transaction: async (callback: (tx: unknown) => unknown) => callback(executor),
};

// Its own queries would take rows meant for the reopen; background-alert-triage.db.spec.ts covers the link.
jest.mock("@/lib/status-page-reconciliation", () => ({ linkStatusPageIncidentsToSreIncident: jest.fn(async () => []) }));
jest.mock("@/utils/db", () => ({
  db: {
    ...{
      select: (...args: unknown[]) => (executor.select as jest.Mock)(...args),
      update: (...args: unknown[]) => (executor.update as jest.Mock)(...args),
      insert: (...args: unknown[]) => (executor.insert as jest.Mock)(...args),
    },
    transaction: (callback: (tx: typeof executor) => unknown) => callback(executor),
  },
}));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn().mockResolvedValue(undefined) }));
jest.mock("./incident-notifier", () => ({ notifyIncidentEvent: jest.fn().mockResolvedValue(undefined) }));
jest.mock("./incident-watchers", () => ({
  notSuspended: jest.requireActual("./incident-watchers").notSuspended,
  watchIncident: jest.fn().mockResolvedValue(undefined),
}));

import { PgDialect } from "drizzle-orm/pg-core";

import { logAuditEvent } from "@/lib/audit-logger";
import { sreIncidents } from "@/db/schema";

import {
  MAX_RESOLUTION_SUMMARY_LENGTH,
  acknowledgeIncident,
  addIncidentUpdate,
  announceSystemTransition,
  assignIncident,
  applySourceRecovery,
  getDefaultAssigneeId,
  getSourceRecoveredAt,
  markIncidentUpdatePosted,
  reopenRecentlyAutoResolved,
  resolveIncident,
  unassignRevokedUser,
} from "./incident-lifecycle";
import { notifyIncidentEvent } from "./incident-notifier";
import { watchIncident } from "./incident-watchers";

const actor = {
  organizationId: "018f0000-0000-7000-8000-00000000000a",
  projectId: "018f0000-0000-7000-8000-00000000000b",
  userId: "018f0000-0000-7000-8000-00000000000c",
};
const incidentId = "018f0000-0000-7000-8000-0000000000d1";
const assignee = "018f0000-0000-7000-8000-0000000000e1";
const ref = { id: incidentId, incidentNumber: 7, title: "Checkout down" };

beforeEach(() => {
  jest.clearAllMocks();
  selectQueue.length = 0;
  updateQueue.length = 0;
  inserts.length = 0;
  locks.length = 0;
});

describe("assignIncident", () => {
  it("rejects a malformed or non-member assignee before touching the incident", async () => {
    expect(await assignIncident(actor, incidentId, "not-a-uuid")).toMatchObject({ ok: false, code: "invalid" });
    // The two membership locks, the incident row, then the assignability lookup finds nobody.
    selectQueue.push([], [], [{ current: null, status: "triggered" }], []);
    const result = await assignIncident(actor, incidentId, assignee);
    expect(result).toMatchObject({ ok: false, code: "invalid" });
    expect(executor.update).not.toHaveBeenCalled();
    expect(inserts).toHaveLength(0);
    expect(notifyIncidentEvent).not.toHaveBeenCalled();
  });

  it("returns not_found for an incident outside the project", async () => {
    selectQueue.push([{ id: "m" }], [{ id: "pm" }], []);
    expect(await assignIncident(actor, incidentId, assignee)).toMatchObject({ ok: false, code: "not_found" });
  });

  it("refuses to assign or set a commander on a resolved incident", async () => {
    selectQueue.push([{ id: "m" }], [{ id: "pm" }], [{ current: null, status: "resolved" }]);
    expect(await assignIncident(actor, incidentId, assignee)).toMatchObject({ ok: false, code: "conflict", error: expect.stringMatching(/reopen/i) });
    expect(executor.update).not.toHaveBeenCalled();
    expect(inserts).toHaveLength(0);
    expect(notifyIncidentEvent).not.toHaveBeenCalled();
  });

  it("assigns, records the timeline, audits and notifies once", async () => {
    selectQueue.push([{ id: "m" }], [{ id: "pm" }], [{ current: null }], [{ id: assignee }]);
    updateQueue.push([ref]);
    const result = await assignIncident(actor, incidentId, assignee);
    expect(result).toMatchObject({ ok: true, changed: true });
    expect(inserts[0]).toMatchObject({ incidentId, eventType: "state_change", eventData: { state: "assigned", assigneeUserId: assignee } });
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "sre_incident_assigned", organizationId: actor.organizationId }));
    expect(notifyIncidentEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "assigned", assigneeUserId: assignee, incidentId }));
    expect(watchIncident).toHaveBeenCalledWith(expect.anything(), incidentId, assignee);
  });

  it("locks the assignee's membership rows before the incident row, the order removals use", async () => {
    selectQueue.push([{ id: "m" }], [{ id: "pm" }], [{ current: null }], [{ id: assignee }]);
    updateQueue.push([ref]);
    await assignIncident(actor, incidentId, assignee);
    expect(locks).toEqual(["share", "share", "update"]);
  });

  it("does nothing when the assignee is unchanged", async () => {
    selectQueue.push([{ id: "m" }], [{ id: "pm" }], [{ current: assignee }], [{ id: assignee }], [ref]);
    updateQueue.push([]);
    expect(await assignIncident(actor, incidentId, assignee)).toMatchObject({ ok: true, changed: false });
    expect(inserts).toHaveLength(0);
    expect(notifyIncidentEvent).not.toHaveBeenCalled();
  });

  it("unassigns without a membership check or notification", async () => {
    selectQueue.push([{ current: assignee }]);
    updateQueue.push([ref]);
    expect(await assignIncident(actor, incidentId, null)).toMatchObject({ ok: true, changed: true });
    expect(notifyIncidentEvent).not.toHaveBeenCalled();
  });

  it("records commander changes separately and emails the new commander, not as an assignee", async () => {
    selectQueue.push([{ id: "m" }], [{ id: "pm" }], [{ current: null }], [{ id: assignee }]);
    updateQueue.push([ref]);
    await assignIncident(actor, incidentId, assignee, "commander");
    expect(inserts[0]).toMatchObject({ eventData: { state: "commander_changed" } });
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "sre_incident_commander_set" }));
    expect(notifyIncidentEvent).toHaveBeenCalledTimes(1);
    expect(notifyIncidentEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "commander_set", commanderUserId: assignee, actorUserId: actor.userId }));
  });

  it("announces every commander change on its own, also when the first commander returns within minutes", async () => {
    const [alice, bob] = ["0198a000-0000-7000-8000-00000000000a", "0198a000-0000-7000-8000-00000000000b"];
    const now = jest.spyOn(Date, "now");
    try {
      for (const [minute, [previous, next]] of [[null, alice], [alice, bob], [bob, alice]].entries()) {
        now.mockReturnValue(1_767_225_600_000 + minute * 60_000);
        selectQueue.push([{ id: "m" }], [{ id: "pm" }], [{ current: previous }], [{ id: next }]);
        updateQueue.push([ref]);
        await assignIncident(actor, incidentId, next, "commander");
      }
    } finally {
      now.mockRestore();
    }
    const calls = (notifyIncidentEvent as jest.Mock).mock.calls.map(([arg]) => arg);
    expect(calls.map((call) => call.commanderUserId)).toEqual([alice, bob, alice]);
    // The notifier sends one message per discriminator, so equal ones would drop the last email.
    expect(new Set(calls.map((call) => call.dedupeDiscriminator)).size).toBe(3);
  });

  it("emails nobody when the commander is cleared", async () => {
    selectQueue.push([{ current: assignee }]);
    updateQueue.push([ref]);
    expect(await assignIncident(actor, incidentId, null, "commander")).toMatchObject({ ok: true, changed: true });
    expect(notifyIncidentEvent).not.toHaveBeenCalled();
  });
});

describe("unassignRevokedUser", () => {
const input = { organizationId: actor.organizationId, projectIds: [actor.projectId], userId: "018f0000-0000-7000-8000-0000000000aa" };

it("does nothing without projects", async () => {
  await unassignRevokedUser(executor as never, { ...input, projectIds: [] });
  expect(executor.update).not.toHaveBeenCalled();
});

it("clears the assignee and the commander of open incidents in one UPDATE and records a system timeline event for each", async () => {
  updateQueue.push([{ id: "i1", wasAssignee: true, wasCommander: false }, { id: "i2", wasAssignee: true, wasCommander: true }, { id: "i3", wasAssignee: false, wasCommander: true }]);
  await unassignRevokedUser(executor as never, input);
  expect(executor.update).toHaveBeenCalledTimes(1);
  const events = (inserts as Array<Array<Record<string, unknown>>>).flat();
  expect(events.map((e) => [e.incidentId, (e.eventData as { state: string }).state, e.actorType])).toEqual([
    ["i1", "assigned", "system"], ["i2", "assigned", "system"], ["i2", "commander_changed", "system"], ["i3", "commander_changed", "system"],
  ]);
  expect(events[0]!.eventData).toMatchObject({ previousAssigneeUserId: input.userId, assigneeUserId: null, reason: "access_revoked" });
});

it("writes no timeline event when the user held nothing", async () => {
  updateQueue.push([]);
  await unassignRevokedUser(executor as never, input);
  expect(executor.insert).not.toHaveBeenCalled();
});
});

describe("acknowledgeIncident", () => {
  it("stamps the first acknowledgement, assigns the acknowledger, and notifies", async () => {
    selectQueue.push([], []); // membership share locks
    selectQueue.push([{ id: actor.userId }]); // actor is assignable
    updateQueue.push([{ ...ref, assigneeUserId: actor.userId }]);
    const result = await acknowledgeIncident(actor, incidentId);
    expect(result).toMatchObject({ ok: true, changed: true, autoAssigned: true });
    expect(watchIncident).toHaveBeenCalledWith(expect.anything(), incidentId, actor.userId);
    expect(inserts[0]).toMatchObject({ eventData: { state: "acknowledged" } });
    expect(notifyIncidentEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "acknowledged" }));
  });

  it("does not auto-assign an acknowledger who cannot hold incidents (viewer)", async () => {
    selectQueue.push([], []); // membership share locks
    selectQueue.push([]); // not assignable
    updateQueue.push([{ ...ref, assigneeUserId: null }]);
    expect(await acknowledgeIncident(actor, incidentId)).toMatchObject({ ok: true, changed: true, autoAssigned: false });
    const set = (executor.update as jest.Mock).mock.results[0].value.set.mock.calls[0][0];
    expect(set.assigneeUserId).toBe(sreIncidents.assigneeUserId);
  });

  it("keeps an existing assignee (autoAssigned false)", async () => {
    selectQueue.push([], []); // membership share locks
    selectQueue.push([{ id: actor.userId }]);
    updateQueue.push([{ ...ref, assigneeUserId: assignee }]);
    expect(await acknowledgeIncident(actor, incidentId)).toMatchObject({ ok: true, autoAssigned: false });
  });

  it("is idempotent: a second acknowledgement changes and notifies nothing", async () => {
    selectQueue.push([], []); // membership share locks
    selectQueue.push([{ id: actor.userId }]);
    selectQueue.push([ref]); // incident lock
    updateQueue.push([]);
    selectQueue.push([{ ...ref, status: "investigating", acknowledgedAt: new Date() }]);
    expect(await acknowledgeIncident(actor, incidentId)).toMatchObject({ ok: true, changed: false });
    expect(inserts).toHaveLength(0);
    expect(notifyIncidentEvent).not.toHaveBeenCalled();
  });

  it("refuses to acknowledge a resolved incident even when it was acknowledged before it resolved", async () => {
    selectQueue.push([], []); // membership share locks
    selectQueue.push([{ id: actor.userId }]);
    selectQueue.push([ref]); // incident lock
    updateQueue.push([]);
    selectQueue.push([{ ...ref, status: "resolved", acknowledgedAt: new Date() }]);
    expect(await acknowledgeIncident(actor, incidentId)).toMatchObject({ ok: false, code: "conflict", error: "Incident is already resolved" });
  });

  it("refuses to acknowledge a resolved incident and reports missing ones", async () => {
    selectQueue.push([], []); // membership share locks
    selectQueue.push([{ id: actor.userId }]);
    selectQueue.push([ref]); // incident lock
    updateQueue.push([]);
    selectQueue.push([{ ...ref, status: "resolved", acknowledgedAt: null }]);
    expect(await acknowledgeIncident(actor, incidentId)).toMatchObject({ ok: false, code: "conflict" });
    selectQueue.push([{ id: actor.userId }]);
    updateQueue.push([]);
    selectQueue.push([]);
    expect(await acknowledgeIncident(actor, incidentId)).toMatchObject({ ok: false, code: "not_found" });
  });
});

describe("resolveIncident", () => {
  it("requires a bounded, non-blank summary", async () => {
    expect(await resolveIncident(actor, incidentId, "   ")).toMatchObject({ ok: false, code: "invalid" });
    expect(await resolveIncident(actor, incidentId, "x".repeat(MAX_RESOLUTION_SUMMARY_LENGTH + 1))).toMatchObject({ ok: false, code: "invalid" });
    expect(executor.update).not.toHaveBeenCalled();
  });

  it("resolves with the trimmed summary, writes the timeline, and notifies", async () => {
    updateQueue.push([ref]);
    const result = await resolveIncident(actor, incidentId, "  Rolled back deploy 41.  ");
    expect(result).toMatchObject({ ok: true, changed: true });
    expect(inserts[0]).toMatchObject({ eventData: { state: "resolved", comment: "Rolled back deploy 41." } });
    expect(notifyIncidentEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "resolved", dedupeDiscriminator: expect.any(String) }));
  });

  it("treats an already resolved incident as success without notifying again", async () => {
    updateQueue.push([]);
    selectQueue.push([], [], [], [{ ...ref, status: "resolved" }]); // its alerts (with two subqueries), then the incident
    expect(await resolveIncident(actor, incidentId, "done")).toMatchObject({ ok: true, changed: false });
    expect(notifyIncidentEvent).not.toHaveBeenCalled();
  });

  it("returns not_found when the incident is outside the tenant", async () => {
    updateQueue.push([]);
    selectQueue.push([]);
    expect(await resolveIncident(actor, incidentId, "done")).toMatchObject({ ok: false, code: "not_found" });
  });
});

describe("addIncidentUpdate", () => {
  it("validates length, scopes the incident lookup, and stores a comment event", async () => {
    expect(await addIncidentUpdate(actor, incidentId, " ")).toMatchObject({ ok: false, code: "invalid" });
    selectQueue.push([]);
    expect(await addIncidentUpdate(actor, incidentId, "hi")).toMatchObject({ ok: false, code: "not_found" });
    selectQueue.push([ref]);
    expect(await addIncidentUpdate(actor, incidentId, " Checking logs ")).toMatchObject({ ok: true, eventId: "event-1" });
    expect(inserts[0]).toMatchObject({ eventType: "comment", eventData: { text: "Checking logs" } });
    // The commenter follows the incident, and watchers are told about the note.
    expect(watchIncident).toHaveBeenCalledWith(expect.anything(), incidentId, actor.userId);
    expect(notifyIncidentEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "commented", detail: "Checking logs", actorUserId: actor.userId }));
  });

  it("changes nothing when the same note is sent again, and refuses an id used for something else", async () => {
    const requestId = "018f0000-0000-7000-8000-0000000000f9";
    executor.insert.mockReturnValueOnce(chain([]));
    selectQueue.push([ref], [{ id: requestId }]);
    expect(await addIncidentUpdate(actor, incidentId, "Checking logs", requestId)).toEqual({ ok: true, incident: ref, eventId: requestId });
    expect(inserts.at(-1)).toMatchObject({ id: requestId });
    executor.insert.mockReturnValueOnce(chain([]));
    selectQueue.push([ref], []);
    expect(await addIncidentUpdate(actor, incidentId, "Checking logs", requestId)).toMatchObject({ ok: false, code: "invalid" });
    expect(watchIncident).not.toHaveBeenCalled();
    expect(notifyIncidentEvent).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
  });
});

describe("markIncidentUpdatePosted", () => {
  it("adds the flag to the stored note without replacing its text", async () => {
    await markIncidentUpdatePosted("event-1");
    const node = executor.update.mock.results.at(-1)!.value;
    const { eventData } = node.set.mock.calls[0][0];
    const query = new PgDialect().sqlToQuery(eventData);
    expect(query.sql).toContain("||");
    expect(query.params).toEqual([JSON.stringify({ postedToStatusPage: true })]);
    expect(new PgDialect().sqlToQuery(node.where.mock.calls[0][0]).params).toEqual(["event-1"]);
  });
});

describe("getDefaultAssigneeId", () => {
  const input = { organizationId: actor.organizationId, projectId: actor.projectId, serviceId: "018f0000-0000-7000-8000-0000000000f1" };

  it("is unassigned without a service or when the service is outside the project", async () => {
    expect(await getDefaultAssigneeId(executor as never, { ...input, serviceId: null })).toBeNull();
    selectQueue.push([]);
    expect(await getDefaultAssigneeId(executor as never, input)).toBeNull();
  });

  it("prefers the service owner user when still an assignable member", async () => {
    selectQueue.push([{ ownerUserId: assignee }], [], [], [], [{ id: assignee }]);
    expect(await getDefaultAssigneeId(executor as never, input)).toBe(assignee);
  });

  it("falls back to the primary user owner, skipping owners who are no longer members", async () => {
    const stale = "018f0000-0000-7000-8000-0000000000e2";
    selectQueue.push([{ ownerUserId: stale }], [{ ownerRef: assignee }, { ownerRef: "team-platform" }], [], [], [], [], [], [{ id: assignee }]);
    expect(await getDefaultAssigneeId(executor as never, input)).toBe(assignee);
  });

  it("leaves the incident unassigned when no owner is assignable", async () => {
    selectQueue.push([{ ownerUserId: assignee }], [], [], [], []);
    expect(await getDefaultAssigneeId(executor as never, input)).toBeNull();
  });
});

describe("applySourceRecovery", () => {
  const source = {
    organizationId: actor.organizationId,
    projectId: actor.projectId,
    sourceType: "monitor" as const,
    sourceId: "mon-1",
    targetName: "Checkout API",
    recoveredAt: new Date("2026-01-01T01:30:00Z"),
  };
  const open = (acknowledgedAt: Date | null) => ({
    id: incidentId,
    incidentNumber: 7,
    title: "t",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    acknowledgedAt,
    assigneeUserId: assignee,
    role: "trigger",
  });

  it("auto-resolves an unacknowledged incident with an automatic timeline event", async () => {
    selectQueue.push([open(null)], []);
    updateQueue.push([], [{ id: incidentId }]); // first update resolves the alert events
    const result = await applySourceRecovery(executor as never, { ...source, autoResolve: true });
    expect(result).toEqual({ resolved: [{ id: incidentId }], recovered: [] });
    expect(inserts[0]).toMatchObject({
      incidentId,
      actorType: "system",
      eventData: {
        state: "resolved",
        automatic: true,
        comment: "Recovered automatically: Checkout API passed again after 1h 30m.",
      },
    });
  });

  it("only notes recovery on an acknowledged incident", async () => {
    selectQueue.push([open(new Date())], [], []);
    const result = await applySourceRecovery(executor as never, { ...source, autoResolve: true });
    expect(executor.update).toHaveBeenCalledTimes(1); // alert events only, never the incident
    expect(result.recovered).toEqual([{ id: incidentId, assigneeUserId: assignee }]);
    expect(inserts[0]).toMatchObject({ eventData: { state: "recovered", comment: "Checkout API recovered; resolve when you've confirmed" } });
  });

  it("only notes recovery when autoResolveIncident is off", async () => {
    selectQueue.push([open(null)], [], []);
    const result = await applySourceRecovery(executor as never, { ...source, autoResolve: false });
    expect(executor.update).toHaveBeenCalledTimes(1);
    expect(result.resolved).toEqual([]);
    expect(result.recovered).toHaveLength(1);
  });

  it("falls back to a recovered note when the guarded update loses a race", async () => {
    selectQueue.push([open(null)], [], []);
    updateQueue.push([]);
    const result = await applySourceRecovery(executor as never, { ...source, autoResolve: true });
    expect(result.resolved).toEqual([]);
    expect(result.recovered).toHaveLength(1);
  });

  it("ignores a stale recovery when a newer failure alert exists", async () => {
    selectQueue.push([open(null)], [{ id: "newer-failure" }]);
    expect(await applySourceRecovery(executor as never, { ...source, autoResolve: true })).toEqual({ resolved: [], recovered: [] });
    expect(executor.update).not.toHaveBeenCalled();
    expect(inserts).toHaveLength(0);
  });

  it("does not repeat the recovered note", async () => {
    // open incidents, newer alert, newer signal, checks still failing, last health state
    selectQueue.push([open(new Date())], [], [], [], [{ state: "recovered" }]);
    expect(await applySourceRecovery(executor as never, { ...source, autoResolve: true })).toEqual({ resolved: [], recovered: [] });
    expect(inserts).toHaveLength(0);
  });

  it("scopes the open-incident lookup to recoverable failure alert types (not ssl_expiring)", async () => {
    selectQueue.push([]);
    await applySourceRecovery(executor as never, { ...source, autoResolve: true });
    const where = (executor.select.mock.results[0].value as { where: jest.Mock }).where.mock.calls[0][0];
    const { PgDialect } = jest.requireActual("drizzle-orm/pg-core") as typeof import("drizzle-orm/pg-core");
    const params = new PgDialect().sqlToQuery(where).params;
    const text = JSON.stringify(params);
    // `_` is escaped so it only matches a literal underscore in the LIKE patterns.
    expect(params).toEqual(expect.arrayContaining(["%:monitor\\_failure", "%:job\\_failed", "%:job\\_timeout"]));
    expect(text).not.toContain("ssl_expiring");
  });

  it("still resolves the firing alert events when no incident is open", async () => {
    selectQueue.push([]);
    expect(await applySourceRecovery(executor as never, { ...source, autoResolve: true })).toEqual({ resolved: [], recovered: [] });
    expect(executor.update).toHaveBeenCalledTimes(1);
    expect(inserts).toHaveLength(0);
  });
});

describe("reopenRecentlyAutoResolved", () => {
  const source = {
    organizationId: actor.organizationId,
    projectId: actor.projectId,
    sourceType: "monitor" as const,
    sourceId: "mon-1",
    firedAt: new Date("2026-01-01T02:00:00Z"),
  };
  const latest = (over: Record<string, unknown> = {}) => ({
    id: incidentId,
    status: "resolved",
    resolvedAt: new Date("2026-01-01T01:45:00Z"),
    assigneeUserId: assignee,
    triageInvestigationRunId: null,
    ...over,
  });

  it("reopens an auto-resolved incident inside the 30 minute window", async () => {
    selectQueue.push([latest()], [{ state: "resolved", automatic: "true" }], [], [], [{ id: assignee }]); // two membership locks, then the assignee is still assignable
    updateQueue.push([{ id: incidentId }]);
    expect(await reopenRecentlyAutoResolved(executor as never, source)).toEqual({
      incidentId,
      assigneeUserId: assignee,
      alreadyTriaged: false,
      stale: false,
    });
    expect(inserts[0]).toMatchObject({ eventData: { state: "reopened" }, actorType: "system" });
    // The old resolution, root cause and confidence are cleared, as for a manual reopen.
    const set = (executor.update as jest.Mock).mock.results[0].value.set.mock.calls[0][0];
    expect(set).toMatchObject({ status: "triggered", resolvedAt: null, renotifiedAt: null, renotifyCount: 0, renotifyStoppedAt: null, escalatedAt: null });
    expect(set).toMatchObject({ resolutionSummary: null, rootCauseSummary: null, confidenceScore: null });
    // The owner's membership rows are share-locked (member, then project member) before the incident is updated.
    expect(locks.slice(0, 2)).toEqual(["share", "share"]);
    expect((executor.select as jest.Mock).mock.invocationCallOrder[3]).toBeLessThan((executor.update as jest.Mock).mock.invocationCallOrder[0]!);
  });

  it("clears an owner who lost access while the incident was closed, and reports no assignee", async () => {
    // reopen lookup, last resolution, four membership locks, assignee check (no longer assignable), commander check (still assignable)
    selectQueue.push([latest({ commanderUserId: "commander-1" })], [{ state: "resolved", automatic: "true" }], [], [], [], [], [], [{ id: "commander-1" }]);
    updateQueue.push([{ id: incidentId }], [{ id: incidentId, wasAssignee: true, wasCommander: false }]);
    expect(await reopenRecentlyAutoResolved(executor as never, source)).toMatchObject({ assigneeUserId: null, stale: false });
    const events = (inserts as Array<Array<Record<string, unknown>>>).flat();
    expect(events.map((e) => (e.eventData as { state: string }).state)).toEqual(["reopened", "assigned"]);
    expect(events[1]!.eventData).toMatchObject({ previousAssigneeUserId: assignee, reason: "access_revoked" });
  });

  it("hands back a failure that fired before the resolve as stale, without reopening", async () => {
    selectQueue.push([latest({ resolvedAt: new Date(source.firedAt.getTime() + 60_000) })]);
    expect(await reopenRecentlyAutoResolved(executor as never, source)).toMatchObject({ incidentId, stale: true });
    expect(executor.update).not.toHaveBeenCalled();
  });

  it("does not reopen outside the window", async () => {
    selectQueue.push([latest({ resolvedAt: new Date("2026-01-01T01:29:00Z") })]);
    expect(await reopenRecentlyAutoResolved(executor as never, source)).toBeNull();
    expect(executor.update).not.toHaveBeenCalled();
  });

  it("does not reopen after auto-resolve, reopen, then a manual resolve", async () => {
    selectQueue.push([latest()], [{ state: "resolved", automatic: null }]);
    expect(await reopenRecentlyAutoResolved(executor as never, source)).toBeNull();
    selectQueue.push([latest()], [{ state: "reopened", automatic: null }]);
    expect(await reopenRecentlyAutoResolved(executor as never, source)).toBeNull();
    expect(executor.update).not.toHaveBeenCalled();
  });

  it("does not reopen a manually resolved incident", async () => {
    selectQueue.push([latest()], []);
    expect(await reopenRecentlyAutoResolved(executor as never, source)).toBeNull();
    expect(executor.update).not.toHaveBeenCalled();
  });

  it("does nothing when the latest incident is still open or absent", async () => {
    selectQueue.push([latest({ status: "triggered", resolvedAt: null })]);
    expect(await reopenRecentlyAutoResolved(executor as never, source)).toBeNull();
    selectQueue.push([]);
    expect(await reopenRecentlyAutoResolved(executor as never, source)).toBeNull();
  });
});

describe("announceSystemTransition", () => {
  const announce = (event: "resolved" | "recovered" | "reopened") =>
    announceSystemTransition(actor.organizationId, actor.projectId, incidentId, event, {
      assigneeUserId: assignee,
      discriminator: "d1",
    });

  it("audits and notifies, marking resolved and reopened as automatic", async () => {
    await announce("resolved");
    await announce("recovered");
    await announce("reopened");
    const calls = (notifyIncidentEvent as jest.Mock).mock.calls.map(([arg]) => [arg.event, arg.automatic]);
    expect(calls).toEqual([["resolved", true], ["recovered", false], ["reopened", true]]);
    expect(notifyIncidentEvent).toHaveBeenCalledWith(
      expect.objectContaining({ assigneeUserId: assignee, dedupeDiscriminator: "d1", incidentId }),
    );
    const actions = (logAuditEvent as jest.Mock).mock.calls.map(([arg]) => arg.action);
    expect(actions).toEqual(["sre_incident_auto_resolved", "sre_incident_recovered", "sre_incident_reopened"]);
  });

  it("still notifies when the audit write fails", async () => {
    (logAuditEvent as jest.Mock).mockRejectedValueOnce(new Error("audit down"));
    await expect(announce("reopened")).resolves.toBeUndefined();
    expect(notifyIncidentEvent).toHaveBeenCalledTimes(1);
  });

  it("does not throw when the notification fails", async () => {
    (notifyIncidentEvent as jest.Mock).mockRejectedValueOnce(new Error("notify down"));
    await expect(announce("resolved")).resolves.toBeUndefined();
    expect(logAuditEvent).toHaveBeenCalledTimes(1);
  });
});

describe("getSourceRecoveredAt", () => {
  it("returns the recovery time while it is the latest source event", async () => {
    selectQueue.push([{ state: "recovered", recoveredAt: "2026-06-24T12:00:00.000Z", createdAt: new Date("2026-06-24T12:01:00Z") }]);
    expect(await getSourceRecoveredAt(incidentId)).toBe("2026-06-24T12:00:00.000Z");
    selectQueue.push([{ state: "recovered", recoveredAt: null, createdAt: new Date("2026-06-24T12:01:00Z") }]);
    expect(await getSourceRecoveredAt(incidentId)).toBe("2026-06-24T12:01:00.000Z");
  });

  it("is null when nothing recovered or a failure returned afterwards", async () => {
    selectQueue.push([]);
    expect(await getSourceRecoveredAt(incidentId)).toBeNull();
    selectQueue.push([{ state: "failure_returned", recoveredAt: null, createdAt: new Date() }]);
    expect(await getSourceRecoveredAt(incidentId)).toBeNull();
  });
});
