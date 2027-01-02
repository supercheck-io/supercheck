/** @jest-environment node */
jest.mock("@/lib/admin", () => ({ requireAdmin: jest.fn() }));
jest.mock("@/lib/session", () => ({ getCurrentUser: jest.fn() }));
jest.mock("@/utils/auth", () => ({ auth: { api: { getSession: jest.fn() } } }));
jest.mock("next/headers", () => ({ headers: jest.fn(async () => new Headers()) }));
jest.mock("@/lib/audit-logger", () => ({ logAdminEvent: jest.fn(), logImpersonationEvent: jest.fn() }));
jest.mock("@/lib/session-security", () => ({ checkAdminRateLimit: jest.fn(async () => ({ allowed: true })) }));
jest.mock("@/lib/rbac/middleware", () => ({ isImpersonatedSession: jest.fn(async () => false) }));
import { isImpersonatedSession } from "@/lib/rbac/middleware";
jest.mock("@/utils/db", () => ({ db: { select: jest.fn(), transaction: jest.fn(), update: jest.fn() } }));
jest.mock("@/lib/security/password-reset-cleanup", () => ({ revokeUserApiCredentials: jest.fn() }));
jest.mock("@/lib/on-call/shift-changes", () => ({ leaveSchedules: jest.fn(async () => undefined) }));
jest.mock("@/lib/user-avatar", () => ({ pruneAvatars: jest.fn() }));
jest.mock("@/lib/deletion/org-state");
jest.mock("@/lib/deletion/organization", () => {
  class OrganizationMembershipChangedError extends Error {}
  return { OrganizationMembershipChangedError, requestOrganizationDeletion: jest.fn(), soleMemberOrganizations: jest.fn(async () => []) };
});
import { requestOrganizationDeletion, soleMemberOrganizations } from "@/lib/deletion/organization";
import { readOrgPendingOn } from "@/lib/deletion/org-state";
import { NextRequest } from "next/server";
import { db } from "@/utils/db";
import { getCurrentUser } from "@/lib/session";
import { logAdminEvent } from "@/lib/audit-logger";
import { pruneAvatars } from "@/lib/user-avatar";
import { session, user, verification } from "@/db/schema";
import { revokeUserApiCredentials } from "@/lib/security/password-reset-cleanup";
import { leaveSchedules } from "@/lib/on-call/shift-changes";
import { DELETE, POST, PUT } from "./route";
// The deletion transaction locks the user's memberships, then checks for sole ownership again.
const noMemberships = () => ({ from: () => ({ where: () => ({ for: async () => [], orderBy: () => ({ for: async () => [] }) }), innerJoin: () => ({ where: () => ({ limit: async () => [], orderBy: () => ({ for: async () => [] }) }) }) }) });
beforeEach(() => {
  jest.clearAllMocks();
  (readOrgPendingOn as jest.Mock).mockResolvedValue(true); // organizations this request scheduled are still pending
  (getCurrentUser as jest.Mock).mockResolvedValue({ id: "admin" });
  (db.select as jest.Mock).mockReset()
    .mockReturnValueOnce({ from: () => ({ where: () => ({ limit: async () => [{ id: "0c11ab1e-7460-5139-b3b8-920f69f95082", email: "target@example.test" }] }) }) })
    .mockReturnValue({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [] }) }) }) }); // no sole-owned organizations
  const tx = {
    execute: jest.fn(), // the lock on this person's deletion
    select: noMemberships,
    delete: () => ({ where: async () => undefined }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  };
  (db.transaction as jest.Mock).mockImplementation(async (fn) => fn(tx));
});
it("records the administrator and deleted account inside the deletion transaction", async () => {
  const response = await DELETE(new NextRequest("http://localhost/api/admin/users/target"), { params: Promise.resolve({ id: "0c11ab1e-7460-5139-b3b8-920f69f95082" }) });
  expect(response.status).toBe(200);
  // The audit row is written through the transaction handle, not the shared pool.
  expect(pruneAvatars).toHaveBeenCalledWith("0c11ab1e-7460-5139-b3b8-920f69f95082", null, 0);
  expect(logAdminEvent).toHaveBeenCalledWith("admin", "user_deleted", "0c11ab1e-7460-5139-b3b8-920f69f95082", "user", "0c11ab1e-7460-5139-b3b8-920f69f95082", { targetEmail: "target@example.test" }, expect.objectContaining({ delete: expect.any(Function) }));
});
it("removes the user's verification rows (trusted devices, second-factor challenges) in the same transaction", async () => {
  const deleted: unknown[] = [];
  (db.transaction as jest.Mock).mockImplementation(async (fn) => fn({
    execute: jest.fn(), // the lock on this person's deletion
    select: noMemberships,
    delete: (table: unknown) => { deleted.push(table); return { where: async () => undefined }; },
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  }));
  const response = await DELETE(new NextRequest("http://localhost/api/admin/users/target"), { params: Promise.resolve({ id: "0c11ab1e-7460-5139-b3b8-920f69f95082" }) });
  expect(response.status).toBe(200);
  expect(deleted).toContain(verification);
});
it("removes the user from on-call schedules inside the transaction before deleting the user row", async () => {
  const events: string[] = [];
  const ID = "0c11ab1e-7460-5139-b3b8-920f69f95082";
  jest.mocked(leaveSchedules).mockImplementationOnce(async () => { events.push("leave"); });
  let txSeen: unknown;
  (db.transaction as jest.Mock).mockImplementation(async (fn) => {
    const tx = {
      execute: jest.fn(), // the lock on this person's deletion
      select: noMemberships,
      delete: (table: unknown) => { events.push(table === user ? "delete-user" : "delete-other"); return { where: async () => undefined }; },
      update: () => ({ set: () => ({ where: async () => undefined }) }),
    };
    txSeen = tx;
    return fn(tx);
  });
  const response = await DELETE(new NextRequest("http://localhost/api/admin/users/target"), { params: Promise.resolve({ id: ID }) });
  expect(response.status).toBe(200);
  expect(leaveSchedules).toHaveBeenCalledWith(txSeen, ID);
  expect(events.indexOf("leave")).toBeGreaterThanOrEqual(0);
  expect(events.indexOf("leave")).toBeLessThan(events.indexOf("delete-user"));
});
it("does not claim deletion when the transaction fails", async () => {
  (db.transaction as jest.Mock).mockRejectedValue(new Error("rollback"));
  const response = await DELETE(new NextRequest("http://localhost/api/admin/users/target"), { params: Promise.resolve({ id: "0c11ab1e-7460-5139-b3b8-920f69f95082" }) });
  expect(response.status).toBe(500);
  expect(logAdminEvent).not.toHaveBeenCalled();
  expect(pruneAvatars).not.toHaveBeenCalled();
});

