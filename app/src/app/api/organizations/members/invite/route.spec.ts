/** @jest-environment node */
jest.mock("@/lib/deletion/org-state");
import { NextRequest } from "next/server";
import { PgDialect } from "drizzle-orm/pg-core";
import { POST } from "./route";
import { getRedisConnection } from "@/lib/queue";
import { requireUserAuthContext } from "@/lib/auth-context";
import { PUT as updateMember, DELETE as removeMember } from "../[memberId]/route";
import { GET as listMembers } from "../route";
import { DELETE as cancelInvite, POST as resendInvite } from "./[invitationId]/route";
import { GET as orgStats } from "../../stats/route";
import { GET as orgInvites } from "../../invitations/route";
import { GET as orgDetail, PUT as orgUpdate, DELETE as orgDelete } from "../../[id]/route";
import { POST as createProject } from "../../../projects/route";
import { GET as billingCurrent } from "../../../billing/current/route";
import { GET as billingUsage } from "../../../billing/usage/route";
import { GET as billingSettings, PATCH as updateBillingSettings } from "../../../billing/settings/route";
import { GET as billingNotifications } from "../../../billing/notifications/route";
import { db } from "@/utils/db";
import { checkTeamMemberLimit } from "@/lib/middleware/plan-enforcement";
import { getUserOrgRole } from "@/lib/rbac/middleware";
import { isUndeliverableRecipient } from "@/lib/email-recipient-policy";
import { renderOrganizationInvitationEmail } from "@/lib/email-renderer";
jest.mock("@/lib/email-recipient-policy", () => ({ isUndeliverableRecipient: jest.fn(() => false) }));
jest.mock("@/utils/db", () => ({ db: { select: jest.fn(), insert: jest.fn(), update: jest.fn(), transaction: jest.fn(), query: { organization: { findFirst: jest.fn(async () => ({ name: "Host team" })) }, user: { findFirst: jest.fn(async () => ({ name: "Priya", email: "priya@acme.io" })) } } } }));
jest.mock("@/lib/auth-context", () => ({ requireUserAuthContext: jest.fn(async () => ({ userId: "inviter", organizationId: "host" })), isAuthError: jest.fn(() => false) }));
jest.mock("@/lib/rbac/middleware", () => ({ getUserOrgRole: jest.fn() }));
jest.mock("@/lib/queue", () => ({ getRedisConnection: jest.fn(async () => null) }));
jest.mock("@/lib/email-service", () => ({ EmailService: { getInstance: jest.fn(() => ({ sendEmail: jest.fn(async () => ({ success: true })) })) } }));
jest.mock("@/lib/on-call/plan", () => ({ hasOnCall: jest.fn(async () => true) }));
jest.mock("@/lib/email-renderer", () => ({ renderOrganizationInvitationEmail: jest.fn(async () => ({ subject: "Invitation", text: "", html: "" })) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/middleware/plan-enforcement", () => ({ checkTeamMemberLimit: jest.fn(async () => ({ allowed: true })) }));

const HOST_PROJECT = "11111111-1111-4111-8111-111111111111";
const mockSelect = db.select as jest.Mock;
const mockInsert = db.insert as jest.Mock;
const mockUpdate = db.update as jest.Mock;
const expireWhere = jest.fn();
const values = jest.fn();
function rows(data: unknown[]) {
  return { from: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), limit: jest.fn().mockResolvedValue(data),
    then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(data).then(resolve) };
}
function request(role = "project_editor", selectedProjects = [HOST_PROJECT]) {
  return new NextRequest("https://app.supercheck.io/api/organizations/members/invite", { method: "POST", body: JSON.stringify({ email: "owner@example.com", role, selectedProjects }) });
}
beforeEach(() => {
  jest.clearAllMocks(); mockSelect.mockReset();
  (getUserOrgRole as jest.Mock).mockResolvedValue("org_owner");
  (getRedisConnection as jest.Mock).mockResolvedValue({ eval: jest.fn(async () => 0), zrem: jest.fn(async () => 1) });
  mockSelect.mockReturnValueOnce(rows([{ id: "own-org-owner", role: "user", email: "owner@example.com" }]))
    .mockReturnValueOnce(rows([])).mockReturnValueOnce(rows([])).mockReturnValueOnce(rows([{ id: HOST_PROJECT, name: "Project" }]));
  values.mockReturnValue({ returning: jest.fn(async () => [{ id: "invite", email: "owner@example.com", role: "project_editor", expiresAt: new Date() }]) });
  mockInsert.mockReturnValue({ values });
  mockUpdate.mockReturnValue({ set: jest.fn(() => ({ where: expireWhere })) });
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());
it("invites an existing account owner into the host's project with only the requested role", async () => {
  const response = await POST(request());
  expect(response.status).toBe(200);
  expect(values).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "host", role: "project_editor", selectedProjects: [HOST_PROJECT] }));
  // Project validation is bound to the host rather than the invitee's home.
  const where = mockSelect.mock.results[3].value.where.mock.calls[0][0];
  expect(new PgDialect().sqlToQuery(where).params).toContain("host");
  expect(renderOrganizationInvitationEmail).toHaveBeenCalledWith(expect.objectContaining({
    projectNames: ["Project"], inviterName: "Priya", inviterEmail: "priya@acme.io", expiresAt: values.mock.calls[0][0].expiresAt, onCall: true,
  }));
});
it("builds an absolute invite link even when NEXT_PUBLIC_APP_URL is unset (never 'undefined/invite/...')", async () => {
  const prev = { a: process.env.NEXT_PUBLIC_APP_URL, b: process.env.APP_URL, c: process.env.BETTER_AUTH_URL };
  delete process.env.NEXT_PUBLIC_APP_URL;
  delete process.env.APP_URL;
  process.env.BETTER_AUTH_URL = "https://auth.example.com";
  try {
    expect((await POST(request())).status).toBe(200);
    const { inviteUrl } = (renderOrganizationInvitationEmail as jest.Mock).mock.calls.at(-1)[0];
    expect(inviteUrl).toMatch(/^https:\/\/auth\.example\.com\/invite\/[^/]+$/);
  } finally {
    for (const [key, value] of [["NEXT_PUBLIC_APP_URL", prev.a], ["APP_URL", prev.b], ["BETTER_AUTH_URL", prev.c]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
it("rejects a malformed project id with 400 before any database access", async () => {
  mockSelect.mockReset();
  const response = await POST(request("project_editor", ["zzz"]));
  expect(response.status).toBe(400);
  expect((await response.json()).error).toBe("Invalid project id");
  expect(mockSelect).not.toHaveBeenCalled();
  expect(mockInsert).not.toHaveBeenCalled();
});

it("treats a platform administrator email exactly like any other address", async () => {
  mockSelect.mockReset().mockReturnValueOnce(rows([{ id: "admin", role: "super_admin", email: "owner@example.com" }]))
    .mockReturnValueOnce(rows([])).mockReturnValueOnce(rows([])).mockReturnValueOnce(rows([{ id: HOST_PROJECT, name: "Project" }]));
  const response = await POST(request());
  expect(response.status).toBe(200);
  expect(values).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "host", email: "owner@example.com" }));
  expect(renderOrganizationInvitationEmail).toHaveBeenCalled();
});

it("refuses an undeliverable address before inserting an invitation or taking a rate-limit slot", async () => {
  const evalMock = jest.fn();
  (getRedisConnection as jest.Mock).mockResolvedValue({ eval: evalMock, zrem: jest.fn() });
  (isUndeliverableRecipient as jest.Mock).mockReturnValueOnce(true);
  const response = await POST(request());
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "This address cannot receive email" });
  expect(mockInsert).not.toHaveBeenCalled();
  expect(evalMock).not.toHaveBeenCalled();
});

