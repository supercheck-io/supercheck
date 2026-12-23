/** @jest-environment node */

jest.mock("@/utils/db", () => ({ db: { update: jest.fn(), select: jest.fn() } }));
jest.mock("./subscription-service", () => ({
  subscriptionService: { getOrganizationPlan: jest.fn() },
}));
jest.mock("@/lib/feature-flags", () => ({
  isCloudHosted: jest.fn(), isPolarEnabled: jest.fn(),
}));

import { db } from "@/utils/db";
import { isCloudHosted, isPolarEnabled } from "@/lib/feature-flags";
import { subscriptionService } from "./subscription-service";
import { UsageTracker } from "./usage-tracker";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

describe("AI credit admission", () => {
  const tracker = new UsageTracker();
  const returning = jest.fn();
  const limit = jest.fn();
  const where = jest.fn((_condition: SQL) => ({ returning }));

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(isCloudHosted).mockReturnValue(true);
    jest.mocked(isPolarEnabled).mockReturnValue(true);
    jest.mocked(subscriptionService.getOrganizationPlan).mockResolvedValue({
      plan: "plus", aiCreditsIncluded: 100,
    } as Awaited<ReturnType<typeof subscriptionService.getOrganizationPlan>>);
    jest.mocked(db.update).mockReturnValue({ set: () => ({ where }) } as never);
    jest.mocked(db.select).mockReturnValue({ from: () => ({ where: () => ({ limit }) }) } as never);
    returning.mockResolvedValue([{ aiCreditsUsed: 100 }]);
    limit.mockResolvedValue([{ aiCreditsUsed: 100, subscriptionPlan: "plus" }]);
  });

  it("admits the final included credit and denies further usage", async () => {
    await expect(tracker.consumeAICredit("org-1", "ai_create")).resolves.toMatchObject({ allowed: true, used: 100 });
    returning.mockResolvedValue([]);
    await expect(tracker.consumeAICredit("org-1", "ai_create")).resolves.toMatchObject({ allowed: false, status: 429, used: 100 });
  });

  it.each([
    ["plus", "Credits reset at the start of your next billing cycle. Upgrade to Pro for more."],
    ["pro", "Credits reset at the start of your next billing cycle."],
  ] as const)("tells a %s organization what to do when its AI credits run out", async (plan, advice) => {
    jest.mocked(subscriptionService.getOrganizationPlan).mockResolvedValue({
      plan, aiCreditsIncluded: 100,
    } as Awaited<ReturnType<typeof subscriptionService.getOrganizationPlan>>);
    returning.mockResolvedValue([]);
    limit.mockResolvedValue([{ aiCreditsUsed: 100, subscriptionPlan: plan }]);
    const { reason } = await tracker.consumeAICredit("org-1", "ai_fix");
    expect(reason).toBe(`You've used all 100 AI credits included in your ${plan} plan this month. ${advice}`);
  });

  it("meters trial AI credits against the entitlement without requiring a subscription", async () => {
    jest.mocked(subscriptionService.getOrganizationPlan).mockResolvedValue({
      id: "trial", plan: "plus", aiCreditsIncluded: 100,
    } as Awaited<ReturnType<typeof subscriptionService.getOrganizationPlan>>);
    returning.mockResolvedValue([{ aiCreditsUsed: 7 }]);
    await expect(tracker.consumeAICredit("org-1", "ai_create")).resolves.toMatchObject({ allowed: true, used: 7, limit: 100 });
    const query = new PgDialect().sqlToQuery(where.mock.calls[0][0] as SQL);
    expect(query.sql).not.toContain("polar_customer_id");
    expect(query.sql).not.toContain("subscription_status");
  });

  it("stops trial AI credits at the allowance with a subscribe message", async () => {
    jest.mocked(subscriptionService.getOrganizationPlan).mockResolvedValue({
      id: "trial", plan: "plus", aiCreditsIncluded: 100,
    } as Awaited<ReturnType<typeof subscriptionService.getOrganizationPlan>>);
    returning.mockResolvedValue([]);
    await expect(tracker.consumeAICredit("org-1", "ai_fix")).resolves.toMatchObject({
      allowed: false, status: 429, limit: 100, reason: expect.stringContaining("trial"),
    });
  });

  it("denies usage if the atomic credit write fails", async () => {
    returning.mockRejectedValue(new Error("database unavailable"));
    await expect(tracker.consumeAICredit("org-1", "ai_fix")).resolves.toMatchObject({ allowed: false, status: 503 });
  });

  it("guards the credit write against concurrent plan changes and revocation", async () => {
    returning.mockResolvedValue([]);
    limit.mockResolvedValue([{ aiCreditsUsed: 10, subscriptionPlan: "pro" }]);
    await expect(tracker.consumeAICredit("org-1", "ai_fix")).resolves.toMatchObject({ allowed: false, status: 503 });
    const query = new PgDialect().sqlToQuery(where.mock.calls[0][0] as SQL);
    expect(query.sql).toContain('"organization"."subscription_plan"');
    expect(query.sql).toContain('"organization"."subscription_status"');
    expect(query.sql).toContain('"organization"."subscription_ends_at"');
    expect(query.sql).toContain('"organization"."polar_customer_id" is not null');
    expect(query.params).toEqual(expect.arrayContaining(["plus", "active", "past_due", "canceled"]));
  });

  it("denies usage if subscription lookup fails", async () => {
    jest.mocked(subscriptionService.getOrganizationPlan).mockRejectedValue(new Error("subscription unavailable"));
    await expect(tracker.consumeAICredit("org-1", "ai_analyze")).resolves.toMatchObject({ allowed: false, status: 503 });
    expect(db.update).not.toHaveBeenCalled();
  });

  it("denies usage if the organization disappeared", async () => {
    returning.mockResolvedValue([]);
    limit.mockResolvedValue([]);
    await expect(tracker.consumeAICredit("org-1", "ai_fix")).resolves.toMatchObject({ allowed: false, status: 503 });
  });

  it("does not interpret missing cloud credentials as self-hosted", async () => {
    jest.mocked(isPolarEnabled).mockReturnValue(false);
    await expect(tracker.consumeAICredit("org-1", "ai_fix")).resolves.toMatchObject({ allowed: false, status: 503 });
    expect(db.update).not.toHaveBeenCalled();
  });

  it("keeps self-hosted AI independent of Polar", async () => {
    jest.mocked(isCloudHosted).mockReturnValue(false);
    jest.mocked(isPolarEnabled).mockReturnValue(false);
    await expect(tracker.consumeAICredit("org-1", "ai_fix")).resolves.toEqual({ allowed: true });
    expect(db.update).not.toHaveBeenCalled();
  });

  it("refund decrements atomically, floored at 0, and is skipped off-cloud", async () => {
    await tracker.refundAICredit("org-1", "ai_fix");
    const query = new PgDialect().sqlToQuery(where.mock.calls[0][0] as SQL);
    expect(query.sql).toContain("> 0");
    jest.mocked(isCloudHosted).mockReturnValue(false);
    await tracker.refundAICredit("org-1", "ai_fix");
    expect(db.update).toHaveBeenCalledTimes(1);
  });

  it("with one credit left, concurrent consumers admit exactly one", async () => {
    let remaining = 1;
    returning.mockImplementation(async () => (remaining-- > 0 ? [{ aiCreditsUsed: 100 }] : []));
    const results = await Promise.all([1, 2, 3].map(() => tracker.consumeAICredit("org-1", "ai_fix")));
    expect(results.filter((r) => r.allowed)).toHaveLength(1);
  });
});