it("blocks deleting a user who is the only owner of an organization that has other members", async () => {
  (db.select as jest.Mock).mockReset()
    .mockReturnValueOnce({ from: () => ({ where: () => ({ limit: async () => [{ id: "0c11ab1e-7460-5139-b3b8-920f69f95082", email: "target@example.test" }] }) }) })
    .mockReturnValueOnce({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [{ id: "org-1", name: "Team" }] }) }) }) });
  const response = await DELETE(new NextRequest("http://localhost/api/admin/users/target"), { params: Promise.resolve({ id: "0c11ab1e-7460-5139-b3b8-920f69f95082" }) });
  expect(response.status).toBe(409);
  expect(db.transaction).not.toHaveBeenCalled();
});

it("rejects an impersonation with an organization id that is not one", async () => {
  const request = new NextRequest("http://localhost/api/admin/users/target", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "impersonate", organizationId: "nope" }),
  });
  const response = await POST(request, { params: Promise.resolve({ id: "0c11ab1e-7460-5139-b3b8-920f69f95082" }) });
  expect(response.status).toBe(400);
  expect(db.transaction).not.toHaveBeenCalled();
});

it("refuses to impersonate from an already impersonated session", async () => {
  jest.mocked(isImpersonatedSession).mockResolvedValueOnce(true);
  const request = new NextRequest("http://localhost/api/admin/users/target", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "impersonate" }),
  });
  const response = await POST(request, { params: Promise.resolve({ id: "0c11ab1e-7460-5139-b3b8-920f69f95082" }) });
  expect(response.status).toBe(400);
  expect((await response.json()).error).toBe("Stop the current impersonation first");
  expect(db.select).not.toHaveBeenCalled();
});

