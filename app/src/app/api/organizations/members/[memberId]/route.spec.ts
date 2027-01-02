/** @jest-environment node */
jest.mock("@/lib/deletion/org-state");
import { NextRequest } from "next/server";
jest.mock("@/utils/db", () => ({ db: { select: jest.fn(), transaction: jest.fn() } }));
jest.mock("@/lib/rbac/middleware", () => ({ getUserOrgRole: jest.fn() }));
jest.mock("@/lib/auth-context", () => ({ requireUserAuthContext: jest.fn(), isAuthError: jest.fn() }));
jest.mock("@/lib/on-call/off-call", () => ({ watchAccess: jest.fn(async () => async () => []) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/sre/incident-lifecycle", () => ({ unassignRevokedUser: jest.fn(), unassignableProjectIds: jest.fn() }));
import { unassignableProjectIds, unassignRevokedUser } from "@/lib/sre/incident-lifecycle";
import { PUT, DELETE } from "./route";
import { apikey, invitation, member, user } from "@/db/schema";
import { db } from "@/utils/db";
import { getUserOrgRole } from "@/lib/rbac/middleware";
import { requireUserAuthContext } from "@/lib/auth-context";
const lock = jest.fn();
/** The member's row goes through `lock`; the caller's own row still holds the role read before. */
const forLock = (strength: string) => (strength === "share" ? Promise.resolve([{ role: "org_owner" }]) : lock(strength));
const returning = jest.fn();
const tx = { select: jest.fn(), update: jest.fn(() => ({ set: () => ({ where: () => ({ returning }) }) })), delete: jest.fn(), insert: jest.fn() };
const post = () => PUT(new NextRequest("http://localhost/api/organizations/members/target", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ role: "project_editor", projectAssignments: [{ projectId: "11111111-1111-4111-8111-111111111111" }] }) }), { params: Promise.resolve({ memberId: "0c11ab1e-7460-5139-b3b8-920f69f95082" }) });
beforeEach(() => {
  jest.clearAllMocks();
  (requireUserAuthContext as jest.Mock).mockResolvedValue({ userId: "actor", organizationId: "org-1", isCliAuth: false });
  (getUserOrgRole as jest.Mock).mockResolvedValue("org_owner");
  (db.select as jest.Mock).mockReturnValueOnce({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [{ id: "0c11ab1e-7460-5139-b3b8-920f69f95082", role: "project_viewer" }] }) }) }) }).mockReturnValueOnce({ from: () => ({ innerJoin: () => ({ where: async () => [] }) }) });
  (db.transaction as jest.Mock).mockImplementation(async fn => fn(tx));
  tx.select.mockReturnValue({ from: () => ({ where: () => ({ for: forLock }) }) });
  lock.mockResolvedValue([]);
});
it("rechecks membership after a concurrent leave has acquired the membership lock", async () => {
  let release!: (rows: unknown[]) => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  lock.mockImplementation(() => { entered(); return new Promise(resolve => { release = resolve; }); });
  const response = post();
  await waiting;
  expect(tx.update).not.toHaveBeenCalled();
  release([]);
  expect((await response).status).toBe(404);
  expect(tx.insert).not.toHaveBeenCalled();
});
it("revalidates owner protection after waiting for a concurrent role change", async () => {
  lock.mockResolvedValue([{ role: "org_owner" }]);
  expect((await post()).status).toBe(403);
  expect(tx.update).not.toHaveBeenCalled();
});
it("does not create assignments when the membership update affects no rows", async () => {
  lock.mockResolvedValue([{ role: "project_viewer" }]);
  returning.mockResolvedValue([]);
  expect((await post()).status).toBe(404);
  expect(tx.insert).not.toHaveBeenCalled();
});

it("cancels a demoted member's pending invitations in the same transaction", async () => {
  lock.mockResolvedValue([{ role: "org_admin" }]);
  returning.mockResolvedValue([{ id: "m1" }]);
  tx.delete.mockReturnValue({ where: jest.fn() });
  tx.insert.mockReturnValue({ values: () => ({ onConflictDoNothing: jest.fn() }) });
  await post();
  expect(tx.update).toHaveBeenCalledWith(invitation);
});

