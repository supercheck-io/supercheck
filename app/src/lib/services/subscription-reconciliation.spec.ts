/** @jest-environment node */
jest.mock("@/utils/db", () => ({ db: { query: { organization: { findFirst: jest.fn(), findMany: jest.fn() } }, transaction: jest.fn() } }));
jest.mock("@/lib/feature-flags", () => ({ isPolarEnabled: jest.fn(() => true), getPolarConfig: jest.fn(() => ({ accessToken: "test", server: "sandbox" })) }));
jest.mock("./subscription-service", () => ({ subscriptionService: { updateSubscription: jest.fn(), applyUsagePeriod: jest.fn().mockResolvedValue(false) } }));
jest.mock("./billing-settings.service", () => ({ billingSettingsService: { resetNotificationsForPeriod: jest.fn() } }));
jest.mock("@/lib/execution/trial-lifecycle", () => ({ restoreTrialSuspensions: jest.fn() }));

import { db } from "@/utils/db";
import { isPolarEnabled } from "@/lib/feature-flags";
import { subscriptionService } from "./subscription-service";
import { billingSettingsService } from "./billing-settings.service";
import { POLAR_CUSTOMER_REMOVED, reconcilePolarSubscription, reconcilePolarSubscriptions } from "./subscription-reconciliation";
import { logger } from "@/lib/logger/index";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const whereOf = (query: unknown) => new PgDialect().sqlToQuery((query as { where: SQL }).where);

const org = { id: "org-1", polarCustomerId: "cus-1", subscriptionId: "sub-1", subscriptionPlan: "plus", subscriptionStatus: "active",
  polarWebhookTimestamp: new Date("2026-10-01T00:00:00Z"), polarWebhookEventKey: "old-event", polarRetiredSubscriptionIds: [] };
const snapshot = { id: "sub-1", customer_id: "cus-1", product_id: "product-plus", status: "active", cancel_at_period_end: false,
  created_at: "2026-10-01T00:00:00Z", modified_at: "2026-10-25T00:00:00Z", current_period_start: "2026-10-01T00:00:00Z", current_period_end: "2026-11-01T00:00:00Z" };

