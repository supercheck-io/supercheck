/** @jest-environment node */
jest.mock("@/lib/deletion/org-state");
import { isOrgPendingDeletion, readOrgPendingOn } from "@/lib/deletion/org-state";

import { NextRequest } from "next/server";
import { PgDialect } from "drizzle-orm/pg-core";

jest.mock("@/utils/db", () => ({ db: { select: jest.fn(), update: jest.fn(), transaction: jest.fn() } }));
jest.mock("@/utils/auth", () => ({ auth: { api: { getSession: jest.fn() } } }));
jest.mock("@/lib/auth-context", () => ({
  requireUserAuthContext: jest.fn(), isAuthError: jest.fn(),
  AuthError: jest.requireActual("@/lib/auth-context").AuthError,
  authErrorStatus: jest.requireActual("@/lib/auth-context").authErrorStatus,
  authErrorResponse: jest.requireActual("@/lib/auth-context").authErrorResponse,
}));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/session", () => ({ getCurrentUser: jest.fn() }));
jest.mock("next/headers", () => ({ headers: jest.fn(async () => new Headers()) }));
jest.mock("@/lib/email-service", () => ({ ...jest.requireActual("@/lib/email-service"), isEmailConfigured: jest.fn(() => false) }));
jest.mock("@/lib/feature-flags", () => ({ isCloudHosted: jest.fn(() => true), isPolarEnabled: jest.fn(() => true) }));
const mockHasOnCall = jest.fn();
jest.mock("@/lib/on-call/plan", () => ({ hasOnCall: (...a: unknown[]) => mockHasOnCall(...a) }));

import { logAuditEvent } from "@/lib/audit-logger";
import { GET, POST } from "./route";
import { isCloudHosted, isPolarEnabled } from "@/lib/feature-flags";
import { isEmailConfigured } from "@/lib/email-service";

const { db } = jest.requireMock("@/utils/db") as { db: { select: jest.Mock; update: jest.Mock; transaction: jest.Mock } };
const { auth } = jest.requireMock("@/utils/auth") as { auth: { api: { getSession: jest.Mock } } };
const { AuthError } = jest.requireActual("@/lib/auth-context");
const { requireUserAuthContext } = jest.requireMock("@/lib/auth-context") as { requireUserAuthContext: jest.Mock };
const { getCurrentUser } = jest.requireMock("@/lib/session") as { getCurrentUser: jest.Mock };

function selectRows(rows: unknown[]) {
  const query = {
    from: jest.fn(), innerJoin: jest.fn(), where: jest.fn(), orderBy: jest.fn().mockReturnThis(), limit: jest.fn().mockReturnThis(), for: jest.fn().mockResolvedValue(rows), then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(rows).then(resolve),
  };
  query.from.mockReturnValue(query);
  query.innerJoin.mockReturnValue(query);
  query.where.mockReturnValue(query);
  return query;
}

const invite = {
  id: "11111111-1111-4111-8111-111111111111", organizationId: "org-1", email: "invited@example.com",
  role: "project_editor", status: "pending", expiresAt: new Date("2100-01-01"),
  orgName: "Example Org", inviterName: "Admin", inviterEmail: "admin@example.com",
};
const PROJECT = "22222222-2222-4222-8222-222222222222";
const context = { params: Promise.resolve({ token: "11111111-1111-4111-8111-111111111111" }) };

