/** @jest-environment node */
import { NextRequest, NextResponse } from "next/server";

const mockReconcile = jest.fn();
const mockRole = jest.fn();
const mockRateLimit = jest.fn();
const mockAuth = jest.fn();
const mockPolarEnabled = jest.fn();
const mockPendingDeletion = jest.fn();
class AuthError extends Error {}
jest.mock("@/lib/auth-context", () => ({ requireUserAuthContext: () => mockAuth(), isAuthError: (e: unknown) => e instanceof AuthError, authErrorStatus: () => 401 }));
jest.mock("@/lib/deletion/org-state", () => ({ isOrgPendingDeletion: (...a: unknown[]) => mockPendingDeletion(...a), pendingDeletionResponse: () => NextResponse.json({}, { status: 409 }) }));
jest.mock("@/lib/billing/billing-rate-limit", () => ({ billingRateLimitResponse: (...a: unknown[]) => mockRateLimit(...a) }));
jest.mock("@/lib/feature-flags", () => ({ isPolarEnabled: () => mockPolarEnabled() }));
jest.mock("@/lib/rbac/middleware", () => ({ getUserOrgRole: (...a: unknown[]) => mockRole(...a) }));
jest.mock("@/lib/rbac/permissions", () => ({ Role: { ORG_OWNER: "org_owner" } }));
jest.mock("@/lib/services/subscription-reconciliation", () => ({
  reconcilePolarSubscription: (...a: unknown[]) => mockReconcile(...a),
  POLAR_CUSTOMER_REMOVED: "Polar customer was removed",
  reconciliationErrorReason: (e: unknown) => e instanceof Error && e.message.startsWith("Polar") ? e.message : "Error",
}));
import { POST } from "./route";

const ORG = "11111111-1111-4111-8111-111111111111";
// The real same-origin check runs: a browser POST carries the app's own Origin.
const request = (body?: unknown, origin: string | null = "http://localhost") => new NextRequest("http://localhost/api/subscription/reconcile", {
  method: "POST",
  headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
});

beforeEach(() => {
  jest.clearAllMocks();
  mockAuth.mockResolvedValue({ userId: "u1", organizationId: ORG, isCliAuth: false });
  mockRole.mockResolvedValue("org_owner");
  mockRateLimit.mockResolvedValue(null);
  mockPolarEnabled.mockReturnValue(true);
  mockReconcile.mockResolvedValue(true);
  mockPendingDeletion.mockResolvedValue(false);
});

it("reconciles the owner's active organization", async () => {
  const response = await POST(request({ organizationId: ORG }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ reconciled: true });
  expect(mockReconcile).toHaveBeenCalledWith(ORG, { failIfCustomerRemoved: true });
  expect(mockRateLimit).toHaveBeenCalledWith("u1", "reconcile");
});

it.each([
  ["a cross-site request", () => request({}, "https://evil.example"), 403],
  ["a CLI token", () => { mockAuth.mockResolvedValue({ userId: "u1", organizationId: ORG, isCliAuth: true }); return request({}); }, 403],
  ["a member who is not the owner", () => { mockRole.mockResolvedValue("org_admin"); return request({}); }, 403],
  ["another organization than the active one", () => request({ organizationId: "22222222-2222-4222-8222-222222222222" }), 409],
  ["unknown fields", () => request({ organizationId: ORG, plan: "pro" }), 400],
  ["no active organization", () => { mockAuth.mockResolvedValue({ userId: "u1", organizationId: null, isCliAuth: false }); return request({}); }, 400],
])("refuses %s without calling the provider", async (_name, make, status) => {
  const response = await POST(make());
  expect(response.status).toBe(status);
  expect(mockReconcile).not.toHaveBeenCalled();
});

it("returns the rate limit response once the owner retries too often", async () => {
  mockRateLimit.mockResolvedValue(NextResponse.json({ error: "slow down" }, { status: 429 }));
  expect((await POST(request({}))).status).toBe(429);
  expect(mockReconcile).not.toHaveBeenCalled();
});

it("does nothing when billing is off (self-hosted)", async () => {
  mockPolarEnabled.mockReturnValue(false);
  expect(await (await POST(request({}))).json()).toEqual({ reconciled: false });
  expect(mockReconcile).not.toHaveBeenCalled();
});

it("hides provider text when the lookup fails", async () => {
  const spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  mockReconcile.mockRejectedValue(new Error("upstream said customer a@b.co"));
  const response = await POST(request({}));
  expect(response.status).toBe(502);
  expect(JSON.stringify(await response.json())).not.toContain("a@b.co");
  expect(spy.mock.calls.flat().join(" ")).not.toContain("a@b.co");
  spy.mockRestore();
});

it("answers 409 billing_customer_removed when the customer was deleted at the provider", async () => {
  mockReconcile.mockRejectedValue(new Error("Polar customer was removed"));
  const response = await POST(request({}));
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "billing_customer_removed", error: expect.stringContaining("hello@supercheck.io") });
});

it("refuses an organization that is being deleted", async () => {
  mockPendingDeletion.mockResolvedValue(true);
  expect((await POST(request({}))).status).toBe(409);
  expect(mockReconcile).not.toHaveBeenCalled();
});

it("accepts a request without a JSON body", async () => {
  const response = await POST(new NextRequest("http://localhost/api/subscription/reconcile", { method: "POST", headers: { origin: "http://localhost" } }));
  expect(response.status).toBe(200);
  expect(mockReconcile).toHaveBeenCalledWith(ORG, { failIfCustomerRemoved: true });
});

it("refuses a request with neither Origin nor Referer", async () => {
  expect((await POST(request({}, null))).status).toBe(403);
  expect(mockReconcile).not.toHaveBeenCalled();
});

it("answers 401 without a session and 500 on an unexpected failure", async () => {
  mockAuth.mockRejectedValueOnce(new AuthError("Authentication required"));
  expect((await POST(request({}))).status).toBe(401);
  const spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  mockRole.mockRejectedValueOnce(new Error("db down"));
  expect((await POST(request({}))).status).toBe(500);
  spy.mockRestore();
});
