jest.mock("@/lib/execution/trial-lifecycle", () => ({ restoreTrialSuspensions: jest.fn().mockResolvedValue({ monitorsResumed: 0, statusPagesRestored: 0 }) }));
jest.mock("@/lib/services/subscription-service", () => ({
  subscriptionService: {
    updateSubscription: jest.fn(),
    applyUsagePeriod: jest.fn(),
    resetUsageCountersWithDates: jest.fn(),
  },
}));

jest.mock("@/lib/services/billing-settings.service", () => ({
  billingSettingsService: {
    resetNotificationsForPeriod: jest.fn(),
  },
}));

jest.mock("@/utils/db", () => ({
  db: {
    insert: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    select: jest.fn(),
    query: {
      webhookIdempotency: { findFirst: jest.fn() },
      organization: {
        findFirst: jest.fn(),
        // Customer lookups ask for up to two matches; these tests stub the single match through findFirst.
        findMany: jest.fn(async (...args: unknown[]) => {
          const row = await (jest.requireMock("@/utils/db").db.query.organization.findFirst as (...a: unknown[]) => Promise<unknown>)(...args);
          return row ? [row] : [];
        }),
      },
      member: { findFirst: jest.fn(), findMany: jest.fn() },
    },
  },
}));

// Handler tests exercise binding/status logic; transaction/order invariants are
// covered independently in polar-event-transaction.spec.ts.
jest.mock("./polar-event-transaction", () => ({
  getPolarWebhookDb: () => jest.requireMock("@/utils/db").db,
  runOrderedPolarEvent: jest.fn((_input, apply) => apply()),
  getPolarWebhookOrganizationId: () => "org_123",
  UnrecoverableWebhookError: jest.requireActual("./polar-event-transaction").UnrecoverableWebhookError,
}));

jest.mock("@/db/schema", () => ({
  auditLogs: { id: "auditLogs.id", action: "auditLogs.action", details: "auditLogs.details" },
  organization: {
    id: "organization.id",
    polarCustomerId: "organization.polarCustomerId",
    subscriptionId: "organization.subscriptionId",
  },
  webhookIdempotency: {
    id: "webhookIdempotency.id",
    webhookId: "webhookIdempotency.webhookId",
    eventType: "webhookIdempotency.eventType",
    resultStatus: "webhookIdempotency.resultStatus",
    expiresAt: "webhookIdempotency.expiresAt",
  },
  member: {
    id: "member.id",
    organizationId: "member.organizationId",
    userId: "member.userId",
    role: "member.role",
  },
}));

jest.mock("drizzle-orm", () => ({
  and: jest.fn((...args) => ({ op: "and", args })),
  eq: jest.fn((left, right) => ({ op: "eq", left, right })),
  isNull: jest.fn((value) => ({ op: "isNull", value })),
  lt: jest.fn((left, right) => ({ op: "lt", left, right })),
  lte: jest.fn((left, right) => ({ op: "lte", left, right })),
  or: jest.fn((...args) => ({ op: "or", args })),
  sql: jest.fn(() => ({ op: "sql" })),
}));

import { db } from "@/utils/db";
import { subscriptionService } from "@/lib/services/subscription-service";
import { billingSettingsService } from "@/lib/services/billing-settings.service";
import {
  getSubscriptionDatesFromPayload,
  handleSubscriptionActive,
  handleSubscriptionCreated,
  handleSubscriptionPastDue,
  handleSubscriptionCanceled,
  handleSubscriptionUpdated,
  handleSubscriptionUncanceled,
  handleOrderPaid,
  handleRefund,
  handleCustomerStateChanged,
  handleCustomerCreated,
} from "./polar-webhooks";
import { runOrderedPolarEvent } from "./polar-event-transaction";

