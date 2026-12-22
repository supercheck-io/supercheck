/** @jest-environment node */
jest.mock("@/utils/db", () => ({ db: { query: { statusPages: { findFirst: jest.fn() }, incidents: { findFirst: jest.fn() } }, transaction: jest.fn(), select: jest.fn() } }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true) }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/status-page-reconciliation", () => ({ lockStatusPageComponents: jest.fn(), repointSreStatusPageSlot: jest.fn(), restoreResolvedIncidentComponents: jest.fn() }));
const checkAndIncrement = jest.fn();
const refund = jest.fn();
jest.mock("@/lib/api-key-rate-limiter", () => ({ apiKeyRateLimiter: { checkAndIncrement: (...a: unknown[]) => checkAndIncrement(...a), refund: (...a: unknown[]) => refund(...a) } }));
import { logAuditEvent } from "@/lib/audit-logger";
import { db } from "@/utils/db";
import { createIncidentSchema, createStatusPageIncident, describeStatusPagePublish, httpStatusForIncidentFailure, notifyLimitFailure,
  publishSreResolutionToStatusPages, retrospectiveError, updateStatusPageIncident } from "./status-page-incident-core";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const actor = { userId: "u", organizationId: "o", orgPendingDeletion: false, project: { id: "p", name: "P", userRole: "project_editor" } };
const later = (hours: number) => new Date(Date.now() + hours * 3_600_000);
const scheduled = { id: uuid(2), statusPageId: uuid(1), status: "scheduled", sourceComponentId: null, scheduledFor: later(1), scheduledUntil: later(2) };
const input = { incidentId: uuid(2), statusPageId: uuid(1), status: "scheduled" as const, body: "Moved to a quieter hour", scheduledFor: later(1), scheduledUntil: later(2) };

let written: Record<string, unknown>[];
let lockedStatus: string | undefined;
let lockedNotices: Record<string, boolean>;
beforeEach(() => {
  jest.clearAllMocks();
  checkAndIncrement.mockResolvedValue({ allowed: true });
  written = [];
  (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue({ id: uuid(1) });
  (db.query.incidents.findFirst as jest.Mock).mockResolvedValue(scheduled);
  lockedStatus = undefined;
  lockedNotices = {};
  const tx = {
    // The incident row read under its lock: the stored status unless a test simulates a concurrent change.
    select: () => ({ from: () => ({ where: () => ({ for: async () => [{ ...(await (db.query.incidents.findFirst as jest.Mock)()), ...(lockedStatus ? { status: lockedStatus } : {}), ...lockedNotices }] }) }) }),
    update: () => ({ set: (values: Record<string, unknown>) => (written.push(values), { where: () => ({ returning: async () => [{ ...scheduled, ...values }] }) }) }),
    insert: () => ({ values: () => ({ returning: async () => [{ id: uuid(3) }] }) }),
  };
  (db.transaction as jest.Mock).mockImplementation((callback: (t: typeof tx) => unknown) => callback(tx));
});

// SC-448: the choice made at scheduling was written once and could never change.
it("restores components on a first resolve only when the caller sent no choice", async () => {
  (db.query.incidents.findFirst as jest.Mock).mockResolvedValue({ ...scheduled, status: "investigating", scheduledFor: null, scheduledUntil: null });
  const sentRestore: unknown[] = [];
  (db.transaction as jest.Mock).mockImplementation(async () => (sentRestore.push("tx"), null));
  const body = { incidentId: uuid(2), statusPageId: uuid(1), status: "resolved" as const, body: "Done", restoreComponentStatus: false };
  await updateStatusPageIncident(actor, body as never, { restoreWhenOpen: true });
  expect(db.transaction).toHaveBeenCalledTimes(1);
});

// SC-659: moving a resolved incident back to an open status reopens it; say so instead of a plain "updated".
it("reports and audits an update that reopens a resolved incident", async () => {
  (db.query.incidents.findFirst as jest.Mock).mockResolvedValue({ ...scheduled, status: "resolved", scheduledFor: null, scheduledUntil: null });
  const reopen = { incidentId: uuid(2), statusPageId: uuid(1), status: "monitoring" as const, body: "Watching again" };
  const result = await updateStatusPageIncident(actor, reopen as never);
  expect(result).toEqual(expect.objectContaining({ success: true, reopened: true, message: "Incident reopened" }));
  expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "incident_reopened", metadata: expect.objectContaining({ previousStatus: "resolved", newStatus: "monitoring" }) }));
  (logAuditEvent as jest.Mock).mockClear();
  expect(await updateStatusPageIncident(actor, { ...reopen, status: "resolved", body: "Follow-up" } as never)).toEqual(expect.objectContaining({ reopened: false }));
  expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "incident_updated" }));
});

