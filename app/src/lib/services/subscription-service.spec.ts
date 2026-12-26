/**
 * Subscription Service Tests
 *
 * Comprehensive test coverage for billing, usage tracking, and plan management
 *
 * Test Categories:
 * - Plan Management (retrieval, validation, limits)
 * - Usage Tracking (Playwright, K6, AI credits)
 * - Polar Integration (customer validation, API handling)
 * - Security (tampering detection, unauthorized access)
 * - Edge Cases (concurrent operations, boundary conditions)
 */

import { SubscriptionService } from "./subscription-service";
import { PgDialect } from "drizzle-orm/pg-core";

// Mock dependencies
jest.mock("@/utils/db", () => ({
  db: {
    query: {
      organization: { findFirst: jest.fn() },
      planLimits: { findFirst: jest.fn() },
      executionEntitlements: { findFirst: jest.fn() },
    },
    update: jest.fn(() => ({
      set: jest.fn(() => ({
        where: jest.fn(),
      })),
    })),
  },
}));

jest.mock("@/lib/feature-flags", () => ({
  isPolarEnabled: jest.fn(),
  getPolarConfig: jest.fn(),
}));

jest.mock("@/lib/billing/member-seats", () => ({
  ...jest.requireActual("@/lib/billing/member-seats"),
  countSeatsInUse: jest.fn(),
}));
const mockIsOnFreePlan = jest.fn();
jest.mock("@/lib/billing/free-plan", () => ({
  ...jest.requireActual("@/lib/billing/free-plan"),
  isOnFreePlan: (...args: unknown[]) => mockIsOnFreePlan(...args),
}));

// Import mocked modules
import { FREE_UPGRADE_MESSAGE } from "@/lib/billing/free-plan";
import { countSeatsInUse, PRO_INCLUDED_MEMBERS } from "@/lib/billing/member-seats";
import { db } from "@/utils/db";
import { isPolarEnabled, getPolarConfig } from "@/lib/feature-flags";

// Cast to jest.Mock for type safety
const mockIsPolarEnabled = isPolarEnabled as jest.Mock;
const mockGetPolarConfig = getPolarConfig as jest.Mock;
const mockDbQueryOrgFindFirst = db.query.organization.findFirst as jest.Mock;
const mockDbQueryPlanLimitsFindFirst = db.query.planLimits
  .findFirst as jest.Mock;
const mockDbUpdate = db.update as jest.Mock;

// Mock fetch globally
const mockFetch = jest.fn();
global.fetch = mockFetch;