it("fails closed with 503 when Redis never answers, and when it is not ready", async () => {
  jest.useFakeTimers();
  try {
    (getRedisConnection as jest.Mock).mockResolvedValue({ status: "ready", eval: jest.fn(() => new Promise(() => {})), zrem: jest.fn() });
    const pending = POST(request());
    await jest.advanceTimersByTimeAsync(2000);
    const hung = await pending;
    expect(hung.status).toBe(503);
    expect(hung.headers.get("Retry-After")).toBe("30");
  } finally {
    jest.useRealTimers();
  }
  const evalMock = jest.fn();
  mockSelect.mockReset()
    .mockReturnValueOnce(rows([{ id: "own-org-owner", role: "user", email: "owner@example.com" }]))
    .mockReturnValueOnce(rows([])).mockReturnValueOnce(rows([])).mockReturnValueOnce(rows([{ id: HOST_PROJECT, name: "Project" }]));
  (getRedisConnection as jest.Mock).mockResolvedValue({ status: "end", eval: evalMock, zrem: jest.fn() });
  expect((await POST(request())).status).toBe(503);
  expect(evalMock).not.toHaveBeenCalled();
});

it("rejects a foreign or archived project before creating the invitation", async () => {
  mockSelect.mockReset().mockReturnValueOnce(rows([])).mockReturnValueOnce(rows([])).mockReturnValueOnce(rows([]));
  expect((await POST(request())).status).toBe(400); expect(mockInsert).not.toHaveBeenCalled();
});
it.each(["org_owner", "super_admin"])("cannot grant the %s role via invitations", async role => {
  expect((await POST(request(role))).status).toBe(400); expect(mockInsert).not.toHaveBeenCalled();
});
it("requires explicit project assignments for editor invitations", async () => {
  expect((await POST(request("project_editor", []))).status).toBe(400); expect(mockInsert).not.toHaveBeenCalled();
});
it("prevents an invited editor from inviting members", async () => {
  (getUserOrgRole as jest.Mock).mockResolvedValue("project_editor");
  expect((await POST(request())).status).toBe(403); expect(mockInsert).not.toHaveBeenCalled();
});
it("prevents an org admin from granting another admin", async () => {
  (getUserOrgRole as jest.Mock).mockResolvedValue("org_admin");
  expect((await POST(request("org_admin", []))).status).toBe(403); expect(mockInsert).not.toHaveBeenCalled();
});

