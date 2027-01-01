/** @jest-environment node */
// Real-PostgreSQL proof that 2026-10 (snake_case) webhook payloads, passed through
// normalizePolarPayload exactly as src/utils/auth.ts does, drive the real handlers.
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";
let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
jest.mock("@/lib/logger/index", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));
import {
  handleSubscriptionActive,
  handleSubscriptionCanceled,
  handleSubscriptionRevoked,
  handleSubscriptionPastDue,
  handleSubscriptionUncanceled,
  handleSubscriptionUpdated,
  handleOrderPaid,
  handleOrderCreated,
  handleCustomerCreated,
  handleCustomerStateChanged,
  handleCustomerDeleted,
  cleanupExpiredWebhooks,
  handleSubscriptionCreated,
} from "./polar-webhooks";
import { normalizePolarPayload } from "./polar-payload";
import { reconcilePolarSubscription } from "@/lib/services/subscription-reconciliation";
import { getBillingReconciliationStatus } from "@/lib/billing/reconciliation-status";

const name = `polar_wh_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let orgId: string;
let otherOrgId: string;
const SUB = "sub_1";
const CUS = "cus_1";

type Handler = (payload: never) => Promise<unknown>;
function deliver(
  handler: Handler,
  type: string,
  data: Record<string, unknown>,
  at: string,
) {
  // JSON round trip mirrors the provider body the plugin parses after verifying the signature.
  const body = JSON.parse(JSON.stringify({ type, timestamp: at, data }));
  return handler(normalizePolarPayload(body) as never);
}
function subscription(over: Record<string, unknown> = {}) {
  return {
    id: SUB,
    status: "active",
    customer_id: CUS,
    product_id: "prod_pro",
    product: { id: "prod_pro" },
    current_period_start: "2026-10-01T00:00:00Z",
    current_period_end: "2026-11-01T00:00:00Z",
    cancel_at_period_end: false,
    ended_at: null,
    metadata: { referenceId: orgId },
    customer: { id: CUS, external_id: `organization:${orgId}`, metadata: {} },
    ...over,
  };
}
const org = async (id = orgId) =>
  (
    await mockDatabase
      .select()
      .from(schema.organization)
      .where(eq(schema.organization.id, id))
  )[0];

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL)
    throw new Error("TEST_DATABASE_URL required for disposable database");
  process.env.POLAR_PLUS_PRODUCT_ID = "prod_plus";
  process.env.POLAR_PRO_PRODUCT_ID = "prod_pro";
  maintenance = postgres(process.env.TEST_DATABASE_URL, {
    max: 1,
    onnotice: () => {},
  });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../..");
  await promisify(execFile)(
    process.execPath,
    [path.join(appRoot, "scripts/db-migrate.js")],
    {
      cwd: appRoot,
      env: {
        ...process.env,
        DATABASE_URL: target.toString(),
        SELF_HOSTED: "true",
        NODE_ENV: "test",
      },
      timeout: 90000,
    },
  );
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);
afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});
beforeEach(async () => {
  await client`TRUNCATE organization, "user" CASCADE`;
  await client`TRUNCATE webhook_idempotency`;
  const [a] = await mockDatabase
    .insert(schema.organization)
    .values({ name: "Team", createdAt: new Date(), polarCustomerId: CUS })
    .returning();
  const [b] = await mockDatabase
    .insert(schema.organization)
    .values({
      name: "Other",
      createdAt: new Date(),
      polarCustomerId: "cus_other",
    })
    .returning();
  orgId = a.id;
  otherOrgId = b.id;
});

describe("2026-10 webhook payloads through the real handlers", () => {
  it.each([false, true])("reconciles an authoritative snapshot without overwriting a concurrent webhook (changed=%s)", async (changed) => {
    await deliver(handleSubscriptionActive, "subscription.active", subscription(), "2026-10-01T00:00:01Z");
    await mockDatabase.update(schema.organization).set({ playwrightMinutesUsed: 11 }).where(eq(schema.organization.id, orgId));
    const savedFetch = global.fetch;
    const savedEnv = { SELF_HOSTED: process.env.SELF_HOSTED, POLAR_ACCESS_TOKEN: process.env.POLAR_ACCESS_TOKEN, POLAR_WEBHOOK_SECRET: process.env.POLAR_WEBHOOK_SECRET, POLAR_SERVER: process.env.POLAR_SERVER };
    process.env.SELF_HOSTED = "false";
    process.env.POLAR_ACCESS_TOKEN = "test";
    process.env.POLAR_WEBHOOK_SECRET = "test";
    process.env.POLAR_SERVER = "sandbox";
    let injectConflict = changed;
    global.fetch = jest.fn(async (url) => {
      if (String(url).endsWith("/state")) return new Response(JSON.stringify({ id: CUS, active_subscriptions: [] }));
      if (injectConflict) {
        injectConflict = false;
        await mockDatabase.update(schema.organization).set({ polarWebhookEventKey: "concurrent-new-event" }).where(eq(schema.organization.id, orgId));
      }
      return new Response(JSON.stringify({ ...subscription(), status: "unpaid", created_at: "2026-10-01T00:00:00Z", modified_at: "2026-10-25T00:00:00Z" }));
    });
    try {
      if (changed) await expect(handleCustomerStateChanged({ type: "customer.state_changed", data: { id: CUS } })).resolves.toBeUndefined();
      else expect(await reconcilePolarSubscription(orgId)).toBe(true);
      expect((await org()).subscriptionStatus).toBe(changed ? "active" : "none");
      expect(Number((await org()).playwrightMinutesUsed)).toBe(11);
      if (changed) {
        await handleCustomerStateChanged({ type: "customer.state_changed", data: { id: CUS } });
        expect((await org()).subscriptionStatus).toBe("none");
        expect(Number((await org()).playwrightMinutesUsed)).toBe(11);
      }
    } finally {
      global.fetch = savedFetch;
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });

  it.each([["after a renewal reset", true], ["in a past-due window that kept its start", false]])(
    "flushes renewal-gap usage into the new window and counts it %s", async (_name, renewed) => {
      const savedFetch = global.fetch;
      const savedEnv = { SELF_HOSTED: process.env.SELF_HOSTED, POLAR_ACCESS_TOKEN: process.env.POLAR_ACCESS_TOKEN, POLAR_WEBHOOK_SECRET: process.env.POLAR_WEBHOOK_SECRET, POLAR_SERVER: process.env.POLAR_SERVER };
      Object.assign(process.env, { SELF_HOSTED: "false", POLAR_ACCESS_TOKEN: "test", POLAR_WEBHOOK_SECRET: "test", POLAR_SERVER: "sandbox" });
      const hour = 3_600_000;
      const oldStart = new Date(Date.now() - 31 * 24 * hour);
      const renewedAt = new Date(Date.now() - hour);
      const newEnd = new Date(renewedAt.getTime() + 30 * 24 * hour);
      await mockDatabase.update(schema.organization).set({ usagePeriodStart: renewed ? renewedAt : oldStart, usagePeriodEnd: newEnd,
        playwrightMinutesUsed: renewed ? 0 : 7 }).where(eq(schema.organization.id, orgId));
      const [gap] = await mockDatabase.insert(schema.usageEvents).values({ organizationId: orgId, eventType: "playwright_execution",
        eventName: "playwright_minutes", units: "2.5", unitType: "minutes", billingPeriodStart: oldStart, billingPeriodEnd: renewedAt,
        createdAt: new Date(renewedAt.getTime() + 60_000), syncAttempts: 2, syncError: "Billing renewal not received yet; retrying" }).returning();
      // Recorded inside the closed period: stays parked and is not sent.
      await mockDatabase.insert(schema.usageEvents).values({ organizationId: orgId, eventType: "playwright_execution",
        eventName: "playwright_minutes", units: "1", unitType: "minutes", billingPeriodStart: oldStart, billingPeriodEnd: renewedAt,
        createdAt: new Date(renewedAt.getTime() - 60_000), syncError: "Billing period closed; manual reconciliation required" });
      global.fetch = jest.fn(async () => new Response(JSON.stringify({ inserted: 1 })));
      try {
        const { polarUsageService } = await import("@/lib/services/polar-usage.service");
        await expect(polarUsageService.flushOrganizationUsage(orgId)).resolves.toEqual({ synced: 1, pending: 0 });
        expect(global.fetch).toHaveBeenCalledTimes(1);
        const [moved] = await mockDatabase.select().from(schema.usageEvents).where(eq(schema.usageEvents.id, gap.id));
        expect(moved).toMatchObject({ syncedToPolar: true, billingPeriodEnd: newEnd, billingPeriodStart: renewed ? renewedAt : oldStart });
        // Renewed: the reset zeroed the counter, so the gap usage is added. Past due: it was already counted.
        expect(Number((await org()).playwrightMinutesUsed)).toBe(renewed ? 2.5 : 7);
      } finally {
        global.fetch = savedFetch;
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
      }
    });

  it.each(["active", "canceled"])(
    "parks late in-period usage that may already be billed (%s), without counting it again or holding up a deletion", async (status) => {
      const savedFetch = global.fetch;
      const savedEnv = { SELF_HOSTED: process.env.SELF_HOSTED, POLAR_ACCESS_TOKEN: process.env.POLAR_ACCESS_TOKEN, POLAR_WEBHOOK_SECRET: process.env.POLAR_WEBHOOK_SECRET, POLAR_SERVER: process.env.POLAR_SERVER };
      Object.assign(process.env, { SELF_HOSTED: "false", POLAR_ACCESS_TOKEN: "test", POLAR_WEBHOOK_SECRET: "test", POLAR_SERVER: "sandbox" });
      const hour = 3_600_000;
      const oldStart = new Date(Date.now() - 31 * 24 * hour);
      const closedAt = new Date(Date.now() - hour);
      const canceled = status === "canceled";
      // Active: renewed, counters reset, 4 minutes of new usage. Canceled: the subscription ended with the period.
      await mockDatabase.update(schema.organization).set({ subscriptionStatus: status as "active" | "canceled", subscriptionEndsAt: canceled ? closedAt : null,
        usagePeriodStart: canceled ? oldStart : closedAt, usagePeriodEnd: canceled ? closedAt : new Date(closedAt.getTime() + 30 * 24 * hour),
        playwrightMinutesUsed: 4 }).where(eq(schema.organization.id, orgId));
      const late = await mockDatabase.insert(schema.usageEvents).values([
        // A send that started before the close and failed after it: Polar may have billed it in the closed period.
        { organizationId: orgId, eventType: "playwright_execution" as const, eventName: "playwright_minutes", units: "2.5", unitType: "minutes",
          billingPeriodStart: oldStart, billingPeriodEnd: closedAt, createdAt: new Date(closedAt.getTime() - 60_000), lastSyncAttempt: new Date(closedAt.getTime() - 5_000) },
        // Never tried: with a renewal it carries over; with the subscription ended there is nothing to carry it into.
        ...(canceled ? [{ organizationId: orgId, eventType: "playwright_execution" as const, eventName: "playwright_minutes", units: "1", unitType: "minutes",
          billingPeriodStart: oldStart, billingPeriodEnd: closedAt, createdAt: new Date(closedAt.getTime() - 30_000) }] : []),
      ]).returning();
      global.fetch = jest.fn(async () => new Response(JSON.stringify({ inserted: 1 })));
      try {
        const { polarUsageService } = await import("@/lib/services/polar-usage.service");
        // Parked events are for a person to reconcile, not pending: one flush parks them all.
        await expect(polarUsageService.flushOrganizationUsage(orgId)).resolves.toEqual({ synced: 0, pending: 0 });
        expect(global.fetch).not.toHaveBeenCalled();
        for (const event of late) {
          const [row] = await mockDatabase.select().from(schema.usageEvents).where(eq(schema.usageEvents.id, event.id));
          expect(row).toMatchObject({ syncedToPolar: false, syncError: "Billing period closed; manual reconciliation required", billingPeriodEnd: closedAt });
        }
        expect(Number((await org()).playwrightMinutesUsed)).toBe(4);
      } finally {
        for (const event of late) await mockDatabase.delete(schema.usageEvents).where(eq(schema.usageEvents.id, event.id));
        global.fetch = savedFetch;
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
      }
    });

  it("reports parked usage and receipts with real aggregate SQL", async () => {
    await mockDatabase.insert(schema.usageEvents).values({ organizationId: orgId, eventType: "playwright_execution", eventName: "playwright_minutes",
      units: "1", unitType: "minutes", billingPeriodStart: new Date(0), billingPeriodEnd: new Date(1000), createdAt: new Date(0),
      syncError: "Billing period closed; manual reconciliation required" });
    // Waiting for a renewal is pending, not parked: it needs no person yet.
    const renewedAt = new Date(Date.now() - 60_000);
    await mockDatabase.insert(schema.usageEvents).values({ organizationId: orgId, eventType: "playwright_execution", eventName: "playwright_minutes",
      units: "1", unitType: "minutes", billingPeriodStart: new Date(0), billingPeriodEnd: renewedAt, createdAt: new Date(),
      syncError: "Billing renewal not received yet; retrying" });
    await mockDatabase.insert(schema.executionUsageReceipts).values({ id: randomUUID(), organizationId: orgId, runId: "parked-run", eventType: "playwright_execution",
      units: "1", billingPeriodStart: new Date(0), billingPeriodEnd: new Date(1000), nextAttemptAt: null });
    await mockDatabase.insert(schema.executionUsageReceipts).values({ id: randomUUID(), organizationId: orgId, runId: "renewal-run", eventType: "playwright_execution",
      units: "1", billingPeriodStart: new Date(0), billingPeriodEnd: renewedAt, nextAttemptAt: new Date() });
    const status = await getBillingReconciliationStatus();
    expect(status).toMatchObject({ pendingEvents: 2, parkedEvents: 1, pendingReceipts: 2, parkedReceipts: 1, requiresAttention: true });
    // The age check ignores parked usage and usage waiting for a renewal: neither is a stuck sync.
    expect(status.oldestPendingAt).toBeNull();
  });

  it("activates the plan from a snake_case subscription.active and stores the billing period", async () => {
    await deliver(
      handleSubscriptionActive,
      "subscription.active",
      subscription(),
      "2026-10-01T00:00:01Z",
    );
    expect(await org()).toMatchObject({
      subscriptionPlan: "pro",
      subscriptionStatus: "active",
      subscriptionId: SUB,
      polarCustomerId: CUS,
    });
    expect((await org()).subscriptionEndsAt?.toISOString()).toBe(
      "2026-11-01T00:00:00.000Z",
    );
    expect((await org()).subscriptionStartedAt?.toISOString()).toBe(
      "2026-10-01T00:00:00.000Z",
    );
  });

  describe("usage window across a renewal", () => {
    const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
    const day = 24 * 60 * 60 * 1000;
    const p0 = iso(-30 * day), p1 = iso(-60 * 60 * 1000), p2 = iso(30 * day), p3 = iso(45 * day);
    // Mirrors the worker: count the minutes and stamp the event with the org's current usage window.
    const recordUsage = async (minutes: number) => {
      const current = await org();
      await mockDatabase.update(schema.organization).set({ playwrightMinutesUsed: (current.playwrightMinutesUsed ?? 0) + minutes })
        .where(eq(schema.organization.id, orgId));
      await mockDatabase.insert(schema.usageEvents).values({ organizationId: orgId, eventType: "playwright_execution", eventName: "playwright_minutes",
        units: String(minutes), unitType: "minutes", billingPeriodStart: current.usagePeriodStart!, billingPeriodEnd: current.usagePeriodEnd!, createdAt: new Date() });
    };
    const window = async () => {
      const current = await org();
      return { start: current.usagePeriodStart?.toISOString(), end: current.usagePeriodEnd?.toISOString(), used: current.playwrightMinutesUsed };
    };
    const ms = (value: string) => new Date(value).toISOString();

    it("keeps the unpaid cycle's usage on past due, keeps it syncable, and on recovery counts usage since the period ended once", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ current_period_start: p0, current_period_end: p1 }), iso(-29 * day));
      await mockDatabase.update(schema.organization).set({ playwrightMinutesUsed: 7 }).where(eq(schema.organization.id, orgId));

      await deliver(handleSubscriptionPastDue, "subscription.past_due",
        subscription({ status: "past_due", current_period_start: p1, current_period_end: p2 }), iso(-50 * 60 * 1000));
      expect((await org()).subscriptionStatus).toBe("past_due");
      // Counters and start are kept; the end follows Polar so new usage is not stamped with a closed period.
      expect(await window()).toEqual({ start: ms(p0), end: ms(p2), used: 7 });
      // A repeat as subscription.updated with status past_due does not reset either.
      await deliver(handleSubscriptionUpdated, "subscription.updated",
        subscription({ status: "past_due", current_period_start: p1, current_period_end: p2 }), iso(-45 * 60 * 1000));
      expect(await window()).toEqual({ start: ms(p0), end: ms(p2), used: 7 });

      await recordUsage(3);
      expect((await org()).playwrightMinutesUsed).toBe(10);
      const { polarUsageService } = await import("@/lib/services/polar-usage.service");
      const savedFetch = global.fetch;
      const savedEnv = { SELF_HOSTED: process.env.SELF_HOSTED, POLAR_ACCESS_TOKEN: process.env.POLAR_ACCESS_TOKEN, POLAR_WEBHOOK_SECRET: process.env.POLAR_WEBHOOK_SECRET, POLAR_SERVER: process.env.POLAR_SERVER };
      Object.assign(process.env, { SELF_HOSTED: "false", POLAR_ACCESS_TOKEN: "test", POLAR_WEBHOOK_SECRET: "test", POLAR_SERVER: "sandbox" });
      global.fetch = jest.fn(async () => new Response(JSON.stringify({ inserted: 1, duplicates: 0 })));
      try {
        expect(await polarUsageService.flushOrganizationUsage(orgId)).toEqual({ synced: 1, pending: 0 });
      } finally {
        global.fetch = savedFetch;
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
      }

      // Recovery starts the paid period once. The 3 minutes recorded after p1 while past due are billed by Polar in
      // p1-p2, so they move there and count (SC-570); a later order.paid for the same period counts nothing twice.
      await deliver(handleSubscriptionUpdated, "subscription.updated",
        subscription({ status: "active", current_period_start: p1, current_period_end: p2 }), iso(-20 * 60 * 1000));
      expect(await window()).toEqual({ start: ms(p1), end: ms(p2), used: 3 });
      await recordUsage(2);
      await deliver(handleOrderPaid, "order.paid", { id: "ord_renewal", customer_id: CUS, product_id: "prod_pro", subscription_id: SUB,
        current_period_start: p1, current_period_end: p2, metadata: { referenceId: orgId },
        customer: { id: CUS, external_id: `organization:${orgId}`, metadata: {} } }, iso(-10 * 60 * 1000));
      expect(await window()).toEqual({ start: ms(p1), end: ms(p2), used: 5 });
    });

    it("never lets a retried order.paid of the unpaid cycle pull the past-due window end back", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ current_period_start: p0, current_period_end: p1 }), iso(-29 * day));
      await deliver(handleSubscriptionPastDue, "subscription.past_due",
        subscription({ status: "past_due", current_period_start: p1, current_period_end: p2 }), iso(-50 * 60 * 1000));
      // order.paid is not timestamp-ordered: Polar's retry of the earlier invoice can land after past due.
      await deliver(handleOrderPaid, "order.paid", { id: "ord_previous", customer_id: CUS, product_id: "prod_pro", subscription_id: SUB,
        current_period_start: p0, current_period_end: p1, metadata: { referenceId: orgId },
        customer: { id: CUS, external_id: `organization:${orgId}`, metadata: {} } }, iso(-29 * day));
      expect(await window()).toEqual({ start: ms(p0), end: ms(p2), used: 0 });
    });

    it("counts usage recorded after the old period end once when recovery arrives as subscription.active", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ current_period_start: p0, current_period_end: p1 }), iso(-29 * day));
      await deliver(handleSubscriptionPastDue, "subscription.past_due",
        subscription({ status: "past_due", current_period_start: p1, current_period_end: p2 }), iso(-50 * 60 * 1000));
      await recordUsage(3);
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ current_period_start: p1, current_period_end: p2 }), iso(-20 * 60 * 1000));
      expect(await window()).toEqual({ start: ms(p1), end: ms(p2), used: 3 });
      // A repeat of the same recovery event moves and counts nothing again.
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ current_period_start: p1, current_period_end: p2 }), iso(-15 * 60 * 1000));
      expect(await window()).toEqual({ start: ms(p1), end: ms(p2), used: 3 });
    });

    it("opens a usage window when the first event an organization sees is past due", async () => {
      await deliver(handleSubscriptionPastDue, "subscription.past_due",
        subscription({ status: "past_due", current_period_start: p1, current_period_end: p2 }), iso(-50 * 60 * 1000));
      expect(await window()).toEqual({ start: ms(p1), end: ms(p2), used: 0 });
    });

    it("keeps the kept window when a past-due org gets an update without a status", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ current_period_start: p0, current_period_end: p1 }), iso(-29 * day));
      await deliver(handleSubscriptionPastDue, "subscription.past_due",
        subscription({ status: "past_due", current_period_start: p1, current_period_end: p2 }), iso(-50 * 60 * 1000));
      await recordUsage(3);
      await deliver(handleSubscriptionUpdated, "subscription.updated",
        subscription({ status: undefined, current_period_start: p1, current_period_end: p2 }), iso(-40 * 60 * 1000));
      expect((await org()).subscriptionStatus).toBe("past_due");
      expect(await window()).toEqual({ start: ms(p0), end: ms(p2), used: 3 });
    });

    it("does not let a delayed order.paid shorten a newer window end when it resets", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ current_period_start: p0, current_period_end: p1 }), iso(-29 * day));
      await deliver(handleSubscriptionPastDue, "subscription.past_due",
        subscription({ status: "past_due", current_period_start: p1, current_period_end: p3 }), iso(-50 * 60 * 1000));
      await deliver(handleOrderPaid, "order.paid", { id: "ord_late", customer_id: CUS, product_id: "prod_pro", subscription_id: SUB,
        current_period_start: p1, current_period_end: p2, metadata: { referenceId: orgId },
        customer: { id: CUS, external_id: `organization:${orgId}`, metadata: {} } }, iso(-40 * 60 * 1000));
      // Still past due: the invoice leaves the window to the recovery event.
      expect(await window()).toEqual({ start: ms(p0), end: ms(p3), used: 0 });
    });

    it("never lets a delayed order.paid extend a window a newer update shortened", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ current_period_start: p0, current_period_end: p1 }), iso(-29 * day));
      await deliver(handleSubscriptionPastDue, "subscription.past_due",
        subscription({ status: "past_due", current_period_start: p1, current_period_end: p3 }), iso(-50 * 60 * 1000));
      await deliver(handleSubscriptionUpdated, "subscription.updated",
        subscription({ status: "past_due", current_period_start: p1, current_period_end: p2 }), iso(-45 * 60 * 1000));
      await deliver(handleOrderPaid, "order.paid", { id: "ord_old_end", customer_id: CUS, product_id: "prod_pro", subscription_id: SUB,
        current_period_start: p1, current_period_end: p3, metadata: { referenceId: orgId },
        customer: { id: CUS, external_id: `organization:${orgId}`, metadata: {} } }, iso(-55 * 60 * 1000));
      expect(await window()).toEqual({ start: ms(p0), end: ms(p2), used: 0 });
    });

    it("resets once across several unpaid cycles, on the recovery event", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ current_period_start: p0, current_period_end: p1 }), iso(-29 * day));
      await deliver(handleSubscriptionPastDue, "subscription.past_due",
        subscription({ status: "past_due", current_period_start: p1, current_period_end: p2 }), iso(-50 * 60 * 1000));
      await deliver(handleSubscriptionUpdated, "subscription.updated",
        subscription({ status: "past_due", current_period_start: p2, current_period_end: p3 }), iso(-45 * 60 * 1000));
      await deliver(handleOrderPaid, "order.paid", { id: "ord_cycle_1", customer_id: CUS, product_id: "prod_pro", subscription_id: SUB,
        current_period_start: p1, current_period_end: p2, metadata: { referenceId: orgId },
        customer: { id: CUS, external_id: `organization:${orgId}`, metadata: {} } }, iso(-30 * 60 * 1000));
      await recordUsage(2);
      expect(await window()).toEqual({ start: ms(p0), end: ms(p3), used: 2 });
      await deliver(handleSubscriptionUpdated, "subscription.updated",
        subscription({ status: "active", current_period_start: p2, current_period_end: p3 }), iso(-20 * 60 * 1000));
      expect(await window()).toEqual({ start: ms(p2), end: ms(p3), used: 0 });
      await recordUsage(1);
      await deliver(handleOrderPaid, "order.paid", { id: "ord_cycle_2", customer_id: CUS, product_id: "prod_pro", subscription_id: SUB,
        current_period_start: p2, current_period_end: p3, metadata: { referenceId: orgId },
        customer: { id: CUS, external_id: `organization:${orgId}`, metadata: {} } }, iso(-10 * 60 * 1000));
      expect(await window()).toEqual({ start: ms(p2), end: ms(p3), used: 1 });
    });

    // The provider keeps status past_due on a scheduled cancellation and sends subscription.updated, then
    // subscription.canceled (or uncanceled), with the same data.
    it.each([
      ["cancelled at period end", handleSubscriptionCanceled, "subscription.canceled", true],
      ["uncancelled", handleSubscriptionUncanceled, "subscription.uncanceled", false],
    ] as const)("keeps an overdue subscription past due when it is %s, and its usage counted until it is paid", async (_name, handler, type, scheduled) => {
      const overdue = subscription({ status: "past_due", cancel_at_period_end: scheduled, current_period_start: p1, current_period_end: p2 });
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ current_period_start: p0, current_period_end: p1 }), iso(-29 * day));
      await recordUsage(7);
      await deliver(handleSubscriptionPastDue, "subscription.past_due", subscription({ status: "past_due", current_period_start: p1, current_period_end: p2 }), iso(-50 * 60 * 1000));
      await deliver(handleSubscriptionUpdated, "subscription.updated", overdue, iso(-40 * 60 * 1000));
      await deliver(handler, type, overdue, iso(-40 * 60 * 1000 + 5));
      expect(await org()).toMatchObject({ subscriptionStatus: "past_due", subscriptionPlan: "pro" });

      // Same state at the provider, so the scheduled pass has nothing to repair (it used to fail on every run).
      const savedFetch = global.fetch;
      const savedEnv = { SELF_HOSTED: process.env.SELF_HOSTED, POLAR_ACCESS_TOKEN: process.env.POLAR_ACCESS_TOKEN, POLAR_WEBHOOK_SECRET: process.env.POLAR_WEBHOOK_SECRET, POLAR_SERVER: process.env.POLAR_SERVER };
      Object.assign(process.env, { SELF_HOSTED: "false", POLAR_ACCESS_TOKEN: "test", POLAR_WEBHOOK_SECRET: "test", POLAR_SERVER: "sandbox" });
      global.fetch = jest.fn(async () => new Response(JSON.stringify({ ...overdue, created_at: p0, modified_at: iso(-41 * 60 * 1000) })));
      try {
        await expect(reconcilePolarSubscription(orgId)).resolves.toBe(false);
      } finally {
        global.fetch = savedFetch;
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
      }

      // A payment never starts the next period while the subscription is overdue; the recovery event does.
      await deliver(handleOrderPaid, "order.paid", { id: "ord_overdue", customer_id: CUS, product_id: "prod_pro", subscription_id: SUB,
        current_period_start: p1, current_period_end: p2, metadata: { referenceId: orgId },
        customer: { id: CUS, external_id: `organization:${orgId}`, metadata: {} } }, iso(-30 * 60 * 1000));
      expect(await window()).toEqual({ start: ms(p0), end: ms(p2), used: 7 });
    });

    it("does not retire an overdue subscription whose scheduled cancellation arrives before its activation", async () => {
      await expect(deliver(handleSubscriptionCanceled, "subscription.canceled",
        subscription({ status: "past_due", cancel_at_period_end: true, current_period_start: p1, current_period_end: p2 }), iso(-20 * 60 * 1000)),
      ).rejects.toMatchObject({ name: "UnrecoverableWebhookError" });
      expect((await org()).polarRetiredSubscriptionIds).toEqual([]);
    });

    it("does not retire another subscription that is overdue and scheduled to cancel", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ id: "sub_new" }), iso(-day));
      await deliver(handleSubscriptionCanceled, "subscription.canceled",
        subscription({ id: "sub_old", status: "past_due", cancel_at_period_end: true }), iso(-20 * 60 * 1000));
      expect(await org()).toMatchObject({ subscriptionId: "sub_new", polarRetiredSubscriptionIds: [] });
    });

    it("opens the next period from a renewal payment that arrives before the subscription update", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ current_period_start: p0, current_period_end: p1 }), iso(-29 * day));
      await recordUsage(2);
      await deliver(handleOrderPaid, "order.paid", { id: "ord_first", customer_id: CUS, product_id: "prod_pro", subscription_id: SUB,
        current_period_start: p1, current_period_end: p2, metadata: { referenceId: orgId },
        customer: { id: CUS, external_id: `organization:${orgId}`, metadata: {} } }, iso(-30 * 60 * 1000));
      // The 2 minutes were recorded after the renewal (p1), so Polar bills them in the new period: they move and count there.
      expect(await window()).toEqual({ start: ms(p1), end: ms(p2), used: 2 });
      await recordUsage(1);
      await deliver(handleSubscriptionUpdated, "subscription.updated", subscription({ current_period_start: p1, current_period_end: p2 }), iso(-20 * 60 * 1000));
      expect(await window()).toEqual({ start: ms(p1), end: ms(p2), used: 3 });
    });

    it("counts usage already sent before a mid-cycle period change once, in the new window", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ current_period_start: p0, current_period_end: p2 }), iso(-29 * day));
      await recordUsage(5);
      const changedAt = new Date(Date.now() - 30 * 60 * 1000);
      // Recorded before the plan change: billed in the old window, so it stays there.
      await mockDatabase.update(schema.usageEvents).set({ createdAt: new Date(changedAt.getTime() - 10 * 60 * 1000) })
        .where(eq(schema.usageEvents.organizationId, orgId));
      // Sent at once by the worker, after the plan change but before its webhook arrived.
      const current = await org();
      const [sent] = await mockDatabase.insert(schema.usageEvents).values({ organizationId: orgId, eventType: "playwright_execution",
        eventName: "playwright_minutes", units: "2", unitType: "minutes", billingPeriodStart: current.usagePeriodStart!,
        billingPeriodEnd: current.usagePeriodEnd!, createdAt: new Date(changedAt.getTime() + 60_000), syncedToPolar: true }).returning();
      await mockDatabase.update(schema.organization).set({ playwrightMinutesUsed: 7 }).where(eq(schema.organization.id, orgId));
      const newEnd = new Date(changedAt.getTime() + 30 * day).toISOString();
      await deliver(handleSubscriptionUpdated, "subscription.updated",
        subscription({ current_period_start: changedAt.toISOString(), current_period_end: newEnd }), iso(-10 * 60 * 1000));
      expect(await window()).toEqual({ start: changedAt.toISOString(), end: newEnd, used: 2 });
      const [moved] = await mockDatabase.select().from(schema.usageEvents).where(eq(schema.usageEvents.id, sent.id));
      expect(moved.billingPeriodStart?.toISOString()).toBe(changedAt.toISOString());
      // A repeat of the same webhook does not count it again.
      await deliver(handleSubscriptionUpdated, "subscription.updated",
        subscription({ current_period_start: changedAt.toISOString(), current_period_end: newEnd }), iso(-5 * 60 * 1000));
      expect((await window()).used).toBe(2);
    });

    it("moves only the end of the usage window when the billing date moves", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ current_period_start: p1, current_period_end: p2 }), iso(-30 * 60 * 1000));
      await recordUsage(4);
      await deliver(handleSubscriptionUpdated, "subscription.updated", subscription({ current_period_start: p1, current_period_end: p3 }), iso(-20 * 60 * 1000));
      expect(await window()).toEqual({ start: ms(p1), end: ms(p3), used: 4 });
      // An older period never pulls the window back.
      await deliver(handleSubscriptionUpdated, "subscription.updated", subscription({ current_period_start: p0, current_period_end: p1 }), iso(-10 * 60 * 1000));
      expect(await window()).toEqual({ start: ms(p1), end: ms(p3), used: 4 });
    });
    it("never moves the window end back for the same start", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ current_period_start: p1, current_period_end: p3 }), iso(-30 * 60 * 1000));
      await recordUsage(4);
      await deliver(handleSubscriptionUpdated, "subscription.updated", subscription({ current_period_start: p1, current_period_end: p2 }), iso(-20 * 60 * 1000));
      expect(await window()).toEqual({ start: ms(p1), end: ms(p3), used: 4 });
    });
  });

  describe("Pro member seats", () => {
    it("stores seats from subscription.active and a later seats-only subscription.updated", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ units: 25 }), "2026-10-01T00:00:01Z");
      expect((await org()).memberUnits).toBe(25);
      await deliver(handleSubscriptionUpdated, "subscription.updated", subscription({ units: 30 }), "2026-10-05T00:00:00Z");
      expect((await org()).memberUnits).toBe(30);
      // Redelivering the activation with the current state but new seats is not skipped as "already active".
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ units: 32 }), "2026-10-06T00:00:00Z");
      expect((await org()).memberUnits).toBe(32);
    });

    it("refreshes seats when a cancellation is undone", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ units: 25 }), "2026-10-01T00:00:01Z");
      await deliver(handleSubscriptionCanceled, "subscription.canceled", subscription({ units: 25, cancel_at_period_end: true }), "2026-10-02T00:00:00Z");
      await deliver(handleSubscriptionUncanceled, "subscription.uncanceled", subscription({ units: 31 }), "2026-10-03T00:00:00Z");
      expect((await org()).subscriptionStatus).toBe("active");
      expect((await org()).memberUnits).toBe(31);
    });

    it("keeps seats when a payload omits units, clears them on null, and ignores invalid values", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ units: 30 }), "2026-10-01T00:00:01Z");
      await deliver(handleSubscriptionUpdated, "subscription.updated", subscription(), "2026-10-02T00:00:00Z");
      expect((await org()).memberUnits).toBe(30);
      await deliver(handleSubscriptionUpdated, "subscription.updated", subscription({ units: -4 }), "2026-10-03T00:00:00Z");
      expect((await org()).memberUnits).toBe(30);
      // A Pro subscription without a seat price reports null: no purchased seats, and the webhook still succeeds.
      await deliver(handleSubscriptionUpdated, "subscription.updated", subscription({ units: null }), "2026-10-04T00:00:00Z");
      expect(await org()).toMatchObject({ memberUnits: null, subscriptionPlan: "pro", subscriptionStatus: "active" });
    });

    it("does not apply an older event's seats over newer ones", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ units: 25 }), "2026-10-01T00:00:01Z");
      await deliver(handleSubscriptionUpdated, "subscription.updated", subscription({ units: 40 }), "2026-10-05T00:00:00Z");
      await deliver(handleSubscriptionUpdated, "subscription.updated", subscription({ units: 28 }), "2026-10-04T00:00:00Z");
      expect((await org()).memberUnits).toBe(40);
    });

    it("drops seats on revocation and does not carry them into a new subscription", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ units: 50 }), "2026-10-01T00:00:01Z");
      await deliver(handleSubscriptionRevoked, "subscription.revoked", subscription({ status: "canceled", ended_at: "2026-10-02T00:00:00Z", units: 50 }), "2026-10-02T00:00:00Z");
      expect((await org()).memberUnits).toBeNull();
      await mockDatabase.update(schema.organization).set({ memberUnits: 50 }).where(eq(schema.organization.id, orgId));
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ id: "sub_2", current_period_start: "2026-10-03T00:00:00Z" }), "2026-10-03T00:00:00Z");
      expect(await org()).toMatchObject({ subscriptionId: "sub_2", memberUnits: null });
    });

    it("drops seats when a cancellation ends access immediately", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ units: 40 }), "2026-10-01T00:00:01Z");
      await deliver(handleSubscriptionCanceled, "subscription.canceled", subscription({ status: "canceled", ended_at: "2026-10-02T00:00:00Z" }), "2026-10-02T00:00:00Z");
      expect(await org()).toMatchObject({ subscriptionStatus: "none", memberUnits: null });
    });

    it("syncs seats a missed webhook would have carried during reconciliation", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ units: 25 }), "2026-10-01T00:00:01Z");
      const savedFetch = global.fetch;
      const savedEnv = { SELF_HOSTED: process.env.SELF_HOSTED, POLAR_ACCESS_TOKEN: process.env.POLAR_ACCESS_TOKEN, POLAR_WEBHOOK_SECRET: process.env.POLAR_WEBHOOK_SECRET, POLAR_SERVER: process.env.POLAR_SERVER };
      Object.assign(process.env, { SELF_HOSTED: "false", POLAR_ACCESS_TOKEN: "test", POLAR_WEBHOOK_SECRET: "test", POLAR_SERVER: "sandbox" });
      global.fetch = jest.fn(async () => new Response(JSON.stringify({ ...subscription({ units: 40 }), created_at: "2026-10-01T00:00:00Z", modified_at: "2026-10-25T00:00:00Z" })));
      try {
        expect(await reconcilePolarSubscription(orgId)).toBe(true);
        expect((await org()).memberUnits).toBe(40);
      } finally {
        global.fetch = savedFetch;
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
      }
    });

    it("keeps a seat change against older subscription events and stale reconciliation", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ units: 40 }), "2026-10-01T00:00:01Z");
      // What the seat route stores after lowering seats to 25 at subscription version 2026-10-10.
      await mockDatabase.update(schema.organization).set({
        memberUnits: 25,
        polarWebhookTimestamp: new Date("2026-10-10T00:00:00Z"),
        polarWebhookEventKey: "seats:sub_1:2026-10-10T00:00:00.000Z",
      }).where(eq(schema.organization.id, orgId));
      // A delayed event from before the change still carries 40 seats.
      await deliver(handleSubscriptionUpdated, "subscription.updated", subscription({ units: 40 }), "2026-10-05T00:00:00Z");
      expect((await org()).memberUnits).toBe(25);

      const savedFetch = global.fetch;
      const savedEnv = { SELF_HOSTED: process.env.SELF_HOSTED, POLAR_ACCESS_TOKEN: process.env.POLAR_ACCESS_TOKEN, POLAR_WEBHOOK_SECRET: process.env.POLAR_WEBHOOK_SECRET, POLAR_SERVER: process.env.POLAR_SERVER };
      Object.assign(process.env, { SELF_HOSTED: "false", POLAR_ACCESS_TOKEN: "test", POLAR_WEBHOOK_SECRET: "test", POLAR_SERVER: "sandbox" });
      global.fetch = jest.fn(async () => new Response(JSON.stringify({ ...subscription({ units: 40 }), created_at: "2026-10-01T00:00:00Z", modified_at: "2026-10-05T00:00:00Z" })));
      try {
        await reconcilePolarSubscription(orgId).catch(() => false);
        expect((await org()).memberUnits).toBe(25);
      } finally {
        global.fetch = savedFetch;
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
      }
      // The change's own, newer event still applies.
      await deliver(handleSubscriptionUpdated, "subscription.updated", subscription({ units: 25 }), "2026-10-10T00:00:01Z");
      expect((await org()).memberUnits).toBe(25);
    });

    it("never writes seats to another organization", async () => {
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ units: 25 }), "2026-10-01T00:00:01Z");
      await expect(deliver(handleSubscriptionUpdated, "subscription.updated", subscription({
        units: 99,
        customer_id: "cus_attacker",
        customer: { id: "cus_attacker", external_id: "x", metadata: {} },
      }), "2026-10-02T00:00:00Z")).rejects.toThrow();
      expect((await org()).memberUnits).toBe(25);
      expect((await org(otherOrgId)).memberUnits).toBeNull();
    });
  });

  it("maps the second product to its plan", async () => {
    await deliver(
      handleSubscriptionActive,
      "subscription.active",
      subscription({ product_id: "prod_plus", product: { id: "prod_plus" } }),
      "2026-10-01T00:00:01Z",
    );
    expect((await org()).subscriptionPlan).toBe("plus");
  });

  it("still accepts the previous camelCase delivery shape", async () => {
    await deliver(
      handleSubscriptionActive,
      "subscription.active",
      {
        id: SUB,
        status: "active",
        customerId: CUS,
        productId: "prod_pro",
        currentPeriodStart: "2026-10-01T00:00:00Z",
        currentPeriodEnd: "2026-11-01T00:00:00Z",
        metadata: { referenceId: orgId },
      },
      "2026-10-01T00:00:01Z",
    );
    expect(await org()).toMatchObject({
      subscriptionPlan: "pro",
      subscriptionStatus: "active",
    });
  });

  it("treats a duplicate delivery as a no-op", async () => {
    await deliver(
      handleSubscriptionActive,
      "subscription.active",
      subscription(),
      "2026-10-01T00:00:01Z",
    );
    const first = await org();
    await deliver(
      handleSubscriptionActive,
      "subscription.active",
      subscription(),
      "2026-10-01T00:00:01Z",
    );
    expect(await org()).toEqual(first);
  });

  it("ignores an older event that arrives after a newer one (out of order)", async () => {
    await deliver(
      handleSubscriptionActive,
      "subscription.active",
      subscription(),
      "2026-10-01T00:00:10Z",
    );
    await deliver(
      handleSubscriptionCanceled,
      "subscription.canceled",
      subscription({ status: "canceled", cancel_at_period_end: true }),
      "2026-10-01T00:00:05Z",
    );
    expect((await org()).subscriptionStatus).toBe("active");
  });

  it("marks cancel-at-period-end as canceled and uncancel restores it", async () => {
    await deliver(
      handleSubscriptionActive,
      "subscription.active",
      subscription(),
      "2026-10-01T00:00:01Z",
    );
    await deliver(
      handleSubscriptionCanceled,
      "subscription.canceled",
      subscription({ status: "active", cancel_at_period_end: true }),
      "2026-10-05T00:00:00Z",
    );
    expect((await org()).subscriptionStatus).toBe("canceled");
    await deliver(
      handleSubscriptionUncanceled,
      "subscription.uncanceled",
      subscription(),
      "2026-10-06T00:00:00Z",
    );
    expect((await org()).subscriptionStatus).toBe("active");
  });

  it("records past_due and then revocation", async () => {
    await deliver(
      handleSubscriptionActive,
      "subscription.active",
      subscription(),
      "2026-10-01T00:00:01Z",
    );
    await deliver(
      handleSubscriptionPastDue,
      "subscription.past_due",
      subscription({ status: "past_due" }),
      "2026-10-10T00:00:00Z",
    );
    expect((await org()).subscriptionStatus).toBe("past_due");
    await deliver(
      handleSubscriptionRevoked,
      "subscription.revoked",
      subscription({ status: "canceled", ended_at: "2026-10-12T00:00:00Z" }),
      "2026-10-12T00:00:00Z",
    );
    const revoked = await org();
    expect(revoked.subscriptionStatus).not.toBe("active");
  });

  it("does not let a payload for another customer change this organization", async () => {
    await expect(
      deliver(
        handleSubscriptionActive,
        "subscription.active",
        subscription({
          customer_id: "cus_attacker",
          customer: { id: "cus_attacker", external_id: "x", metadata: {} },
        }),
        "2026-10-01T00:00:01Z",
      ),
    ).rejects.toThrow("does not match organization billing owner");
    expect(await org()).toMatchObject({ subscriptionStatus: "none" });
    expect((await org(otherOrgId)).subscriptionStatus).toBe("none");
  });

  it("refuses an unknown product instead of guessing a plan", async () => {
    await expect(
      deliver(
        handleSubscriptionActive,
        "subscription.active",
        subscription({
          product_id: "prod_unknown",
          product: { id: "prod_unknown" },
        }),
        "2026-10-01T00:00:01Z",
      ),
    ).rejects.toMatchObject({ name: "UnrecoverableWebhookError", message: expect.stringContaining("Unknown product ID") });
    // Acknowledged without applying anything: no plan, and the ordering watermark did not move.
    expect(await org()).toMatchObject({ subscriptionPlan: null, polarWebhookEventKey: null });
  });

  it("attaches event and tenant references to an unrecoverable failure for the plugin to persist", async () => {
    const failure = await deliver(
      handleSubscriptionActive,
      "subscription.active",
      subscription({ product_id: "prod_unknown", product: { id: "prod_unknown" } }),
      "2026-10-01T00:00:01Z",
    ).catch((error) => error);
    expect(failure).toMatchObject({
      name: "UnrecoverableWebhookError",
      context: { eventType: "subscription.active", resourceId: SUB, organizationId: orgId, customerId: CUS, subscriptionId: SUB },
    });
  });

  it("refuses to pick an organization when a legacy customer is shared by several", async () => {
    // Deployments whose duplicates predate the unique index keep a plain one: model that.
    await client`DROP INDEX organization_polar_customer_id_idx`;
    try {
      await mockDatabase.update(schema.organization).set({ polarCustomerId: CUS }).where(eq(schema.organization.id, otherOrgId));
      await expect(
        deliver(
          handleSubscriptionActive,
          "subscription.active",
          subscription({ metadata: {}, customer: { id: CUS, external_id: "x", metadata: {} } }),
          "2026-10-01T00:00:01Z",
        ),
      ).rejects.toMatchObject({ name: "UnrecoverableWebhookError" });
      expect((await org()).subscriptionStatus).toBe("none");
      expect((await org(otherOrgId)).subscriptionStatus).toBe("none");
    } finally {
      await mockDatabase.update(schema.organization).set({ polarCustomerId: "cus_other" }).where(eq(schema.organization.id, otherOrgId));
      await client`CREATE UNIQUE INDEX organization_polar_customer_id_idx ON organization (polar_customer_id) WHERE polar_customer_id IS NOT NULL`;
    }
  });

  it("retries a cancel that arrives before its activation while fresh; once old, acknowledges it and refuses a late activation", async () => {
    const fresh = new Date().toISOString();
    await expect(
      deliver(handleSubscriptionCanceled, "subscription.canceled", subscription({ status: "canceled" }), fresh),
    ).rejects.toMatchObject({ name: "Error", message: "Organization not found" });
    await expect(
      deliver(handleSubscriptionRevoked, "subscription.revoked", subscription({ status: "canceled" }), fresh),
    ).rejects.toMatchObject({ name: "Error" });
    // Past the retry window: acknowledged (no retry loop) and the subscription is remembered as ended.
    await expect(
      deliver(handleSubscriptionRevoked, "subscription.revoked", subscription({ status: "canceled" }), "2026-10-01T00:00:01Z"),
    ).resolves.toBeUndefined();
    expect((await org()).polarRetiredSubscriptionIds).toContain(SUB);
    await deliver(handleSubscriptionActive, "subscription.active", subscription(), "2026-10-01T00:00:05Z");
    expect(await org()).toMatchObject({ subscriptionId: null, subscriptionStatus: "none" });
  });

  it("does not retire a scheduled cancellation that arrives before its activation", async () => {
    // Cancel at period end keeps the subscription paid; a late activation must still bind it.
    // The cancel is newer than the activation it overtook; it is acknowledged without moving the ordering clock.
    await expect(
      deliver(handleSubscriptionCanceled, "subscription.canceled", subscription({ cancel_at_period_end: true }), "2026-10-01T00:10:00Z"),
    ).rejects.toMatchObject({ name: "UnrecoverableWebhookError" });
    expect((await org()).polarRetiredSubscriptionIds).not.toContain(SUB);
    expect((await org()).polarWebhookTimestamp).toBeNull();
    await deliver(handleSubscriptionActive, "subscription.active", subscription(), "2026-10-01T00:00:05Z");
    expect(await org()).toMatchObject({ subscriptionId: SUB, subscriptionPlan: "pro" });
  });

  it("acknowledges an old event about another subscription once the retry window passes, without retiring it", async () => {
    await deliver(handleSubscriptionActive, "subscription.active", subscription({ id: "sub_new" }), "2026-10-01T00:00:01Z");
    const fresh = new Date().toISOString();
    await expect(deliver(handleSubscriptionUpdated, "subscription.updated", subscription({ id: "sub_old", status: "canceled" }), fresh))
      .rejects.toMatchObject({ message: "Waiting for replacement subscription.active event" });
    for (const [handler, type, data] of [
      [handleSubscriptionUpdated, "subscription.updated", subscription({ id: "sub_old", status: "canceled" })],
      [handleSubscriptionPastDue, "subscription.past_due", subscription({ id: "sub_old", status: "past_due" })],
      [handleOrderPaid, "order.paid", { id: "ord_9", customer_id: CUS, product_id: "prod_pro", subscription_id: "sub_other",
        metadata: { referenceId: orgId }, customer: { id: CUS, external_id: `organization:${orgId}`, metadata: {} } }],
    ] as const) {
      await expect(deliver(handler, type, data, "2026-10-01T00:00:02Z")).resolves.toBeUndefined();
    }
    expect(await org()).toMatchObject({ subscriptionId: "sub_new", subscriptionStatus: "active" });
    // Not retired: a payment may belong to the paid replacement, which reconciliation or a late activation still binds.
    expect((await org()).polarRetiredSubscriptionIds).toEqual([]);
  });

  it("for a subscription the organization does not hold: retries a fresh cancel/revoke, then acknowledges and retires it once old", async () => {
    await deliver(handleSubscriptionActive, "subscription.active", subscription({ id: "sub_new" }), "2026-10-01T00:00:01Z");
    const fresh = new Date().toISOString();
    for (const [handler, type] of [[handleSubscriptionCanceled, "subscription.canceled"], [handleSubscriptionRevoked, "subscription.revoked"]] as const) {
      await expect(deliver(handler, type, subscription({ id: "sub_x", status: "canceled" }), fresh))
        .rejects.toMatchObject({ message: "Waiting for replacement subscription.active event" });
    }
    await expect(
      deliver(handleSubscriptionRevoked, "subscription.revoked", subscription({ id: "sub_x", status: "canceled" }), "2026-10-01T00:00:02Z"),
    ).resolves.toBeUndefined();
    expect(await org()).toMatchObject({ subscriptionId: "sub_new", subscriptionStatus: "active" });
    expect((await org()).polarRetiredSubscriptionIds).toContain("sub_x");
    // The late activation of the revoked subscription must not bind it.
    await deliver(handleSubscriptionActive, "subscription.active", subscription({ id: "sub_x" }), "2026-10-01T00:00:03Z");
    expect(await org()).toMatchObject({ subscriptionId: "sub_new" });
  });

  it("acknowledges a customer.deleted for a customer shared by several organizations", async () => {
    await client`DROP INDEX organization_polar_customer_id_idx`;
    try {
      await mockDatabase.update(schema.organization).set({ polarCustomerId: CUS }).where(eq(schema.organization.id, otherOrgId));
      await expect(
        deliver(handleCustomerDeleted, "customer.deleted", { id: CUS }, "2026-10-01T00:00:01Z"),
      ).rejects.toMatchObject({ name: "UnrecoverableWebhookError" });
    } finally {
      await mockDatabase.update(schema.organization).set({ polarCustomerId: "cus_other" }).where(eq(schema.organization.id, otherOrgId));
      await client`CREATE UNIQUE INDEX organization_polar_customer_id_idx ON organization (polar_customer_id) WHERE polar_customer_id IS NOT NULL`;
    }
  });

  // A snapshot newer than the deletion would be provider truth; Polar revokes a deleted customer's subscriptions.
  it("does not bring a deleted customer's subscription back from an older active snapshot",
    async () => {
      const modifiedAt = "2026-10-02T00:00:00Z";
      await deliver(handleSubscriptionActive, "subscription.active", subscription({ units: 30 }), "2026-10-01T00:00:01Z");
      await deliver(handleCustomerDeleted, "customer.deleted", { id: CUS }, "2026-10-03T00:00:00Z");
      expect(await org()).toMatchObject({ subscriptionStatus: "none", subscriptionPlan: null, memberUnits: null, subscriptionId: SUB });
      const savedFetch = global.fetch;
      const savedEnv = { SELF_HOSTED: process.env.SELF_HOSTED, POLAR_ACCESS_TOKEN: process.env.POLAR_ACCESS_TOKEN, POLAR_WEBHOOK_SECRET: process.env.POLAR_WEBHOOK_SECRET, POLAR_SERVER: process.env.POLAR_SERVER };
      Object.assign(process.env, { SELF_HOSTED: "false", POLAR_ACCESS_TOKEN: "test", POLAR_WEBHOOK_SECRET: "test", POLAR_SERVER: "sandbox" });
      global.fetch = jest.fn(async (url) => String(url).endsWith("/state")
        ? new Response(JSON.stringify({ id: CUS, active_subscriptions: [] }))
        : new Response(JSON.stringify({ ...subscription({ units: 30 }), created_at: "2026-10-01T00:00:00Z", modified_at: modifiedAt })));
      try {
        await expect(reconcilePolarSubscription(orgId)).rejects.toThrow("Polar reconciliation snapshot may be stale; retry");
        expect(await org()).toMatchObject({ subscriptionStatus: "none", subscriptionPlan: null, memberUnits: null });
      } finally {
        global.fetch = savedFetch;
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    },
  );

  it("does not trust a spoofed camelCase alias inside metadata to choose the organization", async () => {
    await deliver(
      handleSubscriptionActive,
      "subscription.active",
      subscription({
        metadata: { reference_id: otherOrgId, referenceId: orgId },
      }),
      "2026-10-01T00:00:01Z",
    );
    expect((await org()).subscriptionStatus).toBe("active");
    expect((await org(otherOrgId)).subscriptionStatus).toBe("none");
  });

  it("applies exactly once when the same event is delivered concurrently", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () =>
        deliver(
          handleSubscriptionActive,
          "subscription.active",
          subscription(),
          "2026-10-01T00:00:01Z",
        ),
      ),
    );
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(0);
    expect(await org()).toMatchObject({
      subscriptionPlan: "pro",
      subscriptionStatus: "active",
    });
    const claims =
      await client`SELECT count(*)::int AS n FROM webhook_idempotency`;
    expect(claims[0].n).toBe(1);
  });

  it.each([
    ["garbage string", "not-a-date"],
    ["empty string", ""],
    ["number", 12345],
    ["object", { a: 1 }],
  ])(
    "does not corrupt billing dates when the period end is a %s",
    async (_name, bad) => {
      await deliver(
        handleSubscriptionActive,
        "subscription.active",
        subscription({ current_period_end: bad as never }),
        "2026-10-01T00:00:01Z",
      ).catch(() => undefined);
      const row = await org();
      if (row.subscriptionStatus === "active") {
        // Whatever the handler decided, a stored end date must be a real date.
        expect(
          row.subscriptionEndsAt === null ||
            Number.isFinite(row.subscriptionEndsAt.getTime()),
        ).toBe(true);
      }
    },
  );

  it("rejects an invalid provider timestamp without changing state", async () => {
    await expect(
      deliver(
        handleSubscriptionActive,
        "subscription.active",
        subscription(),
        "not-a-time",
      ),
    ).rejects.toThrow();
    expect((await org()).subscriptionStatus).toBe("none");
  });

  it("fails cleanly, not with a database error, for an unlinked customer whose external id is not a user", async () => {
    await client`UPDATE organization SET polar_customer_id = NULL WHERE id = ${orgId}`;
    await expect(
      deliver(
        handleSubscriptionActive,
        "subscription.active",
        subscription(),
        "2026-10-01T00:00:01Z",
      ),
    ).rejects.toThrow(/no owner identity|owner/i);
    expect(await org()).toMatchObject({
      subscriptionStatus: "none",
      polarCustomerId: null,
    });
  });

  it("does not bind a customer to an org through a non-owner user id", async () => {
    await client`UPDATE organization SET polar_customer_id = NULL WHERE id = ${orgId}`;
    const stranger = randomUUID();
    await expect(
      deliver(
        handleSubscriptionActive,
        "subscription.active",
        subscription({
          customer: { id: CUS, external_id: stranger, metadata: {} },
        }),
        "2026-10-01T00:00:01Z",
      ),
    ).rejects.toThrow();
    expect((await org()).polarCustomerId).toBeNull();
  });

  it("fails a conflicting same-instant plan change retryably instead of applying or dropping it", async () => {
    await deliver(
      handleSubscriptionActive,
      "subscription.active",
      subscription(),
      "2026-10-01T00:00:01Z",
    );
    const updated = (productId: string) =>
      subscription({ product_id: productId, product: { id: productId } });
    await deliver(
      handleSubscriptionUpdated,
      "subscription.updated",
      updated("prod_pro"),
      "2026-10-02T00:00:00Z",
    );
    await expect(
      deliver(
        handleSubscriptionUpdated,
        "subscription.updated",
        updated("prod_plus"),
        "2026-10-02T00:00:00Z",
      ),
    ).rejects.toThrow(/Ambiguous Polar event order|reconcile/);
    expect((await org()).subscriptionPlan).toBe("pro");
  });

  describe("customer lifecycle", () => {
    async function makeOwner(organizationId: string) {
      const [u] = await mockDatabase
        .insert(schema.user)
        .values({ name: "Owner", email: `${randomUUID()}@example.com` })
        .returning();
      await mockDatabase.insert(schema.member).values({
        userId: u.id,
        organizationId,
        role: "org_owner",
        createdAt: new Date(),
      });
      return u.id;
    }
    const customer = (over: Record<string, unknown> = {}) => ({
      id: "cus_new",
      external_id: null,
      email: "o@example.com",
      metadata: {},
      ...over,
    });
    beforeEach(async () => {
      await client`UPDATE organization SET polar_customer_id = NULL WHERE id = ${orgId}`;
    });

    it("links a new customer to the organization named in its metadata when the user owns it", async () => {
      const owner = await makeOwner(orgId);
      await deliver(
        handleCustomerCreated,
        "customer.created",
        customer({
          metadata: { referenceId: orgId, userId: owner },
          external_id: `organization:${orgId}`,
        }),
        "2026-10-01T00:00:00Z",
      );
      expect((await org()).polarCustomerId).toBe("cus_new");
    });

    it("links by the user's single owned organization when no reference is given", async () => {
      const owner = await makeOwner(orgId);
      await deliver(
        handleCustomerCreated,
        "customer.created",
        customer({ metadata: { userId: owner } }),
        "2026-10-01T00:00:00Z",
      );
      expect((await org()).polarCustomerId).toBe("cus_new");
    });

    it("does not link when the user is not an owner of the referenced organization", async () => {
      const otherOwner = await makeOwner(otherOrgId);
      await deliver(
        handleCustomerCreated,
        "customer.created",
        customer({ metadata: { referenceId: orgId, userId: otherOwner } }),
        "2026-10-01T00:00:00Z",
      ).catch(() => undefined);
      expect((await org()).polarCustomerId).toBeNull();
    });

    it("does not overwrite an existing customer binding", async () => {
      const owner = await makeOwner(orgId);
      await client`UPDATE organization SET polar_customer_id = 'cus_existing' WHERE id = ${orgId}`;
      await deliver(
        handleCustomerCreated,
        "customer.created",
        customer({ metadata: { referenceId: orgId, userId: owner } }),
        "2026-10-01T00:00:00Z",
      ).catch(() => undefined);
      expect((await org()).polarCustomerId).toBe("cus_existing");
    });

    it("ignores a customer whose external id is an organization reference and has no user id, without a database error", async () => {
      await expect(
        deliver(
          handleCustomerCreated,
          "customer.created",
          customer({
            external_id: `organization:${orgId}`,
            metadata: { referenceId: orgId },
          }),
          "2026-10-01T00:00:00Z",
        ),
      ).resolves.not.toThrow();
      expect((await org()).polarCustomerId).toBeNull();
    });

    it("clears the plan when the customer is deleted and ignores unknown customers", async () => {
      await client`UPDATE organization SET polar_customer_id = ${CUS} WHERE id = ${orgId}`;
      await deliver(
        handleSubscriptionActive,
        "subscription.active",
        subscription(),
        "2026-10-01T00:00:01Z",
      );
      await deliver(
        handleCustomerDeleted,
        "customer.deleted",
        { id: "cus_nobody" },
        "2026-10-02T00:00:00Z",
      );
      expect((await org()).subscriptionStatus).toBe("active");
      await deliver(
        handleCustomerDeleted,
        "customer.deleted",
        { id: CUS },
        "2026-10-03T00:00:00Z",
      );
      expect(await org()).toMatchObject({
        subscriptionStatus: "none",
        subscriptionPlan: null,
      });
    });

    it("applies a customer deletion at the same instant as the applied subscription event", async () => {
      await client`UPDATE organization SET polar_customer_id = ${CUS} WHERE id = ${orgId}`;
      await deliver(handleSubscriptionActive, "subscription.active", subscription(), "2026-10-01T00:00:01Z");
      await deliver(handleCustomerDeleted, "customer.deleted", { id: CUS }, "2026-10-01T00:00:01Z");
      expect(await org()).toMatchObject({ subscriptionStatus: "none", subscriptionPlan: null });
    });
  });

  describe("orders", () => {
    const order = (over: Record<string, unknown> = {}) => ({
      id: "ord_1",
      customer_id: CUS,
      product_id: "prod_pro",
      subscription_id: SUB,
      metadata: { referenceId: orgId },
      customer: { id: CUS, external_id: `organization:${orgId}`, metadata: {} },
      ...over,
    });

    it("acknowledges order.created without changing the subscription", async () => {
      await deliver(
        handleOrderCreated,
        "order.created",
        order(),
        "2026-10-01T00:00:00Z",
      );
      expect((await org()).subscriptionStatus).toBe("none");
    });

    it("waits for the lifecycle event instead of applying a payment for an unbound subscription", async () => {
      await expect(
        deliver(handleOrderPaid, "order.paid", order(), new Date().toISOString()),
      ).rejects.toThrow(/Waiting for subscription lifecycle/);
      expect((await org()).subscriptionStatus).toBe("none");
    });

    it("acknowledges a payment for a subscription that is still unbound after the retry window", async () => {
      await expect(
        deliver(handleOrderPaid, "order.paid", order(), "2026-10-01T00:00:05Z"),
      ).resolves.toBeUndefined();
      expect((await org()).subscriptionStatus).toBe("none");
    });

    it("rolls usage into a new billing period on a renewal payment and keeps the plan", async () => {
      await deliver(
        handleSubscriptionActive,
        "subscription.active",
        subscription(),
        "2026-10-01T00:00:01Z",
      );
      await client`UPDATE organization SET playwright_minutes_used = 42, ai_credits_used = 7 WHERE id = ${orgId}`;
      await deliver(
        handleOrderPaid,
        "order.paid",
        order({
          current_period_start: "2026-11-01T00:00:00Z",
          current_period_end: "2026-12-01T00:00:00Z",
        }),
        "2026-11-01T00:00:05Z",
      );
      const row = await org();
      expect(row).toMatchObject({
        subscriptionPlan: "pro",
        subscriptionStatus: "active",
      });
      expect(Number(row.playwrightMinutesUsed)).toBe(0);
      expect(row.aiCreditsUsed).toBe(0);
    });

    it("does not reset usage for a payment inside the same billing period", async () => {
      await deliver(
        handleSubscriptionActive,
        "subscription.active",
        subscription(),
        "2026-10-01T00:00:01Z",
      );
      await client`UPDATE organization SET playwright_minutes_used = 42 WHERE id = ${orgId}`;
      await deliver(
        handleOrderPaid,
        "order.paid",
        order(),
        "2026-10-05T00:00:00Z",
      );
      expect(Number((await org()).playwrightMinutesUsed)).toBe(42);
    });

    it("rejects a payment for an unknown product", async () => {
      await deliver(
        handleSubscriptionActive,
        "subscription.active",
        subscription(),
        "2026-10-01T00:00:01Z",
      );
      await expect(
        deliver(
          handleOrderPaid,
          "order.paid",
          order({ product_id: "prod_unknown" }),
          "2026-10-05T00:00:00Z",
        ),
      ).rejects.toThrow(/Unknown product/);
    });
  });

  describe("subscription replacement and plan changes", () => {
    it("binds a replacement subscription after revocation and refuses to resurrect the old one", async () => {
      await deliver(
        handleSubscriptionActive,
        "subscription.active",
        subscription(),
        "2026-10-01T00:00:01Z",
      );
      await deliver(
        handleSubscriptionRevoked,
        "subscription.revoked",
        subscription({ status: "canceled", ended_at: "2026-10-10T00:00:00Z" }),
        "2026-10-10T00:00:00Z",
      );
      await deliver(
        handleSubscriptionActive,
        "subscription.active",
        subscription({
          id: "sub_2",
          current_period_start: "2026-10-11T00:00:00Z",
          current_period_end: "2026-11-11T00:00:00Z",
        }),
        "2026-10-11T00:00:01Z",
      );
      expect(await org()).toMatchObject({
        subscriptionId: "sub_2",
        subscriptionStatus: "active",
      });
      await deliver(
        handleSubscriptionActive,
        "subscription.active",
        subscription(),
        "2026-10-12T00:00:00Z",
      ).catch(() => undefined);
      expect((await org()).subscriptionId).toBe("sub_2");
    });

    it("does not let an old subscription replace the current one without a lifecycle activation", async () => {
      await deliver(
        handleSubscriptionActive,
        "subscription.active",
        subscription(),
        "2026-10-01T00:00:01Z",
      );
      await expect(
        deliver(
          handleSubscriptionUpdated,
          "subscription.updated",
          subscription({ id: "sub_other" }),
          "2026-10-02T00:00:00Z",
        ),
        // Past the retry window it is acknowledged rather than retried forever; the binding still holds.
      ).resolves.toBeUndefined();
      expect((await org()).subscriptionId).toBe(SUB);
    });

    it("applies an immediate upgrade", async () => {
      await deliver(
        handleSubscriptionActive,
        "subscription.active",
        subscription({ product_id: "prod_plus", product: { id: "prod_plus" } }),
        "2026-10-01T00:00:01Z",
      );
      await deliver(
        handleSubscriptionUpdated,
        "subscription.updated",
        subscription(),
        "2026-10-02T00:00:00Z",
      );
      expect((await org()).subscriptionPlan).toBe("pro");
    });

    it("keeps the current plan until a scheduled downgrade takes effect", async () => {
      await deliver(
        handleSubscriptionActive,
        "subscription.active",
        subscription(),
        "2026-10-01T00:00:01Z",
      );
      await deliver(
        handleSubscriptionUpdated,
        "subscription.updated",
        subscription({
          product_id: "prod_plus",
          product: { id: "prod_plus" },
          pending_update: {
            product_id: "prod_plus",
            applies_at: "2099-01-01T00:00:00Z",
          },
        }),
        "2026-10-02T00:00:00Z",
      );
      expect((await org()).subscriptionPlan).toBe("pro");
    });
  });

  describe("housekeeping", () => {
    it("removes expired webhook claims and keeps unexpired ones", async () => {
      await client`INSERT INTO webhook_idempotency (id, webhook_id, event_type, expires_at) VALUES (${randomUUID()}, 'old', 'x', now() - interval '1 day'), (${randomUUID()}, 'new', 'x', now() + interval '1 day')`;
      expect(await cleanupExpiredWebhooks()).toBe(1);
      const left =
        await client`SELECT webhook_id FROM webhook_idempotency ORDER BY webhook_id`;
      expect(left.map((r) => r.webhook_id)).toEqual(["new"]);
    });
  });

  describe("invalid events never change an active organization", () => {
    const handlers: Array<[string, Handler, string]> = [
      ["subscription.active", handleSubscriptionActive, "subscription.active"],
      [
        "subscription.updated",
        handleSubscriptionUpdated,
        "subscription.updated",
      ],
      [
        "subscription.canceled",
        handleSubscriptionCanceled,
        "subscription.canceled",
      ],
      [
        "subscription.uncanceled",
        handleSubscriptionUncanceled,
        "subscription.uncanceled",
      ],
      [
        "subscription.revoked",
        handleSubscriptionRevoked,
        "subscription.revoked",
      ],
      [
        "subscription.past_due",
        handleSubscriptionPastDue,
        "subscription.past_due",
      ],
    ];
    const snapshot = async () => {
      const row = await org();
      return { ...row };
    };
    let minute = 10;
    const nextAt = () =>
      `2026-10-01T00:${String(minute++).padStart(2, "0")}:00Z`;

    beforeEach(async () => {
      minute = 10;
      await deliver(
        handleSubscriptionActive,
        "subscription.active",
        subscription(),
        "2026-10-01T00:00:01Z",
      );
    });

    const bad: Array<[string, Record<string, unknown>]> = [
      [
        "no subscription id",
        { id: undefined, subscription: undefined, subscription_id: undefined },
      ],
      [
        "another customer",
        {
          customer_id: "cus_other_tenant",
          customer: { id: "cus_other_tenant", external_id: "x", metadata: {} },
        },
      ],
      [
        "an unknown organization and customer",
        {
          customer_id: "cus_ghost",
          metadata: { referenceId: randomUUID() },
          customer: { id: "cus_ghost", external_id: "x", metadata: {} },
        },
      ],
      [
        "an unknown product",
        { product_id: "prod_unknown", product: { id: "prod_unknown" } },
      ],
      ["no customer", { customer_id: undefined, customer: undefined }],
    ];

    it("a new subscription bought for an organization that is gone never goes to the one its customer belongs to now", async () => {
      const before = await org();
      await expect(deliver(handleSubscriptionActive, "subscription.active", subscription({ id: "sub_of_gone", metadata: { referenceId: randomUUID() } }), "2026-10-02T00:00:00Z"))
        .rejects.toThrow("names an organization that does not exist");
      expect(await org()).toEqual(before);
    });

    it("still accepts one whose checkout named the user instead of the organization", async () => {
      const [{ id: owner }] = await mockDatabase.insert(schema.user).values({ name: "Owner", email: `${randomUUID()}@example.com` }).returning();
      await mockDatabase.insert(schema.member).values({ userId: owner, organizationId: orgId, role: "org_owner", createdAt: new Date() });
      await deliver(handleSubscriptionActive, "subscription.active", subscription({
        id: "sub_legacy", metadata: { referenceId: owner }, customer: { id: CUS, external_id: owner, metadata: {} },
      }), "2026-10-02T00:00:00Z");
      expect((await org()).subscriptionId).toBe("sub_legacy");
    });

    // canceled/revoked locate the organization by the subscription id (a unique key),
    // so a payload that merely repeats it with other fields is the same subscription.
    // The meaningful hostile case for them is a different subscription that only
    // points at this organization through metadata.
    const foreign = { id: "sub_foreign" };
    describe.each(handlers)("%s", (_label, handler, type) => {
      const subscriptionKeyed =
        type === "subscription.canceled" || type === "subscription.revoked";
      it.each(bad)("with %s", async (_name, rawOver) => {
        const over =
          subscriptionKeyed && !("id" in rawOver)
            ? { ...foreign, ...rawOver }
            : rawOver;
        const before = await snapshot();
        await deliver(handler, type, subscription(over), nextAt()).catch(
          () => undefined,
        );
        const after = await snapshot();
        expect(after.subscriptionStatus).toBe(before.subscriptionStatus);
        expect(after.subscriptionPlan).toBe(before.subscriptionPlan);
        expect(after.subscriptionId).toBe(before.subscriptionId);
        expect(after.polarCustomerId).toBe(before.polarCustomerId);
        expect(after.subscriptionEndsAt).toEqual(before.subscriptionEndsAt);
        expect((await org(otherOrgId)).subscriptionStatus).toBe("none");
      });
    });

    it("acknowledges subscription.created without granting access", async () => {
      await client`UPDATE organization SET subscription_status = 'none', subscription_plan = NULL, subscription_id = NULL WHERE id = ${orgId}`;
      await deliver(
        handleSubscriptionCreated,
        "subscription.created",
        subscription({ id: "sub_new", status: "incomplete" }),
        nextAt(),
      );
      expect(await org()).toMatchObject({
        subscriptionStatus: "none",
        subscriptionPlan: null,
      });
    });

    it("rejects the same bad events for payment handlers without touching usage", async () => {
      await client`UPDATE organization SET playwright_minutes_used = 11 WHERE id = ${orgId}`;
      for (const over of [
        {
          customer_id: "cus_other_tenant",
          customer: { id: "cus_other_tenant", external_id: "x", metadata: {} },
        },
        { product_id: "prod_unknown" },
        { subscription_id: "sub_foreign" },
        { subscription_id: undefined },
      ]) {
        await deliver(
          handleOrderPaid,
          "order.paid",
          {
            id: "ord_x",
            customer_id: CUS,
            product_id: "prod_pro",
            subscription_id: SUB,
            metadata: { referenceId: orgId },
            customer: {
              id: CUS,
              external_id: `organization:${orgId}`,
              metadata: {},
            },
            current_period_start: "2027-01-01T00:00:00Z",
            ...over,
          },
          nextAt(),
        ).catch(() => undefined);
      }
      expect(Number((await org()).playwrightMinutesUsed)).toBe(11);
      expect((await org()).subscriptionStatus).toBe("active");
    });
  });
});
