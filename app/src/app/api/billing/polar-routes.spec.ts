/** @jest-environment node */
jest.mock("@/lib/billing/billing-rate-limit", () => ({ billingRateLimitResponse: jest.fn(async () => null) }));
jest.mock("@/lib/deletion/org-state");

import { NextRequest } from "next/server";

const mockEnsureCustomer = jest.fn();
jest.mock("@/lib/services/organization-customer", () => ({
  ensurePolarCustomerAndLink: (...args: unknown[]) => mockEnsureCustomer(...args),
  BillingCustomerConflictError: class BillingCustomerConflictError extends Error {
    constructor() { super("This email already has a Supercheck billing account. Contact support at hello@supercheck.io and we'll link it."); }
  },
}));
jest.mock("@/lib/session", () => ({ getCurrentUser: jest.fn(async () => ({ id: "user_owner", email: "owner@example.com", name: "Owner" })) }));

const mockCheckoutCreate = jest.fn();
const mockGetCustomerState = jest.fn();
const mockCustomerSessionCreate = jest.fn();

jest.mock("@polar-sh/sdk/2026-10", () => ({
  createPolar: jest.fn().mockImplementation(() => ({
    checkouts: { create: mockCheckoutCreate },
    customerSessions: { create: mockCustomerSessionCreate },
    customers: { getState: mockGetCustomerState },
  })),
}));

jest.mock("@/lib/auth-context", () => ({
  requireUserAuthContext: jest.fn(),
  isAuthError: jest.fn(() => false),
}));

jest.mock("@/lib/feature-flags", () => ({
  isPolarEnabled: jest.fn(() => true),
  getPolarConfig: jest.fn(() => ({
    accessToken: "polar_test_token",
    server: "sandbox",
    webhookSecret: "webhook_secret",
  })),
  getPolarProducts: jest.fn(() => ({
    plusProductId: "product_plus",
    proProductId: "product_pro",
  })),
}));

const mockImpersonationState = jest.fn(async (): Promise<string> => "none");
jest.mock("@/lib/rbac/middleware", () => ({
  getUserOrgRole: jest.fn(),
  getImpersonationState: () => mockImpersonationState(),
}));

const mockCountSeatsInUse = jest.fn(async () => 3);
jest.mock("@/lib/billing/member-seats", () => ({
  PRO_INCLUDED_MEMBERS: 25,
  countSeatsInUse: () => mockCountSeatsInUse(),
}));

jest.mock("@/utils/db", () => ({
  db: {
    query: {
      organization: { findFirst: jest.fn() },
    },
  },
}));

jest.mock("@/db/schema", () => ({
  organization: { id: "organization.id" },
}));

jest.mock("drizzle-orm", () => ({
  eq: jest.fn((left, right) => ({ left, right })),
  ne: jest.fn((left, right) => ({ left, right })),
  and: jest.fn((...conditions) => conditions),
}));

import { db } from "@/utils/db";
import { requireUserAuthContext } from "@/lib/auth-context";
import { getUserOrgRole } from "@/lib/rbac/middleware";
import { BillingCustomerConflictError } from "@/lib/services/organization-customer";
import { POST as checkoutPost } from "./checkout/route";
import { POST as portalPost } from "./portal/route";

const mockRequireUserAuthContext = requireUserAuthContext as jest.Mock;
const mockGetUserOrgRole = getUserOrgRole as jest.Mock;
const mockFindOrganization = db.query.organization.findFirst as jest.Mock;

