/** @jest-environment node */
jest.mock("@/lib/deletion/org-state");
import { NextRequest } from "next/server";
jest.mock("@/utils/db", () => ({ db: { select: jest.fn(), update: jest.fn(), query: { user: { findFirst: jest.fn(async () => ({ name: "Priya", email: "priya@acme.io" })) } } } }));
jest.mock("@/lib/rbac/middleware", () => ({ getUserOrgRole: jest.fn(async () => "org_owner") }));
jest.mock("@/lib/auth-context", () => ({ requireUserAuthContext: jest.fn(), isAuthError: jest.fn(() => false) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/queue", () => ({ getRedisConnection: jest.fn() }));
jest.mock("@/lib/middleware/plan-enforcement", () => ({ checkTeamMemberLimit: jest.fn() }));
jest.mock("@/lib/middleware/plan-limit-lock", () => ({ insertWithinPlanLimit: jest.fn() }));
jest.mock("@/lib/email-service", () => ({ EmailService: { getInstance: jest.fn() } }));
const mockHasOnCall = jest.fn(async () => false);
jest.mock("@/lib/on-call/plan", () => ({ hasOnCall: () => mockHasOnCall() }));
jest.mock("@/lib/email-renderer", () => ({ renderOrganizationInvitationEmail: jest.fn(async () => ({ subject: "s", text: "t", html: "h" })) }));
jest.mock("@/lib/email-recipient-policy", () => ({ isUndeliverableRecipient: jest.fn(() => false) }));
import { DELETE, POST } from "./route";
import { isUndeliverableRecipient } from "@/lib/email-recipient-policy";
import { insertWithinPlanLimit } from "@/lib/middleware/plan-limit-lock";
import { PgDialect } from "drizzle-orm/pg-core";
import { db } from "@/utils/db";
import { requireUserAuthContext } from "@/lib/auth-context";
import { getRedisConnection } from "@/lib/queue";
import { EmailService } from "@/lib/email-service";
import { renderOrganizationInvitationEmail } from "@/lib/email-renderer";

const ID = "93ce4a2e-7846-5b60-b753-1ab3563f0fce";
const ctx = { params: Promise.resolve({ invitationId: ID }) };
const req = (method: string) => new NextRequest(`http://localhost/api/organizations/members/invite/${ID}`, { method });
const invite = { id: ID, email: "i@example.com", role: "project_editor", status: "pending", expiresAt: new Date(Date.now() + 86400000), organizationId: "org-1", orgName: "Org", inviterId: "inviter-1", selectedProjects: ["11111111-1111-4111-8111-111111111111"] };

const evalMock = jest.fn();
const zremMock = jest.fn();
beforeEach(() => {
  jest.clearAllMocks();
  evalMock.mockReset().mockResolvedValue(0);
  zremMock.mockReset().mockResolvedValue(1);
  (getRedisConnection as jest.Mock).mockReset().mockResolvedValue({ eval: evalMock, zrem: zremMock });
  (requireUserAuthContext as jest.Mock).mockResolvedValue({ userId: "u1", organizationId: "org-1", isCliAuth: false });
  (db.select as jest.Mock)
    .mockReset()
    .mockReturnValueOnce({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [invite] }) }), where: () => ({ limit: async () => [invite] }) }) })
    .mockReturnValue({ from: () => ({ where: async () => [{ name: "Alpha" }] }) });
});

it("does not report a cancel as successful when the invitation was accepted meanwhile", async () => {
  const where = jest.fn(() => ({ returning: async () => [] }));
  (db.update as jest.Mock).mockReturnValue({ set: () => ({ where }) });
  expect((await DELETE(req("DELETE"), ctx)).status).toBe(409);
});

it.each([["rejected", 200], ["accepted", 400]])("clearing a %s invitation from the list answers %s", async (status, code) => {
  (db.select as jest.Mock).mockReset().mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [{ ...invite, status }] }) }) });
  (db.update as jest.Mock).mockReset().mockReturnValue({ set: () => ({ where: () => ({ returning: async () => [{ id: ID }] }) }) });
  expect((await DELETE(req("DELETE"), ctx)).status).toBe(code);
  expect(db.update).toHaveBeenCalledTimes(code === 200 ? 1 : 0);
});