it("refuses to invite into an organization pending deletion (fresh database read) and writes nothing", async () => {
  const { isOrgPendingDeletion } = jest.requireMock("@/lib/deletion/org-state");
  isOrgPendingDeletion.mockResolvedValueOnce(true);
  const response = await POST(request());
  expect(response.status).toBe(403);
  expect((await response.json()).code).toBe("ORG_PENDING_DELETION");
  expect(isOrgPendingDeletion).toHaveBeenCalledWith("host", { fresh: true });
  expect(mockInsert).not.toHaveBeenCalled();
});

describe("seat limit", () => {
  function useTransaction(execute = jest.fn().mockResolvedValue([{ value: "0" }])) {
    (db.transaction as jest.Mock).mockImplementation((cb: (tx: unknown) => unknown) =>
      cb({ execute, select: mockSelect, insert: mockInsert, update: mockUpdate }));
    return execute;
  }

  it("counts members plus pending invitations on the transaction and rejects at the limit", async () => {
    useTransaction();
    (checkTeamMemberLimit as jest.Mock)
      .mockResolvedValueOnce({ allowed: true, limit: 3 })
      .mockResolvedValueOnce({ allowed: false, error: "Team member limit reached" });
    mockSelect.mockReturnValueOnce(rows([{ count: 2 }])).mockReturnValueOnce(rows([{ count: 1 }]));

    const response = await POST(request());

    expect(response.status).toBe(403);
    expect(checkTeamMemberLimit).toHaveBeenLastCalledWith("host", 3);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("creates the invitation on the transaction when under the limit", async () => {
    useTransaction();
    (checkTeamMemberLimit as jest.Mock).mockResolvedValueOnce({ allowed: true, limit: 5 });
    mockSelect.mockReturnValueOnce(rows([{ count: 1 }])).mockReturnValueOnce(rows([{ count: 1 }]));

    expect((await POST(request())).status).toBe(200);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "host", status: "pending" }));
  });

  it("answers 400 when a concurrent invite wins the unique index", async () => {
    useTransaction();
    values.mockReturnValue({ returning: jest.fn(async () => { throw Object.assign(new Error("duplicate"), { code: "23505" }); }) });
    expect((await POST(request())).status).toBe(400);
  });

  it("supersedes stale pending invitations for the address before inserting a new one", async () => {
    useTransaction();
    expect((await POST(request())).status).toBe(200);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(expireWhere).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.invocationCallOrder[0]).toBeLessThan(values.mock.invocationCallOrder[0]);
  });

  it("returns 503 with Retry-After when the lock times out", async () => {
    useTransaction(
      jest.fn()
        .mockResolvedValueOnce([{ value: "0" }])
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(Object.assign(new Error("t"), { code: "55P03" })),
    );
    (checkTeamMemberLimit as jest.Mock).mockResolvedValueOnce({ allowed: true, limit: 5 });

    const response = await POST(request());

    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("2");
    expect(mockInsert).not.toHaveBeenCalled();
  });
});

