/** @jest-environment node */

const findIncident = jest.fn();
const findService = jest.fn();
const returning = jest.fn();
const insertValues = jest.fn().mockResolvedValue(undefined);
const updateSet = jest.fn();
const tx = {
  update: () => ({ set: (values: unknown) => { updateSet(values); return { where: () => ({ returning }) }; } }),
  insert: () => ({ values: insertValues }),
};
jest.mock("@/utils/db", () => ({
  db: {
    query: { sreIncidents: { findFirst: (...a: unknown[]) => findIncident(...a) }, sreServices: { findFirst: (...a: unknown[]) => findService(...a) } },
    transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
  },
}));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn().mockResolvedValue(undefined) }));
jest.mock("./incident-notifier", () => ({ notifyIncidentEvent: jest.fn().mockResolvedValue(undefined) }));

const clearOwners = jest.fn();
const lockOwners = jest.fn();
jest.mock("./incident-lifecycle", () => ({
  clearUnassignableOwners: (...a: unknown[]) => clearOwners(...a),
  lockOwnerMemberships: (...a: unknown[]) => lockOwners(...a),
}));
import { editIncident } from "./incident-edit";

const actor = { organizationId: "org-1", projectId: "project-1", userId: "user-1" };
const incidentId = "018f0000-0000-7000-8000-0000000000d1";
const mergedService = "018f0000-0000-7000-8000-0000000000e1";
const otherService = "018f0000-0000-7000-8000-0000000000e2";
const current = { id: incidentId, incidentNumber: 7, title: "T", severity: "sev2", status: "triggered", primaryServiceId: mergedService, resolvedAt: null, mitigatedAt: null };

beforeEach(() => {
  jest.clearAllMocks();
  findIncident.mockResolvedValue(current);
  findService.mockResolvedValue({ id: mergedService, status: "merged" });
  returning.mockResolvedValue([{ id: incidentId, incidentNumber: 7, title: "T" }]);
});

describe("editIncident", () => {
  it("changes the status when the stored service has since been merged", async () => {
    const result = await editIncident(actor, { id: incidentId, status: "identified" });
    expect(result).toMatchObject({ success: true, incident: { incidentNumber: 7 } });
    expect(findService).not.toHaveBeenCalled();
  });

  it("still refuses a newly chosen service that is merged or missing", async () => {
    const result = await editIncident(actor, { id: incidentId, primaryServiceId: otherService });
    expect(findService).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ success: false, fieldErrors: { primaryServiceId: ["Select a valid service"] } });
    expect(returning).not.toHaveBeenCalled();
  });

  it("clears the service without looking one up", async () => {
    const result = await editIncident(actor, { id: incidentId, primaryServiceId: null });
    expect(result).toMatchObject({ success: true });
    expect(findService).not.toHaveBeenCalled();
  });

  it("reports a missing incident as not found", async () => {
    findIncident.mockResolvedValue(undefined);
    expect(await editIncident(actor, { id: incidentId, status: "identified" })).toMatchObject({ success: false, notFound: true });
  });

  it("re-checks the owners of a reopened incident inside the transaction, and not for other edits", async () => {
    findIncident.mockResolvedValue({ ...current, status: "resolved", resolvedAt: new Date(), assigneeUserId: "a", commanderUserId: "c" });
    expect(await editIncident(actor, { id: incidentId, status: "investigating" })).toMatchObject({ success: true });
    expect(clearOwners).toHaveBeenCalledWith(tx, { organizationId: "org-1", projectId: "project-1", userIds: ["a", "c"] });
    // Membership is locked before the incident update, so a downgrade in flight is waited for.
    expect(lockOwners).toHaveBeenCalledWith(tx, { organizationId: "org-1", projectId: "project-1", userIds: ["a", "c"] });
    expect(lockOwners.mock.invocationCallOrder[0]).toBeLessThan(returning.mock.invocationCallOrder[0]!);
    clearOwners.mockClear();
    lockOwners.mockClear();
    findIncident.mockResolvedValue({ ...current, assigneeUserId: "a" });
    await editIncident(actor, { id: incidentId, severity: "sev1" });
    expect(clearOwners).not.toHaveBeenCalled();
    expect(lockOwners).not.toHaveBeenCalled();
  });

  it("clears the old resolution, root cause and confidence when a resolved incident is reopened, and only then", async () => {
    findIncident.mockResolvedValue({ ...current, status: "resolved", resolvedAt: new Date() });
    await editIncident(actor, { id: incidentId, status: "triggered" });
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ status: "triggered", resolvedAt: null, resolutionSummary: null, rootCauseSummary: null, confidenceScore: null }));
    updateSet.mockClear();
    findIncident.mockResolvedValue({ ...current });
    await editIncident(actor, { id: incidentId, status: "identified" });
    expect(updateSet.mock.calls[0]![0]).not.toHaveProperty("resolutionSummary");
    expect(updateSet.mock.calls[0]![0]).not.toHaveProperty("rootCauseSummary");
  });

  it("refuses a reopen that hits the one-open-incident-per-source index instead of throwing", async () => {
    findIncident.mockResolvedValue({ ...current, status: "resolved", primaryServiceId: null, resolvedAt: new Date() });
    returning.mockRejectedValueOnce(Object.assign(new Error("duplicate key"), { code: "23505" }));
    const result = await editIncident(actor, { id: incidentId, status: "investigating" });
    expect(result).toMatchObject({ success: false, conflict: true, error: expect.stringContaining("already open") });
    expect(result).not.toHaveProperty("stale");
  });

  it("still throws a unique violation that is not a reopen", async () => {
    returning.mockRejectedValueOnce(Object.assign(new Error("duplicate key"), { code: "23505" }));
    await expect(editIncident(actor, { id: incidentId, severity: "sev1", primaryServiceId: null })).rejects.toThrow("duplicate key");
  });
});