describe("incidents on an org role change", () => {
  const memberId = "0c11ab1e-7460-5139-b3b8-920f69f95082";
  const projectId = "11111111-1111-4111-8111-111111111111";
  const rows = [{ id: projectId }];
  const change = (role: string) => PUT(new NextRequest("http://localhost/api/organizations/members/target", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ role, selectedProjects: [projectId] }) }), { params: Promise.resolve({ memberId }) });
  beforeEach(() => {
    // After the two lookups queued above, the audit step reads the new assignments.
    (db.select as jest.Mock).mockReturnValue({ from: () => ({ innerJoin: () => ({ where: async () => [] }) }) });
    lock.mockResolvedValue([{ role: "project_admin" }]);
    returning.mockResolvedValue([{ id: "m1" }]);
    tx.select.mockImplementation(() => ({ from: () => ({ where: () => Object.assign(Promise.resolve(rows), { for: forLock }) }) }));
    tx.delete.mockReturnValue({ where: jest.fn() });
    tx.insert.mockReturnValue({ values: () => ({ onConflictDoNothing: jest.fn() }) });
  });

  it("unassigns open incidents in projects where the new role cannot be assigned, after locking membership", async () => {
    (unassignableProjectIds as jest.Mock).mockResolvedValue([projectId]);
    expect((await change("project_viewer")).status).toBe(200);
    expect(unassignableProjectIds).toHaveBeenCalledTimes(1);
    expect(unassignableProjectIds).toHaveBeenCalledWith("org-1", [projectId], memberId, tx);
    expect(unassignRevokedUser).toHaveBeenCalledWith(tx, { organizationId: "org-1", projectIds: [projectId], userId: memberId });
    expect(lock.mock.invocationCallOrder[0]).toBeLessThan((unassignableProjectIds as jest.Mock).mock.invocationCallOrder[0]);
  });

  it("keeps incidents in projects where the member can still act", async () => {
    (unassignableProjectIds as jest.Mock).mockResolvedValue([]);
    expect((await change("project_editor")).status).toBe(200);
    expect(unassignRevokedUser).not.toHaveBeenCalled();
  });

  it("skips the check for org-wide roles", async () => {
    expect((await change("org_admin")).status).toBe(200);
    expect(unassignableProjectIds).not.toHaveBeenCalled();
    expect(unassignRevokedUser).not.toHaveBeenCalled();
  });
});

describe("project list on PUT", () => {
  const put = (body: unknown) => PUT(new NextRequest("http://localhost/api/organizations/members/target", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ memberId: "0c11ab1e-7460-5139-b3b8-920f69f95082" }) });

  it("accepts selectedProjects as an alias for projectAssignments", async () => {
    const response = await put({ role: "project_editor", selectedProjects: ["11111111-1111-4111-8111-111111111111"] });
    // An editor needs at least one project; the 400 for none means the alias was ignored.
    expect(response.status).not.toBe(400);
  });

  it("rejects a malformed project id with 400 before any database access", async () => {
    (db.select as jest.Mock).mockClear();
    for (const body of [{ role: "project_editor", selectedProjects: ["zzz"] }, { role: "project_editor", projectAssignments: [{ projectId: "zzz" }] }]) {
      const response = await put(body);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("Invalid project id");
    }
    expect(db.select).not.toHaveBeenCalled();
  });
});

describe("DELETE", () => {
  const memberId = "0c11ab1e-7460-5139-b3b8-920f69f95082";
  const del = () => DELETE(new NextRequest("http://localhost/api/organizations/members/x", { method: "DELETE" }), { params: Promise.resolve({ memberId }) });
  const keyUpdateSet = jest.fn(() => ({ where: jest.fn() }));
  const delTx = {
    select: jest.fn((_cols?: unknown) => ({ from: (table: unknown) => ({ where: () => (table === member || table === user ? { for: forLock } : Promise.resolve([{ id: "p1" }])) }) })),
    delete: jest.fn(() => ({ where: jest.fn() })),
    update: jest.fn(() => ({ set: keyUpdateSet })),
  };
  beforeEach(() => {
    (db.select as jest.Mock).mockReset().mockReturnValueOnce({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [{ id: memberId, role: "project_viewer", userName: "n", userEmail: "e" }] }) }) }) });
    (db.transaction as jest.Mock).mockImplementation(async fn => fn(delTx));
    lock.mockResolvedValue([{ id: "m1" }]);
  });

  it("disables the removed member's job trigger keys in the same transaction", async () => {
    expect((await del()).status).toBe(200);
    expect(delTx.update).toHaveBeenCalledWith(apikey);
    expect(keyUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });

  it("unassigns the removed member from open incidents of the organization's projects in the same transaction", async () => {
    expect((await del()).status).toBe(200);
    expect(unassignRevokedUser).toHaveBeenCalledWith(delTx, { organizationId: expect.any(String), projectIds: ["p1"], userId: memberId });
  });

  it("cancels the removed member's pending invitations in the same transaction", async () => {
    expect((await del()).status).toBe(200);
    expect(delTx.update).toHaveBeenCalledWith(invitation);
    expect(keyUpdateSet).toHaveBeenCalledWith({ status: "cancelled" });
  });

  it("locks the membership row before deleting assignments, and 404s if it is already gone", async () => {
    lock.mockResolvedValue([]);
    expect((await del()).status).toBe(404);
    expect(lock).toHaveBeenCalledWith("update");
    expect(delTx.delete).not.toHaveBeenCalled();
  });
});

it("returns 400, not 500, for a malformed JSON body on PUT", async () => {
  const bad = new NextRequest("http://localhost/api/organizations/members/x", { method: "PUT", body: "{nope" });
  expect((await PUT(bad, { params: Promise.resolve({ memberId: "0c11ab1e-7460-5139-b3b8-920f69f95082" }) })).status).toBe(400);
});
