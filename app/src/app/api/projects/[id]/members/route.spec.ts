/** @jest-environment node */
import { NextRequest } from "next/server";
const mockStanding = { value: true };
jest.mock("@/lib/rbac/middleware", () => ({
  hasPermissionForUser: jest.fn(),
  // Stands in for the real helper: 403 for an org member, 404 for a caller with no standing in the org.
  forbiddenOrNotFound: jest.fn(async (_u: string, _o: string, forbidden: string, notFound: string) => {
    const { NextResponse } = jest.requireActual("next/server");
    return mockStanding.value ? NextResponse.json({ error: forbidden }, { status: 403 }) : NextResponse.json({ error: notFound }, { status: 404 });
  }),
}));
jest.mock("@/lib/auth-context", () => ({ requireUserAuthContext: jest.fn(), isAuthError: jest.fn() }));
jest.mock("@/utils/db", () => ({ db: { select: jest.fn(), transaction: jest.fn() } }));
jest.mock("@/lib/on-call/off-call", () => ({ watchAccess: jest.fn(async () => async () => []) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/sre/incident-lifecycle", () => ({ unassignRevokedUser: jest.fn(), isAssignableUser: jest.fn() }));
import { isAssignableUser, unassignRevokedUser } from "@/lib/sre/incident-lifecycle";
import { logAuditEvent } from "@/lib/audit-logger";
import { watchAccess } from "@/lib/on-call/off-call";
import { DELETE, GET, POST, PUT } from "./route";
import { db } from "@/utils/db";
import { hasPermissionForUser } from "@/lib/rbac/middleware";
import { requireUserAuthContext } from "@/lib/auth-context";
const lock = jest.fn();
const insert = jest.fn();
const tx = { select: jest.fn(), insert };
const rows = (data: unknown[]) => ({ from: () => ({ where: () => ({ limit: async () => data, for: lock }) }) });
const post = () => POST(new NextRequest("http://localhost/api/projects/93ce4a2e-7846-5b60-b753-1ab3563f0fce/members", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: "6f0c2b1e-1b7d-4c3a-9d2e-5a4b3c2d1e0f", role: "project_admin" }) }), { params: Promise.resolve({ id: "93ce4a2e-7846-5b60-b753-1ab3563f0fce" }) });
beforeEach(() => {
  jest.clearAllMocks();
  mockStanding.value = true;
  (requireUserAuthContext as jest.Mock).mockResolvedValue({ userId: "admin-1" });
  (hasPermissionForUser as jest.Mock).mockResolvedValue(true);
  (db.select as jest.Mock).mockReturnValueOnce(rows([{ organizationId: "org-1" }])).mockReturnValueOnce(rows([{ id: "6f0c2b1e-1b7d-4c3a-9d2e-5a4b3c2d1e0f" }]));
  (db.transaction as jest.Mock).mockImplementation(async fn => fn(tx));
  tx.select.mockReturnValue(rows([]));
  lock.mockResolvedValue([]);
});
it("answers an unknown user exactly like a user outside the organization", async () => {
  (db.select as jest.Mock).mockReset().mockReturnValueOnce(rows([{ organizationId: "org-1" }])).mockReturnValueOnce(rows([]));
  const unknown = await post();
  expect(unknown.status).toBe(400);
  expect(await unknown.json()).toEqual({ error: "User is not a member of this organization" });
  expect(db.transaction).not.toHaveBeenCalled();
});
it("rejects a user outside the project's organization inside the insert transaction", async () => {
  expect((await post()).status).toBe(400);
  expect(lock).toHaveBeenCalledWith("update");
  expect(insert).not.toHaveBeenCalled();
});
it("waits for a concurrent leave then rejects instead of recreating project assignments", async () => {
  let release!: (rows: unknown[]) => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  lock.mockImplementation(() => { entered(); return new Promise(resolve => { release = resolve; }); });
  const response = post();
  await waiting;
  expect(insert).not.toHaveBeenCalled();
  release([]);
  expect((await response).status).toBe(400);
  expect(insert).not.toHaveBeenCalled();
});
it("inserts only while holding a valid organization membership lock, and then has the on-call schedules checked", async () => {
  const tellOnCall = jest.fn(async () => { expect(insert).toHaveBeenCalledTimes(1); return []; });
  (watchAccess as jest.Mock).mockResolvedValueOnce(tellOnCall);
  lock.mockResolvedValue([{ id: "membership-1", role: "project_admin" }]);
  insert.mockReturnValue({ values: () => ({ returning: async () => [{ id: "assignment-1" }] }) });
  expect((await post()).status).toBe(201);
  expect(insert).toHaveBeenCalledTimes(1);
  expect(tellOnCall).toHaveBeenCalledTimes(1);
  expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
    userId: "admin-1", organizationId: "org-1", action: "project_member_added",
    metadata: { targetUserId: "6f0c2b1e-1b7d-4c3a-9d2e-5a4b3c2d1e0f", role: "project_admin" },
  }));
});

