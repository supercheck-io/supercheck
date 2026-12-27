/** @jest-environment node */
jest.mock("@/lib/auth-context", () => ({ requireUserAuthContext: jest.fn(), isAuthError: jest.fn(() => false) }));
jest.mock("@/utils/db", () => ({ db: { query: { organization: { findFirst: jest.fn() } }, select: jest.fn() } }));
jest.mock("@/lib/services/subscription-service", () => ({ subscriptionService: {
  getOrganizationPlanSafe: jest.fn(), getUsageSafe: jest.fn(), getSubscriptionAccessStatus: jest.fn(),
} }));
jest.mock("@/lib/feature-flags", () => ({
  isCloudHosted: jest.fn(() => true),
  getPlanPricing: jest.fn(() => ({ monthlyPriceCents: 2900, name: "Plus" })),
}));
const getUserOrgRole = jest.fn();
jest.mock("@/lib/rbac/middleware", () => ({ getUserOrgRole: (...args: unknown[]) => getUserOrgRole(...args) }));
const getTrialSummary = jest.fn();
jest.mock("@/lib/execution/trial-limits", () => ({ getTrialSummary: (...args: unknown[]) => getTrialSummary(...args) }));
jest.mock("@/lib/billing/free-plan", () => ({ stillPausedMonitors: jest.fn().mockResolvedValue({ count: 1, names: ["Shop"] }) }));
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { GET } from "./route";
import { stillPausedMonitors } from "@/lib/billing/free-plan";
import { db } from "@/utils/db";
import { requireUserAuthContext } from "@/lib/auth-context";
import { subscriptionService } from "@/lib/services/subscription-service";
import { getPlanPricing } from "@/lib/feature-flags";