describe("SubscriptionService", () => {
  let service: SubscriptionService;

  // Test data fixtures
  const testOrgId = "org-test-123";
  const testPolarCustomerId = "polar-cust-456";

  const mockOrganization = {
    id: testOrgId,
    name: "Test Organization",
    subscriptionPlan: "plus" as const,
    subscriptionStatus: "active" as const,
    polarCustomerId: testPolarCustomerId,
    playwrightMinutesUsed: 100,
    k6VuMinutesUsed: 50,
    aiCreditsUsed: 10,
    usagePeriodStart: new Date("2024-01-01"),
    usagePeriodEnd: new Date("2024-01-31"),
    subscriptionStartedAt: new Date("2024-01-01"),
    subscriptionEndsAt: new Date("2024-01-31"),
  };

  const mockPlanLimits = {
    id: "plan-plus",
    plan: "plus" as const,
    maxMonitors: 50,
    minCheckIntervalMinutes: 5,
    playwrightMinutesIncluded: 1000,
    k6VuMinutesIncluded: 500,
    aiCreditsIncluded: 100,
    runningCapacity: 5,
    queuedCapacity: 50,
    maxTeamMembers: 10,
    maxOrganizations: 3,
    maxProjects: 20,
    maxStatusPages: 5,
    customDomains: false,
    dataRetentionDays: 90,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const mockUnlimitedPlanLimits = {
    id: "plan-unlimited",
    plan: "unlimited" as const,
    maxMonitors: 999999,
    minCheckIntervalMinutes: 1,
    playwrightMinutesIncluded: 999999,
    k6VuMinutesIncluded: 999999,
    aiCreditsIncluded: 999999,
    runningCapacity: 999,
    queuedCapacity: 9999,
    maxTeamMembers: 999,
    maxOrganizations: 999,
    maxProjects: 999,
    maxStatusPages: 999,
    customDomains: true,
    dataRetentionDays: 365,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    service = new SubscriptionService();

    // Default: cloud mode enabled
    mockIsPolarEnabled.mockReturnValue(true);
    mockGetPolarConfig.mockReturnValue({
      server: "production",
      accessToken: "test-token",
    });

    // Default mock implementations
    mockDbQueryOrgFindFirst.mockResolvedValue(mockOrganization);
    mockDbQueryPlanLimitsFindFirst.mockResolvedValue(mockPlanLimits);
    mockDbUpdate.mockReturnValue({
      set: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          returning: jest.fn().mockResolvedValue([{ id: testOrgId }]),
        }),
      }),
    });

    // Default: Polar API returns success
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: testPolarCustomerId }),
    });
    mockIsOnFreePlan.mockResolvedValue(false);
  });

  // ==========================================================================
  // PLAN MANAGEMENT TESTS
  // ==========================================================================

  describe("Plan Management", () => {
    describe("getOrganizationPlan", () => {
      describe("Positive Cases", () => {
        it("should return plus plan limits for plus subscription", async () => {
          const result = await service.getOrganizationPlan(testOrgId);

          expect(result.plan).toBe("plus");
          expect(result.playwrightMinutesIncluded).toBe(1000);
          expect(mockDbQueryOrgFindFirst).toHaveBeenCalled();
        });

        it("should return pro plan limits for pro subscription", async () => {
          const proPlanLimits = {
            ...mockPlanLimits,
            plan: "pro" as const,
            playwrightMinutesIncluded: 5000,
          };
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionPlan: "pro",
          });
          mockDbQueryPlanLimitsFindFirst.mockResolvedValue(proPlanLimits);

          const result = await service.getOrganizationPlan(testOrgId);

          expect(result.plan).toBe("pro");
        });

        it("should return unlimited plan in self-hosted mode", async () => {
          mockIsPolarEnabled.mockReturnValue(false);
          mockDbQueryPlanLimitsFindFirst.mockResolvedValue(
            mockUnlimitedPlanLimits,
          );

          const result = await service.getOrganizationPlan(testOrgId);

          expect(result.plan).toBe("unlimited");
          expect(result.playwrightMinutesIncluded).toBe(999999);
        });
      });

      describe("Negative Cases", () => {
        it("should throw error when organization not found", async () => {
          mockDbQueryOrgFindFirst.mockResolvedValue(null);

          await expect(service.getOrganizationPlan(testOrgId)).rejects.toThrow(
            "Organization not found",
          );
        });

        it("should return Free plan limits when no subscription is in force", async () => {
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionPlan: null,
            subscriptionStatus: "none",
          });
          mockDbQueryPlanLimitsFindFirst.mockResolvedValue({
            ...mockPlanLimits,
            id: "plan-free",
            plan: "free" as const,
            maxMonitors: 3,
            playwrightMinutesIncluded: 0,
          });
          mockIsOnFreePlan.mockResolvedValue(true);

          const result = await service.getOrganizationPlan(testOrgId);

          expect(result.plan).toBe("free");
          expect(result.maxMonitors).toBe(3);
          expect(result.playwrightMinutesIncluded).toBe(0);
        });

        it("should throw error when an active subscription has no plan", async () => {
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionPlan: null,
            subscriptionStatus: "active",
          });

          await expect(service.getOrganizationPlan(testOrgId)).rejects.toThrow(
            "No active subscription",
          );
        });

        it("should throw error when an active subscription's Polar customer is invalid", async () => {
          mockFetch.mockResolvedValue({ ok: false, status: 404 });

          await expect(service.getOrganizationPlan(testOrgId)).rejects.toThrow(
            "No active subscription",
          );
        });

        it("should return Free plan limits for a canceled subscription without an end date", async () => {
          // A canceled subscription with no grace period is on the Free plan
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionStatus: "canceled",
            subscriptionEndsAt: null, // No grace period without end date
          });
          mockDbQueryPlanLimitsFindFirst.mockResolvedValue({
            ...mockPlanLimits,
            id: "plan-free",
            plan: "free" as const,
            maxMonitors: 3,
          });
          mockIsOnFreePlan.mockResolvedValue(true);

          const result = await service.getOrganizationPlan(testOrgId);
          expect(result.plan).toBe("free");
          expect(result.maxMonitors).toBe(3);
        });

        it("should allow access for past_due subscription", async () => {
          // past_due subscriptions still have access while payment is retried
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionStatus: "past_due",
            subscriptionPlan: "plus",
          });

          mockDbQueryPlanLimitsFindFirst.mockResolvedValue(mockPlanLimits);

          const result = await service.getOrganizationPlan(testOrgId);
          expect(result).toEqual(mockPlanLimits);
        });

        it("should allow access for canceled subscription within grace period", async () => {
          // Canceled subscriptions have access until subscriptionEndsAt
          const futureDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days from now
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionStatus: "canceled",
            subscriptionPlan: "plus",
            subscriptionEndsAt: futureDate,
          });

          mockDbQueryPlanLimitsFindFirst.mockResolvedValue(mockPlanLimits);

          const result = await service.getOrganizationPlan(testOrgId);
          expect(result).toEqual(mockPlanLimits);
        });

        it("should return Free plan limits for a canceled subscription past grace period", async () => {
          // Canceled subscriptions fall to the Free plan after subscriptionEndsAt
          const pastDate = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000); // 1 day ago
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionStatus: "canceled",
            subscriptionPlan: "plus",
            subscriptionEndsAt: pastDate,
          });
          mockDbQueryPlanLimitsFindFirst.mockResolvedValue({
            ...mockPlanLimits,
            id: "plan-free",
            plan: "free" as const,
            maxMonitors: 3,
          });
          mockIsOnFreePlan.mockResolvedValue(true);

          const result = await service.getOrganizationPlan(testOrgId);
          expect(result.plan).toBe("free");
          expect(result.maxMonitors).toBe(3);
        });
      });

      describe("Security Cases", () => {
        it("should detect unlimited plan in cloud mode as tampering", async () => {
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionPlan: "unlimited",
          });

          await expect(service.getOrganizationPlan(testOrgId)).rejects.toThrow(
            "Invalid subscription plan detected",
          );
        });

        it("should reject invalid plan names in cloud mode", async () => {
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionPlan: "enterprise" as "plus", // Invalid plan, cast to test runtime validation
          });

          await expect(service.getOrganizationPlan(testOrgId)).rejects.toThrow(
            "Invalid subscription plan",
          );
        });

        it("should reject free plan in cloud mode", async () => {
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionPlan: "free" as "plus", // Invalid plan, cast to test runtime validation
          });

          await expect(service.getOrganizationPlan(testOrgId)).rejects.toThrow(
            "Invalid subscription plan",
          );
        });
      });
    });

    describe("getOrganizationPlanSafe", () => {
      describe("Positive Cases", () => {
        it("should return actual plan for subscribed users", async () => {
          const result = await service.getOrganizationPlanSafe(testOrgId);

          expect(result.plan).toBe("plus");
        });

        it.each([
          ["never subscribed", { subscriptionPlan: null, subscriptionStatus: "none" }],
          ["canceled and expired", { subscriptionStatus: "canceled", subscriptionEndsAt: new Date(Date.now() - 86_400_000) }],
        ])("should return Free plan limits for a lapsed organization (%s)", async (_case, fields) => {
          mockDbQueryOrgFindFirst.mockResolvedValue({ ...mockOrganization, ...fields, polarCustomerId: null });
          mockDbQueryPlanLimitsFindFirst.mockResolvedValue({
            ...mockPlanLimits,
            id: "plan-free",
            plan: "free" as const,
            maxMonitors: 3,
            playwrightMinutesIncluded: 0,
          });
          mockIsOnFreePlan.mockResolvedValue(true);

          const result = await service.getOrganizationPlanSafe(testOrgId);

          expect(result.plan).toBe("free");
          expect(result.maxMonitors).toBe(3);
          expect(result.playwrightMinutesIncluded).toBe(0);
          await expect(service.getOrganizationPlan(testOrgId)).resolves.toMatchObject({ plan: "free", maxMonitors: 3 });
        });
      });

      describe("Security Cases", () => {
        it("should return blocked state for deleted Polar customer", async () => {
          mockFetch.mockResolvedValue({ ok: false, status: 404 });

          const result = await service.getOrganizationPlanSafe(testOrgId);

          expect(result.maxMonitors).toBe(0);
          expect(result.playwrightMinutesIncluded).toBe(0);
        });

        it("should return blocked state for an active subscription with no plan", async () => {
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionPlan: null,
            subscriptionStatus: "active",
          });

          const result = await service.getOrganizationPlanSafe(testOrgId);

          expect(result.id).toBe("blocked");
          expect(result.maxMonitors).toBe(0);
        });

        it("should return blocked state for unlimited plan in cloud mode", async () => {
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionPlan: "unlimited",
          });

          const result = await service.getOrganizationPlanSafe(testOrgId);

          expect(result.maxMonitors).toBe(0);
        });
      });
    });

    describe("getPlanLimits", () => {
      describe("Positive Cases", () => {
        it("should return plan limits from database", async () => {
          const result = await service.getPlanLimits("plus");

          expect(result.plan).toBe("plus");
          expect(mockDbQueryPlanLimitsFindFirst).toHaveBeenCalled();
        });

        it("should return blocked plan limits", async () => {
          const result = await service.getPlanLimits("blocked");

          expect(result.maxMonitors).toBe(0);
          expect(result.playwrightMinutesIncluded).toBe(0);
          expect(result.runningCapacity).toBe(0);
        });
      });

      describe("Negative Cases", () => {
        it("should throw error in cloud mode when plan not found", async () => {
          mockDbQueryPlanLimitsFindFirst.mockResolvedValue(null);

          await expect(service.getPlanLimits("plus")).rejects.toThrow(
            "Plan limits not found",
          );
        });

        it("should fallback to unlimited in self-hosted mode when plan not found", async () => {
          mockIsPolarEnabled.mockReturnValue(false);
          mockDbQueryPlanLimitsFindFirst.mockResolvedValue(null);

          const result = await service.getPlanLimits("plus");

          expect(result.maxMonitors).toBe(999999);
          expect(result.playwrightMinutesIncluded).toBe(999999);
          expect(result.jobDataRetentionDays).toBe(90);
        });
      });
    });
  });

  // ==========================================================================
  // USAGE TRACKING TESTS
  // ==========================================================================

  describe("Usage Tracking", () => {
    describe("trackPlaywrightUsage", () => {
      describe("Positive Cases", () => {
        it("should track Playwright minutes in cloud mode", async () => {
          await service.trackPlaywrightUsage(testOrgId, 30);

          expect(mockDbUpdate).toHaveBeenCalled();
        });

        it("should not track in self-hosted mode", async () => {
          mockIsPolarEnabled.mockReturnValue(false);

          await service.trackPlaywrightUsage(testOrgId, 30);

          expect(mockDbUpdate).not.toHaveBeenCalled();
        });
      });

      describe("Boundary Cases", () => {
        it("should track 0 minutes", async () => {
          await service.trackPlaywrightUsage(testOrgId, 0);

          expect(mockDbUpdate).toHaveBeenCalled();
        });

        it("should track fractional minutes", async () => {
          await service.trackPlaywrightUsage(testOrgId, 0.5);

          expect(mockDbUpdate).toHaveBeenCalled();
        });

        it("should track very large minutes", async () => {
          await service.trackPlaywrightUsage(testOrgId, 999999);

          expect(mockDbUpdate).toHaveBeenCalled();
        });
      });
    });

    describe("trackK6Usage", () => {
      describe("Positive Cases", () => {
        it("should track K6 VU minutes in cloud mode", async () => {
          await service.trackK6Usage(testOrgId, 100);

          expect(mockDbUpdate).toHaveBeenCalled();
        });

        it("should not track in self-hosted mode", async () => {
          mockIsPolarEnabled.mockReturnValue(false);

          await service.trackK6Usage(testOrgId, 100);

          expect(mockDbUpdate).not.toHaveBeenCalled();
        });
      });
    });

    describe("trackAIUsage", () => {
      describe("Positive Cases", () => {
        it("should track AI credits in cloud mode", async () => {
          await service.trackAIUsage(testOrgId, 1);

          expect(mockDbUpdate).toHaveBeenCalled();
        });

        it("should default to 1 credit", async () => {
          await service.trackAIUsage(testOrgId);

          expect(mockDbUpdate).toHaveBeenCalled();
        });

        it("should track multiple credits", async () => {
          await service.trackAIUsage(testOrgId, 5);

          expect(mockDbUpdate).toHaveBeenCalled();
        });
      });

      describe("Negative Cases", () => {
        it("should not track in self-hosted mode", async () => {
          mockIsPolarEnabled.mockReturnValue(false);

          await service.trackAIUsage(testOrgId, 1);

          expect(mockDbUpdate).not.toHaveBeenCalled();
        });
      });
    });

    describe("getUsage", () => {
      describe("Positive Cases", () => {
        it("should return current usage with plan limits", async () => {
          const result = await service.getUsage(testOrgId);

          expect(result.playwrightMinutes.used).toBe(100);
          expect(result.playwrightMinutes.included).toBe(1000);
          expect(result.playwrightMinutes.overage).toBe(0);
        });

        it("should calculate overage correctly", async () => {
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            playwrightMinutesUsed: 1500,
          });

          const result = await service.getUsage(testOrgId);

          expect(result.playwrightMinutes.overage).toBe(500);
        });

        it("should handle null usage values", async () => {
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            playwrightMinutesUsed: null,
            k6VuMinutesUsed: null,
            aiCreditsUsed: null,
          });

          const result = await service.getUsage(testOrgId);

          expect(result.playwrightMinutes.used).toBe(0);
          expect(result.k6VuMinutes.used).toBe(0);
          expect(result.aiCredits.used).toBe(0);
        });
      });

      describe("Negative Cases", () => {
        it("should throw error when organization not found", async () => {
          mockDbQueryOrgFindFirst.mockResolvedValue(null);

          await expect(service.getUsage(testOrgId)).rejects.toThrow(
            "Organization not found",
          );
        });
      });

      describe("Boundary Cases", () => {
        it("should not have negative overage", async () => {
          const result = await service.getUsage(testOrgId);

          expect(result.playwrightMinutes.overage).toBeGreaterThanOrEqual(0);
          expect(result.k6VuMinutes.overage).toBeGreaterThanOrEqual(0);
          expect(result.aiCredits.overage).toBeGreaterThanOrEqual(0);
        });
      });
    });

    describe("getUsageSafe", () => {
      describe("Positive Cases", () => {
        it("should report no usage for an organization on the Free plan", async () => {
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionPlan: null,
            subscriptionStatus: "none",
            polarCustomerId: null,
          });
          mockDbQueryPlanLimitsFindFirst.mockResolvedValue({
            ...mockPlanLimits,
            id: "plan-free",
            plan: "free" as const,
          });
          mockIsOnFreePlan.mockResolvedValue(true);

          const result = await service.getUsageSafe(testOrgId);

          expect(result).toEqual({
            playwrightMinutes: { used: 0, included: 0, overage: 0 },
            k6VuMinutes: { used: 0, included: 0, overage: 0 },
            aiCredits: { used: 0, included: 0, overage: 0 },
            sreInvestigations: { used: 0, included: 0, overage: 0 },
          });
        });

        it("should show counters against blocked limits when an active subscription is unconfirmed", async () => {
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionPlan: null,
            subscriptionStatus: "active",
          });

          const result = await service.getUsageSafe(testOrgId);

          expect(result.playwrightMinutes).toEqual({ used: 100, included: 0, overage: 100 });
        });
      });
    });
  });

  // ==========================================================================
  // SUBSCRIPTION MANAGEMENT TESTS
  // ==========================================================================

  describe("Subscription Management", () => {
    describe("hasActiveSubscription", () => {
      describe("Positive Cases", () => {
        it("should return true for active subscription in cloud mode", async () => {
          const result = await service.hasActiveSubscription(testOrgId);

          expect(result).toBe(true);
        });

        it("should return true in self-hosted mode always", async () => {
          mockIsPolarEnabled.mockReturnValue(false);
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionPlan: null,
            subscriptionStatus: "none",
          });

          const result = await service.hasActiveSubscription(testOrgId);

          expect(result).toBe(true);
        });
      });

      describe("Negative Cases", () => {
        it("should return false when organization not found", async () => {
          mockDbQueryOrgFindFirst.mockResolvedValue(null);

          const result = await service.hasActiveSubscription(testOrgId);

          expect(result).toBe(false);
        });

        it("should return false for canceled subscription without end date", async () => {
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionStatus: "canceled",
            subscriptionEndsAt: null,
          });

          const result = await service.hasActiveSubscription(testOrgId);

          expect(result).toBe(false);
        });

        it("should return false for canceled subscription past grace period", async () => {
          const pastDate = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000); // 1 day ago
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionStatus: "canceled",
            subscriptionEndsAt: pastDate,
          });

          const result = await service.hasActiveSubscription(testOrgId);

          expect(result).toBe(false);
        });

        it("should return true for canceled subscription within grace period", async () => {
          const futureDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days from now
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionStatus: "canceled",
            subscriptionPlan: "plus",
            subscriptionEndsAt: futureDate,
          });

          const result = await service.hasActiveSubscription(testOrgId);

          expect(result).toBe(true);
        });

        it("should return true for past_due subscription", async () => {
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionStatus: "past_due",
            subscriptionPlan: "plus",
          });

          const result = await service.hasActiveSubscription(testOrgId);

          expect(result).toBe(true);
        });

        it("should return false when Polar customer not found", async () => {
          mockFetch.mockResolvedValue({ ok: false, status: 404 });

          const result = await service.hasActiveSubscription(testOrgId);

          expect(result).toBe(false);
        });
      });
    });

    describe("updateSubscription", () => {
      describe("Positive Cases", () => {
        it("should update subscription plan to plus", async () => {
          await service.updateSubscription(testOrgId, {
            subscriptionPlan: "plus",
            subscriptionStatus: "active",
          });

          expect(mockDbUpdate).toHaveBeenCalled();
        });

        it("should update subscription plan to pro", async () => {
          await service.updateSubscription(testOrgId, {
            subscriptionPlan: "pro",
            subscriptionStatus: "active",
          });

          expect(mockDbUpdate).toHaveBeenCalled();
        });

        it("should update Polar customer ID", async () => {
          await service.updateSubscription(testOrgId, {
            polarCustomerId: "new-polar-customer",
          });

          expect(mockDbUpdate).toHaveBeenCalled();
        });

        it("should update subscription dates", async () => {
          await service.updateSubscription(testOrgId, {
            subscriptionStartedAt: new Date("2024-02-01"),
            subscriptionEndsAt: new Date("2024-02-28"),
          });

          expect(mockDbUpdate).toHaveBeenCalled();
        });
      });

      describe("Seat shortfall", () => {
        beforeEach(() => {
          jest.spyOn(service, "getPlanLimits").mockResolvedValue({ plan: "pro", maxTeamMembers: PRO_INCLUDED_MEMBERS } as never);
        });

        it("uses the plan row's included members, not the catalog default", async () => {
          (service.getPlanLimits as jest.Mock).mockResolvedValue({ plan: "pro", maxTeamMembers: 40 });
          (countSeatsInUse as jest.Mock).mockResolvedValue(35);
          const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
          await service.updateSubscription(testOrgId, { memberUnits: 30 });
          await new Promise((resolve) => setTimeout(resolve, 0));
          expect(warn).not.toHaveBeenCalled();
          warn.mockRestore();
        });

        it.each([[26, true], [31, false], [null, false]])(
          "stores %s paid seats against 31 in use and warns only on a shortfall (%s)",
          async (memberUnits, warns) => {
            (countSeatsInUse as jest.Mock).mockResolvedValue(31);
            const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
            await service.updateSubscription(testOrgId, { memberUnits });
            await new Promise((resolve) => setTimeout(resolve, 0)); // the count is not awaited by the update
            expect(mockDbUpdate).toHaveBeenCalled();
            if (warns) {
              expect(warn).toHaveBeenCalledWith(expect.stringContaining("uses 31 seats but pays for 26"));
              expect(warn.mock.calls[0][0]).not.toContain(testOrgId);
              expect(warn.mock.calls[0][0]).toContain(testOrgId.slice(-8));
            } else expect(warn).not.toHaveBeenCalled();
            warn.mockRestore();
          },
        );

        it("warns for an active Pro subscription with no paid seats, but not for an ended one", async () => {
          (countSeatsInUse as jest.Mock).mockResolvedValue(31);
          const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
          await service.updateSubscription(testOrgId, { subscriptionPlan: "pro", subscriptionStatus: "none", memberUnits: null });
          await new Promise((resolve) => setTimeout(resolve, 0));
          expect(warn).not.toHaveBeenCalled();
          await service.updateSubscription(testOrgId, { subscriptionPlan: "pro", subscriptionStatus: "active", memberUnits: null });
          await new Promise((resolve) => setTimeout(resolve, 0));
          expect(warn).toHaveBeenCalledWith(expect.stringContaining(`pays for ${PRO_INCLUDED_MEMBERS}`));
          warn.mockRestore();
        });

        it("never fails or waits on the update when the count fails", async () => {
          (countSeatsInUse as jest.Mock).mockRejectedValue(new Error("pool exhausted"));
          await expect(service.updateSubscription(testOrgId, { memberUnits: 26 })).resolves.toBeUndefined();
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      });

      describe("Security Cases", () => {
        it("should block unlimited plan in cloud mode", async () => {
          await expect(
            service.updateSubscription(testOrgId, {
              subscriptionPlan: "unlimited",
            }),
          ).rejects.toThrow(
            "Unlimited plan is only available in self-hosted mode",
          );
        });

        it("should block invalid plan names in cloud mode", async () => {
          await expect(
            service.updateSubscription(testOrgId, {
              subscriptionPlan: "enterprise" as "plus", // Invalid plan, cast to valid type to test runtime validation
            }),
          ).rejects.toThrow("Invalid plan");
        });

        it("should allow unlimited plan in self-hosted mode", async () => {
          mockIsPolarEnabled.mockReturnValue(false);

          await service.updateSubscription(testOrgId, {
            subscriptionPlan: "unlimited",
          });

          expect(mockDbUpdate).toHaveBeenCalled();
        });

        it("should allow null subscriptionPlan for revocation in cloud mode", async () => {
          await service.updateSubscription(testOrgId, {
            subscriptionPlan: null,
            subscriptionStatus: "none",
          });

          expect(mockDbUpdate).toHaveBeenCalled();
        });
      });
    });

    describe("requiresSubscription", () => {
      it("should return true in cloud mode", () => {
        mockIsPolarEnabled.mockReturnValue(true);

        expect(service.requiresSubscription()).toBe(true);
      });

      it("should return false in self-hosted mode", () => {
        mockIsPolarEnabled.mockReturnValue(false);

        expect(service.requiresSubscription()).toBe(false);
      });
    });

    describe("blockUntilSubscribed", () => {
      describe("Positive Cases", () => {
        it("should not block with active subscription", async () => {
          await expect(
            service.blockUntilSubscribed(testOrgId),
          ).resolves.not.toThrow();
        });

        it("should not block in self-hosted mode", async () => {
          mockIsPolarEnabled.mockReturnValue(false);

          await expect(
            service.blockUntilSubscribed(testOrgId),
          ).resolves.not.toThrow();
        });
      });

      describe("Negative Cases", () => {
        it("should block a Free organization unless the caller allows Free", async () => {
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionPlan: null,
            subscriptionStatus: "none",
          });
          mockIsOnFreePlan.mockResolvedValue(true);

          await expect(service.blockUntilSubscribed(testOrgId)).rejects.toThrow(FREE_UPGRADE_MESSAGE);
          await expect(service.blockUntilSubscribed(testOrgId, { allowFree: true })).resolves.toBeUndefined();
        });

        it("should block without subscription in cloud mode", async () => {
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            subscriptionPlan: null,
            subscriptionStatus: "active",
          });

          await expect(service.blockUntilSubscribed(testOrgId)).rejects.toThrow(
            "Active subscription required",
          );
        });
      });
    });
  });

  // ==========================================================================
  // POLAR INTEGRATION TESTS
  // ==========================================================================

  describe("Polar Integration", () => {
    describe("requireValidPolarCustomer", () => {
      describe("Positive Cases", () => {
        it("should pass with valid Polar customer", async () => {
          await expect(
            service.requireValidPolarCustomer(testOrgId),
          ).resolves.not.toThrow();
        });

        it("should pass in self-hosted mode without customer", async () => {
          mockIsPolarEnabled.mockReturnValue(false);

          await expect(
            service.requireValidPolarCustomer(testOrgId),
          ).resolves.not.toThrow();
        });
      });

      describe("Negative Cases", () => {
        it("should throw when organization not found", async () => {
          mockDbQueryOrgFindFirst.mockResolvedValue(null);

          await expect(
            service.requireValidPolarCustomer(testOrgId),
          ).rejects.toThrow("Organization not found");
        });

        it("should throw when no Polar customer ID", async () => {
          mockDbQueryOrgFindFirst.mockResolvedValue({
            ...mockOrganization,
            polarCustomerId: null,
          });

          await expect(
            service.requireValidPolarCustomer(testOrgId),
          ).rejects.toThrow("No Polar customer found");
        });

        it("should throw when Polar customer not found in API", async () => {
          mockFetch.mockResolvedValue({ ok: false, status: 404 });

          await expect(
            service.requireValidPolarCustomer(testOrgId),
          ).rejects.toThrow("billing account was removed");
        });
      });

      describe("Soft-deleted customer", () => {
        it("rejects a 200 customer with deleted_at set", async () => {
          mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: "cus-1", deleted_at: "2026-12-01T00:00:00Z" }) });

          await expect(
            service.requireValidPolarCustomer(testOrgId),
          ).rejects.toThrow("billing account was removed");
        });

        it.each([
          ["deleted_at null", async () => ({ id: "cus-1", deleted_at: null })],
          ["an unreadable body", async () => { throw new SyntaxError("bad json"); }],
        ])("keeps access for a 200 customer with %s", async (_name, json) => {
          mockFetch.mockResolvedValue({ ok: true, status: 200, json });

          await expect(
            service.requireValidPolarCustomer(testOrgId),
          ).resolves.not.toThrow();
        });
      });

      describe("Edge Cases", () => {
        it("should handle Polar API timeout by failing open", async () => {
          mockFetch.mockRejectedValue(
            Object.assign(new Error("Timeout"), { name: "AbortError" }),
          );

          // Should NOT throw - fails open to avoid blocking legitimate users
          await expect(
            service.requireValidPolarCustomer(testOrgId),
          ).resolves.not.toThrow();
        });

        it.each([401, 403, 429, 500, 503])(
          "preserves local access on Polar HTTP %s without caching an invalid customer",
          async (status) => {
            mockFetch.mockResolvedValueOnce({ ok: false, status });

            await expect(
              service.requireValidPolarCustomer(testOrgId),
            ).resolves.not.toThrow();

            // Once the fail-open window has passed, a definitive 404 is honoured.
            const now = Date.now();
            const spy = jest.spyOn(Date, "now").mockReturnValue(now + 31000);
            mockFetch.mockResolvedValueOnce({ ok: false, status: 404 });
            await expect(
              service.requireValidPolarCustomer(testOrgId),
            ).rejects.toThrow("billing account was removed");
            expect(mockFetch).toHaveBeenCalledTimes(2);
            spy.mockRestore();
          },
        );

        it("should use sandbox URL in sandbox mode", async () => {
          mockGetPolarConfig.mockReturnValue({
            server: "sandbox",
            accessToken: "test-token",
          });

          await service.requireValidPolarCustomer(testOrgId);

          expect(mockFetch).toHaveBeenCalledWith(
            expect.stringContaining("sandbox-api.polar.sh"),
            expect.any(Object),
          );
        });

        it("should use production URL in production mode", async () => {
          mockGetPolarConfig.mockReturnValue({
            server: "production",
            accessToken: "test-token",
          });

          await service.requireValidPolarCustomer(testOrgId);

          expect(mockFetch).toHaveBeenCalledWith(
            expect.stringContaining("api.polar.sh"),
            expect.any(Object),
          );
        });

        it("should include Polar-Version header in customer validation request", async () => {
          mockGetPolarConfig.mockReturnValue({
            server: "production",
            accessToken: "test-token",
          });

          await service.requireValidPolarCustomer(testOrgId);

          expect(mockFetch).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({
              headers: expect.objectContaining({
                "Polar-Version": "2026-10",
              }),
            }),
          );
        });
      });
    });

    describe("Validation Caching", () => {
      it("should cache validation results", async () => {
        // First call - should hit API
        await service.requireValidPolarCustomer(testOrgId);
        expect(mockFetch).toHaveBeenCalledTimes(1);

        // Second call - should use cache
        await service.requireValidPolarCustomer(testOrgId);
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      describe("Polar outage (fail-open)", () => {
        let nowSpy: jest.SpyInstance;
        let now: number;
        beforeEach(() => {
          now = Date.now();
          nowSpy = jest.spyOn(Date, "now").mockImplementation(() => now);
        });
        afterEach(() => nowSpy.mockRestore());

        it.each([
          ["timeout", () => mockFetch.mockRejectedValue(Object.assign(new Error("t"), { name: "AbortError" }))],
          ["network error", () => mockFetch.mockRejectedValue(new Error("Network error"))],
          ["HTTP 503", () => mockFetch.mockResolvedValue({ ok: false, status: 503 })],
        ])("after a %s, repeats within the window make no fetch and fail open", async (_name, fail) => {
          fail();
          await service.requireValidPolarCustomer(testOrgId);
          await service.requireValidPolarCustomer(testOrgId);
          await service.blockUntilSubscribed(testOrgId);
          expect(mockFetch).toHaveBeenCalledTimes(1);

          // After the window Polar is asked again, and a recovered answer is cached normally.
          now += 31000;
          mockFetch.mockReset();
          mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: "cus-1", deleted_at: null }) });
          await service.requireValidPolarCustomer(testOrgId);
          expect(mockFetch).toHaveBeenCalledTimes(1);
          now += 31000;
          await service.requireValidPolarCustomer(testOrgId);
          expect(mockFetch).toHaveBeenCalledTimes(1);
        });

        it("does not turn a cached 404 into a fail-open, or a fail-open into invalid", async () => {
          mockFetch.mockResolvedValue({ ok: false, status: 404 });
          await expect(service.requireValidPolarCustomer(testOrgId)).rejects.toThrow("billing account was removed");
          await expect(service.requireValidPolarCustomer(testOrgId)).rejects.toThrow("billing account was removed");
          expect(mockFetch).toHaveBeenCalledTimes(1);
        });
      });
    });
  });

  // ==========================================================================
  // USAGE RESET TESTS
  // ==========================================================================

  describe("Usage Reset", () => {
    describe("resetUsageCounters", () => {
      it("should reset all usage counters", async () => {
        await service.resetUsageCounters(testOrgId);

        expect(mockDbUpdate).toHaveBeenCalled();
      });

      it("should use existing subscription dates when available", async () => {
        await service.resetUsageCounters(testOrgId);

        expect(mockDbUpdate).toHaveBeenCalled();
      });

      it("should calculate 30-day period when no subscription dates", async () => {
        mockDbQueryOrgFindFirst.mockResolvedValue({
          ...mockOrganization,
          subscriptionStartedAt: null,
          subscriptionEndsAt: null,
        });

        await service.resetUsageCounters(testOrgId);

        expect(mockDbUpdate).toHaveBeenCalled();
      });
    });

    describe("applyUsagePeriod", () => {
    const start = new Date("2026-09-01T00:00:00Z");
    const end = new Date("2026-10-01T00:00:00Z");
    const mockUpdates = (resetRows: unknown[]) => {
      const calls: { set: Record<string, unknown>; where: unknown }[] = [];
      mockDbUpdate.mockImplementation(() => ({
        set: (set: Record<string, unknown>) => ({
          where: (where: unknown) => {
            calls.push({ set, where });
            return Object.assign(Promise.resolve(), { returning: jest.fn().mockResolvedValue(resetRows) });
          },
        }),
      }));
      // A dated reset first moves usage already sent into the new window; the organization updates follow it.
      return Object.assign(calls, { org: () => calls.filter((call) => !("billingPeriodStart" in call.set)) });
    };

    it("resets and stops when a newer period starts, recounting usage already sent in the new window", async () => {
      const calls = mockUpdates([{ id: testOrgId }]);
      await expect(service.applyUsagePeriod(testOrgId, start, end, false)).resolves.toBe(true);
      expect(calls[0].set).toEqual({ billingPeriodStart: start, billingPeriodEnd: end });
      const restamp = new PgDialect().sqlToQuery(calls[0].where as never);
      expect(restamp.sql).toContain('"usage_events"."synced_to_polar" = $');
      expect(restamp.sql).toContain('"usage_events"."created_at" >= $');
      expect(calls.org()).toHaveLength(1);
      expect(calls.org()[0].set).toMatchObject({ usagePeriodStart: start, usagePeriodEnd: end });
      const used = new PgDialect().sqlToQuery(calls.org()[0].set.playwrightMinutesUsed as never);
      expect(used.sql).toContain("SUM(");
      expect(used.params).toEqual(expect.arrayContaining(["playwright_execution", "monitor_execution", start.toISOString()]));
    });

    it("moves only the end of a window at or after its start when no reset happens", async () => {
      const calls = mockUpdates([]);
      await expect(service.applyUsagePeriod(testOrgId, start, end, false)).resolves.toBe(false);
      expect(calls.org()).toHaveLength(2);
      expect(calls.org()[1].set).not.toHaveProperty("playwrightMinutesUsed");
      // The end never moves back for the same start: an older end keeps the stored one.
      const endValue = new PgDialect().sqlToQuery(calls.org()[1].set.usagePeriodEnd as never);
      expect(endValue.sql).toBe('CASE WHEN "organization"."usage_period_start" = $1::timestamptz AND "organization"."usage_period_end" > $2::timestamptz THEN "organization"."usage_period_end" ELSE $3::timestamptz END');
      expect(endValue.params).toEqual([start.toISOString(), end.toISOString(), end.toISOString()]);
      const predicate = new PgDialect().sqlToQuery(calls.org()[1].where as never);
      expect(predicate.sql).toContain('"organization"."usage_period_start" <=');
      expect(predicate.params).toContain(testOrgId);
    });

    it("never resets while past due, only moves the end", async () => {
      const calls = mockUpdates([{ id: testOrgId }]);
      await expect(service.applyUsagePeriod(testOrgId, start, end, true)).resolves.toBe(false);
      expect(calls).toHaveLength(1);
      expect(calls[0].set).not.toHaveProperty("playwrightMinutesUsed");
    });

    it("initializes an unset window for a past-due event without dates", async () => {
      const calls = mockUpdates([{ id: testOrgId }]);
      await expect(service.applyUsagePeriod(testOrgId, null, null, true)).resolves.toBe(true);
      expect(calls).toHaveLength(1);
      const predicate = new PgDialect().sqlToQuery(calls[0].where as never);
      expect(predicate.sql).toContain('"organization"."usage_period_start" is null');
    });

    it.each([[null, end], [start, null], [end, start], [start, start]])(
      "writes no end for missing or inverted dates (%s, %s)", async (from, to) => {
        const calls = mockUpdates([]);
        await expect(service.applyUsagePeriod(testOrgId, from, to, true)).resolves.toBe(false);
        expect(calls.filter((call) => !("playwrightMinutesUsed" in call.set))).toHaveLength(0);
      });

    it("keeps a stored end that runs past the new start when asked, and otherwise opens the next period", async () => {
      const calls = mockUpdates([{ id: testOrgId }]);
      await service.resetUsageCountersWithDates(testOrgId, start, end, undefined, true);
      const value = new PgDialect().sqlToQuery(calls.org()[0].set.usagePeriodEnd as never);
      expect(value.sql).toBe('CASE WHEN "organization"."usage_period_end" > $1::timestamptz THEN "organization"."usage_period_end" ELSE $2::timestamptz END');
      expect(value.params).toEqual([start.toISOString(), end.toISOString()]);
    });
  });

  describe("resetUsageCountersWithDates", () => {
      it("never resets for an inverted provider period", async () => {
        mockDbUpdate.mockClear();
        await expect(service.resetUsageCountersWithDates(testOrgId, new Date("2026-12-01T00:00:00Z"), new Date("2026-11-01T00:00:00Z"))).resolves.toBe(false);
        await expect(service.applyUsagePeriod(testOrgId, new Date("2026-12-01T00:00:00Z"), new Date("2026-12-01T00:00:00Z"), false)).resolves.toBe(false);
        expect(mockDbUpdate).not.toHaveBeenCalled();
      });
      it("guards rollover atomically by organization and strictly newer period", async () => {
        const returning = jest.fn().mockResolvedValue([]);
        const where = jest.fn().mockReturnValue({ returning });
        mockDbUpdate.mockReturnValue({
          set: jest.fn().mockReturnValue({ where }),
        });
        const start = new Date("2026-09-01T00:00:00Z");

        await expect(
          service.resetUsageCountersWithDates(testOrgId, start, null),
        ).resolves.toBe(false);

        const predicate = new PgDialect().sqlToQuery(where.mock.calls[0][0]);
        expect(predicate.sql).toContain('"organization"."id" =');
        expect(predicate.sql).toContain(
          '"organization"."usage_period_start" is null',
        );
        expect(predicate.sql).toContain(
          '"organization"."usage_period_start" <',
        );
        expect(predicate.params).toContain(testOrgId);
        expect(predicate.params).toContain(start.toISOString());
      });

      it("allows missing-date initialization only when no usage period exists", async () => {
        const returning = jest.fn().mockResolvedValue([{ id: testOrgId }]);
        const where = jest.fn().mockReturnValue({ returning });
        mockDbUpdate.mockReturnValue({
          set: jest.fn().mockReturnValue({ where }),
        });

        await expect(
          service.resetUsageCountersWithDates(testOrgId, null, null),
        ).resolves.toBe(true);

        const predicate = new PgDialect().sqlToQuery(where.mock.calls[0][0]);
        expect(predicate.sql).toContain(
          '"organization"."usage_period_start" is null',
        );
        expect(predicate.sql).not.toContain(" < ");
        expect(predicate.params).toEqual([testOrgId]);
      });

      it("should reset counters with provided dates", async () => {
        const startDate = new Date("2024-02-01");
        const endDate = new Date("2024-02-28");

        await service.resetUsageCountersWithDates(
          testOrgId,
          startDate,
          endDate,
        );

        expect(mockDbUpdate).toHaveBeenCalled();
      });

      it("should use current date when start date is null", async () => {
        const endDate = new Date(Date.now() + 30 * 86_400_000);

        await service.resetUsageCountersWithDates(testOrgId, null, endDate);

        expect(mockDbUpdate).toHaveBeenCalled();
      });

      it("opens no window when start date is null and the end has passed", async () => {
        mockDbUpdate.mockClear();
        await expect(service.resetUsageCountersWithDates(testOrgId, null, new Date("2024-02-28"))).resolves.toBe(false);
        expect(mockDbUpdate).not.toHaveBeenCalled();
      });

      it("should calculate end date when end date is null", async () => {
        const startDate = new Date("2024-02-01");

        await service.resetUsageCountersWithDates(testOrgId, startDate, null);

        expect(mockDbUpdate).toHaveBeenCalled();
      });
    });
  });

  // ==========================================================================
  // EFFECTIVE PLAN TESTS
  // ==========================================================================

  describe("getEffectivePlan", () => {
    describe("Positive Cases", () => {
      it("should return plan for subscribed users", async () => {
        const result = await service.getEffectivePlan(testOrgId);

        expect(result.plan).toBe("plus");
      });
    });

    describe("Negative Cases", () => {
      it("should return the Free plan for an organization with no subscription", async () => {
        mockDbQueryOrgFindFirst.mockResolvedValue({
          ...mockOrganization,
          subscriptionPlan: null,
          subscriptionStatus: "none",
        });
        mockDbQueryPlanLimitsFindFirst.mockResolvedValue({
          ...mockPlanLimits,
          id: "plan-free",
          plan: "free" as const,
          maxMonitors: 3,
        });
        mockIsOnFreePlan.mockResolvedValue(true);

        const result = await service.getEffectivePlan(testOrgId);

        expect(result.plan).toBe("free");
        expect(result.maxMonitors).toBe(3);
      });

      it("should throw descriptive error for an active subscription that could not be confirmed", async () => {
        mockDbQueryOrgFindFirst.mockResolvedValue({
          ...mockOrganization,
          subscriptionPlan: null,
          subscriptionStatus: "active",
        });

        await expect(service.getEffectivePlan(testOrgId)).rejects.toThrow(
          "Subscription required",
        );
      });

      it("should re-throw other errors", async () => {
        mockDbQueryOrgFindFirst.mockRejectedValue(new Error("Database error"));

        await expect(service.getEffectivePlan(testOrgId)).rejects.toThrow(
          "Database error",
        );
      });
    });
  });

  describe("getSubscriptionAccessStatus", () => {
    it("denies paid access without the organization's Polar customer binding", async () => {
      mockDbQueryOrgFindFirst.mockResolvedValue({ ...mockOrganization, polarCustomerId: null });
      await expect(service.getSubscriptionAccessStatus(testOrgId)).resolves.toMatchObject({
        isActive: false, plan: null, reason: "polar_customer_missing",
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("should allow active paid subscriptions", async () => {
      const result = await service.getSubscriptionAccessStatus(testOrgId);

      expect(result).toMatchObject({
        isActive: true,
        plan: "plus",
        status: "active",
        reason: "active",
      });
    });

    it("should allow canceled subscriptions during grace period", async () => {
      const futureDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      mockDbQueryOrgFindFirst.mockResolvedValue({
        ...mockOrganization,
        subscriptionStatus: "canceled",
        subscriptionEndsAt: futureDate,
      });

      const result = await service.getSubscriptionAccessStatus(testOrgId);

      expect(result).toMatchObject({
        isActive: true,
        plan: "plus",
        status: "canceled",
        reason: "canceled_in_grace",
      });
    });

    it("should deny canceled subscriptions after grace period", async () => {
      const pastDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
      mockDbQueryOrgFindFirst.mockResolvedValue({
        ...mockOrganization,
        subscriptionStatus: "canceled",
        subscriptionEndsAt: pastDate,
      });

      const result = await service.getSubscriptionAccessStatus(testOrgId);

      expect(result).toMatchObject({
        isActive: false,
        plan: "plus",
        status: "canceled",
        reason: "canceled_expired",
      });
    });

    it("should allow past_due subscriptions while payment retries", async () => {
      mockDbQueryOrgFindFirst.mockResolvedValue({
        ...mockOrganization,
        subscriptionStatus: "past_due",
      });

      const result = await service.getSubscriptionAccessStatus(testOrgId);

      expect(result).toMatchObject({
        isActive: true,
        plan: "plus",
        status: "past_due",
        reason: "past_due",
      });
    });

    it("should deny invalid cloud plans", async () => {
      mockDbQueryOrgFindFirst.mockResolvedValue({
        ...mockOrganization,
        subscriptionPlan: "unlimited",
      });

      const result = await service.getSubscriptionAccessStatus(testOrgId);

      expect(result).toMatchObject({
        isActive: false,
        plan: null,
        reason: "invalid_plan",
      });
    });
  });

  // ==========================================================================
  // BOUNDARY AND EDGE CASES
  // ==========================================================================

  describe("Boundary Cases", () => {
    describe("Plan Limits", () => {
      it("should handle plan with zero limits", async () => {
        mockDbQueryPlanLimitsFindFirst.mockResolvedValue({
          ...mockPlanLimits,
          playwrightMinutesIncluded: 0,
          k6VuMinutesIncluded: 0,
          aiCreditsIncluded: 0,
        });

        const result = await service.getPlanLimits("plus");

        expect(result.playwrightMinutesIncluded).toBe(0);
      });

      it("should handle maximum plan limits", async () => {
        mockDbQueryPlanLimitsFindFirst.mockResolvedValue({
          ...mockPlanLimits,
          playwrightMinutesIncluded: Number.MAX_SAFE_INTEGER,
        });

        const result = await service.getPlanLimits("plus");

        expect(result.playwrightMinutesIncluded).toBe(Number.MAX_SAFE_INTEGER);
      });
    });

    describe("Organization IDs", () => {
      it("should handle empty organization ID", async () => {
        mockDbQueryOrgFindFirst.mockResolvedValue(null);

        await expect(service.getOrganizationPlan("")).rejects.toThrow(
          "Organization not found",
        );
      });

      it("should handle very long organization ID", async () => {
        const longId = "a".repeat(1000);
        mockDbQueryOrgFindFirst.mockResolvedValue(null);

        await expect(service.getOrganizationPlan(longId)).rejects.toThrow(
          "Organization not found",
        );
      });

      it("should handle special characters in organization ID", async () => {
        const specialId = "org-<script>alert(1)</script>";
        mockDbQueryOrgFindFirst.mockResolvedValue(null);

        await expect(service.getOrganizationPlan(specialId)).rejects.toThrow(
          "Organization not found",
        );
      });
    });

    describe("Concurrent Operations", () => {
      it("should handle concurrent usage tracking calls", async () => {
        const promises = Array.from({ length: 10 }, () =>
          service.trackPlaywrightUsage(testOrgId, 5),
        );

        await expect(Promise.all(promises)).resolves.not.toThrow();
      });

      it("should handle concurrent plan lookups", async () => {
        const promises = Array.from({ length: 10 }, () =>
          service.getOrganizationPlan(testOrgId),
        );

        const results = await Promise.all(promises);
        results.forEach((result) => {
          expect(result.plan).toBe("plus");
        });
      });
    });
  });

  // ==========================================================================
  // ERROR HANDLING TESTS
  // ==========================================================================

  describe("Error Handling", () => {
    describe("Database Errors", () => {
      it("should propagate database connection errors", async () => {
        mockDbQueryOrgFindFirst.mockRejectedValue(
          new Error("Database connection failed"),
        );

        await expect(service.getOrganizationPlan(testOrgId)).rejects.toThrow(
          "Database connection failed",
        );
      });

      it("should propagate database query errors", async () => {
        mockDbQueryPlanLimitsFindFirst.mockRejectedValue(
          new Error("Query timeout"),
        );

        await expect(service.getPlanLimits("plus")).rejects.toThrow(
          "Query timeout",
        );
      });
    });

    describe("API Errors", () => {
      it("should handle missing Polar config", async () => {
        mockGetPolarConfig.mockReturnValue(null);

        await expect(
          service.requireValidPolarCustomer(testOrgId),
        ).rejects.toThrow();
      });

      it("should handle malformed API response", async () => {
        mockFetch.mockResolvedValue({
          ok: false,
          status: 0,
        });

        await expect(
          service.requireValidPolarCustomer(testOrgId),
        ).resolves.not.toThrow();
      });
    });
  });
});
