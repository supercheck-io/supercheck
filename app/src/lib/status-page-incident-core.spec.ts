/** @jest-environment node */
jest.mock("@/utils/db", () => ({ db: { query: { statusPages: { findFirst: jest.fn() }, incidents: { findFirst: jest.fn() } }, transaction: jest.fn() } }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true) }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/status-page-reconciliation", () => ({ repointSreStatusPageSlot: jest.fn(), restoreResolvedIncidentComponents: jest.fn() }));
import { logAuditEvent } from "@/lib/audit-logger";
import { db } from "@/utils/db";
import { updateStatusPageIncident } from "./status-page-incident-core";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const actor = { userId: "u", organizationId: "o", orgPendingDeletion: false, project: { id: "p", name: "P", userRole: "project_editor" } };
const later = (hours: number) => new Date(Date.now() + hours * 3_600_000);
const scheduled = { id: uuid(2), statusPageId: uuid(1), status: "scheduled", sourceComponentId: null, scheduledFor: later(1), scheduledUntil: later(2) };
const input = { incidentId: uuid(2), statusPageId: uuid(1), status: "scheduled" as const, body: "Moved to a quieter hour", scheduledFor: later(1), scheduledUntil: later(2) };

let written: Record<string, unknown>[];
beforeEach(() => {
  jest.clearAllMocks();
  written = [];
  (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue({ id: uuid(1) });
  (db.query.incidents.findFirst as jest.Mock).mockResolvedValue(scheduled);
  const tx = {
    update: () => ({ set: (values: Record<string, unknown>) => (written.push(values), { where: () => ({ returning: async () => [{ ...scheduled, ...values }] }) }) }),
    insert: () => ({ values: () => ({ returning: async () => [{ id: uuid(3) }] }) }),
  };
  (db.transaction as jest.Mock).mockImplementation((callback: (t: typeof tx) => unknown) => callback(tx));
});

// SC-448: the choice made at scheduling was written once and could never change.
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