it("does not resend a declined invitation", async () => {
  (db.select as jest.Mock).mockReset().mockReturnValue({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [{ ...invite, status: "rejected" }] }) }) }) });
  expect((await POST(req("POST"), ctx)).status).toBe(400);
  expect(evalMock).not.toHaveBeenCalled();
});

it("does not send an invitation that was cancelled while it was being sent again", async () => {
  const sendEmail = jest.fn(async () => ({ success: true }));
  (EmailService.getInstance as jest.Mock).mockReturnValue({ sendEmail });
  (db.select as jest.Mock).mockReset()
    .mockReturnValueOnce({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [invite] }) }) }) })
    .mockReturnValueOnce({ from: () => ({ where: async () => [{ name: "Alpha" }] }) })
    .mockReturnValue({ from: () => ({ where: async () => [] }) }); // no longer pending
  expect((await POST(req("POST"), ctx)).status).toBe(409);
  expect(sendEmail).not.toHaveBeenCalled();
  expect(zremMock).toHaveBeenCalled(); // and it does not count against the limit
});

it("keeps the project assignment text in a resent invitation email", async () => {
  (EmailService.getInstance as jest.Mock).mockReturnValue({ sendEmail: async () => ({ success: true }) });
  await POST(req("POST"), ctx);
  expect(renderOrganizationInvitationEmail).toHaveBeenCalledWith(expect.objectContaining({ projectNames: ["Alpha"], inviterName: "Priya", inviterEmail: "priya@acme.io", expiresAt: invite.expiresAt, onCall: false }));
});

it("names the person who invited them, and the new date once an expired invitation is extended", async () => {
  (db.select as jest.Mock).mockReset()
    .mockReturnValueOnce({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [{ ...invite, expiresAt: new Date(Date.now() - 1000) }] }) }) }) })
    .mockReturnValue({ from: () => ({ where: async () => [{ name: "Alpha" }] }) });
  (insertWithinPlanLimit as jest.Mock).mockResolvedValueOnce({ ok: true, row: true });
  (EmailService.getInstance as jest.Mock).mockReturnValue({ sendEmail: async () => ({ success: true }) });
  expect((await POST(req("POST"), ctx)).status).toBe(200);
  const { inviterName, expiresAt } = (renderOrganizationInvitationEmail as jest.Mock).mock.calls.at(-1)[0];
  expect(inviterName).toBe("Priya");
  expect(expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 86400000);
  const { where } = (db.query.user.findFirst as jest.Mock).mock.calls.at(-1)[0];
  expect(new PgDialect().sqlToQuery(where).params).toEqual(["inviter-1"]);
});

it("lets only an owner renew an expired Org Admin invitation; an org admin may still resend a live one", async () => {
  const { getUserOrgRole } = jest.requireMock("@/lib/rbac/middleware");
  const adminInvite = { ...invite, role: "org_admin", selectedProjects: null };
  const rows = (row: object) => (db.select as jest.Mock).mockReset()
    .mockReturnValue({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [row] }) }), where: async () => [row] }) });
  (EmailService.getInstance as jest.Mock).mockReturnValue({ sendEmail: async () => ({ success: true }) });
  (insertWithinPlanLimit as jest.Mock).mockResolvedValue({ ok: true });
  const expired = { ...adminInvite, expiresAt: new Date(Date.now() - 1000) };

  getUserOrgRole.mockResolvedValueOnce("org_admin");
  rows(expired);
  expect((await POST(req("POST"), ctx)).status).toBe(403);
  expect(insertWithinPlanLimit).not.toHaveBeenCalled();
  expect(evalMock).not.toHaveBeenCalled();

  getUserOrgRole.mockResolvedValueOnce("org_admin");
  rows(adminInvite);
  expect((await POST(req("POST"), ctx)).status).toBe(200);

  rows(expired);
  expect((await POST(req("POST"), ctx)).status).toBe(200);
  expect(insertWithinPlanLimit).toHaveBeenCalledTimes(1);
});

