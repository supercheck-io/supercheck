/** @jest-environment node */
jest.mock("@/lib/auth-context", () => ({
  requireUserAuthContext: jest.fn(async () => ({ userId: "user_1", organizationId: "org_1" })),
  isAuthError: jest.fn(() => false),
  authErrorStatus: jest.fn(() => 401),
}));
jest.mock("@/lib/rbac/middleware", () => ({ getUserOrgRole: jest.fn(async () => "org_owner") }));
jest.mock("@/lib/rbac/permissions", () => ({ Role: { ORG_ADMIN: "org_admin", ORG_OWNER: "org_owner" } }));

const counters = (used: number, included: number) => ({ used, included, overage: 0, overageCostCents: 0, percentage: 0 });
let metrics = {
  playwrightMinutes: counters(0, 60),
  k6VuMinutes: counters(0, 0),
  aiCredits: counters(0, 10),
  sreInvestigations: counters(0, 5),
  totalOverageCostCents: 0,
  periodStart: null,
  periodEnd: null,
};
jest.mock("@/lib/services/polar-usage.service", () => ({
  polarUsageService: {
    getUsageMetrics: jest.fn(async () => metrics),
    getSpendingStatus: jest.fn(async () => ({ currentSpendingCents: 0, limitCents: null, limitEnabled: false, hardStopEnabled: false, percentageUsed: 0, isAtLimit: false, remainingCents: null })),
  },
}));
const mockPlan = jest.fn();
jest.mock("@/lib/services/subscription-service", () => ({
  subscriptionService: {
    getOrganizationPlanSafe: (...args: unknown[]) => mockPlan(...args),
    getUsageSafe: jest.fn(async () => ({
      playwrightMinutes: { used: 10, included: 60, overage: 0 },
      k6VuMinutes: { used: 10, included: 750, overage: 0 },
      aiCredits: { used: 0, included: 10, overage: 0 },
      sreInvestigations: { used: 1, included: 5, overage: 0 },
    })),
  },
}));

import { GET } from "./route";
import { polarUsageService } from "@/lib/services/polar-usage.service";

describe("GET /api/billing/usage for a trial", () => {
  it("reports a trial's own usage, matching /api/billing/current", async () => {
    mockPlan.mockResolvedValue({ id: "trial" });
    const body = await (await GET()).json();
    expect(body.usage.playwrightMinutes).toMatchObject({ used: 10, included: 60, percentage: 16, overage: 0 });
    expect(body.usage.k6VuMinutes).toMatchObject({ used: 10, included: 750, percentage: 1 });
    expect(body.usage.totalOverageCostCents).toBe(0);
  });

  it("reports the billing counters for a paid plan", async () => {
    mockPlan.mockResolvedValue({ id: "plus" });
    const body = await (await GET()).json();
    expect(body.usage.playwrightMinutes).toMatchObject({ used: 0, included: 60 });
  });

  it("computes a trial's spending from its own usage, not stale paid counters", async () => {
    mockPlan.mockResolvedValue({ id: "trial" });
    metrics = { ...metrics, totalOverageCostCents: 5000 };
    await GET();
    expect(polarUsageService.getSpendingStatus).toHaveBeenLastCalledWith("org_1", undefined, expect.objectContaining({ totalOverageCostCents: 0 }));
  });

  it("counts no overage after a subscription ended, even above the old allowance", async () => {
    mockPlan.mockResolvedValue({ id: "blocked" });
    metrics = { ...metrics, playwrightMinutes: { ...counters(90, 0), overage: 90, overageCostCents: 90, percentage: 100 }, totalOverageCostCents: 5000 };
    const body = await (await GET()).json();
    expect(body.usage.playwrightMinutes).toEqual({ used: 90, included: 0, overage: 0, overageCostCents: 0, percentage: 0 });
    expect(polarUsageService.getSpendingStatus).toHaveBeenLastCalledWith("org_1", undefined, expect.objectContaining({ totalOverageCostCents: 0 }));
  });
});