describe("removing a project member", () => {
  const userId = "6f0c2b1e-1b7d-4c3a-9d2e-5a4b3c2d1e0f";
  const projectId = "93ce4a2e-7846-5b60-b753-1ab3563f0fce";
  const remove = () => DELETE(new NextRequest(`http://localhost/api/projects/${projectId}/members?userId=${userId}`, { method: "DELETE" }), { params: Promise.resolve({ id: projectId }) });
  // Whoever removes the member is read again under the locks: here an organization owner.
  const removeTx = (removed: unknown[]) => ({ select: () => ({ from: () => ({ where: () => ({ for: async () => [{ role: "org_owner" }] }) }) }), delete: () => ({ where: () => ({ returning: async () => removed }) }) });
  beforeEach(() => (db.select as jest.Mock).mockReset().mockReturnValueOnce(rows([{ organizationId: "org-1" }])));

  it("unassigns the member from open incidents of that project in the same transaction", async () => {
    (isAssignableUser as jest.Mock).mockResolvedValue(false);
    const t = removeTx([{ id: "assignment-1" }]);
    (db.transaction as jest.Mock).mockImplementation(async fn => fn(t));
    expect((await remove()).status).toBe(200);
    expect(isAssignableUser).toHaveBeenCalledWith("org-1", projectId, userId, t);
    expect(unassignRevokedUser).toHaveBeenCalledWith(t, { organizationId: "org-1", projectIds: [projectId], userId });
  });

  it("keeps incidents assigned to someone who still has access through their organization role", async () => {
    (isAssignableUser as jest.Mock).mockResolvedValue(true);
    (db.transaction as jest.Mock).mockImplementation(async fn => fn(removeTx([{ id: "assignment-1" }])));
    expect((await remove()).status).toBe(200);
    expect(unassignRevokedUser).not.toHaveBeenCalled();
  });

  it("leaves incidents alone when the user was not a project member", async () => {
    (db.transaction as jest.Mock).mockImplementation(async fn => fn(removeTx([])));
    expect((await remove()).status).toBe(200);
    expect(unassignRevokedUser).not.toHaveBeenCalled();
  });
});

it("rejects a malformed user id before any user lookup", async () => {
  const res = await POST(new NextRequest("http://localhost/api/projects/93ce4a2e-7846-5b60-b753-1ab3563f0fce/members", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: "not-a-uuid" }) }), { params: Promise.resolve({ id: "93ce4a2e-7846-5b60-b753-1ab3563f0fce" }) });
  expect(res.status).toBe(400);
  expect(db.select).toHaveBeenCalledTimes(1); // the project lookup only
  expect(db.transaction).not.toHaveBeenCalled();
});

it.each([["POST", POST], ["PUT", PUT], ["DELETE", DELETE]] as const)("%s is refused for project-scoped CLI auth", async (method, handler) => {
  (requireUserAuthContext as jest.Mock).mockResolvedValue({ userId: "admin-1", isCliAuth: true });
  const res = await handler(new NextRequest("http://localhost/api/projects/93ce4a2e-7846-5b60-b753-1ab3563f0fce/members?userId=6f0c2b1e-1b7d-4c3a-9d2e-5a4b3c2d1e0f", { method, headers: { "content-type": "application/json" }, body: method === "DELETE" ? undefined : JSON.stringify({ userId: "6f0c2b1e-1b7d-4c3a-9d2e-5a4b3c2d1e0f", role: "project_admin" }) }), { params: Promise.resolve({ id: "93ce4a2e-7846-5b60-b753-1ab3563f0fce" }) });
  expect(res.status).toBe(403);
  expect(db.transaction).not.toHaveBeenCalled();
});