describe("authoritative Polar subscription reconciliation", () => {
  const originalFetch = global.fetch;
  let locked: typeof org;
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.POLAR_PLUS_PRODUCT_ID = "product-plus";
    process.env.POLAR_PRO_PRODUCT_ID = "product-pro";
    locked = { ...org };
    jest.mocked(db.query.organization.findFirst).mockResolvedValue(org as never);
    const tx = { select: () => ({ from: () => ({ where: () => ({ for: async () => [locked] }) }) }),
      update: jest.fn(() => ({ set: jest.fn(() => ({ where: jest.fn() })) })) };
    jest.mocked(db.transaction).mockImplementation(async (callback) => callback(tx as never));
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => snapshot });
  });
  afterAll(() => { global.fetch = originalFetch; });

  it.each([ ["unpaid", "none", null], ["active", "active", "plus"], ["past_due", "past_due", "plus"] ] as const)
    ("repairs missed %s state without requesting a paid action", async (status, localStatus, plan) => {
      global.fetch = jest.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ ...snapshot, status }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ id: "cus-1", active_subscriptions: [] }) });
      await expect(reconcilePolarSubscription("org-1")).resolves.toBe(true);
      expect(subscriptionService.updateSubscription).toHaveBeenCalledWith("org-1", expect.objectContaining({ subscriptionStatus: localStatus, subscriptionPlan: plan }), expect.anything());
      // Past due keeps the unpaid cycle's usage window instead of resetting it.
      expect(subscriptionService.applyUsagePeriod).toHaveBeenCalledWith("org-1", expect.any(Date), expect.any(Date), status === "past_due", expect.anything());
      expect(global.fetch).toHaveBeenCalledWith("https://sandbox-api.polar.sh/v1/subscriptions/sub-1", expect.objectContaining({ headers: expect.objectContaining({ "Polar-Version": "2026-10" }), signal: expect.any(AbortSignal) }));
    });
  it("preserves scheduled cancellation access and resets notifications only for an actual rollover", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ ...snapshot, cancel_at_period_end: true }) });
    jest.mocked(subscriptionService.applyUsagePeriod).mockResolvedValueOnce(true);
    await reconcilePolarSubscription("org-1");
    expect(subscriptionService.updateSubscription).toHaveBeenCalledWith("org-1", expect.objectContaining({ subscriptionStatus: "canceled" }), expect.anything());
    expect(billingSettingsService.resetNotificationsForPeriod).toHaveBeenCalledTimes(1);
  });
  it("requests retry if another update changed the cursor in flight", async () => {
    locked = { ...org, polarWebhookEventKey: "newer-webhook" };
    await expect(reconcilePolarSubscription("org-1")).rejects.toThrow("retry");
    expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
  });
  it.each([["2026-12-01", true], ["2026-10-15", false]])(
    "treats an active snapshot as current only when the stored window end (%s) reaches Polar's period end", async (end, accepted) => {
      global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => snapshot });
      locked = { ...org, polarWebhookTimestamp: new Date("2026-10-26T00:00:00Z"),
        subscriptionStartedAt: new Date(snapshot.current_period_start), subscriptionEndsAt: new Date(snapshot.current_period_end),
        usagePeriodStart: new Date(snapshot.current_period_start), usagePeriodEnd: new Date(`${end}T00:00:00Z`) } as unknown as typeof org;
      jest.mocked(db.query.organization.findFirst).mockResolvedValue(locked as never);
      if (accepted) await expect(reconcilePolarSubscription("org-1")).resolves.toBe(false);
      else await expect(reconcilePolarSubscription("org-1")).rejects.toThrow("stale");
    });
  it.each([["2026-09-01", "2026-11-01", true], ["2026-10-01", "2026-11-01", true], ["2026-09-01", "2026-10-01", false],
    // A late paid invoice kept a later end; the older snapshot must not be reported as stale on every pass.
    ["2026-10-01", "2026-12-01", true]])(
    "accepts an older past-due snapshot only when the kept usage window (%s to %s) reaches Polar's period end", async (start, end, accepted) => {
      const usagePeriodStart = new Date(`${start}T00:00:00Z`);
      global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ ...snapshot, status: "past_due" }) });
      locked = { ...org, subscriptionStatus: "past_due", polarWebhookTimestamp: new Date("2026-10-26T00:00:00Z"),
        subscriptionStartedAt: new Date(snapshot.current_period_start), subscriptionEndsAt: new Date(snapshot.current_period_end),
        usagePeriodStart, usagePeriodEnd: new Date(`${end}T00:00:00Z`) } as unknown as typeof org;
      jest.mocked(db.query.organization.findFirst).mockResolvedValue(locked as never);
      if (accepted) await expect(reconcilePolarSubscription("org-1")).resolves.toBe(false);
      else await expect(reconcilePolarSubscription("org-1")).rejects.toThrow("stale");
      expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
    });
  it("rejects a lagging active snapshot after a newer revocation", async () => {
    locked = { ...org, subscriptionPlan: null, subscriptionStatus: "none",
      polarWebhookTimestamp: new Date("2026-10-26T00:00:00Z") } as unknown as typeof org;
    jest.mocked(db.query.organization.findFirst).mockResolvedValue(locked as never);
    await expect(reconcilePolarSubscription("org-1")).rejects.toThrow("stale");
    expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
  });
  it("ignores an older snapshot that already matches the complete local state", async () => {
    locked = { ...org, polarWebhookTimestamp: new Date("2026-10-26T00:00:00Z"),
      subscriptionStartedAt: new Date(snapshot.current_period_start), subscriptionEndsAt: new Date(snapshot.current_period_end),
      usagePeriodStart: new Date(snapshot.current_period_start), usagePeriodEnd: new Date(snapshot.current_period_end) } as typeof org;
    jest.mocked(db.query.organization.findFirst).mockResolvedValue(locked as never);
    await expect(reconcilePolarSubscription("org-1")).resolves.toBe(false);
    expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
  });
  it.each([{ customer_id: "another-customer" }, { product_id: "unknown-product" }, { status: "unknown" }, { current_period_end: "invalid" }])
    ("rejects an invalid or mismatched snapshot: %p", async (override) => {
      global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ ...snapshot, ...override }) });
      await expect(reconcilePolarSubscription("org-1")).rejects.toThrow();
      expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
    });
  it.each([429, 503])("does not revoke access on an HTTP %i lookup failure", async (status) => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status });
    await expect(reconcilePolarSubscription("org-1")).rejects.toThrow();
    expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
  });
  it("does not revoke access when the bound subscription is gone and there is no replacement", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404 });
    const errorSpy = jest.spyOn(logger, "error").mockImplementation(() => undefined as never);
    await expect(reconcilePolarSubscription("org-1")).resolves.toBe(false);
    expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith({ organizationId: "org-1" }, expect.stringContaining("needs review"));
    errorSpy.mockRestore();
  });
  it("binds a tagged replacement when the bound subscription no longer exists in Polar", async () => {
    global.fetch = jest.fn().mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: "cus-1", external_id: "user-1", active_subscriptions: [
        { id: "sub-2", product_id: "product-plus", metadata: { referenceId: "org-1" } }] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ...snapshot, id: "sub-2" }) });
    await expect(reconcilePolarSubscription("org-1")).resolves.toBe(true);
    expect(subscriptionService.updateSubscription).toHaveBeenCalledWith("org-1", expect.objectContaining({ subscriptionId: "sub-2" }), expect.anything());
  });
  it("recovers a missed initial activation only from the bound customer's unique recognized subscription", async () => {
    const initial = { ...org, subscriptionId: null, subscriptionPlan: null };
    jest.mocked(db.query.organization.findFirst).mockResolvedValue(initial as never);
    locked = initial as unknown as typeof org;
    global.fetch = jest.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ id: "cus-1", external_id: "organization:org-1", active_subscriptions: [{ id: "sub-1", product_id: "product-plus" }] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => snapshot });
    await expect(reconcilePolarSubscription("org-1")).resolves.toBe(true);
    expect(subscriptionService.updateSubscription).toHaveBeenCalledWith("org-1", expect.objectContaining({ subscriptionId: "sub-1" }), expect.anything());
  });
  it("does not restore a retired subscription", async () => {
    locked = { ...org, polarRetiredSubscriptionIds: ["sub-1"] } as typeof org;
    await expect(reconcilePolarSubscription("org-1")).rejects.toThrow("Retired");
    expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
  });
  it.each(["unpaid", "trial_ended"])("recovers a missed replacement activation after a %s binding and retires it", async (status) => {
    global.fetch = jest.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ ...snapshot, status }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: "cus-1", external_id: "organization:org-1", active_subscriptions: [{ id: "sub-2", product_id: "product-pro" }] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ ...snapshot, id: "sub-2", product_id: "product-pro" }) });
    await expect(reconcilePolarSubscription("org-1")).resolves.toBe(true);
    expect(subscriptionService.updateSubscription).toHaveBeenCalledWith("org-1", expect.objectContaining({ subscriptionId: "sub-2", subscriptionPlan: "pro" }), expect.anything());
  });
  it("does not apply a pending future product", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ ...snapshot,
      pending_update: { product_id: "product-plus", applies_at: "2099-01-01T00:00:00Z" } }) });
    await expect(reconcilePolarSubscription("org-1")).resolves.toBe(false);
    expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
  });
  it.each([["404", { ok: false, status: 404 }], ["deleted_at set", { ok: true, json: async () => ({ id: "cus-1", deleted_at: "2026-12-01T00:00:00Z", active_subscriptions: [] }) }]])(
    "reports a customer deleted in Polar (%s) only when asked, and otherwise reconciles nothing", async (_name, response) => {
      jest.mocked(db.query.organization.findFirst).mockResolvedValue({ ...org, subscriptionId: null } as never);
      global.fetch = jest.fn().mockResolvedValue(response);
      await expect(reconcilePolarSubscription("org-1")).resolves.toBe(false);
      await expect(reconcilePolarSubscription("org-1", { failIfCustomerRemoved: true })).rejects.toThrow(POLAR_CUSTOMER_REMOVED);
      expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
    });
  it("still applies a cancellation for a bound organization whose customer is gone, even when asked to report removal", async () => {
    const calls: string[] = [];
    global.fetch = jest.fn().mockImplementation(async (url: string) => { calls.push(url);
      return url.includes("/subscriptions/") ? { ok: true, json: async () => ({ ...snapshot, status: "canceled" }) } : { ok: false, status: 404 }; });
    await expect(reconcilePolarSubscription("org-1", { failIfCustomerRemoved: true })).resolves.toBe(true);
    expect(subscriptionService.updateSubscription).toHaveBeenCalledWith("org-1", expect.objectContaining({ subscriptionStatus: "none" }), expect.anything());
  });
  it.each([["404", { ok: false, status: 404 }], ["deleted_at set", { ok: true, json: async () => ({ id: "cus-1", deleted_at: "2026-12-01T00:00:00Z", active_subscriptions: [] }) }]])(
    "reports a removed customer for a bound organization whose subscription is also gone (%s) only when asked", async (_name, state) => {
      global.fetch = jest.fn().mockImplementation(async (url: string) => (url.includes("/subscriptions/") ? { ok: false, status: 404 } : state));
      await expect(reconcilePolarSubscription("org-1")).resolves.toBe(false);
      await expect(reconcilePolarSubscription("org-1", { failIfCustomerRemoved: true })).rejects.toThrow(POLAR_CUSTOMER_REMOVED);
      expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
    });
  it("rejects ambiguous customer state instead of choosing a subscription", async () => {
    jest.mocked(db.query.organization.findFirst).mockResolvedValue({ ...org, subscriptionId: null } as never);
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "cus-1", external_id: "organization:org-1", active_subscriptions: [
      { id: "sub-1", product_id: "product-plus" }, { id: "sub-2", product_id: "product-pro" },
    ] }) });
    await expect(reconcilePolarSubscription("org-1")).rejects.toThrow("Multiple");
    expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
  });
  it("ignores a shared customer's subscription tagged to another organization", async () => {
    const initial = { ...org, subscriptionId: null, subscriptionPlan: null };
    jest.mocked(db.query.organization.findFirst).mockResolvedValue(initial as never);
    locked = initial as unknown as typeof org;
    global.fetch = jest.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ id: "cus-1", active_subscriptions: [
      { id: "sub-other", product_id: "product-pro", metadata: { referenceId: "org-2" } },
      { id: "sub-1", product_id: "product-plus", metadata: { referenceId: "org-1" } },
    ] }) }).mockResolvedValueOnce({ ok: true, json: async () => snapshot });
    await expect(reconcilePolarSubscription("org-1")).resolves.toBe(true);
    expect(subscriptionService.updateSubscription).toHaveBeenCalledWith("org-1", expect.objectContaining({ subscriptionId: "sub-1" }), expect.anything());
  });
  it.each([["a legacy user-level customer", "user-1"], ["a customer created for another organization", "organization:org-2"], ["a customer without an external id", null]])(
    "never binds an untagged subscription on %s", async (_name, externalId) => {
      const initial = { ...org, subscriptionId: null, subscriptionPlan: null };
      jest.mocked(db.query.organization.findFirst).mockResolvedValue(initial as never);
      locked = initial as unknown as typeof org;
      global.fetch = jest.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ id: "cus-1", external_id: externalId,
        active_subscriptions: [{ id: "sub-other", product_id: "product-pro" }] }) });
      const warnSpy = jest.spyOn(logger, "warn").mockImplementation(() => undefined as never);
      await expect(reconcilePolarSubscription("org-1")).resolves.toBe(false);
      expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith({ organizationId: "org-1" }, expect.stringContaining("manual link"));
      warnSpy.mockRestore();
    });
  it("does not warn about untagged subscriptions when the customer has no subscription", async () => {
    const initial = { ...org, subscriptionId: null, subscriptionPlan: null };
    jest.mocked(db.query.organization.findFirst).mockResolvedValue(initial as never);
    global.fetch = jest.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ id: "cus-1", external_id: "user-1", active_subscriptions: [] }) });
    const warnSpy = jest.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    await expect(reconcilePolarSubscription("org-1")).resolves.toBe(false);
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });
  it("replaces an ended binding only with a subscription tagged to this organization on a shared customer", async () => {
    global.fetch = jest.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ ...snapshot, status: "canceled" }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ id: "cus-1", external_id: "user-1", active_subscriptions: [
        { id: "sub-untagged", product_id: "product-pro" }] }) });
    await expect(reconcilePolarSubscription("org-1")).resolves.toBe(true);
    // The untagged replacement is ignored: the org keeps its own (ended) subscription, never another org's plan.
    expect(subscriptionService.updateSubscription).toHaveBeenCalledWith("org-1", expect.objectContaining({ subscriptionId: "sub-1" }), expect.anything());
    expect(subscriptionService.updateSubscription).not.toHaveBeenCalledWith("org-1", expect.objectContaining({ subscriptionId: "sub-untagged" }), expect.anything());
  });
  it("stops quietly for a customer deleted in Polar instead of failing every pass", async () => {
    const initial = { ...org, subscriptionId: null, subscriptionPlan: null };
    jest.mocked(db.query.organization.findFirst).mockResolvedValue(initial as never);
    locked = initial as unknown as typeof org;
    global.fetch = jest.fn().mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({}) });
    await expect(reconcilePolarSubscription("org-1")).resolves.toBe(false);
    expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
  });
  it("does nothing in self-hosted mode", async () => {
    jest.mocked(isPolarEnabled).mockReturnValueOnce(false);
    await expect(reconcilePolarSubscription("org-1")).resolves.toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
  });
  it("does nothing without a bound customer", async () => {
    jest.mocked(db.query.organization.findFirst).mockResolvedValue({ ...org, polarCustomerId: null } as never);
    await expect(reconcilePolarSubscription("org-1")).resolves.toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
  });
  it("uses the creation timestamp when Polar has never modified the subscription", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ ...snapshot, modified_at: null }) });
    await expect(reconcilePolarSubscription("org-1")).resolves.toBe(true);
  });
  it("scans bound customers under the caller's lease and isolates lookup failures", async () => {
    jest.mocked(db.query.organization.findMany).mockResolvedValueOnce([{ id: "org-1" }, { id: "org-2" }] as never);
    const assertOwned = jest.fn();
    const errorSpy = jest.spyOn(logger, "error").mockImplementation(() => undefined as never);
    global.fetch = jest.fn().mockRejectedValue(new Error("provider unavailable"));
    await reconcilePolarSubscriptions(assertOwned);
    expect(assertOwned).toHaveBeenCalledTimes(2);
    // One new-subscription lookup, then one lookup per organization; each failure is isolated.
    expect(global.fetch).toHaveBeenCalledTimes(3);
    expect(errorSpy).toHaveBeenCalledWith(expect.anything(), "Polar new subscription lookup failed: Error");
    expect(subscriptionService.updateSubscription).not.toHaveBeenCalled();
    // Sentry gets only the log message, so the reason is in it.
    expect(errorSpy).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org-1" }), "Polar subscription reconciliation failed: Error");
  });
  it("repairs a new checkout whose webhook was lost before the rotation reaches it", async () => {
    const findMany = jest.mocked(db.query.organization.findMany);
    findMany.mockResolvedValueOnce([
      { id: "org-new", polarCustomerId: "cus-new", subscriptionId: null, polarRetiredSubscriptionIds: [] },
      { id: "org-bound", polarCustomerId: "cus-bound", subscriptionId: "sub-bound", polarRetiredSubscriptionIds: [] },
      { id: "org-retired", polarCustomerId: "cus-retired", subscriptionId: null, polarRetiredSubscriptionIds: ["sub-retired"] },
    ] as never).mockResolvedValueOnce([] as never);
    jest.mocked(db.query.organization.findFirst).mockResolvedValue(undefined as never);
    global.fetch = jest.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ items: [
      { id: "sub-new", customer_id: "cus-new", status: "active", metadata: { referenceId: "org-new" } },
      { id: "sub-bound", customer_id: "cus-bound", status: "active", metadata: { referenceId: "org-bound" } },
      { id: "sub-retired", customer_id: "cus-retired", status: "active", metadata: { referenceId: "org-retired" } },
      { id: "sub-ended", customer_id: "cus-ended", status: "canceled", metadata: { referenceId: "org-ended" } },
    ] }) });
    const assertOwned = jest.fn();
    await reconcilePolarSubscriptions(assertOwned);
    expect(global.fetch).toHaveBeenCalledWith("https://sandbox-api.polar.sh/v1/subscriptions/?status=active&status=trialing&status=past_due&sorting=-started_at&limit=10",
      expect.objectContaining({ headers: expect.objectContaining({ "Polar-Version": "2026-10" }) }));
    // Only the live, unbound, never-retired subscription's organization jumps the queue.
    expect(jest.mocked(db.query.organization.findFirst)).toHaveBeenCalledTimes(1);
    expect(assertOwned).toHaveBeenCalledTimes(1);
    expect(whereOf(findMany.mock.calls[0][0]).params).toEqual(["cus-new", "cus-bound", "cus-retired"]);
  });
  it("never prioritises a subscription tagged to another organization or an untagged one on a shared customer", async () => {
    const findMany = jest.mocked(db.query.organization.findMany);
    findMany.mockResolvedValueOnce([
      { id: "org-a", polarCustomerId: "cus-shared", subscriptionId: null, polarRetiredSubscriptionIds: [] },
    ] as never).mockResolvedValueOnce([] as never);
    jest.mocked(db.query.organization.findFirst).mockResolvedValue(undefined as never);
    global.fetch = jest.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ items: [
      { id: "sub-b", customer_id: "cus-shared", status: "active", metadata: { referenceId: "org-b" } },
      { id: "sub-legacy", customer_id: "cus-shared", status: "active", metadata: {} },
    ] }) });
    const assertOwned = jest.fn();
    await reconcilePolarSubscriptions(assertOwned);
    expect(db.query.organization.findFirst).not.toHaveBeenCalled();
    expect(assertOwned).not.toHaveBeenCalled();
  });
  it("caps the priority list so the rotation still runs", async () => {
    const findMany = jest.mocked(db.query.organization.findMany);
    const orgs = Array.from({ length: 8 }, (_, i) => ({ id: `org-${i}`, polarCustomerId: `cus-${i}`, subscriptionId: null, polarRetiredSubscriptionIds: [] }));
    findMany.mockResolvedValueOnce(orgs as never).mockResolvedValueOnce([] as never);
    jest.mocked(db.query.organization.findFirst).mockResolvedValue(undefined as never);
    global.fetch = jest.fn().mockResolvedValueOnce({ ok: true, json: async () => ({
      items: orgs.map((org, i) => ({ id: `sub-${i}`, customer_id: org.polarCustomerId, status: "active", metadata: { referenceId: org.id } })) }) });
    await reconcilePolarSubscriptions(jest.fn());
    expect(db.query.organization.findFirst).toHaveBeenCalledTimes(5);
    expect(findMany).toHaveBeenCalledTimes(2);
  });
  it("fills the priority slots with the newest checkouts, not database order", async () => {
    const findMany = jest.mocked(db.query.organization.findMany);
    const orgs = Array.from({ length: 8 }, (_, i) => ({ id: `org-${i}`, polarCustomerId: `cus-${i}`, subscriptionId: null, polarRetiredSubscriptionIds: [] }));
    findMany.mockResolvedValueOnce(orgs as never).mockResolvedValueOnce([] as never);
    const repaired: unknown[] = [];
    jest.mocked(db.query.organization.findFirst).mockImplementation((async (query: unknown) => {
      repaired.push(...whereOf(query).params); return undefined; }) as never);
    // Polar answers newest first (sorting=-started_at): org-7's checkout is the newest.
    global.fetch = jest.fn().mockResolvedValueOnce({ ok: true, json: async () => ({
      items: [...orgs].reverse().map((org) => ({ id: `sub-${org.id}`, customer_id: org.polarCustomerId, status: "active", metadata: { referenceId: org.id } })) }) });
    await reconcilePolarSubscriptions(jest.fn());
    expect(repaired).toEqual(["org-7", "org-6", "org-5", "org-4", "org-3"]);
  });
  it("stops the priority repair after a few seconds so the rotation still runs", async () => {
    let now = Date.now();
    const nowSpy = jest.spyOn(Date, "now").mockImplementation(() => now);
    const findMany = jest.mocked(db.query.organization.findMany);
    const orgs = Array.from({ length: 5 }, (_, i) => ({ id: `org-${i}`, polarCustomerId: `cus-${i}`, subscriptionId: null, polarRetiredSubscriptionIds: [] }));
    findMany.mockResolvedValueOnce(orgs as never).mockResolvedValueOnce([{ id: "org-rotation" }] as never);
    // Every reconcile takes 3 s: only two fit in the priority window, leaving time for the rotation's organization.
    jest.mocked(db.query.organization.findFirst).mockImplementation((async () => { now += 3000; return undefined; }) as never);
    global.fetch = jest.fn().mockResolvedValueOnce({ ok: true, json: async () => ({
      items: orgs.map((org, i) => ({ id: `sub-${i}`, customer_id: org.polarCustomerId, status: "active", metadata: { referenceId: org.id } })) }) });
    await reconcilePolarSubscriptions(jest.fn());
    nowSpy.mockRestore();
    expect(db.query.organization.findFirst).toHaveBeenCalledTimes(3);
    expect(db.query.organization.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.anything() }));
  });
  it("alternates a full scan of bound subscriptions with customers that never bound one", async () => {
    const findMany = jest.mocked(db.query.organization.findMany);
    jest.mocked(db.query.organization.findFirst).mockResolvedValue(undefined as never);
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ items: [] }) });
    const seen: string[] = [];
    findMany.mockImplementation((async (query: unknown) => { seen.push(whereOf(query).sql); return seen.length === 1 ? [{ id: "org-a" }] : []; }) as never);
    for (let pass = 0; pass < 3; pass++) await reconcilePolarSubscriptions(jest.fn());
    expect(seen).toHaveLength(3);
    // The rotation keeps its cursor within a phase, then switches between bound and never-bound customers.
    const phase = (sql: string) => sql.includes('"subscription_id" is not null') ? "bound" : "unbound";
    expect(seen[1]).toContain('"id" > $1');
    expect(phase(seen[1])).toBe(phase(seen[0]));
    expect(phase(seen[2])).not.toBe(phase(seen[1]));
    expect(seen[2]).not.toContain('"id" >');
    findMany.mockReset();
  });
  it("names its own failures, never provider text", async () => {
    jest.mocked(db.query.organization.findMany).mockResolvedValueOnce([{ id: "org-1" }, { id: "org-2" }] as never);
    const errorSpy = jest.spyOn(logger, "error").mockImplementation(() => undefined as never);
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ items: [] }) })
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: true, json: async () => { throw new SyntaxError("Unexpected token a in JSON: a@b.co"); } });
    await reconcilePolarSubscriptions(jest.fn());
    expect(errorSpy).toHaveBeenCalledWith(expect.anything(), "Polar subscription reconciliation failed: Polar reconciliation lookup failed (503)");
    expect(errorSpy).toHaveBeenCalledWith(expect.anything(), "Polar subscription reconciliation failed: SyntaxError");
  });
  it("asks for a page larger than 25 so the time budget decides how far a pass gets", async () => {
    jest.mocked(db.query.organization.findMany).mockResolvedValueOnce([] as never);
    await reconcilePolarSubscriptions(jest.fn());
    expect(db.query.organization.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 100 }));
  });
  describe("when a lookup in a scheduled pass times out", () => {
    const timeout = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const pass = async (answers: Array<() => unknown>, assertOwned = jest.fn()) => {
      jest.mocked(db.query.organization.findMany).mockResolvedValueOnce([{ id: "org-1" }] as never);
      const errorSpy = jest.spyOn(logger, "error").mockReset().mockImplementation(() => undefined as never);
      const lookups = jest.fn(async () => answers.shift()!());
      global.fetch = jest.fn(async (url: string) => url.includes("/v1/subscriptions/?status=")
        ? { ok: true, json: async () => ({ items: [] }) } : lookups()) as never;
      await reconcilePolarSubscriptions(assertOwned);
      return { errorSpy, lookups };
    };
    const fail = () => { throw timeout(); };

    it("tries once more and reports nothing when that works", async () => {
      const assertOwned = jest.fn();
      const { errorSpy, lookups } = await pass([fail, () => ({ ok: true, json: async () => snapshot })], assertOwned);
      expect(lookups).toHaveBeenCalledTimes(2);
      expect(assertOwned).toHaveBeenCalledTimes(2);
      expect(subscriptionService.updateSubscription).toHaveBeenCalledTimes(1);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it("reports a second timeout instead of trying again", async () => {
      const { errorSpy, lookups } = await pass([fail, fail]);
      expect(lookups).toHaveBeenCalledTimes(2);
      expect(errorSpy).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org-1" }), expect.stringContaining("Polar subscription reconciliation failed"));
    });

    it("does not retry once the pass is out of time", async () => {
      const start = Date.now();
      const now = jest.spyOn(Date, "now").mockReturnValue(start);
      const { lookups } = await pass([() => { now.mockReturnValue(start + 15_000); throw timeout(); }]);
      now.mockRestore();
      expect(lookups).toHaveBeenCalledTimes(1);
    });
  });
  it("ends the pass when Polar rate-limits instead of failing every remaining org", async () => {
    jest.mocked(db.query.organization.findMany).mockResolvedValueOnce([{ id: "org-a" }, { id: "org-b" }, { id: "org-c" }] as never);
    jest.spyOn(logger, "error").mockImplementation(() => undefined as never);
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 429, json: async () => ({}) });
    await reconcilePolarSubscriptions(jest.fn());
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
  it("retries the rate-limited rotation org first on the next pass", async () => {
    const findMany = jest.mocked(db.query.organization.findMany);
    findMany.mockResolvedValueOnce([{ id: "org-a" }, { id: "org-b" }] as never).mockResolvedValueOnce([] as never);
    jest.mocked(db.query.organization.findFirst).mockResolvedValue({ ...org, id: "org-a", subscriptionId: "sub-1" } as never);
    jest.spyOn(logger, "error").mockImplementation(() => undefined as never);
    // The priority lookup answers with no items; the first rotation org then hits a 429.
    global.fetch = jest.fn(async (url: string) => url.includes("/v1/subscriptions/?status=")
      ? { ok: true, json: async () => ({ items: [] }) } : { ok: false, status: 429, json: async () => ({}) }) as never;
    await reconcilePolarSubscriptions(jest.fn());
    expect(global.fetch).toHaveBeenCalledTimes(2);
    await reconcilePolarSubscriptions(jest.fn());
    expect(whereOf(findMany.mock.calls[1][0]).params).not.toContain("org-a");
  });
});