describe("Polar webhook helpers", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (
      subscriptionService.applyUsagePeriod as jest.Mock
    ).mockResolvedValue(true);
    process.env.POLAR_PLUS_PRODUCT_ID = "prod_plus";
    process.env.POLAR_PRO_PRODUCT_ID = "prod_pro";
  });

  function mockWebhookClaim() {
    const returning = jest.fn().mockResolvedValue([{ id: "claim_1" }]);
    const onConflictDoNothing = jest.fn().mockReturnValue({ returning });
    const values = jest.fn().mockReturnValue({ onConflictDoNothing });
    (db.insert as jest.Mock).mockReturnValue({ values });

    const where = jest.fn().mockResolvedValue(undefined);
    const set = jest.fn().mockReturnValue({ where });
    (db.update as jest.Mock).mockReturnValue({ set });

    return { set };
  }

  it("binds organization-scoped customer events only after checking the metadata owner", async () => {
    (db.query.organization.findFirst as jest.Mock).mockResolvedValue({ id: "org-a", polarCustomerId: null });
    (db.query.member.findFirst as jest.Mock).mockResolvedValue({ id: "owner-membership" });
    const returning = jest.fn().mockResolvedValue([{ id: "org-a" }]);
    const where = jest.fn().mockReturnValue({ returning });
    const set = jest.fn().mockReturnValue({ where });
    (db.update as jest.Mock).mockReturnValue({ set });
    await handleCustomerCreated({ data: {
      id: "customer-a", externalId: "organization:org-a",
      metadata: { referenceId: "org-a", userId: "0198a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a01" },
    } });
    expect(db.query.member.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { op: "and", args: [
        { op: "eq", left: "member.organizationId", right: "org-a" },
        { op: "eq", left: "member.userId", right: "0198a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a01" },
        { op: "eq", left: "member.role", right: "org_owner" },
      ] },
    }));
    expect(set).toHaveBeenCalledWith({ polarCustomerId: "customer-a" });
  });

  describe("handleRefund", () => {
    const reconcile = jest.fn().mockResolvedValue(true);
    beforeEach(() => {
      reconcile.mockClear();
      jest.doMock("@/lib/services/subscription-reconciliation", () => ({ reconcilePolarSubscription: reconcile, reconciliationErrorReason: (e: Error) => e.message }));
    });
    afterAll(() => jest.dontMock("@/lib/services/subscription-reconciliation"));

    it("logs with truncated ids and reconciles the organization without changing the plan", async () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      (db.query.organization.findFirst as jest.Mock).mockResolvedValue({ id: "org-a" });
      await handleRefund({ data: { id: "order-1234567890", customerId: "customer-1234567890", refundedAmount: 500, currency: "usd" } }, "order.refunded");
      expect(warn).toHaveBeenCalledWith("[Polar] order.refunded: order-12... customer customer... refunded 500 usd");
      expect(reconcile).toHaveBeenCalledWith("org-a");
      expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it("handles refund.created for the same refund by reconciling again harmlessly", async () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      (db.query.organization.findFirst as jest.Mock).mockResolvedValue({ id: "org-a" });
      const refund = { data: { id: "refund-1234567890", customer_id: "customer-1234567890", amount: 500, currency: "usd" } };
      await handleRefund(refund, "refund.created");
      await handleRefund(refund, "refund.created");
      expect(warn).toHaveBeenCalledWith("[Polar] refund.created: refund-1... customer customer... refunded 500 usd");
      expect(reconcile).toHaveBeenCalledTimes(2);
      expect(db.update).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it("omits a currency that is not a three-letter code", async () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      (db.query.organization.findFirst as jest.Mock).mockResolvedValue(undefined);
      await handleRefund({ data: { id: "r1", customer_id: "c1", amount: 5, currency: "usd\ninjected" } }, "refund.created");
      expect(warn).toHaveBeenCalledWith("[Polar] refund.created: r1 customer c1 refunded 5");
      warn.mockRestore();
    });

    it("acknowledges the refund when reconciliation fails, leaving repair to the scheduled pass", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    (db.query.organization.findFirst as jest.Mock).mockResolvedValue({ id: "org-a" });
    reconcile.mockRejectedValueOnce(new Error("Polar subscription changed during reconciliation; retry"));
    await expect(handleRefund({ data: { id: "order-1", customer_id: "customer-1" } }, "order.refunded")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("deferred to the scheduled pass"));
    warn.mockRestore();
  });

  it("retries a fresh customer.state_changed when reconciliation fails", async () => {
    (db.query.organization.findFirst as jest.Mock).mockResolvedValue({ id: "org-a" });
    reconcile.mockRejectedValueOnce(new Error("Polar subscription changed during reconciliation; retry"));
    await expect(handleCustomerStateChanged({ timestamp: new Date().toISOString(), data: { id: "customer-1" } })).rejects.toThrow("retry");
  });

  it("retries a fresh refund event when reconciliation fails", async () => {
    (db.query.organization.findFirst as jest.Mock).mockResolvedValue({ id: "org-a" });
    reconcile.mockRejectedValueOnce(new Error("Polar subscription changed during reconciliation; retry"));
    await expect(handleRefund({ timestamp: new Date().toISOString(), data: { id: "order-1", customer_id: "customer-1" } }, "order.refunded")).rejects.toThrow("retry");
  });

  it("is a safe no-op for an unknown customer", async () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      (db.query.organization.findFirst as jest.Mock).mockResolvedValue(undefined);
      await expect(handleRefund({ data: { id: "order-1", customer_id: "unknown-customer" } }, "order.refunded")).resolves.toBeUndefined();
      expect(reconcile).not.toHaveBeenCalled();
      warn.mockRestore();
    });
  });

  it("does not guess an organization for a legacy customer owned by a multi-organization user", async () => {
    (db.query.member.findMany as jest.Mock).mockResolvedValue([
      { organizationId: "org-a" }, { organizationId: "org-b" },
    ]);
    await handleCustomerCreated({ type: "customer.created", data: {
      id: "legacy-customer", externalId: "0198a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a01",
    } });
    expect(db.update).not.toHaveBeenCalled();
    expect(db.query.organization.findFirst).not.toHaveBeenCalled();
  });

  describe("getSubscriptionDatesFromPayload", () => {
    it("parses Polar snake_case current period dates", () => {
      const result = getSubscriptionDatesFromPayload({
        data: {
          id: "sub_123",
          current_period_start: "2026-06-01T00:00:00.000Z",
          current_period_end: "2026-07-01T00:00:00.000Z",
        },
      });

      expect(result.startsAt?.toISOString()).toBe("2026-06-01T00:00:00.000Z");
      expect(result.endsAt?.toISOString()).toBe("2026-07-01T00:00:00.000Z");
    });

    it("parses Better Auth camelCase current period dates", () => {
      const result = getSubscriptionDatesFromPayload({
        data: {
          id: "sub_123",
          currentPeriodStart: "2026-06-01T00:00:00.000Z",
          currentPeriodEnd: "2026-07-01T00:00:00.000Z",
        },
      });

      expect(result.startsAt?.toISOString()).toBe("2026-06-01T00:00:00.000Z");
      expect(result.endsAt?.toISOString()).toBe("2026-07-01T00:00:00.000Z");
    });

    it("parses SDK Date objects from validated webhook payloads", () => {
      const startsAt = new Date("2026-06-01T00:00:00.000Z");
      const endsAt = new Date("2026-07-01T00:00:00.000Z");

      const result = getSubscriptionDatesFromPayload({
        data: {
          id: "sub_123",
          currentPeriodStart: startsAt,
          currentPeriodEnd: endsAt,
        },
      });

      expect(result.startsAt?.toISOString()).toBe("2026-06-01T00:00:00.000Z");
      expect(result.endsAt?.toISOString()).toBe("2026-07-01T00:00:00.000Z");
      expect(result.startsAt).not.toBe(startsAt);
      expect(result.endsAt).not.toBe(endsAt);
    });

    it("parses nested subscription dates from order events", () => {
      const result = getSubscriptionDatesFromPayload({
        data: {
          id: "order_123",
          subscription: {
            id: "sub_123",
            current_period_start: "2026-08-01T00:00:00.000Z",
            current_period_end: "2026-09-01T00:00:00.000Z",
          },
        },
      });

      expect(result.startsAt?.toISOString()).toBe("2026-08-01T00:00:00.000Z");
      expect(result.endsAt?.toISOString()).toBe("2026-09-01T00:00:00.000Z");
    });

    it("parses nested SDK Date objects from order subscription payloads", () => {
      const result = getSubscriptionDatesFromPayload({
        data: {
          id: "order_123",
          subscription: {
            id: "sub_123",
            currentPeriodStart: new Date("2026-08-01T00:00:00.000Z"),
            currentPeriodEnd: new Date("2026-09-01T00:00:00.000Z"),
          },
        },
      });

      expect(result.startsAt?.toISOString()).toBe("2026-08-01T00:00:00.000Z");
      expect(result.endsAt?.toISOString()).toBe("2026-09-01T00:00:00.000Z");
    });

    it("returns null dates for missing or invalid values", () => {
      const result = getSubscriptionDatesFromPayload({
        data: {
          id: "sub_123",
          current_period_start: "not-a-date",
          current_period_end: "",
        },
      });

      expect(result).toEqual({ startsAt: null, endsAt: null });
    });
  });

  it.each(["canceled", "none", "past_due"])("a paid invoice cannot reactivate %s access or change its plan", async (subscriptionStatus) => {
    mockWebhookClaim();
    (db.query.organization.findFirst as jest.Mock).mockResolvedValue({
      id: "org_123", subscriptionId: "sub_123", polarCustomerId: "cus_123",
      subscriptionPlan: "pro", subscriptionStatus,
      usagePeriodStart: new Date("2026-06-01T00:00:00Z"),
      usagePeriodEnd: new Date("2026-07-01T00:00:00Z"),
    });
    await handleOrderPaid({
      id: "evt_order", timestamp: new Date("2026-07-02T00:00:00Z"),
      data: { id: "order_123", subscription_id: "sub_123", customer_id: "cus_123",
        product_id: "prod_plus", current_period_start: "2026-07-01T00:00:00Z",
        current_period_end: "2026-08-01T00:00:00Z" },
    });
    expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
    // While past due, the ordered recovery event starts the paid period, not the invoice.
    if (subscriptionStatus === "past_due") expect(subscriptionService.resetUsageCountersWithDates).not.toHaveBeenCalled();
    else expect(subscriptionService.resetUsageCountersWithDates).toHaveBeenCalledWith(
      "org_123", new Date("2026-07-01T00:00:00Z"), new Date("2026-08-01T00:00:00Z"), db, true);
    expect(subscriptionService.applyUsagePeriod).not.toHaveBeenCalled();
    expect(runOrderedPolarEvent).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: "org_123", affectsSubscriptionState: false,
    }), expect.any(Function));
  });

  describe("handleSubscriptionCreated", () => {
    it("acknowledges the event without activating access", async () => {
      const { set } = mockWebhookClaim();

      await handleSubscriptionCreated({
        id: "evt_123",
        type: "subscription.created",
        data: {
          id: "sub_123",
          status: "active",
          product_id: "prod_plus",
          customer_id: "cus_123",
        },
      });

      expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
      expect(
        subscriptionService.applyUsagePeriod,
      ).not.toHaveBeenCalled();
      expect(set).toHaveBeenCalledWith(
        expect.objectContaining({
          resultStatus: "success",
          resultMessage:
            "Subscription created acknowledged; waiting for subscription.active",
        }),
      );
    });

    it("does not reclaim an in-flight webhook before its processing lease expires", async () => {
      const returning = jest.fn().mockResolvedValue([]);
      const onConflictDoNothing = jest.fn().mockReturnValue({ returning });
      (db.insert as jest.Mock).mockReturnValue({
        values: jest.fn().mockReturnValue({ onConflictDoNothing }),
      });
      (db.query.webhookIdempotency.findFirst as jest.Mock).mockResolvedValue({
        resultStatus: null,
        expiresAt: new Date(Date.now() + 60_000),
      });
      const reclaimReturning = jest.fn().mockResolvedValue([]);
      (db.update as jest.Mock).mockReturnValue({
        set: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({ returning: reclaimReturning }),
        }),
      });

      await expect(
        handleSubscriptionCreated({
          id: "evt_in_flight",
          type: "subscription.created",
          data: { id: "sub_123" },
        }),
      ).rejects.toThrow("already being processed");

      expect(reclaimReturning).toHaveBeenCalled();
      expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
    });
  });

  describe("subscription lifecycle handlers", () => {
    it.each(["cancelAtPeriodEnd", "cancel_at_period_end"])(
      "preserves scheduled cancellation from an active snapshot with %s",
      async (flag) => {
        mockWebhookClaim();
        (db.query.organization.findFirst as jest.Mock).mockResolvedValue({
          id: "org_123", subscriptionPlan: "plus", subscriptionStatus: "canceled",
          subscriptionId: "sub_123", polarCustomerId: "cus_123",
          usagePeriodStart: new Date("2026-06-01T00:00:00Z"),
          usagePeriodEnd: new Date("2026-07-01T00:00:00Z"),
        });
        await handleSubscriptionUpdated({
          id: "evt_cancellation_snapshot", type: "subscription.updated",
          data: { id: "sub_123", status: "active", [flag]: true,
            product_id: "prod_plus", customer_id: "cus_123",
            current_period_start: "2026-06-01T00:00:00Z",
            current_period_end: "2026-07-01T00:00:00Z" },
        });
        expect(subscriptionService.updateSubscription).toHaveBeenCalledWith(
          "org_123", expect.objectContaining({ subscriptionStatus: "canceled" }), db,
        );
      },
    );

    it.each(["canceled", "unpaid", "incomplete", "incomplete_expired", "trialing", "trial_ended"])(
      "removes paid access for a %s subscription snapshot",
      async (status) => {
        mockWebhookClaim();
        (db.query.organization.findFirst as jest.Mock).mockResolvedValue({
          id: "org_123", subscriptionPlan: "plus", subscriptionStatus: "active",
          subscriptionId: "sub_123", polarCustomerId: "cus_123",
        });
        await handleSubscriptionUpdated({ id: "evt_nonpaying", type: "subscription.updated",
          data: { id: "sub_123", status, product_id: "prod_plus", customer_id: "cus_123" },
        });
        expect(subscriptionService.updateSubscription).toHaveBeenCalledWith(
          "org_123", expect.objectContaining({ subscriptionStatus: "none", subscriptionPlan: null }), db,
        );
      },
    );

    it("restores what the trial end paused once the organization subscribes", async () => {
      const { restoreTrialSuspensions } = jest.requireMock("@/lib/execution/trial-lifecycle");
      restoreTrialSuspensions.mockClear();
      mockWebhookClaim();
      (db.query.organization.findFirst as jest.Mock).mockResolvedValue({
        id: "org_123", subscriptionPlan: null, subscriptionStatus: "none", subscriptionId: null, polarCustomerId: "cus_123",
        usagePeriodStart: null, usagePeriodEnd: null,
      });
      (subscriptionService.applyUsagePeriod as jest.Mock).mockResolvedValue(true);
      await handleSubscriptionActive({ id: "evt_active_restore", type: "subscription.active",
        data: { id: "sub_new", status: "active", product_id: "prod_plus", customer_id: "cus_123",
          current_period_start: "2026-06-01T00:00:00Z", current_period_end: "2026-07-01T00:00:00Z" },
      });
      expect(restoreTrialSuspensions).toHaveBeenCalledWith("org_123", expect.anything());
    });

    it("restores what the trial end paused when subscription.updated arrives before subscription.active", async () => {
      const { restoreTrialSuspensions } = jest.requireMock("@/lib/execution/trial-lifecycle");
      restoreTrialSuspensions.mockClear();
      mockWebhookClaim();
      (db.query.organization.findFirst as jest.Mock).mockResolvedValue({
        id: "org_123", subscriptionPlan: null, subscriptionStatus: "none", subscriptionId: "sub_new", polarCustomerId: "cus_123",
      });
      await handleSubscriptionUpdated({ id: "evt_updated_first", type: "subscription.updated",
        data: { id: "sub_new", status: "active", product_id: "prod_plus", customer_id: "cus_123" },
      });
      expect(restoreTrialSuspensions).toHaveBeenCalledWith("org_123", expect.anything());
    });

    it("does not restore from an active subscription.updated that grants no plan", async () => {
      const { restoreTrialSuspensions } = jest.requireMock("@/lib/execution/trial-lifecycle");
      restoreTrialSuspensions.mockClear();
      mockWebhookClaim();
      (db.query.organization.findFirst as jest.Mock).mockResolvedValue({
        id: "org_123", subscriptionPlan: null, subscriptionStatus: "none", subscriptionId: "sub_new", polarCustomerId: "cus_123",
      });
      await handleSubscriptionUpdated({ id: "evt_updated_no_product", type: "subscription.updated",
        data: { id: "sub_new", status: "active", customer_id: "cus_123" },
      });
      expect(restoreTrialSuspensions).not.toHaveBeenCalled();
    });

    it("restores what the trial end paused when a subscription is uncanceled", async () => {
      const { restoreTrialSuspensions } = jest.requireMock("@/lib/execution/trial-lifecycle");
      restoreTrialSuspensions.mockClear();
      mockWebhookClaim();
      (db.query.organization.findFirst as jest.Mock).mockResolvedValue({
        id: "org_123", subscriptionPlan: "plus", subscriptionStatus: "canceled", subscriptionId: "sub_new", polarCustomerId: "cus_123",
      });
      await handleSubscriptionUncanceled({ id: "evt_uncanceled", type: "subscription.uncanceled",
        data: { id: "sub_new", status: "active", product_id: "prod_plus", customer_id: "cus_123" },
      });
      expect(restoreTrialSuspensions).toHaveBeenCalledWith("org_123", expect.anything());
    });

    it("still completes the activation when restoring trial resources fails", async () => {
      const { restoreTrialSuspensions } = jest.requireMock("@/lib/execution/trial-lifecycle");
      restoreTrialSuspensions.mockRejectedValueOnce(new Error("database unavailable"));
      const log = jest.spyOn(console, "error").mockImplementation(() => undefined);
      mockWebhookClaim();
      (db.query.organization.findFirst as jest.Mock).mockResolvedValue({
        id: "org_123", subscriptionPlan: null, subscriptionStatus: "none", subscriptionId: null, polarCustomerId: "cus_123",
        usagePeriodStart: null, usagePeriodEnd: null,
      });
      (subscriptionService.applyUsagePeriod as jest.Mock).mockResolvedValue(true);
      await expect(handleSubscriptionActive({ id: "evt_active_restore_fail", type: "subscription.active",
        data: { id: "sub_new", status: "active", product_id: "prod_plus", customer_id: "cus_123",
          current_period_start: "2026-06-01T00:00:00Z", current_period_end: "2026-07-01T00:00:00Z" },
      })).resolves.toBeUndefined();
      expect(subscriptionService.updateSubscription).toHaveBeenCalled();
      log.mockRestore();
    });

    it("applies an active snapshot's changed product without resetting same-period usage", async () => {
      mockWebhookClaim();
      (db.query.organization.findFirst as jest.Mock).mockResolvedValue({
        id: "org_123", subscriptionPlan: "plus", subscriptionStatus: "active",
        subscriptionId: "sub_123", polarCustomerId: "cus_123",
        usagePeriodStart: new Date("2026-06-01T00:00:00Z"),
        usagePeriodEnd: new Date("2026-07-01T00:00:00Z"),
      });
      (subscriptionService.applyUsagePeriod as jest.Mock).mockResolvedValue(false);
      await handleSubscriptionActive({ id: "evt_active_upgrade", type: "subscription.active",
        data: { id: "sub_123", status: "active", product_id: "prod_pro", customer_id: "cus_123",
          current_period_start: "2026-06-01T00:00:00Z", current_period_end: "2026-07-01T00:00:00Z" },
      });
      expect(subscriptionService.updateSubscription).toHaveBeenCalledWith(
        "org_123", expect.objectContaining({ subscriptionPlan: "pro" }), db,
      );
      expect(billingSettingsService.resetNotificationsForPeriod).not.toHaveBeenCalled();
    });

    it("does not activate access for unknown subscription products", async () => {
      const { set } = mockWebhookClaim();
      (db.query.organization.findFirst as jest.Mock).mockResolvedValue({
        id: "org_123",
        subscriptionStatus: "none",
        subscriptionId: null,
        polarCustomerId: "cus_123",
        usagePeriodStart: null,
        usagePeriodEnd: null,
      });

      await expect(
        handleSubscriptionActive({
          id: "evt_active_unknown",
          type: "subscription.active",
          data: {
            id: "sub_123",
            product_id: "prod_unknown",
            customer_id: "cus_123",
            metadata: { referenceId: "org_123" },
            current_period_start: "2026-06-01T00:00:00.000Z",
            current_period_end: "2026-07-01T00:00:00.000Z",
          },
        }),
      ).rejects.toMatchObject({ name: "UnrecoverableWebhookError", message: expect.stringContaining("Unknown product ID") });

      expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
      expect(set).toHaveBeenCalledWith(
        expect.objectContaining({
          resultStatus: "error",
          resultMessage: "Unknown product ID: prod_unknown",
        }),
      );
    });

    it("rejects a webhook customer that does not match the organization binding", async () => {
      const { set } = mockWebhookClaim();
      (db.query.organization.findFirst as jest.Mock).mockResolvedValue({
        id: "org_123",
        subscriptionStatus: "none",
        subscriptionId: null,
        polarCustomerId: "cus_owner",
        usagePeriodStart: null,
        usagePeriodEnd: null,
      });

      await expect(
        handleSubscriptionActive({
          id: "evt_customer_mismatch",
          type: "subscription.active",
          data: {
            id: "sub_123",
            product_id: "prod_plus",
            customer_id: "cus_attacker",
            metadata: { referenceId: "org_123" },
          },
        }),
      ).rejects.toMatchObject({ name: "UnrecoverableWebhookError", message: expect.stringContaining("does not match organization billing owner") });

      expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
      expect(set).toHaveBeenCalledWith(
        expect.objectContaining({
          resultStatus: "error",
          resultMessage:
            "Polar customer does not match organization billing owner",
        }),
      );
    });

    it("fails retryably if the customer binding changes during first-time linking", async () => {
      const { set } = mockWebhookClaim();
      (db.query.organization.findFirst as jest.Mock)
        .mockResolvedValueOnce({ id: "org_123" })
        .mockResolvedValueOnce({
          id: "org_123",
          subscriptionStatus: "none",
          subscriptionId: null,
          polarCustomerId: null,
          usagePeriodStart: null,
          usagePeriodEnd: null,
        })
        .mockResolvedValueOnce({ polarCustomerId: "cus_other" });
      (db.query.member.findFirst as jest.Mock).mockResolvedValue({
        id: "member_123",
      });

      const bindingReturning = jest.fn().mockResolvedValue([]);
      (db.update as jest.Mock).mockReturnValueOnce({
        set: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({ returning: bindingReturning }),
        }),
      });

      await expect(
        handleSubscriptionActive({
          id: "evt_binding_race",
          type: "subscription.active",
          data: {
            id: "sub_123",
            product_id: "prod_plus",
            customer_id: "cus_123",
            metadata: { referenceId: "org_123", userId: "0198a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b" },
          },
        }),
      ).rejects.toMatchObject({ name: "Error", message: expect.stringContaining("customer changed while processing webhook") }); // retryable

      expect(bindingReturning).toHaveBeenCalled();
      expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
      expect(set).toHaveBeenCalledWith(
        expect.objectContaining({
          resultStatus: "error",
          resultMessage:
            "Organization billing customer changed while processing webhook",
        }),
      );
    });

    it.each([true, false])(
      "resets notifications only when the database rolls the period over (%s)",
      async (reset) => {
        mockWebhookClaim();
        (db.query.organization.findFirst as jest.Mock).mockResolvedValue({
          id: "org_123",
          subscriptionPlan: "plus",
          subscriptionStatus: "active",
          subscriptionId: "sub_123",
          polarCustomerId: "cus_123",
          usagePeriodStart: new Date("2026-06-01T00:00:00.000Z"),
          usagePeriodEnd: new Date("2026-07-01T00:00:00.000Z"),
        });
        (
          subscriptionService.applyUsagePeriod as jest.Mock
        ).mockResolvedValue(reset);

        await handleSubscriptionUpdated({
          id: "evt_renewal",
          type: "subscription.updated",
          data: {
            id: "sub_123",
            status: "active",
            product_id: "prod_plus",
            customer_id: "cus_123",
            current_period_start: "2026-07-01T00:00:00.000Z",
            current_period_end: "2026-08-01T00:00:00.000Z",
          },
        });

        expect(
          billingSettingsService.resetNotificationsForPeriod,
        ).toHaveBeenCalledTimes(reset ? 1 : 0);
      },
    );

    it("defers pending next-period product updates", async () => {
      mockWebhookClaim();
      (db.query.organization.findFirst as jest.Mock).mockResolvedValue({
        id: "org_123",
        subscriptionPlan: "pro",
        subscriptionStatus: "active",
        subscriptionId: "sub_123",
        polarCustomerId: "cus_123",
        usagePeriodStart: new Date("2026-06-01T00:00:00.000Z"),
        usagePeriodEnd: new Date("2026-07-01T00:00:00.000Z"),
      });

      await handleSubscriptionUpdated({
        id: "evt_update_pending",
        type: "subscription.updated",
        data: {
          id: "sub_123",
          status: "active",
          product_id: "prod_plus",
          customer_id: "cus_123",
          current_period_start: "2026-06-01T00:00:00.000Z",
          current_period_end: "2026-07-01T00:00:00.000Z",
          pending_update: {
            product_id: "prod_plus",
            applies_at: "2999-01-01T00:00:00.000Z",
          },
        },
      });

      expect(subscriptionService.updateSubscription).toHaveBeenCalledWith(
        "org_123",
        expect.objectContaining({
          subscriptionPlan: "pro",
          subscriptionStatus: "active",
          subscriptionId: "sub_123",
        }),
        db,
      );
    });

    it("defers camelCase pending product updates from SDK-shaped payloads", async () => {
      mockWebhookClaim();
      (db.query.organization.findFirst as jest.Mock).mockResolvedValue({
        id: "org_123",
        subscriptionPlan: "pro",
        subscriptionStatus: "active",
        subscriptionId: "sub_123",
        polarCustomerId: "cus_123",
        usagePeriodStart: new Date("2026-06-01T00:00:00.000Z"),
        usagePeriodEnd: new Date("2026-07-01T00:00:00.000Z"),
      });

      await handleSubscriptionUpdated({
        id: "evt_update_pending_camel",
        type: "subscription.updated",
        data: {
          id: "sub_123",
          status: "active",
          productId: "prod_plus",
          customerId: "cus_123",
          currentPeriodStart: "2026-06-01T00:00:00.000Z",
          currentPeriodEnd: "2026-07-01T00:00:00.000Z",
          pendingUpdate: {
            productId: "prod_plus",
            appliesAt: new Date("2999-01-01T00:00:00.000Z"),
          },
        },
      });

      expect(subscriptionService.updateSubscription).toHaveBeenCalledWith(
        "org_123",
        expect.objectContaining({
          subscriptionPlan: "pro",
          subscriptionStatus: "active",
          subscriptionId: "sub_123",
        }),
        db,
      );
    });

    describe("a cancel for a subscription no organization holds yet", () => {
      const orgFound = { id: "org_123", subscriptionId: null, polarCustomerId: "cus_123" };
      const cancel = (timestamp: string) => handleSubscriptionCanceled({ id: "evt_early", type: "subscription.canceled", timestamp,
        data: { id: "sub_early", status: "canceled", customer_id: "cus_123", metadata: { referenceId: "org_123" } },
      } as never);
      beforeEach(() => {
        // First lookup: the dispatcher resolves the organization; second: the handler's lookup by subscription id.
        (db.query.organization.findFirst as jest.Mock).mockReset().mockResolvedValueOnce(orgFound).mockResolvedValue(undefined);
      });

      it("records a retryable error while the event is fresh", async () => {
        const { set } = mockWebhookClaim();
        await expect(cancel(new Date().toISOString())).rejects.toMatchObject({ name: "Error", message: "Organization not found" });
        expect(set).toHaveBeenCalledWith(expect.objectContaining({ resultStatus: "error" }));
      });

      it("once old, retires the subscription and marks the event skipped", async () => {
        const { set } = mockWebhookClaim();
        await expect(cancel("2026-01-01T00:00:00Z")).resolves.toBeUndefined();
        expect(set).toHaveBeenCalledWith(expect.objectContaining({ polarRetiredSubscriptionIds: expect.anything() }));
        expect(set).toHaveBeenCalledWith(expect.objectContaining({ resultStatus: "skipped", resultMessage: expect.stringContaining("retired") }));
      });
    });

    it.each([
      ["an end-of-period cancellation", { status: "active", cancel_at_period_end: true }, "canceled"],
      ["a scheduled cancellation of an overdue subscription", { status: "past_due", cancel_at_period_end: true }, "past_due"],
      ["an immediate cancellation", { status: "canceled" }, "none"],
    ])("records %s with the matching local status", async (_, snapshot, expected) => {
      mockWebhookClaim();
      (db.query.organization.findFirst as jest.Mock).mockResolvedValue({
        id: "org_123", subscriptionPlan: "plus", subscriptionStatus: "active",
        subscriptionId: "sub_123", polarCustomerId: "cus_123",
      });
      await handleSubscriptionCanceled({ id: `evt_${expected}`, type: "subscription.canceled",
        data: { id: "sub_123", ...snapshot, product_id: "prod_plus", customer_id: "cus_123" },
      });
      const write = (subscriptionService.updateSubscription as jest.Mock).mock.calls[0][1];
      expect(write.subscriptionStatus).toBe(expected);
      if (expected === "none") expect(write.subscriptionPlan).toBeNull();
      else expect(write).not.toHaveProperty("subscriptionPlan");
    });

    it("acknowledges an unmatched event whose subscription belonged to an organization an admin deleted", async () => {
    (db.query.organization.findFirst as jest.Mock).mockResolvedValue(undefined);
    (db.select as jest.Mock).mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [{ id: "audit-1" }] }) }) });
    await expect(handleSubscriptionCanceled({ id: "evt_deleted_org", type: "subscription.canceled", data: { id: "sub_gone", status: "canceled", customer_id: "cus_gone" } })).resolves.toBeUndefined();
    expect(runOrderedPolarEvent).not.toHaveBeenCalled();
  });

  it("still fails (so Polar retries) when no organization matches for another reason", async () => {
    (db.query.organization.findFirst as jest.Mock).mockResolvedValue(undefined);
    (db.select as jest.Mock).mockReturnValue({ from: () => ({ where: () => ({ limit: async () => [] }) }) });
    await expect(handleSubscriptionCanceled({ id: "evt_unknown_org", type: "subscription.canceled", data: { id: "sub_unknown", status: "canceled", customer_id: "cus_unknown" } })).rejects.toMatchObject({ name: "UnrecoverableWebhookError", message: "Polar billing organization not found" });
  });
  it("treats a canceled snapshot without product_id as retaining its current plan", async () => {
      mockWebhookClaim();
      (db.query.organization.findFirst as jest.Mock).mockResolvedValue({
        id: "org_123", subscriptionPlan: "pro", subscriptionStatus: "canceled", subscriptionId: "sub_123", polarCustomerId: "cus_123",
      });
      await handleSubscriptionCanceled({ id: "evt_cancel_no_product", type: "subscription.canceled", data: { id: "sub_123", status: "active", cancel_at_period_end: true, customer_id: "cus_123" } });
      expect(runOrderedPolarEvent).toHaveBeenCalledWith(expect.objectContaining({ snapshot: { status: "canceled", plan: "pro" } }), expect.any(Function));
    });

    it("marks subscriptions past_due from the explicit Polar event", async () => {
      mockWebhookClaim();
      (db.query.organization.findFirst as jest.Mock).mockResolvedValue({
        id: "org_123",
        subscriptionPlan: "plus",
        subscriptionStatus: "active",
        subscriptionId: "sub_123",
        polarCustomerId: "cus_123",
        usagePeriodStart: new Date("2026-06-01T00:00:00.000Z"),
        usagePeriodEnd: new Date("2026-07-01T00:00:00.000Z"),
      });

      await handleSubscriptionPastDue({
        id: "evt_past_due",
        type: "subscription.past_due",
        data: {
          id: "sub_123",
          status: "past_due",
          product_id: "prod_plus",
          customer_id: "cus_123",
          current_period_start: "2026-06-01T00:00:00.000Z",
          current_period_end: "2026-07-01T00:00:00.000Z",
        },
      });

      expect(subscriptionService.updateSubscription).toHaveBeenCalledWith(
        "org_123",
        expect.objectContaining({
          subscriptionPlan: "plus",
          subscriptionStatus: "past_due",
          subscriptionId: "sub_123",
        }),
        db,
      );
    });
  });
});