it("refuses when a concurrent request already turned the session into an impersonation", async () => {
  const { auth } = jest.requireMock("@/utils/auth") as { auth: { api: { getSession: jest.Mock } } };
  auth.api.getSession.mockResolvedValueOnce({ session: { id: "s1", token: "t1" }, user: { id: "admin" } });
  const update = { set: () => update, where: () => update, returning: async () => [] };
  (db.transaction as jest.Mock).mockImplementation(async (fn) => fn({
    // The target is locked for the switch; the admin's own row is read again under a share lock.
    select: () => ({ from: () => ({ where: () => ({ limit: () => ({ for: async (mode: string) => [mode === "share" ? { role: "super_admin", twoFactorEnabled: true } : { id: "0c11ab1e-7460-5139-b3b8-920f69f95082", role: "project_viewer" }] }) }) }) }),
    update: () => update,
  }));
  const request = new NextRequest("http://localhost/api/admin/users/target", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "impersonate" }),
  });
  const response = await POST(request, { params: Promise.resolve({ id: "0c11ab1e-7460-5139-b3b8-920f69f95082" }) });
  expect(response.status).toBe(400);
  const { logImpersonationEvent } = jest.requireMock("@/lib/audit-logger") as { logImpersonationEvent: jest.Mock };
  expect(logImpersonationEvent).not.toHaveBeenCalled();
});

it("refuses to impersonate another super admin", async () => {
  const { auth } = jest.requireMock("@/utils/auth") as { auth: { api: { getSession: jest.Mock } } };
  auth.api.getSession.mockResolvedValueOnce({ session: { id: "s1", token: "t1" }, user: { id: "admin" } });
  const locks: string[] = [];
  const update = jest.fn();
  (db.transaction as jest.Mock).mockImplementation(async (fn) => fn({
    // The target is read under a row lock, so a concurrent promotion cannot slip in before the session switch.
    select: () => ({ from: () => ({ where: () => ({ limit: () => ({ for: async (mode: string) => { locks.push(mode); return [{ id: "0c11ab1e-7460-5139-b3b8-920f69f95082", role: "super_admin" }]; } }) }) }) }),
    update,
  }));
  const request = new NextRequest("http://localhost/api/admin/users/target", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "impersonate" }),
  });
  const response = await POST(request, { params: Promise.resolve({ id: "0c11ab1e-7460-5139-b3b8-920f69f95082" }) });
  expect(response.status).toBe(403);
  expect(locks).toEqual(["update"]);
  expect(update).not.toHaveBeenCalled();
});