const memberParams = { params: Promise.resolve({ memberId: "victim" }) };
const inviteParams = { params: Promise.resolve({ invitationId: "invite" }) };
const orgParams = { params: Promise.resolve({ id: "other-org" }) };
it.each([
  ["invite member", () => POST(request())],
  ["change member roles", () => updateMember(request(), memberParams)],
  ["remove member", () => removeMember(request(), memberParams)],
  ["list members", () => listMembers()],
  ["cancel invite", () => cancelInvite(request(), inviteParams)],
  ["resend invite", () => resendInvite(request(), inviteParams)],
  ["organization statistics", () => orgStats()],
  ["organization invitations", () => orgInvites()],
  ["organization details", () => orgDetail(request(), orgParams)],
  ["rename organization", () => orgUpdate(request(), orgParams)],
  ["delete organization", () => orgDelete(request(), orgParams)],
  ["create another project", () => createProject(request())],
  ["billing totals", () => billingCurrent()],
  ["billing usage", () => billingUsage()],
  ["billing settings", () => billingSettings()],
  ["change billing settings", () => updateBillingSettings(request())],
  ["billing notifications", () => billingNotifications(request())],
])("project tokens cannot perform organization-wide %s even if the owner is an org_owner", async (_name, invoke) => {
  const { requireUserAuthContext } = jest.requireMock("@/lib/auth-context");
  requireUserAuthContext.mockResolvedValueOnce({ userId: "org-owner", organizationId: "host", projectId: "only-project-a", isCliAuth: true });
  const response = await (invoke as () => Promise<Response>)();
  expect(response.status).toBe(403);
  expect(mockSelect).not.toHaveBeenCalled();
  expect(mockInsert).not.toHaveBeenCalled();
  expect(db.transaction).not.toHaveBeenCalled();
  expect(getUserOrgRole).not.toHaveBeenCalled();
});

