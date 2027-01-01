/** @jest-environment node */
const mockSession = jest.fn();
jest.mock("@/lib/session-cache", () => ({ getCachedAuthSession: () => mockSession() }));
const mockFlags = { impersonated: false, fresh: true, allowed: true };
const mockUser = jest.fn();
jest.mock("@/utils/db", () => ({ db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => mockUser() }) }) }) } }));
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
jest.mock("@/lib/rbac/middleware", () => ({ isImpersonatedSession: async () => mockFlags.impersonated }));
jest.mock("@/lib/deletion/reauth", () => ({
  isFreshSession: async () => mockFlags.fresh,
  reauthRequiredResponse: () => Response.json({ code: "reauth_required" }, { status: 403 }),
}));
jest.mock("@/lib/session-security", () => ({ checkAdminRateLimit: async () => ({ allowed: mockFlags.allowed }) }));
jest.mock("@/lib/deletion/organization", () => ({ soleMemberOrganizations: async () => [{ id: "o1", name: "Solo" }] }));
const mockSoleOwned = jest.fn();
const mockDelete = jest.fn();
jest.mock("@/lib/deletion/user-account", () => ({ soleOwnedOrganization: () => mockSoleOwned(), deleteUserAccount: (input: unknown) => mockDelete(input) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));

import { NextRequest } from "next/server";
import { DELETE, GET } from "./route";

const ORG = "0199aaaa-7460-7139-b3b8-920f69f95082";
const remove = (body: unknown = {}, headers = {}) =>
  DELETE(new NextRequest("http://localhost/api/me/account", { method: "DELETE", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }));

beforeEach(() => {
  Object.assign(mockFlags, { impersonated: false, fresh: true, allowed: true });
  mockUser.mockReset().mockReturnValue([{ role: "user", twoFactorEnabled: false }]);
  mockSession.mockResolvedValue({ user: { id: "me", email: "me@example.com" } });
  mockSoleOwned.mockResolvedValue(null);
  mockDelete.mockReset().mockResolvedValue({ ok: true });
});

it("shows what goes with the account and what stops it", async () => {
  expect(await (await GET()).json()).toEqual({ email: "me@example.com", organizations: [{ id: "o1", name: "Solo" }], blocked: null });
  mockSoleOwned.mockResolvedValue({ id: "o2", name: "Team" });
  expect((await (await GET()).json()).blocked).toContain("only owner of Team");
});

it("says that a super admin has to give up the role first, also without two-factor", async () => {
  mockUser.mockReturnValue([{ role: "super_admin", twoFactorEnabled: false }]);
  expect((await (await GET()).json()).blocked).toContain("Remove its super admin role first");
});

it("is not there on a self-hosted server", async () => {
  const environment = jest.replaceProperty(process, "env", { ...process.env, SELF_HOSTED: "true" });
  expect((await GET()).status).toBe(404);
  expect((await remove()).status).toBe(404);
  expect(mockDelete).not.toHaveBeenCalled();
  environment.restore();
});

it("deletes only the signed-in person, with the organizations they confirmed", async () => {
  expect((await remove({ confirmDeleteOrganizationIds: [ORG] })).status).toBe(200);
  expect(mockDelete).toHaveBeenCalledWith(expect.objectContaining({ userId: "me", actorUserId: "me", confirmedOrganizationIds: [ORG] }));
  expect((await remove({ userId: "someone-else" })).status).toBe(400);
  expect(mockDelete).toHaveBeenCalledTimes(1);
});

it.each([
  ["another site's request", 403, () => {}, { Origin: "https://evil.example" }],
  ["nobody", 401, () => mockSession.mockResolvedValue(null), {}],
  ["an impersonating admin", 403, () => { mockFlags.impersonated = true; }, {}],
  ["an old sign-in", 403, () => { mockFlags.fresh = false; }, {}],
  ["too many attempts", 429, () => { mockFlags.allowed = false; }, {}],
  ["a super admin", 409, () => mockUser.mockReturnValue([{ role: "super_admin", twoFactorEnabled: true }]), {}],
  ["a super admin without two-factor", 409, () => mockUser.mockReturnValue([{ role: "super_admin", twoFactorEnabled: false }]), {}],
  ["someone whose role cannot be read", 500, () => mockUser.mockImplementation(() => { throw new Error("database unavailable"); }), {}],
  ["the only owner of a team", 409, () => mockSoleOwned.mockResolvedValue({ id: "o2", name: "Team" }), {}],
])("refuses %s", async (_name, status, arrange, headers) => {
  arrange();
  expect((await remove({}, headers)).status).toBe(status);
  expect(mockDelete).not.toHaveBeenCalled();
});

it("names the team when ownership was transferred to them meanwhile", async () => {
  mockDelete.mockResolvedValue({ ok: false, reason: "sole_owner", organization: { id: "o2", name: "Team" } });
  const response = await remove();
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "sole_owner", error: expect.stringContaining("Transfer ownership") });
});

it("asks again when the list of organizations changed", async () => {
  mockDelete.mockResolvedValue({ ok: false, reason: "confirm_organizations", organizations: [{ id: ORG, name: "New" }] });
  const response = await remove();
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "confirm_organization_deletion", organizations: [{ name: "New" }] });
});