describe("organizations where the user is the only member", () => {
  const ID = "0c11ab1e-7460-5139-b3b8-920f69f95082";
  const org = { id: "org-solo", name: "Solo", hasActiveSubscription: true, alreadyPending: false };
  const del = (body?: unknown) =>
    DELETE(new NextRequest("http://localhost/api/admin/users/target", { method: "DELETE", body: body ? JSON.stringify(body) : undefined }), { params: Promise.resolve({ id: ID }) });
  beforeEach(() => jest.mocked(soleMemberOrganizations).mockResolvedValue([org]));

  it("asks for confirmation listing the organizations, deleting nothing", async () => {
    const response = await del();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "confirm_organization_deletion", organizations: [org] });
    expect(requestOrganizationDeletion).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("rejects a confirmation for a different set of organizations", async () => {
    expect((await del({ confirmDeleteOrganizationIds: ["org-other"] })).status).toBe(409);
    expect(requestOrganizationDeletion).not.toHaveBeenCalled();
  });

  it("schedules the confirmed organizations for deletion (pending window), then deletes the user", async () => {
    // Asked first before anything is scheduled, then again inside the deletion, when it is pending.
    jest.mocked(soleMemberOrganizations).mockResolvedValueOnce([org]).mockResolvedValue([{ ...org, alreadyPending: true }]);
    jest.mocked(requestOrganizationDeletion).mockResolvedValue({ status: "requested", purgeAfter: new Date("2026-12-01T00:00:00Z"), deletionId: "d", billing: "none" });
    const response = await del({ confirmDeleteOrganizationIds: ["org-solo"] });
    expect(response.status).toBe(200);
    expect(requestOrganizationDeletion).toHaveBeenCalledWith({ organizationId: "org-solo", actorUserId: "admin", guard: { onlyMemberUserId: ID }, reason: "account_deletion" });
    expect(logAdminEvent).toHaveBeenCalledWith("admin", "organization_deletion_requested", "org-solo", "organization", "org-solo", expect.objectContaining({ reason: "sole_member_user_deleted" }));
    expect(db.transaction).toHaveBeenCalled();
  });

  it("keeps the user when an organization it scheduled was cancelled before the user is deleted", async () => {
    jest.mocked(requestOrganizationDeletion).mockResolvedValue({ status: "requested", purgeAfter: new Date("2026-12-01T00:00:00Z"), deletionId: "d", billing: "none" });
    (readOrgPendingOn as jest.Mock).mockResolvedValue(false);
    const response = await del({ confirmDeleteOrganizationIds: ["org-solo"] });
    expect(response.status).toBe(409);
    expect(logAdminEvent).not.toHaveBeenCalledWith("admin", "user_deleted", expect.anything(), "user", expect.anything(), expect.anything(), expect.anything());
  });

  it("refuses from an impersonated session", async () => {
    jest.mocked(isImpersonatedSession).mockResolvedValueOnce(true);
    expect((await del({ confirmDeleteOrganizationIds: ["org-solo"] })).status).toBe(403);
    expect(requestOrganizationDeletion).not.toHaveBeenCalled();
  });

  it("asks again when the organization gained a member after confirmation", async () => {
    const { OrganizationMembershipChangedError } = jest.requireMock("@/lib/deletion/organization") as { OrganizationMembershipChangedError: new (m: string) => Error };
    jest.mocked(requestOrganizationDeletion).mockRejectedValue(new OrganizationMembershipChangedError("changed"));
    const response = await del({ confirmDeleteOrganizationIds: ["org-solo"] });
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("confirm_organization_deletion");
    expect(db.transaction).not.toHaveBeenCalled();
  });
});