describe("accepted invitation quota", () => {
  const entries = new Map<string, number>();
  const redis = {
    eval: jest.fn(
      async (
        _script: string,
        _keys: number,
        _key: string,
        now: number,
        window: number,
        max: number,
        token: string,
      ) => {
        for (const [id, score] of entries)
          if (score <= now - window) entries.delete(id);
        if (entries.size >= max)
          return Math.max(1, Math.min(...entries.values()) + window - now);
        entries.set(token, now);
        return 0;
      },
    ),
    zrem: jest.fn(async (_key: string, token: string) =>
      Number(entries.delete(token)),
    ),
  };
  function validCandidate() {
    mockSelect
      .mockReset()
      .mockReturnValueOnce(rows([]))
      .mockReturnValueOnce(rows([]))
      .mockReturnValueOnce(rows([{ id: HOST_PROJECT, name: "Project" }]));
  }
  beforeEach(() => {
    entries.clear();
    (getUserOrgRole as jest.Mock).mockReset().mockResolvedValue("org_owner");
    (getRedisConnection as jest.Mock).mockResolvedValue(redis);
    (requireUserAuthContext as jest.Mock).mockReset().mockResolvedValue({
      userId: "inviter",
      organizationId: "host",
    });
    (checkTeamMemberLimit as jest.Mock)
      .mockReset()
      .mockResolvedValue({ allowed: true });
    validCandidate();
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  it.each([
    ["Redis is not configured", () => (getRedisConnection as jest.Mock).mockResolvedValue(null)],
    ["Redis errors", () => (getRedisConnection as jest.Mock).mockResolvedValue({ eval: jest.fn().mockRejectedValue(new Error("down")), zrem: jest.fn() })],
  ])("fails closed with 503 and Retry-After when %s", async (_label, breakRedis) => {
    breakRedis();
    const response = await POST(request());
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("30");
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("returns the schema validation message for an invalid role", async () => {
    const response = await POST(request("org_owner"));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Please select a valid role" });
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it.each(["invalid", "duplicate", "foreign-project", "unauthorized"])(
    "does not reserve quota for %s requests",
    async (reason) => {
      if (reason === "duplicate")
        mockSelect
          .mockReset()
          .mockReturnValueOnce(rows([]))
          .mockReturnValueOnce(rows([{ id: "pending" }]));
      if (reason === "foreign-project")
        mockSelect
          .mockReset()
          .mockReturnValueOnce(rows([]))
          .mockReturnValueOnce(rows([]))
          .mockReturnValueOnce(rows([]));
      if (reason === "unauthorized")
        (getUserOrgRole as jest.Mock).mockResolvedValue("project_editor");
      const response = await POST(
        reason === "invalid" ? request("org_owner") : request(),
      );
      expect(response.status).toBe(reason === "unauthorized" ? 403 : 400);
      expect(redis.eval).not.toHaveBeenCalled();
      expect(entries.size).toBe(0);
    },
  );

  it("counts distinct accepted invitations at the same millisecond and rejects the eleventh", async () => {
    jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    for (let i = 0; i < 10; i++) {
      validCandidate();
      expect((await POST(request())).status).toBe(200);
    }
    validCandidate();
    const response = await POST(request());
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("3600");
    expect(entries.size).toBe(10);
    expect(redis.zrem).not.toHaveBeenCalled();
  });

  it("releases reserved quota when the subscription seat limit rejects an invitation", async () => {
    (checkTeamMemberLimit as jest.Mock).mockResolvedValue({
      allowed: false,
      error: "Seat limit",
    });
    expect((await POST(request())).status).toBe(403);
    expect(redis.zrem).toHaveBeenCalledTimes(1);
    expect(entries.size).toBe(0);
  });

  it("releases reserved quota on insert failure", async () => {
    values.mockReturnValue({
      returning: jest.fn().mockRejectedValue(new Error("DB unavailable")),
    });
    expect((await POST(request())).status).toBe(500);
    expect(redis.zrem).toHaveBeenCalledTimes(1);
    expect(entries.size).toBe(0);
  });
});

it("returns 400, not 500, for a malformed JSON body", async () => {
  const bad = new NextRequest("https://app.supercheck.io/api/organizations/members/invite", { method: "POST", body: "{nope" });
  expect((await POST(bad)).status).toBe(400);
});

it("releases the reservation token when the limiter call fails", async () => {
  const zrem = jest.fn(async () => 1);
  (getRedisConnection as jest.Mock).mockResolvedValue({ status: "ready", eval: jest.fn().mockRejectedValue(new Error("x")), zrem });
  expect((await POST(request())).status).toBe(503);
  expect(zrem).toHaveBeenCalledWith(expect.stringContaining("invite:ratelimit"), expect.any(String));
});

it("answers 409 with its own code when the form was opened for another organization", async () => {
  const response = await POST(new NextRequest("https://app.supercheck.io/api/organizations/members/invite", {
    method: "POST", body: JSON.stringify({ organizationId: "other", email: "owner@example.com", role: "project_viewer", selectedProjects: [] }),
  }));
  expect(response.status).toBe(409);
  expect((await response.json()).code).toBe("organization_changed");
  expect(mockInsert).not.toHaveBeenCalled();
});