it("does not resend an invitation whose projects were all deleted, and says what to do", async () => {
  (db.select as jest.Mock).mockReset()
    .mockReturnValueOnce({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [{ ...invite, expiresAt: new Date(Date.now() - 1000) }] }) }) }) })
    .mockReturnValue({ from: () => ({ where: async () => [] }) });
  const sendEmail = jest.fn(async () => ({ success: true }));
  (EmailService.getInstance as jest.Mock).mockReturnValue({ sendEmail });
  const res = await POST(req("POST"), ctx);
  expect(res.status).toBe(400);
  expect((await res.json()).error).toBe("The projects in this invitation were deleted. Cancel it and invite this person again.");
  expect(sendEmail).not.toHaveBeenCalled();
  expect(insertWithinPlanLimit).not.toHaveBeenCalled(); // no seat reserved again
  expect(evalMock).not.toHaveBeenCalled();
});

it("reads the projects of an older invitation that stores them as JSON text", async () => {
  (db.select as jest.Mock).mockReset()
    .mockReturnValueOnce({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [{ ...invite, selectedProjects: JSON.stringify(invite.selectedProjects) }] }) }) }) })
    .mockReturnValue({ from: () => ({ where: async () => [{ name: "Alpha" }] }) });
  (EmailService.getInstance as jest.Mock).mockReturnValue({ sendEmail: async () => ({ success: true }) });
  expect((await POST(req("POST"), ctx)).status).toBe(200);
  expect(renderOrganizationInvitationEmail).toHaveBeenCalledWith(expect.objectContaining({ projectNames: ["Alpha"], inviterName: "Priya", inviterEmail: "priya@acme.io", expiresAt: invite.expiresAt }));
});

it("builds an absolute invite link even when NEXT_PUBLIC_APP_URL is unset (never 'undefined/invite/...')", async () => {
  const prev = { a: process.env.NEXT_PUBLIC_APP_URL, b: process.env.APP_URL, c: process.env.BETTER_AUTH_URL };
  delete process.env.NEXT_PUBLIC_APP_URL;
  delete process.env.APP_URL;
  process.env.BETTER_AUTH_URL = "https://auth.example.com/";
  try {
    (EmailService.getInstance as jest.Mock).mockReturnValue({ sendEmail: async () => ({ success: true }) });
    await POST(req("POST"), ctx);
    const { inviteUrl } = (renderOrganizationInvitationEmail as jest.Mock).mock.calls.at(-1)[0];
    expect(inviteUrl).toMatch(/^https:\/\/auth\.example\.com\/invite\/[^/]+$/);
  } finally {
    for (const [key, value] of [["NEXT_PUBLIC_APP_URL", prev.a], ["APP_URL", prev.b], ["BETTER_AUTH_URL", prev.c]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

it("does not consume the resend rate limit for an invitation that cannot be resent", async () => {
  (db.select as jest.Mock).mockReset().mockReturnValueOnce({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [{ ...invite, status: "accepted" }] }) }) }) });
  expect((await POST(req("POST"), ctx)).status).toBe(400);
  expect(evalMock).not.toHaveBeenCalled();
});

it("fails closed with 503 and sends no email when the limiter is unavailable", async () => {
  (getRedisConnection as jest.Mock).mockResolvedValue(null);
  const sendEmail = jest.fn();
  (EmailService.getInstance as jest.Mock).mockReturnValue({ sendEmail });
  const res = await POST(req("POST"), ctx);
  expect(res.status).toBe(503);
  expect(res.headers.get("Retry-After")).toBe("30");
  expect(sendEmail).not.toHaveBeenCalled();
});

it("releases the reservation when the limiter times out, so a late eval cannot leave a counted slot", async () => {
  evalMock.mockRejectedValue(new Error("timed out"));
  const sendEmail = jest.fn();
  (EmailService.getInstance as jest.Mock).mockReturnValue({ sendEmail });
  expect((await POST(req("POST"), ctx)).status).toBe(503);
  await new Promise((r) => setImmediate(r));
  expect(zremMock).toHaveBeenCalledWith(expect.stringContaining("resend"), evalMock.mock.calls[0][6]);
  expect(sendEmail).not.toHaveBeenCalled();
});

it("queues the timeout release even when the redis client is not ready, so it runs after the re-sent eval", async () => {
  (getRedisConnection as jest.Mock).mockResolvedValue({ status: "reconnecting", eval: evalMock, zrem: zremMock });
  expect((await POST(req("POST"), ctx)).status).toBe(503);
  await new Promise((r) => setImmediate(r));
  expect(zremMock).toHaveBeenCalledTimes(1);
});