it("refuses a project role above the member's organization role instead of silently capping it", async () => {
  lock.mockResolvedValue([{ id: "membership-1", role: "project_viewer" }]);
  const res = await post();
  expect(res.status).toBe(400);
  expect((await res.json()).error).toMatch(/higher than the member's organization role/);
  expect(insert).not.toHaveBeenCalled();
});

describe("denied callers", () => {
  const url = "http://localhost/api/projects/93ce4a2e-7846-5b60-b753-1ab3563f0fce/members?userId=6f0c2b1e-1b7d-4c3a-9d2e-5a4b3c2d1e0f";
  const ctx = { params: Promise.resolve({ id: "93ce4a2e-7846-5b60-b753-1ab3563f0fce" }) };
  const json = { "content-type": "application/json" };
  const calls = {
    GET: () => GET(new NextRequest(url), ctx),
    POST: () => post(),
    PUT: () => PUT(new NextRequest(url, { method: "PUT", headers: json, body: JSON.stringify({ userId: "6f0c2b1e-1b7d-4c3a-9d2e-5a4b3c2d1e0f", role: "project_viewer" }) }), ctx),
    DELETE: () => DELETE(new NextRequest(url, { method: "DELETE" }), ctx),
  } as const;
  beforeEach(() => (db.select as jest.Mock).mockReset().mockReturnValueOnce(rows([{ organizationId: "org-1" }])));

  it.each(Object.keys(calls) as (keyof typeof calls)[])("%s is 403 for an organization member and 404 for another tenant", async (method) => {
    (hasPermissionForUser as jest.Mock).mockResolvedValue(false);
    expect((await calls[method]()).status).toBe(403);
    (db.select as jest.Mock).mockReturnValueOnce(rows([{ organizationId: "org-1" }]));
    mockStanding.value = false;
    expect((await calls[method]()).status).toBe(404);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it.each(["POST", "PUT", "DELETE"] as const)("%s is authorised by project:manage_members, which project admins hold", async (method) => {
    await calls[method]();
    expect(hasPermissionForUser).toHaveBeenCalledWith("admin-1", "project", "manage_members", expect.objectContaining({ organizationId: "org-1" }));
  });
});

it("refuses an oversize member body with 413 before parsing, for POST and PUT", async () => {
  const H = jest.requireActual("@/lib/security/request-hardening.spec-helpers") as typeof import("@/lib/security/request-hardening.spec-helpers");
  const url = "/api/projects/93ce4a2e-7846-5b60-b753-1ab3563f0fce/members";
  const params = { params: Promise.resolve({ id: "93ce4a2e-7846-5b60-b753-1ab3563f0fce" }) };
  expect((await POST(H.streamedOversizeRequest(url, "POST", 20_000), params)).status).toBe(413);
  (db.select as jest.Mock).mockReset().mockReturnValueOnce(rows([{ organizationId: "org-1" }]));
  expect((await PUT(H.declaredOversizeRequest(url, "PUT", 20_000), params)).status).toBe(413);
  expect(insert).not.toHaveBeenCalled();
});

describe("changing a project member role", () => {
  const userId = "6f0c2b1e-1b7d-4c3a-9d2e-5a4b3c2d1e0f";
  const projectId = "93ce4a2e-7846-5b60-b753-1ab3563f0fce";
  const change = () => PUT(new NextRequest(`http://localhost/api/projects/${projectId}/members`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId, role: "project_viewer" }) }), { params: Promise.resolve({ id: projectId }) });
  const updateTx = () => ({
    select: () => ({ from: () => ({ where: () => ({ for: lock }) }) }),
    update: () => ({ set: () => ({ where: () => ({ returning: async () => [{ id: "assignment-1", role: "project_viewer" }] }) }) }),
  });
  beforeEach(() => {
    (db.select as jest.Mock).mockReset().mockReturnValueOnce(rows([{ organizationId: "org-1" }]));
    lock.mockResolvedValue([{ role: "project_admin" }]);
    (db.transaction as jest.Mock).mockImplementation(async fn => fn(updateTx()));
  });

  it("unassigns open incidents when the new role can no longer be assigned, after locking membership", async () => {
    (isAssignableUser as jest.Mock).mockResolvedValue(false);
    expect((await change()).status).toBe(200);
    expect(unassignRevokedUser).toHaveBeenCalledWith(expect.anything(), { organizationId: "org-1", projectIds: [projectId], userId });
    expect(lock.mock.invocationCallOrder[0]).toBeLessThan((isAssignableUser as jest.Mock).mock.invocationCallOrder[0]);
  });

  it("keeps incidents when the new role is still assignable", async () => {
    (isAssignableUser as jest.Mock).mockResolvedValue(true);
    expect((await change()).status).toBe(200);
    expect(unassignRevokedUser).not.toHaveBeenCalled();
  });
});