it("judges the reopen from the status read under the lock, not the earlier read", async () => {
  // Read as open, resolved by someone else before this update took the lock.
  (db.query.incidents.findFirst as jest.Mock).mockResolvedValue({ ...scheduled, status: "investigating", scheduledFor: null, scheduledUntil: null });
  lockedStatus = "resolved";
  const result = await updateStatusPageIncident(actor, { incidentId: uuid(2), statusPageId: uuid(1), status: "monitoring", body: "Watching" } as never);
  expect(result).toEqual(expect.objectContaining({ reopened: true }));
  expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "incident_reopened" }));
  // The schedule fields follow the same locked status, so the reopened incident keeps no old window.
  expect(written).toContainEqual(expect.objectContaining({ scheduledFor: null, scheduledUntil: null }));
});

it("changes the start and end notice choice of scheduled maintenance, and audits it", async () => {
  const result = await updateStatusPageIncident(actor, { ...input, maintenanceNotifications: true } as never);
  expect(result.success).toBe(true);
  expect(written[0]).toEqual(expect.objectContaining({ deliverNotifications: true, autoTransitionDeliverNotificationsAtStart: true, autoTransitionDeliverNotificationsAtEnd: true }));
  expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ maintenanceNotifications: true }) }));
});

it("changes it for maintenance in progress, whose end notice is still to come", async () => {
  (db.query.incidents.findFirst as jest.Mock).mockResolvedValue({ ...scheduled, status: "monitoring" });
  const result = await updateStatusPageIncident(actor, { ...input, status: "monitoring", maintenanceNotifications: false } as never);
  expect(result.success).toBe(true);
  expect(written[0]).toEqual(expect.objectContaining({ autoTransitionDeliverNotificationsAtEnd: false }));
});

it("counts turning the start and end notices on against the page's limit, once", async () => {
  const off = { ...scheduled, deliverNotifications: false, autoTransitionDeliverNotificationsAtStart: false, autoTransitionDeliverNotificationsAtEnd: false };
  const quiet = { ...input, deliverNotifications: false };
  (db.query.incidents.findFirst as jest.Mock).mockResolvedValue(off);
  checkAndIncrement.mockClear();
  checkAndIncrement.mockResolvedValueOnce({ allowed: false, remaining: 0, limit: 20, resetAt: new Date(), retryAfter: 90 });
  expect(await updateStatusPageIncident(actor, { ...quiet, maintenanceNotifications: true } as never)).toMatchObject({ success: false, limit: { retryAfter: 90 } });
  expect(written).toEqual([]);

  // One unit, also when the update itself notifies.
  checkAndIncrement.mockClear();
  expect((await updateStatusPageIncident(actor, { ...quiet, deliverNotifications: true, maintenanceNotifications: true } as never)).success).toBe(true);
  expect(checkAndIncrement).toHaveBeenCalledTimes(1);

  // Turning them off, or leaving them on, is free.
  checkAndIncrement.mockClear();
  expect((await updateStatusPageIncident(actor, { ...quiet, maintenanceNotifications: false } as never)).success).toBe(true);
  (db.query.incidents.findFirst as jest.Mock).mockResolvedValue({ ...off, deliverNotifications: true, autoTransitionDeliverNotificationsAtStart: true, autoTransitionDeliverNotificationsAtEnd: true });
  expect((await updateStatusPageIncident(actor, { ...quiet, maintenanceNotifications: true } as never)).success).toBe(true);
  expect(checkAndIncrement).not.toHaveBeenCalled();
});

it("judges turning the notices on from the settings read under the lock, and charges nothing on a conflict", async () => {
  const on = { deliverNotifications: true, autoTransitionDeliverNotificationsAtStart: true, autoTransitionDeliverNotificationsAtEnd: true };
  (db.query.incidents.findFirst as jest.Mock).mockResolvedValue({ ...scheduled, ...on });
  // Read as on, turned off by someone else before this update took the lock.
  lockedNotices = { deliverNotifications: false, autoTransitionDeliverNotificationsAtStart: false, autoTransitionDeliverNotificationsAtEnd: false };
  checkAndIncrement.mockClear();
  checkAndIncrement.mockResolvedValueOnce({ allowed: false, remaining: 0, limit: 20, resetAt: new Date(), retryAfter: 90 });
  expect(await updateStatusPageIncident(actor, { ...input, deliverNotifications: false, maintenanceNotifications: true } as never)).toMatchObject({ success: false, limit: { retryAfter: 90 } });
  expect(written).toEqual([]);

  checkAndIncrement.mockClear();
  expect(await updateStatusPageIncident(actor, { ...input, deliverNotifications: true } as never, { expectedStatus: "identified" })).toMatchObject({ success: false, message: expect.stringContaining("changed since") });
  expect(checkAndIncrement).not.toHaveBeenCalled();
});