it("answers 429 with Retry-After once the resend limit is reached, using a unique member per resend", async () => {
  (EmailService.getInstance as jest.Mock).mockReturnValue({ sendEmail: async () => ({ success: true }) });
  await POST(req("POST"), ctx);
  (db.select as jest.Mock).mockReset().mockReturnValue({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [invite] }) }), where: () => ({ limit: async () => [invite] }) }) });
  evalMock.mockResolvedValue(90_000);
  const sendEmail = jest.fn();
  (EmailService.getInstance as jest.Mock).mockReturnValue({ sendEmail });
  const res = await POST(req("POST"), ctx);
  expect(res.status).toBe(429);
  expect(res.headers.get("Retry-After")).toBe("90");
  expect(sendEmail).not.toHaveBeenCalled();
  const tokens = evalMock.mock.calls.map((c) => c[6]);
  expect(new Set(tokens).size).toBe(tokens.length);
});

describe("resend slot is released when no email goes out", () => {
  const reservedToken = () => evalMock.mock.calls[0][6];
  it("after a failed email send", async () => {
    (EmailService.getInstance as jest.Mock).mockReturnValue({ sendEmail: async () => ({ success: false, error: "x" }) });
    expect((await POST(req("POST"), ctx)).status).toBe(500);
    expect(zremMock).toHaveBeenCalledWith(expect.stringContaining("resend"), reservedToken());
  });
  it.each([[{ ok: false, busy: true }, 503], [{ ok: false, check: { error: "full" } }, 403]])("after the seat check refuses an expired invitation (%j)", async (result, status) => {
    (db.select as jest.Mock).mockReset().mockReturnValue({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [{ ...invite, expiresAt: new Date(Date.now() - 1000) }] }) }), where: async () => [{ name: "Alpha" }] }) });
    (insertWithinPlanLimit as jest.Mock).mockResolvedValue(result);
    const sendEmail = jest.fn();
    (EmailService.getInstance as jest.Mock).mockReturnValue({ sendEmail });
    expect((await POST(req("POST"), ctx)).status).toBe(status);
    expect(zremMock).toHaveBeenCalledWith(expect.stringContaining("resend"), reservedToken());
    expect(sendEmail).not.toHaveBeenCalled();
  });
  it("when rendering the email throws unexpectedly", async () => {
    (renderOrganizationInvitationEmail as jest.Mock).mockRejectedValueOnce(new Error("render failed"));
    const sendEmail = jest.fn();
    (EmailService.getInstance as jest.Mock).mockReturnValue({ sendEmail });
    expect((await POST(req("POST"), ctx)).status).toBe(500);
    expect(zremMock).toHaveBeenCalledWith(expect.stringContaining("resend"), reservedToken());
    expect(sendEmail).not.toHaveBeenCalled();
  });
  it("not when sendEmail throws, since the provider may have accepted the message", async () => {
    (EmailService.getInstance as jest.Mock).mockReturnValue({ sendEmail: async () => { throw new Error("socket hang up"); } });
    expect((await POST(req("POST"), ctx)).status).toBe(500);
    expect(zremMock).not.toHaveBeenCalled();
  });
  it("but keeps the slot after a successful send", async () => {
    (EmailService.getInstance as jest.Mock).mockReturnValue({ sendEmail: async () => ({ success: true }) });
    await POST(req("POST"), ctx);
    expect(zremMock).not.toHaveBeenCalled();
  });
});

it("refuses an undeliverable address before reviving the invite, reserving a seat or using the rate limit", async () => {
  const zadd = jest.fn();
  (getRedisConnection as jest.Mock).mockResolvedValueOnce({ zremrangebyscore: jest.fn(), zcard: async () => 0, zadd, expire: jest.fn() });
  (db.select as jest.Mock).mockReset().mockReturnValueOnce({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [{ ...invite, expiresAt: new Date(Date.now() - 86400000) }] }) }) }) });
  (isUndeliverableRecipient as jest.Mock).mockReturnValueOnce(true);
  const res = await POST(req("POST"), ctx);
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: "This address cannot receive email" });
  expect(insertWithinPlanLimit).not.toHaveBeenCalled();
  expect(db.update).not.toHaveBeenCalled();
  expect(zadd).not.toHaveBeenCalled();
});