describe("current billing subscription display", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    getTrialSummary.mockResolvedValue(undefined);
    getUserOrgRole.mockResolvedValue("org_admin");
    (requireUserAuthContext as jest.Mock).mockResolvedValue({ userId: "user-1", organizationId: "org-1" });
    (db.query.organization.findFirst as jest.Mock).mockResolvedValue({
      id: "org-1", polarCustomerId: "customer-1", usagePeriodStart: null,
      usagePeriodEnd: null, subscriptionStartedAt: null, subscriptionEndsAt: null,
    });
    (db.select as jest.Mock).mockReturnValue({ from: () => ({ where: async () => [{ count: 0 }] }) });
    (subscriptionService.getOrganizationPlanSafe as jest.Mock).mockResolvedValue({});
    const meter = { used: 0, included: 0, overage: 0 };
    (subscriptionService.getUsageSafe as jest.Mock).mockResolvedValue({
      playwrightMinutes: meter, k6VuMinutes: meter, aiCredits: meter, sreInvestigations: meter,
    });
  });

  it.each(["org_admin", "org_owner"])("serves the payload to an %s", async (role) => {
    getUserOrgRole.mockResolvedValue(role);
    (subscriptionService.getSubscriptionAccessStatus as jest.Mock).mockResolvedValue({
      isActive: true, plan: "plus", status: "active",
    });
    expect((await GET()).status).toBe(200);
    expect(getUserOrgRole).toHaveBeenCalledWith("user-1", "org-1");
  });

  it("still answers when the paused monitors cannot be listed", async () => {
    getUserOrgRole.mockResolvedValue("org_owner");
    (subscriptionService.getSubscriptionAccessStatus as jest.Mock).mockResolvedValue({ isActive: true, plan: "plus", status: "active" });
    (stillPausedMonitors as jest.Mock).mockRejectedValueOnce(new Error("timeout"));
    jest.spyOn(console, "error").mockImplementationOnce(() => undefined);
    const response = await GET();
    expect(response.status).toBe(200);
    expect((await response.json()).pausedMonitors).toBeNull();
  });

  it.each(["project_admin", "project_editor", "project_viewer", null])(
    "refuses a member with role %s before reading any organization data",
    async (role) => {
      getUserOrgRole.mockResolvedValue(role);
      const response = await GET();
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "Insufficient permissions" });
      expect(db.query.organization.findFirst).not.toHaveBeenCalled();
      expect(subscriptionService.getUsageSafe).not.toHaveBeenCalled();
    },
  );

  it.each(["none", "canceled", "unpaid"])("does not fabricate an active plan or billing period for %s", async (status) => {
    (subscriptionService.getSubscriptionAccessStatus as jest.Mock).mockResolvedValue({
      isActive: false, plan: "plus", status, reason: "expired",
    });
    const response = await GET();
    expect(response.status).toBe(200);
    expect((await response.json()).subscription).toMatchObject({
      plan: null, basePriceCents: null, planName: null, status,
      currentPeriodStart: null, currentPeriodEnd: null, hasBillingCustomer: true,
    });
    expect(getPlanPricing).not.toHaveBeenCalled();
  });

  it("preserves the paid plan during payment recovery", async () => {
    (subscriptionService.getSubscriptionAccessStatus as jest.Mock).mockResolvedValue({
      isActive: true, plan: "plus", status: "past_due",
    });
    const response = await GET();
    expect((await response.json()).subscription).toMatchObject({
      plan: "plus", status: "past_due", basePriceCents: 2900,
    });
  });

  it("does not advertise SSO even when a legacy plan enables it", async () => {
    (subscriptionService.getSubscriptionAccessStatus as jest.Mock).mockResolvedValue({
      isActive: true, plan: "pro", status: "active",
    });
    (subscriptionService.getOrganizationPlanSafe as jest.Mock).mockResolvedValue({
      customDomains: true, dataRetentionDays: 30,
    });
    const response = await GET();
    const { planFeatures } = await response.json();
    expect(planFeatures).not.toHaveProperty("ssoEnabled");
    expect(planFeatures).toMatchObject({ customDomains: true, dataRetentionDays: 30 });
  });

  it("reports the free trial so the Subscription tab can show its allowances", async () => {
    getTrialSummary.mockResolvedValue({ active: true, expiresAt: "2026-11-15T00:00:00.000Z", daysRemaining: 9 });
    (subscriptionService.getSubscriptionAccessStatus as jest.Mock).mockResolvedValue({ isActive: false, plan: null, status: "none", reason: "no_subscription" });
    (subscriptionService.getOrganizationPlanSafe as jest.Mock).mockResolvedValue({ plan: "plus", maxMonitors: 5, maxStatusPages: 2, maxProjects: 3, maxTeamMembers: 3, runningCapacity: 1, queuedCapacity: 5, customDomains: false, dataRetentionDays: 7, aggregatedDataRetentionDays: 30 });
    (subscriptionService.getUsageSafe as jest.Mock).mockResolvedValue({
      playwrightMinutes: { used: 1, included: 30, overage: 0 }, k6VuMinutes: { used: 10, included: 150, overage: 0 },
      aiCredits: { used: 0, included: 100, overage: 0 }, sreInvestigations: { used: 0, included: 5, overage: 0 },
    });
    const body = await (await GET()).json();
    expect(body.trial).toEqual({ active: true, expiresAt: "2026-11-15T00:00:00.000Z", daysRemaining: 9 });
    expect(body.subscription.plan).toBeNull();
    expect(body.usage.k6VuMinutes).toMatchObject({ used: 10, included: 150 });
  });

  it.each([["sub_1", true], [null, false]])("reports whether a subscription ever existed, without its ID (%s)", async (subscriptionId, hasSubscribed) => {
    (db.query.organization.findFirst as jest.Mock).mockResolvedValue({ id: "org-1", subscriptionId });
    (subscriptionService.getSubscriptionAccessStatus as jest.Mock).mockResolvedValue({ isActive: false, plan: null, status: "none" });
    const body = await (await GET()).json();
    expect(body.subscription.hasSubscribed).toBe(hasSubscribed);
    expect(JSON.stringify(body)).not.toContain("sub_1");
  });

  it("counts pending invitations as reserved team seats", async () => {
    const counts = [0, 0, 0, 2, 3];
    let call = 0;
    (db.select as jest.Mock).mockImplementation(() => ({ from: () => ({ where: async () => [{ count: counts[call++] }] }) }));
    (subscriptionService.getOrganizationPlanSafe as jest.Mock).mockResolvedValue({ maxTeamMembers: 6 });
    (subscriptionService.getSubscriptionAccessStatus as jest.Mock).mockResolvedValue({ isActive: true, plan: "plus", status: "active" });
    const body = await (await GET()).json();
    expect(body.limits.teamMembers).toMatchObject({ current: 5, remaining: 1 });
  });

  it("does not count deleted projects toward the project limit", async () => {
    const wheres: unknown[] = [];
    (db.select as jest.Mock).mockImplementation(() => ({ from: () => ({ where: async (w: unknown) => { wheres.push(w); return [{ count: 0 }]; } }) }));
    (subscriptionService.getSubscriptionAccessStatus as jest.Mock).mockResolvedValue({ isActive: true, plan: "plus", status: "active" });
    await GET();
    // Resource counts run in order: monitors, status pages, projects (index 2), members, invitations.
    const { sql: text, params } = new PgDialect().sqlToQuery(wheres[2] as SQL);
    expect(text).toContain("<>");
    expect(params).toContain("deleted");
  });

  it.each([
    ["pro", 30, { limit: 30, included: 25, purchasedSeats: 30, extraMemberPriceCents: 800 }],
    ["pro", null, { limit: 25, included: 25, purchasedSeats: null }],
    ["plus", 30, { limit: 5, included: 5, purchasedSeats: null }],
  ] as const)("reports %s member seats (stored %s)", async (plan, memberUnits, expected) => {
    (db.query.organization.findFirst as jest.Mock).mockResolvedValue({ id: "org-1", polarCustomerId: "customer-1", memberUnits });
    (subscriptionService.getOrganizationPlanSafe as jest.Mock).mockResolvedValue({ plan, maxTeamMembers: plan === "pro" ? 25 : 5 });
    (subscriptionService.getSubscriptionAccessStatus as jest.Mock).mockResolvedValue({ isActive: true, plan, status: "active" });
    const body = await (await GET()).json();
    expect(body.limits.teamMembers).toMatchObject(expected);
  });

  it("never rounds a nearly exhausted allowance up to 100 percent", async () => {
    (subscriptionService.getSubscriptionAccessStatus as jest.Mock).mockResolvedValue({ isActive: true, plan: "plus", status: "active" });
    (subscriptionService.getUsageSafe as jest.Mock).mockResolvedValue({
      playwrightMinutes: { used: 997, included: 1000, overage: 0 }, k6VuMinutes: { used: 0, included: 0, overage: 0 },
      aiCredits: { used: 0, included: 100, overage: 0 }, sreInvestigations: { used: 0, included: 5, overage: 0 },
    });
    const body = await (await GET()).json();
    expect(body.usage.playwrightMinutes.percentage).toBe(99);
  });

  it("reports no 100% usage for a lapsed organization with blocked limits", async () => {
    (subscriptionService.getSubscriptionAccessStatus as jest.Mock).mockResolvedValue({ isActive: false, plan: null, status: "canceled", reason: "canceled_expired" });
    (subscriptionService.getOrganizationPlanSafe as jest.Mock).mockResolvedValue({ id: "blocked", plan: "unlimited", maxMonitors: 0, maxStatusPages: 0, maxProjects: 0, maxTeamMembers: 0 });
    (db.select as jest.Mock).mockReturnValue({ from: () => ({ where: async () => [{ count: 3 }] }) });
    (subscriptionService.getUsageSafe as jest.Mock).mockResolvedValue({
      playwrightMinutes: { used: 40, included: 0, overage: 40 }, k6VuMinutes: { used: 0, included: 0, overage: 0 },
      aiCredits: { used: 2, included: 0, overage: 2 }, sreInvestigations: { used: 0, included: 0, overage: 0 },
    });
    const body = await (await GET()).json();
    expect(body.subscription).toMatchObject({ plan: null, accessReason: "canceled_expired" });
    for (const meter of Object.values(body.usage) as { percentage: number }[]) expect(meter.percentage).toBe(0);
    for (const key of ["monitors", "statusPages", "projects", "teamMembers"]) expect(body.limits[key].percentage).toBe(0);
  });

});