function request(path: string, body?: unknown, origin = "https://app.supercheck.io") {
  return new NextRequest(`https://app.supercheck.io${path}`, {
    method: "POST",
    headers: {
      origin,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe("Polar billing routes", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    mockImpersonationState.mockResolvedValue("none");
    mockGetCustomerState.mockResolvedValue({ active_subscriptions: [] });
    process.env = {
      ...originalEnv,
      NEXT_PUBLIC_APP_URL: "https://app.supercheck.io",
      NODE_ENV: "test",
    };
    mockRequireUserAuthContext.mockResolvedValue({
      userId: "user_owner",
      organizationId: "org_1",
      isCliAuth: false,
    });
    mockGetUserOrgRole.mockResolvedValue("org_owner");
    mockFindOrganization.mockResolvedValue({
      polarCustomerId: "customer_1",
      subscriptionStatus: "none",
      subscriptionEndsAt: null,
    });
    mockCheckoutCreate.mockResolvedValue({ url: "https://sandbox.polar.sh/checkout/1" });
    mockCustomerSessionCreate.mockResolvedValue({
      customer_portal_url: "https://sandbox.polar.sh/portal/1",
    });
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("creates checkout with only the server-selected product and organization reference", async () => {
    const response = await checkoutPost(
      request("/api/billing/checkout", { plan: "pro" })
    );

    expect(response.status).toBe(200);
    expect(mockCheckoutCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        customer_id: "customer_1",
        products: ["product_pro"],
        metadata: { referenceId: "org_1" },
        success_url:
          "https://app.supercheck.io/billing/success?checkout_id={CHECKOUT_ID}&organization_id=org_1",
        return_url: "https://app.supercheck.io/subscribe",
        units: 25,
      })
    );
  });

  it("carries a valid next to the success URL and drops an invalid one", async () => {
    const next = "/monitors/create?type=website&url=https%3A%2F%2Fex.com%2F&name=ex.com";
    expect((await checkoutPost(request("/api/billing/checkout", { plan: "plus", next }))).status).toBe(200);
    expect(mockCheckoutCreate.mock.calls.at(-1)?.[0].success_url).toBe(
      `https://app.supercheck.io/billing/success?checkout_id={CHECKOUT_ID}&organization_id=org_1&next=${encodeURIComponent(next)}`,
    );
    expect(mockCheckoutCreate.mock.calls.at(-1)?.[0].return_url).toBe(
      `https://app.supercheck.io/subscribe?next=${encodeURIComponent(next)}`,
    );
    for (const bad of ["https://evil.example/", "//evil.example", "/dashboard"]) {
      expect((await checkoutPost(request("/api/billing/checkout", { plan: "plus", next: bad }))).status).toBe(200);
      expect(mockCheckoutCreate.mock.calls.at(-1)?.[0].success_url).toBe(
        "https://app.supercheck.io/billing/success?checkout_id={CHECKOUT_ID}&organization_id=org_1",
      );
    }
    expect((await checkoutPost(request("/api/billing/checkout", { plan: "plus", next: "x".repeat(7001) }))).status).toBe(400);
    // Valid but too long for a provider URL: checkout still works, without the continuation.
    const long = `/monitors/create?type=website&url=${"a".repeat(3000)}`;
    expect((await checkoutPost(request("/api/billing/checkout", { plan: "plus", next: long }))).status).toBe(200);
    expect(mockCheckoutCreate.mock.calls.at(-1)?.[0].success_url).toBe(
      "https://app.supercheck.io/billing/success?checkout_id={CHECKOUT_ID}&organization_id=org_1",
    );
  });

  it("starts Pro checkout at the members already in use when above the included seats, and Plus without seats", async () => {
    mockCountSeatsInUse.mockResolvedValueOnce(31);
    expect((await checkoutPost(request("/api/billing/checkout", { plan: "pro" }))).status).toBe(200);
    expect(mockCheckoutCreate).toHaveBeenLastCalledWith(expect.objectContaining({ units: 31 }));
    expect((await checkoutPost(request("/api/billing/checkout", { plan: "plus" }))).status).toBe(200);
    expect(mockCheckoutCreate.mock.calls.at(-1)?.[0]).not.toHaveProperty("units");
  });

  it("reports a transient customer provisioning outage as a gateway failure", async () => {
    mockEnsureCustomer.mockRejectedValueOnce(new Error("Polar unavailable"));
    mockFindOrganization.mockResolvedValueOnce({ id: "org_1", polarCustomerId: null, subscriptionStatus: "none" });
    const response = await checkoutPost(request("/api/billing/checkout", { plan: "plus" }));
    expect(response.status).toBe(502);
    expect(mockCheckoutCreate).not.toHaveBeenCalled();
  });

  it("explains an email already linked to another billing account instead of a gateway error", async () => {
    mockFindOrganization.mockResolvedValue({ polarCustomerId: null, subscriptionStatus: "none" });
    mockEnsureCustomer.mockRejectedValue(new BillingCustomerConflictError());
    const response = await checkoutPost(request("/api/billing/checkout", { plan: "plus" }));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "billing_customer_conflict", error: expect.stringContaining("Contact support") });
    expect(mockCheckoutCreate).not.toHaveBeenCalled();
  });

  it("repairs failed customer provisioning for only the selected organization", async () => {
    mockFindOrganization.mockResolvedValue({ polarCustomerId: null, subscriptionStatus: "none" });
    mockEnsureCustomer.mockResolvedValue("customer_org_1");
    const response = await checkoutPost(request("/api/billing/checkout", { plan: "plus" }));
    expect(response.status).toBe(200);
    expect(mockEnsureCustomer).toHaveBeenCalledWith("user_owner", "owner@example.com", "Owner", "org_1", { throwOnError: true });
    expect(mockCheckoutCreate).toHaveBeenCalledWith(expect.objectContaining({ customer_id: "customer_org_1" }));
  });

  it("rejects stale organization checkout and portal actions before contacting Polar", async () => {
    const expected = "11111111-1111-4111-8111-111111111111";
    expect((await checkoutPost(request("/api/billing/checkout", { plan: "plus", organizationId: expected }))).status).toBe(409);
    expect((await portalPost(request("/api/billing/portal", { organizationId: expected }))).status).toBe(409);
    expect(mockCheckoutCreate).not.toHaveBeenCalled();
    expect(mockCustomerSessionCreate).not.toHaveBeenCalled();
  });

  it("rejects checkout from a non-owner", async () => {
    mockGetUserOrgRole.mockResolvedValue("org_admin");

    const response = await checkoutPost(
      request("/api/billing/checkout", { plan: "plus" })
    );

    expect(response.status).toBe(403);
    expect(mockCheckoutCreate).not.toHaveBeenCalled();
  });

  it.each(["org_admin", "project_admin", "project_editor", "project_viewer"])("ownership of home does not grant %s billing rights in an invited team", async role => {
    mockRequireUserAuthContext.mockResolvedValue({ userId: "user_owner", organizationId: "invited-team", isCliAuth: false });
    mockGetUserOrgRole.mockImplementation(async (_userId, orgId) => orgId === "home" ? "org_owner" : role);
    expect((await checkoutPost(request("/api/billing/checkout", { plan: "plus" }))).status).toBe(403);
    expect((await portalPost(request("/api/billing/portal"))).status).toBe(403);
    expect(mockGetUserOrgRole).toHaveBeenCalledWith("user_owner", "invited-team");
    expect(mockFindOrganization).not.toHaveBeenCalled();
    expect(mockEnsureCustomer).not.toHaveBeenCalled();
    expect(mockCheckoutCreate).not.toHaveBeenCalled();
    expect(mockCustomerSessionCreate).not.toHaveBeenCalled();
  });

  it.each(["active", "past_due", "canceled"])("prevents duplicate checkout for a %s subscription with remaining access", async status => {
    mockFindOrganization.mockResolvedValue({ polarCustomerId: "customer_1", subscriptionStatus: status, subscriptionEndsAt: new Date(Date.now() + 86400000) });
    expect((await checkoutPost(request("/api/billing/checkout", { plan: "plus" }))).status).toBe(409);
    expect(mockCheckoutCreate).not.toHaveBeenCalled();
  });

  it("allows resubscription after cancellation has expired using the original customer", async () => {
    mockFindOrganization.mockResolvedValue({ polarCustomerId: "original-customer", subscriptionStatus: "canceled", subscriptionEndsAt: new Date(0) });
    expect((await checkoutPost(request("/api/billing/checkout", { plan: "plus" }))).status).toBe(200);
    expect(mockCheckoutCreate).toHaveBeenCalledWith(expect.objectContaining({ customer_id: "original-customer" }));
    expect(mockEnsureCustomer).not.toHaveBeenCalled();
  });

  it("rejects a second checkout while subscription access is active", async () => {
    mockFindOrganization.mockResolvedValue({
      polarCustomerId: "customer_1",
      subscriptionStatus: "active",
      subscriptionEndsAt: null,
    });

    const response = await checkoutPost(
      request("/api/billing/checkout", { plan: "pro" })
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: "subscription_exists",
    });
    expect(mockCheckoutCreate).not.toHaveBeenCalled();
  });

  it("rejects checkout when Polar already has an active subscription the webhooks have not recorded", async () => {
    mockGetCustomerState.mockResolvedValue({ active_subscriptions: [{ id: "sub_1", product_id: "product_plus" }] });

    const response = await checkoutPost(request("/api/billing/checkout", { plan: "pro" }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "subscription_exists" });
    expect(mockGetCustomerState).toHaveBeenCalledWith("customer_1");
    expect(mockCheckoutCreate).not.toHaveBeenCalled();
  });

  it("tells the owner to contact support when Polar deleted the stored customer", async () => {
    mockGetCustomerState.mockRejectedValue(Object.assign(new Error("ResourceNotFound"), { statusCode: 404 }));

    const response = await checkoutPost(request("/api/billing/checkout", { plan: "pro" }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "billing_customer_removed" });
    expect(mockCheckoutCreate).not.toHaveBeenCalled();
  });

  it("treats a customer Polar soft-deleted (state served with deleted_at) as removed at checkout", async () => {
    mockGetCustomerState.mockResolvedValue({ deleted_at: "2026-12-01T00:00:00Z", active_subscriptions: [] });

    const response = await checkoutPost(request("/api/billing/checkout", { plan: "pro" }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "billing_customer_removed" });
    expect(mockCheckoutCreate).not.toHaveBeenCalled();
  });

  it("still fails as a provider error when the customer lookup fails for another reason", async () => {
    mockGetCustomerState.mockRejectedValue(Object.assign(new Error("boom"), { statusCode: 500 }));

    const response = await checkoutPost(request("/api/billing/checkout", { plan: "pro" }));

    expect(response.status).not.toBe(409);
    expect(mockCheckoutCreate).not.toHaveBeenCalled();
  });

  it("tells the owner to contact support when the portal's customer was deleted in Polar", async () => {
    mockFindOrganization.mockResolvedValueOnce({ polarCustomerId: "customer_1" }).mockResolvedValueOnce(null);
    mockGetCustomerState.mockRejectedValueOnce(Object.assign(new Error("ResourceNotFound"), { statusCode: 404 }));

    const response = await portalPost(request("/api/billing/portal"));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "billing_customer_removed" });
    expect(mockCustomerSessionCreate).not.toHaveBeenCalled();
  });

  it("treats a soft-deleted customer as removed at the portal", async () => {
    mockFindOrganization.mockResolvedValueOnce({ polarCustomerId: "customer_1" }).mockResolvedValueOnce(null);
    mockGetCustomerState.mockResolvedValueOnce({ deleted_at: "2026-12-01T00:00:00Z", active_subscriptions: [] });

    const response = await portalPost(request("/api/billing/portal"));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "billing_customer_removed" });
    expect(mockCustomerSessionCreate).not.toHaveBeenCalled();
  });

  it("keeps the generic portal error when the customer lookup fails for another reason", async () => {
    mockFindOrganization.mockResolvedValueOnce({ polarCustomerId: "customer_1" }).mockResolvedValueOnce(null);
    mockGetCustomerState.mockRejectedValueOnce(Object.assign(new Error("boom"), { statusCode: 422 }));

    const response = await portalPost(request("/api/billing/portal"));

    expect(response.status).not.toBe(409);
    expect(mockCustomerSessionCreate).not.toHaveBeenCalled();
  });

  it("allows checkout when the shared customer's only active subscription belongs to another organization", async () => {
    mockGetCustomerState.mockResolvedValue({
      active_subscriptions: [{ id: "sub_other", product_id: "product_plus", metadata: { referenceId: "org_other" } }],
    });

    const response = await checkoutPost(request("/api/billing/checkout", { plan: "pro" }));

    expect(response.status).toBe(200);
    expect(mockCheckoutCreate).toHaveBeenCalled();
  });

  it.each([
    ["tagged to this organization", { referenceId: "org_1" }],
    ["untagged", undefined],
    ["with a non-string tag", { referenceId: 42 }],
  ])("still blocks checkout when an active subscription is %s", async (_label, metadata) => {
    mockGetCustomerState.mockResolvedValue({
      active_subscriptions: [
        { id: "sub_other", product_id: "product_plus", metadata: { referenceId: "org_other" } },
        { id: "sub_1", product_id: "product_plus", metadata },
      ],
    });

    const response = await checkoutPost(request("/api/billing/checkout", { plan: "pro" }));

    expect(response.status).toBe(409);
    expect(mockCheckoutCreate).not.toHaveBeenCalled();
  });

  it("returns a retryable 503 from checkout and portal when the session lookup fails", async () => {
    mockImpersonationState.mockResolvedValue("unknown");

    const checkout = await checkoutPost(request("/api/billing/checkout", { plan: "pro" }));
    const portal = await portalPost(request("/api/billing/portal"));

    expect(checkout.status).toBe(503);
    expect(portal.status).toBe(503);
    expect(mockCheckoutCreate).not.toHaveBeenCalled();
    expect(mockCustomerSessionCreate).not.toHaveBeenCalled();
  });

  it("fails closed without creating a checkout when Polar customer state is unavailable", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => undefined);
    mockGetCustomerState.mockRejectedValue(new Error("Polar unavailable"));

    const response = await checkoutPost(request("/api/billing/checkout", { plan: "plus" }));

    expect(response.status).toBe(502);
    expect(mockCheckoutCreate).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("refuses checkout and portal while a super admin impersonates the owner", async () => {
    mockImpersonationState.mockResolvedValue("impersonated");

    const checkout = await checkoutPost(request("/api/billing/checkout", { plan: "pro" }));
    const portal = await portalPost(request("/api/billing/portal"));

    expect(checkout.status).toBe(403);
    expect(portal.status).toBe(403);
    expect(mockCheckoutCreate).not.toHaveBeenCalled();
    expect(mockCustomerSessionCreate).not.toHaveBeenCalled();
  });

  it("rejects cross-origin checkout requests", async () => {
    const response = await checkoutPost(
      request(
        "/api/billing/checkout",
        { plan: "plus" },
        "https://attacker.example"
      )
    );

    expect(response.status).toBe(403);
    expect(mockRequireUserAuthContext).not.toHaveBeenCalled();
  });

  it("opens the portal only for the active organization owner", async () => {
    mockFindOrganization.mockResolvedValueOnce({ polarCustomerId: "customer_1" }).mockResolvedValueOnce(null);
    const response = await portalPost(request("/api/billing/portal"));

    expect(response.status).toBe(200);
    expect(mockCustomerSessionCreate).toHaveBeenCalledWith({
      customer_id: "customer_1",
      return_url: "https://app.supercheck.io/org-admin?tab=subscription",
    });
  });

  it("refuses the portal while the organization is pending deletion", async () => {
    const { isOrgPendingDeletion } = jest.requireMock("@/lib/deletion/org-state");
    (isOrgPendingDeletion as jest.Mock).mockResolvedValueOnce(true);
    const response = await portalPost(request("/api/billing/portal"));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ code: "ORG_PENDING_DELETION" });
    expect(mockCustomerSessionCreate).not.toHaveBeenCalled();
  });

  it("refuses impersonated billing calls without using the owner's rate limit", async () => {
    const { billingRateLimitResponse } = jest.requireMock("@/lib/billing/billing-rate-limit");
    mockImpersonationState.mockResolvedValue("impersonated");
    expect((await portalPost(request("/api/billing/portal"))).status).toBe(403);
    expect((await checkoutPost(request("/api/billing/checkout", { plan: "plus" }))).status).toBe(403);
    expect(billingRateLimitResponse).not.toHaveBeenCalled();
  });

  it("returns the rate-limit response before contacting Polar", async () => {
    const { billingRateLimitResponse } = jest.requireMock("@/lib/billing/billing-rate-limit");
    (billingRateLimitResponse as jest.Mock)
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await portalPost(request("/api/billing/portal"))).status).toBe(429);
    expect((await checkoutPost(request("/api/billing/checkout", { plan: "plus" }))).status).toBe(429);
    expect(mockCustomerSessionCreate).not.toHaveBeenCalled();
  });
});