describe("invitation privacy and acceptance", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.select.mockReset();
    (isCloudHosted as unknown as jest.Mock).mockReturnValue(true);
    // Polar follows cloud mode unless a test overrides it.
    (isPolarEnabled as jest.Mock).mockImplementation(() => (isCloudHosted as jest.Mock)());
    mockHasOnCall.mockResolvedValue(true);
    db.select.mockReturnValue(selectRows([invite]));
    auth.api.getSession.mockResolvedValue(null);
    requireUserAuthContext.mockResolvedValue({ userId: "user-1" });
    getCurrentUser.mockResolvedValue({ id: "user-1", email: invite.email });
  });

  it("does not reveal the organization's deletion state to a cancelled invitation or another recipient", async () => {
    (isOrgPendingDeletion as jest.Mock).mockResolvedValue(true);
    db.select.mockReset().mockReturnValue(selectRows([{ ...invite, status: "cancelled" }]));
    const cancelled = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect((await cancelled.json()).code).not.toBe("ORG_PENDING_DELETION");
    db.select.mockReset().mockReturnValue(selectRows([invite]));
    getCurrentUser.mockResolvedValue({ id: "user-2", email: "someone-else@example.com" });
    const forwarded = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect((await forwarded.json()).code).not.toBe("ORG_PENDING_DELETION");
    (isOrgPendingDeletion as jest.Mock).mockResolvedValue(false);
  });

  it("refuses a cross-origin accept even when a bearer header is also sent", async () => {
    const headers = { origin: "https://evil.example", authorization: "Bearer sck_live_x" };
    const res = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST", headers }), context);
    expect(res.status).toBe(403);
    expect(getCurrentUser).not.toHaveBeenCalled();
  });

  it("rejects malformed invitation IDs without querying PostgreSQL", async () => {
    const invalid = { params: Promise.resolve({ token: "not-a-uuid" }) };
    expect((await GET(new NextRequest("http://localhost/api/invite/not-a-uuid"), invalid)).status).toBe(400);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("omits email and inviter details from the public invite lookup", async () => {
    const response = await GET(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111"), context);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.data.organizationName).toBe("Example Org");
    expect(body.data).not.toHaveProperty("email");
    expect(body.data).not.toHaveProperty("inviterName");
    expect(body.data).not.toHaveProperty("inviterEmail");
    expect(body.data).not.toHaveProperty("projectNames");
  });

  it.each([
    ["another account", { email: "other@example.com", emailVerified: true }],
    ["an unverified account with the invited address", { email: invite.email, emailVerified: false }],
  ])("names no project to %s", async (_who, user) => {
    auth.api.getSession.mockResolvedValue({ user });
    db.select.mockReset().mockReturnValue(selectRows([{ ...invite, selectedProjects: [PROJECT] }]));
    const response = await GET(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111"), context);
    expect((await response.json()).data).not.toHaveProperty("projectNames");
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it("never reveals whether the invited email has an account", async () => {
    const response = await GET(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111"), context);
    expect((await response.json()).data).not.toHaveProperty("hasAccount");
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it("marks a missing or used invitation INVITE_UNAVAILABLE so the page drops the token", async () => {
    db.select.mockReset().mockReturnValue(selectRows([]));
    const missing = await GET(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111"), context);
    expect(missing.status).toBe(404);
    expect((await missing.json()).code).toBe("INVITE_UNAVAILABLE");
    db.select.mockReset().mockReturnValue(selectRows([{ ...invite, status: "accepted" }]));
    const used = await GET(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111"), context);
    expect((await used.json()).code).toBe("INVITE_UNAVAILABLE");
  });

  it("rejects a used invitation", async () => {
    db.select.mockReset().mockReturnValue(selectRows([{ ...invite, status: "accepted" }]));
    expect((await GET(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111"), context)).status).toBe(400);
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it("flags a signed-in account that is not the invitee with a machine-readable code", async () => {
    getCurrentUser.mockResolvedValue({ id: "user-2", email: "someone-else@example.com" });
    const res = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("EMAIL_MISMATCH");
  });

  it.each([true, false])("says that the role can be on call only when the plan has it: %s", async (included) => {
    mockHasOnCall.mockResolvedValue(included);
    const response = await GET(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111"), context);
    expect((await response.json()).data.onCall).toBe(included);
    expect(mockHasOnCall).toHaveBeenCalledWith(invite.organizationId);
  });

  it("shows invite details to the verified invited account in cloud mode", async () => {
    auth.api.getSession.mockResolvedValue({ user: { email: invite.email, emailVerified: true } });
    const response = await GET(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111"), context);
    const body = await response.json();
    expect(body.data.email).toBe(invite.email);
    expect(body.data.inviterEmail).toBe(invite.inviterEmail);
  });

  it("shows invite details to the invited account in self-hosted mode even if unverified", async () => {
    (isCloudHosted as unknown as jest.Mock).mockReturnValue(false);
    auth.api.getSession.mockResolvedValue({ user: { email: invite.email, emailVerified: false } });
    const response = await GET(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111"), context);
    const body = await response.json();
    expect(body.data.email).toBe(invite.email);
    expect(body.data.inviterEmail).toBe(invite.inviterEmail);
  });

  it("names nobody to an unverified account on a self-hosted server that can send email", async () => {
    (isCloudHosted as unknown as jest.Mock).mockReturnValue(false);
    (isEmailConfigured as jest.Mock).mockReturnValueOnce(true);
    db.select.mockReset().mockReturnValue(selectRows([{ ...invite, email: "invited@harborgoods.io" }]));
    auth.api.getSession.mockResolvedValue({ user: { email: "invited@harborgoods.io", emailVerified: false } });
    const response = await GET(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111"), context);
    const { data } = await response.json();
    expect(data).not.toHaveProperty("inviterName");
    expect(data).not.toHaveProperty("projectNames");
  });

  it("rejects acceptance by an unverified account with the invited email in cloud mode", async () => {
    db.select.mockReturnValueOnce(selectRows([invite])).mockReturnValueOnce(selectRows([{ emailVerified: false }]));
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe("EMAIL_NOT_VERIFIED");
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("rejects an unverified account on a self-hosted server that can send email", async () => {
    (isCloudHosted as unknown as jest.Mock).mockReturnValue(false);
    (isEmailConfigured as jest.Mock).mockReturnValueOnce(true);
    const deliverable = { ...invite, email: "invited@acme.io" };
    getCurrentUser.mockResolvedValue({ id: "user-1", email: deliverable.email });
    db.select.mockReturnValueOnce(selectRows([deliverable])).mockReturnValueOnce(selectRows([{ emailVerified: false }]));
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe("EMAIL_NOT_VERIFIED");
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("skips the mailbox check on a self-hosted server with SMTP when the mailer never sends to that domain", async () => {
    (isCloudHosted as unknown as jest.Mock).mockReturnValue(false);
    (isEmailConfigured as jest.Mock).mockReturnValueOnce(true);
    const reserved = { ...invite, email: "invited@corp.test" };
    getCurrentUser.mockResolvedValue({ id: "user-1", email: reserved.email });
    db.select.mockReturnValueOnce(selectRows([reserved])).mockReturnValueOnce(selectRows([{ emailVerified: false }]));
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect((await response.json()).code).not.toBe("EMAIL_NOT_VERIFIED");
  });

  const trialRow = jest.fn();
  beforeEach(() => trialRow.mockReset().mockResolvedValue(undefined));

  function acceptance({ projectRows = [{ id: "22222222-2222-4222-8222-222222222222" }], sessionRows = [{ id: "session" }], claimRows = [{ id: invite.id }] } = {}) {
    (isCloudHosted as jest.Mock).mockReturnValue(false);
    auth.api.getSession.mockResolvedValue({ session: { token: "browser-token" }, user: { id: "user-1", banned: false } });
    db.select.mockReset().mockReturnValueOnce(selectRows([{ ...invite, role: "project_viewer" }]))
      .mockReturnValueOnce(selectRows([]));
    const claimWhere = jest.fn().mockReturnValue({ returning: jest.fn().mockResolvedValue(claimRows) });
    const sessionSet = jest.fn().mockReturnValue({ where: jest.fn().mockReturnValue({ returning: jest.fn().mockResolvedValue(sessionRows) }) });
    const insert = jest.fn().mockReturnValue({ values: jest.fn().mockReturnValue({ onConflictDoNothing: jest.fn().mockResolvedValue([]) }) });
    const tx = {
      select: jest.fn().mockReturnValueOnce(selectRows([{ id: "user-1" }])).mockReturnValueOnce(selectRows([{ role: "org_admin" }])).mockReturnValue(selectRows(projectRows)), insert,
      execute: jest.fn().mockResolvedValue([{ value: "0" }]),
      query: { executionEntitlements: { findFirst: trialRow } },
      update: jest.fn().mockReturnValueOnce({ set: jest.fn().mockReturnValue({ where: claimWhere }) })
        .mockReturnValue({ set: sessionSet }),
    };
    db.transaction.mockImplementation(async cb => cb(tx));
    return { tx, sessionSet, claimWhere };
  }

  it("denies cloud acceptance without a paid plan once the Free team cap is reached", async () => {
    const { tx } = acceptance();
    (isCloudHosted as jest.Mock).mockReturnValue(true);
    db.select.mockReset().mockReturnValueOnce(selectRows([{ ...invite, role: "project_viewer" }]))
      .mockReturnValueOnce(selectRows([{ emailVerified: true }])).mockReturnValueOnce(selectRows([]));
    tx.select.mockReset()
      .mockReturnValueOnce(selectRows([{ id: "user-1" }]))
      .mockReturnValueOnce(selectRows([{ subscriptionPlan: null }]))
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([{ maxTeamMembers: 1 }]))
      .mockReturnValueOnce(selectRows([{ count: 1 }]));
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect(response.status).toBe(402);
    expect(tx.select).toHaveBeenCalledTimes(5);
    expect(tx.update).not.toHaveBeenCalled();
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it("denies cloud acceptance on an unlimited plan in cloud mode", async () => {
    const { tx } = acceptance();
    (isCloudHosted as jest.Mock).mockReturnValue(true);
    db.select.mockReset().mockReturnValueOnce(selectRows([{ ...invite, role: "project_viewer" }]))
      .mockReturnValueOnce(selectRows([{ emailVerified: true }])).mockReturnValueOnce(selectRows([]));
    tx.select.mockReset()
      .mockReturnValueOnce(selectRows([{ id: "user-1" }]))
      .mockReturnValueOnce(selectRows([{ subscriptionPlan: "unlimited" }]))
      .mockReturnValueOnce(selectRows([]));
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect(response.status).toBe(402);
    expect(tx.select).toHaveBeenCalledTimes(3);
    expect(tx.update).not.toHaveBeenCalled();
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it("denies acceptance after a downgrade without consuming the pending invitation", async () => {
    const { tx } = acceptance();
    (isCloudHosted as jest.Mock).mockReturnValue(true);
    getCurrentUser.mockResolvedValue({ id: "user-1", email: invite.email, emailVerified: true });
    db.select.mockReset().mockReturnValueOnce(selectRows([{ ...invite, role: "project_viewer" }])).mockReturnValueOnce(selectRows([{ emailVerified: true }])).mockReturnValueOnce(selectRows([]));
    tx.select.mockReset()
      .mockReturnValueOnce(selectRows([{ id: "user-1" }]))
      .mockReturnValueOnce(selectRows([{ subscriptionPlan: "plus", polarCustomerId: "cus", subscriptionStatus: "active", subscriptionEndsAt: null }]))
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([{ max: 2 }]))
      .mockReturnValueOnce(selectRows([{ count: 2 }]));
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect(response.status).toBe(402);
    expect(tx.update).not.toHaveBeenCalled();
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it.each([
    [30, 402],
    [31, null],
  ])("caps Pro acceptance at purchased seats (%s seats, 30 members)", async (memberUnits, status) => {
    const { tx } = acceptance();
    (isCloudHosted as jest.Mock).mockReturnValue(true);
    getCurrentUser.mockResolvedValue({ id: "user-1", email: invite.email, emailVerified: true });
    db.select.mockReset().mockReturnValueOnce(selectRows([{ ...invite, role: "project_viewer" }])).mockReturnValueOnce(selectRows([{ emailVerified: true }])).mockReturnValueOnce(selectRows([]));
    tx.select.mockReset()
      .mockReturnValueOnce(selectRows([{ id: "user-1" }]))
      .mockReturnValueOnce(selectRows([{ subscriptionPlan: "pro", polarCustomerId: "cus", subscriptionStatus: "active", subscriptionEndsAt: null, memberUnits }]))
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([{ max: 25 }]))
      .mockReturnValueOnce(selectRows([{ count: 30 }]))
      .mockReturnValue(selectRows([{ role: "org_admin" }]));
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    if (status) expect(response.status).toBe(status);
    else expect(tx.update).toHaveBeenCalled(); // past the member cap: the invitation is claimed
  });

  it.each([
    ["unpaid", null],
    ["canceled", new Date(Date.now() - 86_400_000)],
  ])("ignores a lapsed %s paid plan when applying the member cap", async (status, endsAt) => {
    const { tx } = acceptance();
    (isCloudHosted as jest.Mock).mockReturnValue(true);
    db.select.mockReset().mockReturnValueOnce(selectRows([{ ...invite, role: "project_viewer" }]))
      .mockReturnValueOnce(selectRows([{ emailVerified: true }])).mockReturnValueOnce(selectRows([]));
    tx.select.mockReset()
      .mockReturnValueOnce(selectRows([{ id: "user-1" }]))
      .mockReturnValueOnce(selectRows([{ subscriptionPlan: "plus", polarCustomerId: "cus", subscriptionStatus: status, subscriptionEndsAt: endsAt }]))
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([{ maxTeamMembers: 1 }]))
      .mockReturnValueOnce(selectRows([{ count: 1 }]))
      .mockReturnValue(selectRows([{ id: "22222222-2222-4222-8222-222222222222" }]));
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect(response.status).toBe(402);
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it.each([
    ["admits a member while the trial team has room", 2, 200],
    ["refuses once the trial team cap is reached", 3, 402],
  ])("an organization on a free trial %s", async (_label, count, status) => {
    const { tx } = acceptance();
    (isCloudHosted as jest.Mock).mockReturnValue(true);
    (isPolarEnabled as jest.Mock).mockReturnValue(true);
    trialRow.mockResolvedValue({ organizationId: "org-1", expiresAt: new Date(Date.now() + 86_400_000), maxTeamMembers: 3 });
    db.select.mockReset().mockReturnValueOnce(selectRows([{ ...invite, role: "project_viewer" }]))
      .mockReturnValueOnce(selectRows([{ emailVerified: true }])).mockReturnValueOnce(selectRows([]));
    tx.select.mockReset()
      .mockReturnValueOnce(selectRows([{ id: "user-1" }]))
      .mockReturnValueOnce(selectRows([{ subscriptionPlan: null }]))
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([{ count }]))
      .mockReturnValueOnce(selectRows([{ role: "org_admin" }]))
      .mockReturnValue(selectRows([{ id: "22222222-2222-4222-8222-222222222222" }]));
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect(response.status).toBe(status);
  });

  it("skips plan limits in cloud mode when Polar billing is not enabled", async () => {
    const { tx } = acceptance();
    (isCloudHosted as jest.Mock).mockReturnValue(true);
    (isPolarEnabled as jest.Mock).mockReturnValue(false);
    db.select.mockReset().mockReturnValueOnce(selectRows([{ ...invite, role: "project_viewer" }]))
      .mockReturnValueOnce(selectRows([{ emailVerified: true }])).mockReturnValueOnce(selectRows([]));
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect(response.status).toBe(200);
    expect(tx.insert).toHaveBeenCalled();
  });

  it("allows an unverified self-hosted account to accept and select the organization atomically", async () => {
    const { sessionSet, claimWhere } = acceptance();
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect(response.status).toBe(200);
    expect(sessionSet).toHaveBeenCalledWith({ activeOrganizationId: "org-1", activeProjectId: "22222222-2222-4222-8222-222222222222" });
    const claim = new PgDialect().sqlToQuery(claimWhere.mock.calls[0][0]);
    expect(claim.sql).toContain('"invitation"."status" =');
    expect(claim.sql).toContain('"invitation"."expires_at" >');
    expect(claim.params).toContain("pending");
    expect(db.update).not.toHaveBeenCalled();
  });

  it("clears an unrelated project when the invited organization has no project", async () => {
    const { sessionSet } = acceptance({ projectRows: [] });
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect(response.status).toBe(200);
    expect(sessionSet).toHaveBeenCalledWith({ activeOrganizationId: "org-1", activeProjectId: null });
  });

  it("rolls back acceptance when the authenticated session no longer exists", async () => {
    acceptance({ sessionRows: [] });
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect(response.status).toBe(401);
    await expect(db.transaction.mock.results[0].value).rejects.toThrow("INVITE_SESSION_CHANGED");
    expect(db.update).not.toHaveBeenCalled();
  });

  it("rejects a concurrent acceptance or cancellation before changing memberships or session", async () => {
    const { tx, sessionSet } = acceptance({ claimRows: [] });
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect(response.status).toBe(400);
    expect(tx.insert).not.toHaveBeenCalled();
    expect(sessionSet).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
    await expect(db.transaction.mock.results[0].value).rejects.toThrow("INVITE_ALREADY_USED");
  });

  it.each([[[]], [[{ role: "project_editor" }]]])("refuses an invitation whose inviter was removed or demoted (%j)", async inviterRows => {
    const { tx, sessionSet } = acceptance();
    tx.select.mockReset().mockReturnValueOnce(selectRows([{ id: "user-1" }])).mockReturnValueOnce(selectRows(inviterRows));
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect(response.status).toBe(400);
    expect(tx.update).not.toHaveBeenCalled();
    expect(tx.insert).not.toHaveBeenCalled();
    expect(sessionSet).not.toHaveBeenCalled();
  });

  it("refuses a platform administrator with the generic error and grants nothing", async () => {
    const { tx, sessionSet } = acceptance();
    tx.select.mockReset().mockReturnValueOnce(selectRows([{ id: "user-1", role: "super_admin" }]));
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("Invitation has expired, been used or cancelled");
    expect(tx.update).not.toHaveBeenCalled();
    expect(tx.insert).not.toHaveBeenCalled();
    expect(sessionSet).not.toHaveBeenCalled();
  });

  it("refuses acceptance when the organization became pending inside the acceptance transaction", async () => {
    const { tx } = acceptance();
    (readOrgPendingOn as jest.Mock).mockResolvedValueOnce(true);
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect(response.status).toBe(403);
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it("allows an account owner to join an invited project without replacing ownership or touching their original organization", async () => {
    const { tx, sessionSet } = acceptance();
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect(response.status).toBe(200);
    expect(tx.insert).toHaveBeenCalled();
    expect(sessionSet).toHaveBeenCalledWith({ activeOrganizationId: "org-1", activeProjectId: "22222222-2222-4222-8222-222222222222" });
    expect(db.update).not.toHaveBeenCalled();
  });

  it("adds the membership and switches the session for an existing user who belongs to another organization", async () => {
    const { tx, sessionSet } = acceptance();
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect(response.status).toBe(200);
    expect(tx.insert.mock.results[0].value.values).toHaveBeenCalledWith(expect.objectContaining({ userId: "user-1", organizationId: "org-1" }));
    expect(sessionSet).toHaveBeenCalledWith(expect.objectContaining({ activeOrganizationId: "org-1" }));
  });

  it("accepts a verified cloud account's assigned project and scopes membership to the invited team", async () => {
    const { tx, sessionSet } = acceptance();
    (isCloudHosted as jest.Mock).mockReturnValue(true);
    db.select.mockReset().mockReturnValueOnce(selectRows([{ ...invite, selectedProjects: ["22222222-2222-4222-8222-222222222222"] }]))
      .mockReturnValueOnce(selectRows([{ emailVerified: true }])).mockReturnValueOnce(selectRows([]));
    tx.select.mockReset()
      .mockReturnValueOnce(selectRows([{ id: "user-1" }]))
      .mockReturnValueOnce(selectRows([{ subscriptionPlan: "pro", polarCustomerId: "cus", subscriptionStatus: "active", subscriptionEndsAt: null }]))
      .mockReturnValueOnce(selectRows([]))
      .mockReturnValueOnce(selectRows([{ max: 10 }]))
      .mockReturnValueOnce(selectRows([{ count: 1 }]))
      .mockReturnValueOnce(selectRows([{ role: "org_admin" }]))
      .mockReturnValueOnce(selectRows([])) // no project of another organization
      .mockReturnValue(selectRows([{ id: "22222222-2222-4222-8222-222222222222" }]));
    expect((await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context)).status).toBe(200);
    const values = tx.insert.mock.results[0].value.values;
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ userId: "user-1", organizationId: "org-1", role: "project_editor" }));
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ userId: "user-1", projectId: "22222222-2222-4222-8222-222222222222", role: "project_editor" }));
    expect(sessionSet).toHaveBeenCalledWith({ activeOrganizationId: "org-1", activeProjectId: "22222222-2222-4222-8222-222222222222" });
    // Recorded with the membership: same transaction, and a failed record rolls the acceptance back.
    expect(logAuditEvent).toHaveBeenCalledTimes(1);
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      userId: "user-1", organizationId: "org-1", action: "member_joined",
      metadata: { role: "project_editor", invitationId: "11111111-1111-4111-8111-111111111111", projectIds: ["22222222-2222-4222-8222-222222222222"] },
    }), tx, { strict: true });
  });

  it("rolls back a project invitation if its assigned project is no longer in the target scope", async () => {
    const { tx, sessionSet } = acceptance({ projectRows: [] });
    db.select.mockReset().mockReturnValueOnce(selectRows([{ ...invite, selectedProjects: ["foreign-project"] }]))
      .mockReturnValueOnce(selectRows([]));
    expect((await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context)).status).toBe(400);
    await expect(db.transaction.mock.results[0].value).rejects.toThrow("INVITE_PROJECT_SCOPE_MISMATCH");
    expect(sessionSet).not.toHaveBeenCalled();
    expect(tx.insert).toHaveBeenCalledTimes(1);
  });

  it.each(["org_owner", "super_admin"])("rejects a stored invitation granting %s", async role => {
    acceptance();
    db.select.mockReset().mockReturnValueOnce(selectRows([{ ...invite, role }])).mockReturnValueOnce(selectRows([]));
    expect((await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context)).status).toBe(400);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("requires an interactive session before consuming an invitation", async () => {
    acceptance();
    auth.api.getSession.mockResolvedValue(null);
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect(response.status).toBe(401);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("returns 403 when the caller is authenticated but no longer permitted", async () => {
    acceptance();
    requireUserAuthContext.mockRejectedValue(new AuthError("No access", 403));
    const response = await POST(new NextRequest("http://localhost/api/invite/11111111-1111-4111-8111-111111111111", { method: "POST" }), context);
    expect(response.status).toBe(403);
    expect(db.transaction).not.toHaveBeenCalled();
  });
});