describe("moving a post into Scheduled", () => {
  const notices = (on: boolean) => ({ deliverNotifications: on, autoTransitionDeliverNotificationsAtStart: on, autoTransitionDeliverNotificationsAtEnd: on });
  const move = { ...input, deliverNotifications: false };
  const stored = (status: string, on: boolean, window = {}) => (db.query.incidents.findFirst as jest.Mock).mockResolvedValue({ ...scheduled, status, ...notices(on), ...window });
  const noWindow = { scheduledFor: null, scheduledUntil: null };

  it.each([
    ["an open post", "investigating", noWindow],
    ["a resolved post", "resolved", {}],
    ["maintenance in progress, which starts again", "monitoring", {}],
  ])("counts the start and end notices %s already has on", async (_name, status, window) => {
    stored(status, true, window);
    checkAndIncrement.mockResolvedValueOnce({ allowed: false, remaining: 0, limit: 20, resetAt: new Date(), retryAfter: 90 });
    const refused = await updateStatusPageIncident(actor, move as never);
    expect(refused).toMatchObject({ success: false, limit: { retryAfter: 90 }, message: expect.stringContaining("start and end notices") });
    expect(written).toEqual([]);

    checkAndIncrement.mockClear();
    expect((await updateStatusPageIncident(actor, move as never)).success).toBe(true);
    expect(checkAndIncrement).toHaveBeenCalledTimes(1);
  });

  it("judges it from the status read under the lock", async () => {
    stored("scheduled", true);
    lockedStatus = "investigating";
    expect((await updateStatusPageIncident(actor, move as never)).success).toBe(true);
    expect(checkAndIncrement).toHaveBeenCalledTimes(1);
  });

  it("is free when no notice will go out, or the post was already scheduled", async () => {
    stored("investigating", false, noWindow);
    expect((await updateStatusPageIncident(actor, move as never)).success).toBe(true);
    stored("monitoring", true);
    expect((await updateStatusPageIncident(actor, { ...move, maintenanceNotifications: false } as never)).success).toBe(true);
    stored("scheduled", true);
    expect((await updateStatusPageIncident(actor, move as never)).success).toBe(true);
    expect(checkAndIncrement).not.toHaveBeenCalled();
  });
});

it("leaves the stored choice alone when the caller does not send one", async () => {
  expect((await updateStatusPageIncident(actor, input as never)).success).toBe(true);
  expect(written[0]).not.toHaveProperty("autoTransitionDeliverNotificationsAtStart");
  expect(written[0]).not.toHaveProperty("autoTransitionDeliverNotificationsAtEnd");
  expect(written[0]).not.toHaveProperty("deliverNotifications");
});

it.each([
  ["an incident that is not maintenance", { status: "investigating", scheduledFor: null, scheduledUntil: null }],
  ["a plain incident in monitoring", { status: "monitoring", scheduledFor: null, scheduledUntil: null }],
  ["finished maintenance", { status: "resolved" }],
])("refuses the choice for %s, which has no notices to come", async (_name, row) => {
  (db.query.incidents.findFirst as jest.Mock).mockResolvedValue({ ...scheduled, ...row });
  const result = await updateStatusPageIncident(actor, { ...input, status: "investigating", maintenanceNotifications: true } as never);
  expect(result).toEqual({ success: false, message: "Only scheduled or in-progress maintenance has start and end notices to change" });
  expect(db.transaction).not.toHaveBeenCalled();
});

it("refuses the choice on an update that moves the maintenance out of maintenance", async () => {
  const result = await updateStatusPageIncident(actor, { ...input, status: "investigating", maintenanceNotifications: false } as never);
  expect(result.success).toBe(false);
  expect(db.transaction).not.toHaveBeenCalled();
});

it("still needs status page permission", async () => {
  const { checkPermissionWithContext } = jest.requireMock("@/lib/rbac/middleware") as { checkPermissionWithContext: jest.Mock };
  checkPermissionWithContext.mockReturnValueOnce(false);
  const result = await updateStatusPageIncident(actor, { ...input, maintenanceNotifications: true } as never);
  expect(result).toEqual(expect.objectContaining({ success: false, forbidden: true }));
  expect(db.transaction).not.toHaveBeenCalled();
});

