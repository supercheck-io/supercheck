/** @jest-environment node */
jest.mock("@/lib/admin", () => ({ requireAdmin: jest.fn() }));
jest.mock("@/lib/session", () => ({ getCurrentUser: jest.fn(async () => ({ id: "admin" })) }));
jest.mock("@/lib/audit-logger", () => ({ logAdminEvent: jest.fn() }));
jest.mock("@/lib/session-security", () => ({ checkAdminRateLimit: jest.fn(async () => ({ allowed: true })) }));
jest.mock("@/lib/rbac/middleware", () => ({ isImpersonatedSession: jest.fn(async () => false) }));
jest.mock("@/lib/security/password-reset-cleanup", () => ({ revokeCredentialsAfterPasswordResetSafely: jest.fn() }));
jest.mock("@/lib/auth/two-factor", () => ({ resetTwoFactor: jest.fn(async () => true), recordTwoFactorChange: jest.fn() }));
// Each select answers with the next queued row set: the target first, then the acting admin when asked.
const rows: unknown[][] = [];
jest.mock("@/utils/db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => rows.shift() ?? [{ id: TARGET, email: "t@example.test", name: "T", role: "user" }] }) }) }) },
}));
const TARGET = "0c11ab1e-7460-5139-b3b8-920f69f95082";
import { NextRequest } from "next/server";
import { isImpersonatedSession } from "@/lib/rbac/middleware";
import { checkAdminRateLimit } from "@/lib/session-security";
import { getCurrentUser } from "@/lib/session";
import { recordTwoFactorChange, resetTwoFactor } from "@/lib/auth/two-factor";
import { revokeCredentialsAfterPasswordResetSafely } from "@/lib/security/password-reset-cleanup";
import { DELETE } from "./route";

const reset = (id = TARGET) =>
  DELETE(new NextRequest(`http://localhost/api/admin/users/${id}/two-factor`, { method: "DELETE", headers: { origin: "http://localhost" } }), {
    params: Promise.resolve({ id }),
  });

beforeEach(() => {
  jest.clearAllMocks();
  rows.length = 0;
});

it("resets the factor, revokes credentials and notifies the user", async () => {
  const response = await reset();
  expect(response.status).toBe(200);
  expect(resetTwoFactor).toHaveBeenCalledWith(TARGET);
  expect(revokeCredentialsAfterPasswordResetSafely).toHaveBeenCalledWith(TARGET);
  expect(recordTwoFactorChange).toHaveBeenCalledWith(expect.objectContaining({ id: TARGET }), "reset_by_admin", { resetBy: "admin" });
});

it("refuses while impersonating, for the admin's own account, and over the rate limit", async () => {
  jest.mocked(isImpersonatedSession).mockResolvedValueOnce(true);
  expect((await reset()).status).toBe(400);
  jest.mocked(getCurrentUser).mockResolvedValueOnce({ id: TARGET } as never);
  expect((await reset()).status).toBe(400);
  jest.mocked(checkAdminRateLimit).mockResolvedValueOnce({ allowed: false });
  expect((await reset()).status).toBe(429);
  expect(resetTwoFactor).not.toHaveBeenCalled();
});

it("says so when the user has no second factor", async () => {
  jest.mocked(resetTwoFactor).mockResolvedValueOnce(false);
  expect((await reset()).status).toBe(409);
  expect(revokeCredentialsAfterPasswordResetSafely).not.toHaveBeenCalled();
});

it("answers 404 for an id that is not a user id", async () => {
  expect((await reset("not-a-uuid")).status).toBe(404);
  expect(resetTwoFactor).not.toHaveBeenCalled();
});

it("treats an uppercase id as the same user: refuses self-reset and cleans up with the stored id", async () => {
  jest.mocked(getCurrentUser).mockResolvedValueOnce({ id: TARGET } as never);
  expect((await reset(TARGET.toUpperCase())).status).toBe(400);
  expect(resetTwoFactor).not.toHaveBeenCalled();
  expect((await reset(TARGET.toUpperCase())).status).toBe(200);
  expect(resetTwoFactor).toHaveBeenCalledWith(TARGET);
  expect(revokeCredentialsAfterPasswordResetSafely).toHaveBeenCalledWith(TARGET);
});

it("resets another super admin only for an admin who has two-factor on", async () => {
  const superAdmin = { id: TARGET, email: "t@example.test", name: "T", role: "super_admin" };
  rows.push([superAdmin], [{ twoFactorEnabled: false }]);
  expect((await reset()).status).toBe(403);
  expect(resetTwoFactor).not.toHaveBeenCalled();
  rows.push([superAdmin], [{ twoFactorEnabled: true }]);
  expect((await reset()).status).toBe(200);
  expect(resetTwoFactor).toHaveBeenCalledWith(TARGET);
});