describe("PUT validation and audit", () => {
  const put = (body: unknown) => PUT(new NextRequest("http://localhost/api/admin/users/target", { method: "PUT", body: JSON.stringify(body) }), { params: Promise.resolve({ id: "0c11ab1e-7460-5139-b3b8-920f69f95082" }) });
  beforeEach(() => {
    (db.select as jest.Mock).mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [{ name: "T", email: "t@example.test", role: null }] }) }) });
    (db as unknown as { update: jest.Mock }).update = jest.fn(() => ({ set: () => ({ where: () => ({ returning: async () => [{ id: "0c11ab1e-7460-5139-b3b8-920f69f95082", role: "super_admin" }] }) }) }));
  });
  it.each([{ role: "owner" }, { admin: true }, {}, { email: "nope" }])("rejects invalid update %j", async (body) => {
    expect((await put(body)).status).toBe(400);
    expect(logAdminEvent).not.toHaveBeenCalled();
  });
  it("says the email is taken instead of failing", async () => {
    (db as unknown as { update: jest.Mock }).update = jest.fn(() => ({ set: () => ({ where: () => ({ returning: async () => { throw Object.assign(new Error("Failed query"), { cause: { code: "23505" } }); } }) }) }));
    const response = await put({ email: "used@example.test" });
    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe("Another user already has this email");
  });
  it("rejects self-demotion", async () => {
    const response = await PUT(new NextRequest("http://localhost/api/admin/users/admin", { method: "PUT", body: JSON.stringify({ role: "project_viewer" }) }), { params: Promise.resolve({ id: "admin" }) });
    expect(response.status).toBe(400);
    expect(logAdminEvent).not.toHaveBeenCalled();
  });
  describe("demoting a super admin", () => {
    const demote = () => put({ role: "project_viewer" });
    const withAdmins = (ids: string[]) => {
      const tx = {
        select: () => ({ from: () => ({ where: () => ({ for: async () => ids.map((id) => ({ id })) }) }) }),
        update: () => ({ set: () => ({ where: () => ({ returning: async () => [{ id: "0c11ab1e-7460-5139-b3b8-920f69f95082", role: "project_viewer" }] }) }) }),
      };
      (db.transaction as jest.Mock).mockReset().mockImplementation(async (fn) => fn(tx));
      (db.select as jest.Mock).mockReset().mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [{ name: "T", email: "t@example.test", role: "super_admin" }] }) }) });
    };
    it("refuses to demote the last super admin", async () => {
      withAdmins(["0c11ab1e-7460-5139-b3b8-920f69f95082"]);
      expect((await demote()).status).toBe(409);
      expect(logAdminEvent).not.toHaveBeenCalled();
    });
    it("allows it while another super admin remains", async () => {
      withAdmins(["0c11ab1e-7460-5139-b3b8-920f69f95082", "admin"]);
      (db as unknown as { delete: jest.Mock }).delete = jest.fn(() => ({ where: async () => undefined }));
      expect((await demote()).status).toBe(200);
    });
  });
  it("audits a super-admin grant and signs the user out and revokes their CLI tokens in the same transaction", async () => {
    const deleted: unknown[] = [];
    (db.transaction as jest.Mock).mockReset().mockImplementation(async (fn) => fn({
      update: () => ({ set: () => ({ where: () => ({ returning: async () => [{ id: "0c11ab1e-7460-5139-b3b8-920f69f95082", role: "super_admin" }] }) }) }),
      delete: (table: unknown) => { deleted.push(table); return { where: async () => undefined }; },
    }));
    expect((await put({ role: "super_admin" })).status).toBe(200);
    expect(logAdminEvent).toHaveBeenCalledWith("admin", "user_updated", "0c11ab1e-7460-5139-b3b8-920f69f95082", "user", "0c11ab1e-7460-5139-b3b8-920f69f95082", { changedFields: ["role"], previousRole: null, newRole: "super_admin" });
    // Sessions the user already had must not gain admin power.
    expect(deleted).toEqual([session]);
    expect(revokeUserApiCredentials).toHaveBeenCalledWith(expect.anything(), "0c11ab1e-7460-5139-b3b8-920f69f95082");
    expect(db.update).not.toHaveBeenCalled();
  });
  it("fails the promotion when signing the user out fails", async () => {
    (db.transaction as jest.Mock).mockReset().mockRejectedValue(new Error("delete failed"));
    expect((await put({ role: "super_admin" })).status).toBe(500);
    expect(logAdminEvent).not.toHaveBeenCalled();
  });
  it("keeps the sessions of an existing super admin on a name change", async () => {
    (db.select as jest.Mock).mockReset().mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [{ name: "T", email: "t@example.test", role: "super_admin" }] }) }) });
    expect((await put({ name: "New" })).status).toBe(200);
    expect(db.transaction).not.toHaveBeenCalled();
  });
});
it("does not end an impersonation here, only the route made for it does", async () => {
  const response = await POST(new NextRequest("http://localhost/api/admin/users/target", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "stop-impersonation" }),
  }), { params: Promise.resolve({ id: "0c11ab1e-7460-5139-b3b8-920f69f95082" }) });
  expect(response.status).toBe(400);
  expect(db.transaction).not.toHaveBeenCalled();
  expect(db.update).not.toHaveBeenCalled();
});