describe("retrospective incidents", () => {
  const now = new Date("2026-12-10T12:00:00Z");
  const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
  const window = (startedAt?: Date, resolvedAt?: Date, status = "resolved") => ({ startedAt, resolvedAt, status }) as never;

  it("accepts a past window and ignores incidents without one", () => {
    expect(retrospectiveError(window(ago(2), ago(1)), now)).toBeNull();
    expect(retrospectiveError(window(ago(2), now), now)).toBeNull();
    expect(retrospectiveError(window(undefined, undefined, "investigating"), now)).toBeNull();
  });

  it.each([
    ["one time only", window(ago(2), undefined), "together"],
    ["start not before end", window(ago(1), ago(1)), "at least one minute"],
    ["start after end", window(ago(1), ago(2)), "at least one minute"],
    ["under a minute long", window(new Date(now.getTime() - 40_000), new Date(now.getTime() - 10_000)), "at least one minute"],
    ["end in the future", window(ago(1), new Date(now.getTime() + 1000)), "future"],
    ["start older than 90 days", window(ago(91), ago(1)), "90 days"],
    ["an open status", window(ago(2), ago(1), "investigating"), "status resolved"],
  ])("rejects %s", (_name, data, text) => {
    expect(retrospectiveError(data, now)).toContain(text);
  });

  it("createStatusPageIncident refuses a bad window before writing anything", async () => {
    const result = await createStatusPageIncident(actor, {
      statusPageId: uuid(1), name: "Past", status: "resolved", affectedComponentIds: [uuid(5)],
      startedAt: new Date(Date.now() - 1000), resolvedAt: new Date(Date.now() - 5000),
    } as never);
    expect(result).toEqual({ success: false, message: "A retrospective incident must last at least one minute" });
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("maps failures to HTTP statuses", () => {
    expect(httpStatusForIncidentFailure({ forbidden: true, message: "x" })).toBe(403);
    expect(httpStatusForIncidentFailure({ message: "Incident not found or access denied" })).toBe(404);
    expect(httpStatusForIncidentFailure({ message: "The public incident changed since it was read" })).toBe(409);
    expect(httpStatusForIncidentFailure({ message: "Failed to create incident. Please try again." })).toBe(500);
    expect(httpStatusForIncidentFailure({ message: "Title is required" })).toBe(400);
  });
});

describe("tenant isolation", () => {
  const create = { statusPageId: uuid(1), name: "Outage", status: "investigating", impact: "minor", affectedComponentIds: [uuid(5)], componentStatus: "partial_outage" };
  const selectRows = (rows: unknown[]) => (db.select as jest.Mock).mockReturnValue({ from: () => ({ where: async () => rows }) });

  it("refuses a status page of another project or organization as not found, before writing", async () => {
    (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue(undefined);
    expect(await createStatusPageIncident(actor, create as never)).toEqual({ success: false, message: "Status page not found or access denied" });
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("refuses a component that belongs to another page", async () => {
    selectRows([]);
    expect(await createStatusPageIncident(actor, create as never)).toEqual({ success: false, message: "A selected component is not on this status page." });
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("refuses an incident addressed through a different page id as not found", async () => {
    (db.query.incidents.findFirst as jest.Mock).mockResolvedValue(undefined);
    const result = await updateStatusPageIncident(actor, { ...input, statusPageId: uuid(9), status: "monitoring" } as never);
    expect(result).toEqual({ success: false, message: "Incident not found or access denied" });
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("refuses a retrospective that asks to notify", async () => {
    const result = await createStatusPageIncident(actor, { ...create, status: "resolved", startedAt: new Date(Date.now() - 5000), resolvedAt: new Date(Date.now() - 1000), deliverNotifications: true } as never);
    expect(result).toEqual({ success: false, message: "A retrospective incident never notifies subscribers" });
  });

  it("reads retrospective times as ISO strings only with an offset", () => {
    expect(() => createIncidentSchema.parse({ ...create, startedAt: "2026-12-01T10:00:00" })).toThrow();
    expect(createIncidentSchema.parse({ ...create, startedAt: "2026-12-01T10:00:00+02:00" }).startedAt).toEqual(new Date("2026-12-01T08:00:00Z"));
  });
});

describe("subscriber notification limit", () => {
  const create = { statusPageId: uuid(1), name: "Outage", status: "investigating", impact: "minor", affectedComponentIds: [uuid(5)], componentStatus: "partial_outage", deliverNotifications: true };
  const update = { incidentId: uuid(2), statusPageId: uuid(1), status: "monitoring" as const, body: "Watching", deliverNotifications: true };
  const spent = { allowed: false, remaining: 0, limit: 20, resetAt: new Date(), retryAfter: 60 };
  beforeEach(() => (db.select as jest.Mock).mockReturnValue({ from: () => ({ where: async () => [{ id: uuid(5) }] }) }));

  it.each([
    ["create", () => createStatusPageIncident(actor, create as never)],
    ["update", () => updateStatusPageIncident(actor, update as never)],
  ])("refuses a notifying %s over the page's limit before writing", async (_name, post) => {
    checkAndIncrement.mockResolvedValue(spent);
    const result = await post();
    expect(checkAndIncrement).toHaveBeenCalledWith(`status-page-notify:${uuid(1)}`, { enabled: true, timeWindow: 600, maxRequests: 20 });
    expect(result).toEqual({ success: false, limit: spent, message: expect.stringMatching(/Too many.*without notifying subscribers/) });
    expect(httpStatusForIncidentFailure(result as never)).toBe(429);
    expect(written).toEqual([]);
  });

  it("answers 503 when the limiter is unavailable", async () => {
    checkAndIncrement.mockResolvedValue({ ...spent, unavailable: true });
    const result = await updateStatusPageIncident(actor, update as never);
    expect(result).toMatchObject({ success: false, message: expect.stringContaining("cannot be notified right now") });
    expect(httpStatusForIncidentFailure(result as never)).toBe(503);
  });

  it("does not count a post that notifies no one, or one that is refused for another reason", async () => {
    checkAndIncrement.mockResolvedValue(spent);
    expect((await updateStatusPageIncident(actor, { ...update, deliverNotifications: false } as never)).success).toBe(true);
    (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue(undefined);
    await createStatusPageIncident(actor, create as never);
    await updateStatusPageIncident(actor, update as never);
    expect(checkAndIncrement).not.toHaveBeenCalled();
  });

  it.each([
    ["used up", {}, "notNotified", /too many recent notifications/],
    ["unavailable", { unavailable: true }, "notifyUnavailable", /unavailable right now/],
  ])("still publishes a resolution when the allowance is %s, and says why no one was notified", async (_name, extra, key, warning) => {
    checkAndIncrement.mockResolvedValue({ ...spent, ...extra });
    const row = { id: uuid(2), statusPageId: uuid(1), statusPageName: "Public", status: "investigating", deliverNotifications: true };
    (db.select as jest.Mock).mockReturnValue({ from: () => ({ innerJoin: () => ({ where: () => ({ orderBy: async () => [row] }) }) }) });
    (db.query.incidents.findFirst as jest.Mock).mockResolvedValue({ ...scheduled, status: "investigating", scheduledFor: null, scheduledUntil: null });
    (db.transaction as jest.Mock).mockResolvedValue({ incident: { id: uuid(2), name: "Outage" }, reopened: false });
    const result = await publishSreResolutionToStatusPages(actor, uuid(7), "Fixed");
    expect(result).toEqual({ published: ["Public"], failed: [], forbidden: false, [key]: ["Public"] });
    expect(describeStatusPagePublish(result).warning).toMatch(warning);
    expect(checkAndIncrement).toHaveBeenCalledTimes(1);
  });

  it("gives the allowance back when the resolution was not posted, because the post changed meanwhile", async () => {
    const row = { id: uuid(2), statusPageId: uuid(1), statusPageName: "Public", status: "investigating", deliverNotifications: true };
    (db.select as jest.Mock).mockReturnValue({ from: () => ({ innerJoin: () => ({ where: () => ({ orderBy: async () => [row] }) }) }) });
    (db.query.incidents.findFirst as jest.Mock).mockResolvedValue({ ...scheduled, status: "investigating", scheduledFor: null, scheduledUntil: null });
    lockedStatus = "monitoring";
    expect(await publishSreResolutionToStatusPages(actor, uuid(7), "Fixed")).toMatchObject({ published: [], failed: ["Public"] });
    expect(refund).toHaveBeenCalledWith(`status-page-notify:${uuid(1)}`);
    refund.mockClear();
    lockedStatus = undefined;
    (db.transaction as jest.Mock).mockResolvedValue({ incident: { id: uuid(2), name: "Outage" }, reopened: false });
    expect(await publishSreResolutionToStatusPages(actor, uuid(7), "Fixed")).toMatchObject({ published: ["Public"] });
    expect(refund).not.toHaveBeenCalled();
  });

  it("counts every casing of a page id against one allowance", async () => {
    checkAndIncrement.mockResolvedValue(spent);
    await notifyLimitFailure("ABCDEF00-0000-4000-8000-000000000001");
    expect(checkAndIncrement).toHaveBeenCalledWith("status-page-notify:abcdef00-0000-4000-8000-000000000001", expect.anything());
  });
});
