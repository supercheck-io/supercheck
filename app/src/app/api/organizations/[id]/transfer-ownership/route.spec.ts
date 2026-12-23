/** @jest-environment node */
import { NextRequest } from "next/server";
jest.mock("@/lib/auth-context", () => ({
  requireUserAuthContext: jest.fn(),
  isAuthError: jest.fn((e: unknown) => e instanceof Error && e.message === "Authentication required"),
  authErrorStatus: jest.fn(() => 401),
}));
jest.mock("@/lib/rbac/middleware", () => ({ getUserOrgRole: jest.fn(), isImpersonatedSession: jest.fn(async () => false) }));
jest.mock("@/lib/session-security", () => ({ checkAdminRateLimit: jest.fn(async () => ({ allowed: true })) }));
jest.mock("@/lib/session-cache", () => ({ clearRequestCache: jest.fn() }));
jest.mock("@/utils/db", () => ({
  db: { select: jest.fn(() => ({ from: () => ({ where: () => ({ limit: async () => [{ name: "Acme Corp" }] }) }) })) },
}));
jest.mock("@/lib/deletion/reauth", () => ({
  isFreshSession: jest.fn(async () => true),
  reauthRequiredResponse: jest.fn(() => new Response(JSON.stringify({ code: "REAUTH_REQUIRED" }), { status: 403 })),
}));
jest.mock("@/lib/deletion/org-state", () => {
  class OrgPendingDeletionError extends Error {}
  return {
    OrgPendingDeletionError,
    isOrgPendingDeletion: jest.fn(async () => false),
    pendingDeletionResponse: () => new Response(JSON.stringify({ code: "ORG_PENDING_DELETION" }), { status: 403 }),
  };
});
jest.mock("@/lib/services/transfer-ownership", () => {
  class TransferOwnershipError extends Error {
    constructor(message: string, readonly status: number) { super(message); }
  }
  return { TransferOwnershipError, transferOwnership: jest.fn(), sendOwnershipTransferEmails: jest.fn(async () => undefined) };
});
import { requireUserAuthContext } from "@/lib/auth-context";
import { getUserOrgRole, isImpersonatedSession } from "@/lib/rbac/middleware";
import { checkAdminRateLimit } from "@/lib/session-security";
import { isFreshSession } from "@/lib/deletion/reauth";
import { OrgPendingDeletionError, isOrgPendingDeletion } from "@/lib/deletion/org-state";
import { TransferOwnershipError, sendOwnershipTransferEmails, transferOwnership } from "@/lib/services/transfer-ownership";
import { POST } from "./route";

const ORG_ID = "267cc333-3242-5fc2-821c-51a1a17b9580";
const MEMBER_ID = "367cc333-3242-5fc2-821c-51a1a17b9581";
const valid = { memberId: MEMBER_ID, confirmName: "Acme Corp" };
const post = (body: unknown = valid, { origin = "https://app.supercheck.io", id = ORG_ID } = {}) =>
  POST(
    new NextRequest(`https://app.supercheck.io/api/organizations/${id}/transfer-ownership`, { method: "POST", headers: { origin }, body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  );

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(requireUserAuthContext).mockResolvedValue({ userId: "owner", organizationId: ORG_ID, projectId: null, isCliAuth: false });
  (getUserOrgRole as jest.Mock).mockResolvedValue("org_owner");
  (transferOwnership as jest.Mock).mockResolvedValue({ organizationName: "Acme Corp" });
});

it("transfers to the chosen member, then emails both people", async () => {
  const response = await post();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ success: true, data: { newOwnerId: MEMBER_ID, yourRole: "org_admin" } });
  expect(transferOwnership).toHaveBeenCalledWith({ organizationId: ORG_ID, actorUserId: "owner", newOwnerUserId: MEMBER_ID });
  expect(sendOwnershipTransferEmails).toHaveBeenCalledWith({ organizationName: "Acme Corp" });
});

describe("refusals never reach the transfer", () => {
  afterEach(() => {
    expect(transferOwnership).not.toHaveBeenCalled();
    expect(sendOwnershipTransferEmails).not.toHaveBeenCalled();
  });

  it.each([
    ["no body", null],
    ["no member", { confirmName: "Acme Corp" }],
    ["a malformed member id", { ...valid, memberId: "nope" }],
    ["a different case in the name", { ...valid, confirmName: "acme corp" }],
    ["part of the name", { ...valid, confirmName: "Acme" }],
    ["an unknown field", { ...valid, role: "org_owner" }],
  ])("400 for %s", async (_label, body) => expect((await post(body)).status).toBe(400));

  it("403 for admins, other origins, CLI tokens and impersonated sessions", async () => {
    (getUserOrgRole as jest.Mock).mockResolvedValueOnce("org_admin");
    expect((await post()).status).toBe(403);
    expect((await post(valid, { origin: "https://foreign.example" })).status).toBe(403);
    jest.mocked(requireUserAuthContext).mockResolvedValueOnce({ userId: "owner", organizationId: ORG_ID, projectId: null, isCliAuth: true });
    expect((await post()).status).toBe(403);
    jest.mocked(isImpersonatedSession).mockResolvedValueOnce(true);
    expect((await post()).status).toBe(403);
  });

  it("404 for outsiders and malformed organization ids, so nothing reveals that it exists", async () => {
    (getUserOrgRole as jest.Mock).mockResolvedValueOnce(null);
    expect((await post()).status).toBe(404);
    expect((await post(valid, { id: "nope" })).status).toBe(404);
  });

  it("asks for a fresh sign-in, limits attempts, and refuses during a pending deletion", async () => {
    jest.mocked(isFreshSession).mockResolvedValueOnce(false);
    expect(await (await post()).json()).toMatchObject({ code: "REAUTH_REQUIRED" });
    (checkAdminRateLimit as jest.Mock).mockResolvedValueOnce({ allowed: false });
    expect((await post()).status).toBe(429);
    jest.mocked(isOrgPendingDeletion).mockResolvedValueOnce(true);
    expect(await (await post()).json()).toMatchObject({ code: "ORG_PENDING_DELETION" });
  });

  it("401 when signed out", async () => {
    jest.mocked(requireUserAuthContext).mockRejectedValueOnce(new Error("Authentication required"));
    expect((await post()).status).toBe(401);
  });
});

it("maps failures inside the transfer and sends no email", async () => {
  const log = jest.spyOn(console, "error").mockImplementation(() => {});
  const cases: Array<[unknown, number, string]> = [
    [new TransferOwnershipError("Member not found", 404), 404, "Member not found"],
    [new OrgPendingDeletionError(), 403, ""],
    [Object.assign(new Error("x"), { cause: { code: "55P03" } }), 409, "busy"],
    [new Error("relation secret_table"), 500, "Failed to transfer ownership"],
  ];
  for (const [error, status, message] of cases) {
    (transferOwnership as jest.Mock).mockRejectedValueOnce(error);
    const response = await post();
    expect(response.status).toBe(status);
    const text = await response.text();
    expect(text).toContain(message);
    expect(text).not.toContain("secret_table");
  }
  expect(sendOwnershipTransferEmails).not.toHaveBeenCalled();
  log.mockRestore();
});
