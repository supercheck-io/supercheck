/** @jest-environment node */
jest.mock("@/lib/billing/usage-sync-lease", () => ({
  withUsageSyncLease: jest.fn(async (run) => run(() => {})),
}));
jest.mock("./subscription-reconciliation", () => ({ reconcilePolarSubscriptions: jest.fn() }));
jest.mock("@/lib/billing/reconciliation-status", () => ({ CLOSED_USAGE_PERIOD_ERROR: "Billing period closed; manual reconciliation required", REJECTED_USAGE_EVENT_ERROR: "Rejected by Polar; manual reconciliation required", RENEWAL_PENDING_USAGE_ERROR: "Billing renewal not received yet; retrying", isNewReconciliationProblem: () => false, getBillingReconciliationStatus: jest.fn().mockResolvedValue({ requiresAttention: false }) }));
import { POLAR_API_VERSION } from "@/lib/billing/polar-client";
import { sql } from "drizzle-orm";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { withUsageSyncLease } from "@/lib/billing/usage-sync-lease";
import { reconcilePolarSubscriptions } from "./subscription-reconciliation";
import { failStuckSreInvestigationRuns, reconcileUnbilledSreInvestigations } from "@/lib/sre/investigation-billing";

jest.mock("@/utils/db", () => ({
  db: {
    query: {
      usageEvents: {
        findFirst: jest.fn(),
        findMany: jest.fn(),
      },
      organization: { findFirst: jest.fn() },
    },
    selectDistinct: jest.fn(),
    update: jest.fn(),
    execute: jest.fn(),
  },
  postgresClient: { begin: jest.fn() },
}));

jest.mock("@/db/schema", () => ({
  organization: { id: "organization.id", aiCreditsUsed: "organization.aiCreditsUsed",
    subscriptionPlan: "organization.subscriptionPlan", subscriptionStatus: "organization.subscriptionStatus",
    subscriptionEndsAt: "organization.subscriptionEndsAt", polarCustomerId: "organization.polarCustomerId" },
  usageEvents: {
    id: "usageEvents.id",
    organizationId: "usageEvents.organizationId",
    syncedToPolar: "usageEvents.syncedToPolar",
    syncAttempts: "usageEvents.syncAttempts",
    lastSyncAttempt: "usageEvents.lastSyncAttempt",
    createdAt: "usageEvents.createdAt",
    syncError: "usageEvents.syncError",
  },
  billingSettings: { updatedAt: "billingSettings.updatedAt", organizationId: "billingSettings.organizationId" },
  overagePricing: { plan: "overagePricing.plan" },
  planLimits: { plan: "planLimits.plan" },
}));

jest.mock("drizzle-orm", () => ({
  eq: jest.fn((left, right) => ({ op: "eq", left, right })),
  and: jest.fn((...conditions) => ({ op: "and", conditions })),
  sql: Object.assign(jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({ op: "sql", strings, values })),
    { raw: jest.fn((text: string) => ({ op: "raw", text })) }),
  gt: jest.fn((left, right) => ({ op: "gt", left, right })),
  gte: jest.fn((left, right) => ({ op: "gte", left, right })),
  lte: jest.fn((left, right) => ({ op: "lte", left, right })),
  notInArray: jest.fn((left, right) => ({ op: "notInArray", left, right })),
  ne: jest.fn((left, right) => ({ op: "ne", left, right })),
  isNull: jest.fn((value) => ({ op: "isNull", value })),
  isNotNull: jest.fn((value) => ({ op: "isNotNull", value })),
  or: jest.fn((...conditions) => ({ op: "or", conditions })),
}));

jest.mock("@/lib/feature-flags", () => ({
  isPolarEnabled: jest.fn(() => true),
  getPolarConfig: jest.fn(() => ({
    accessToken: "sandbox-token",
    server: "sandbox",
    webhookSecret: "sandbox-webhook-secret",
  })),
}));

jest.mock("@/lib/logger/index", () => ({
  createLogger: jest.fn(() => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  })),
}));

jest.mock("@polar-sh/sdk/2026-10", () => ({
  createPolar: jest.fn(() => ({})),
}));
jest.mock("./subscription-service", () => ({ subscriptionService: { getOrganizationPlanSafe: jest.fn() } }));

jest.mock("@/lib/sre/investigation-billing", () => ({
  failStuckSreInvestigationRuns: jest.fn().mockResolvedValue({ failed: 0 }),
  reconcileUnbilledSreInvestigations: jest
    .fn()
    .mockResolvedValue({ processed: 0, failed: 0 }),
}));

jest.mock("./usage-notification.service", () => ({
  usageNotificationService: { checkAndNotify: jest.fn().mockResolvedValue([]) },
}));

import { db, postgresClient } from "@/utils/db";

import { ingestTimeoutMs, polarUsageService } from "./polar-usage.service";
import { billingSettingsService } from "./billing-settings.service";
import { usageNotificationService } from "./usage-notification.service";
import { organization } from "@/db/schema";

const mockDb = db as unknown as {
  query: {
    usageEvents: { findFirst: jest.Mock; findMany: jest.Mock };
    organization: { findFirst: jest.Mock };
  };
  selectDistinct: jest.Mock;
  update: jest.Mock;
  execute: jest.Mock;
};
const mockPostgresClient = postgresClient as unknown as {
  begin: jest.Mock;
};

describe("PolarUsageService retry idempotency", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(withUsageSyncLease).mockImplementation(async (run) => run(() => {}));
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it("projects reserved units using the transaction's allowance and configured prices", async () => {
    const database = { query: {
      organization: { findFirst: jest.fn().mockResolvedValue({ subscriptionPlan: "plus", sreInvestigationUnitsUsed: "9", playwrightMinutesUsed: 105 }) },
      planLimits: { findFirst: jest.fn().mockResolvedValue({ playwrightMinutesIncluded: 100, k6VuMinutesIncluded: 100, aiCreditsIncluded: 10, sreInvestigationUnitsIncluded: "10" }) },
      overagePricing: { findFirst: jest.fn().mockResolvedValue({ playwrightMinutePriceCents: 2, sreInvestigationUnitPriceCents: 75 }) },
      billingSettings: { findFirst: jest.fn().mockResolvedValue({ spendingLimitSource: "custom", enableSpendingLimit: true, hardStopOnLimit: true, monthlySpendingLimitCents: 84 }) },
    } } as unknown as Pick<typeof db, "query">;
    const metrics = await polarUsageService.getUsageMetrics("org-1", { database, additionalSreUnits: 2 });
    expect(metrics.sreInvestigations).toMatchObject({ used: 11, included: 10, overageCostCents: 75 });
    expect(metrics.totalOverageCostCents).toBe(85);
    const spending = await polarUsageService.getSpendingStatus("org-1", { database, additionalSreUnits: 2 });
    expect(spending).toMatchObject({ currentSpendingCents: 85, isAtLimit: true });
    expect(mockDb.query.organization.findFirst).not.toHaveBeenCalled();
  });

  it("scans recent cap edits without new usage", async () => {
    mockDb.query.usageEvents.findMany.mockResolvedValue([]);
    const where = jest.fn().mockResolvedValue([{ organizationId: "lowered-cap" }]);
    mockDb.selectDistinct.mockReturnValue({ from: () => ({ leftJoin: () => ({ where }) }) });
    await polarUsageService.syncPendingEvents();
    const predicate = JSON.stringify(where.mock.calls);
    expect(predicate).toContain("billingSettings.organizationId");
    expect(predicate).toContain('"op":"gt","left":"billingSettings.updatedAt"');
    expect(predicate).toContain('"op":"lte","left":"billingSettings.updatedAt"');
    expect(usageNotificationService.checkAndNotify).toHaveBeenCalledWith("lowered-cap");
  });

  it("checks AI-credit-only organizations without ingesting a billable event", async () => {
    mockDb.query.usageEvents.findMany.mockResolvedValue([]);
    const where = jest.fn().mockResolvedValue([{ organizationId: "ai-only-org" }]);
    const from = jest.fn(() => ({ leftJoin: () => ({ where }) }));
    mockDb.selectDistinct.mockReturnValue({ from });
    mockPostgresClient.begin.mockImplementation(async (callback) => callback(jest.fn().mockResolvedValue([{ locked: true }])));
    global.fetch = jest.fn();
    await expect(polarUsageService.syncPendingEvents()).resolves.toMatchObject({ processed: 0, failed: 0 });
    expect(from).toHaveBeenCalledWith(organization);
    expect(JSON.stringify(where.mock.calls)).toContain("organization.aiCreditsUsed");
    expect(usageNotificationService.checkAndNotify).toHaveBeenCalledWith("ai-only-org");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["plus", 25, 25, 0], ["plus", 25, 26, 50],
    ["pro", 100, 100, 0], ["pro", 100, 101, 50],
  ])("prices %s allowance %i at usage %i without increasing the overage rate", async (plan, included, used, expected) => {
    const database = { query: {
      organization: { findFirst: jest.fn().mockResolvedValue({ subscriptionPlan: plan, sreInvestigationUnitsUsed: String(used), playwrightMinutesUsed: 3000.0833 }) },
      planLimits: { findFirst: jest.fn().mockResolvedValue({ playwrightMinutesIncluded: 3000, k6VuMinutesIncluded: 100, aiCreditsIncluded: 100, sreInvestigationUnitsIncluded: String(included) }) },
      overagePricing: { findFirst: jest.fn().mockResolvedValue({ playwrightMinutePriceCents: 3, sreInvestigationUnitPriceCents: 50 }) },
    } } as unknown as Pick<typeof db, "query">;
    const metrics = await polarUsageService.getUsageMetrics("org-1", { database, additionalSreUnits: 0 });
    expect(metrics.sreInvestigations.overageCostCents).toBe(expected);
    expect(metrics.playwrightMinutes.overageCostCents).toBeCloseTo(0.2499, 4);
  });

  it.each([
    [null, 3, 3], [0, 3, 0], [0.5, 3, 2], [0.25, 1000, 250], [0.25, 28, 7], [0.0175, 400, 7],
  ])("prices the period's K6 overage at override %s for %i units", async (override, overage, expected) => {
    const database = { query: {
      organization: { findFirst: jest.fn().mockResolvedValue({ subscriptionPlan: "pro", k6VuMinutesUsed: 75000 + overage }) },
      planLimits: { findFirst: jest.fn().mockResolvedValue({ playwrightMinutesIncluded: 10000, k6VuMinutesIncluded: 75000, aiCreditsIncluded: 300, sreInvestigationUnitsIncluded: "100" }) },
      overagePricing: { findFirst: jest.fn().mockResolvedValue({ k6VuMinutePriceCents: 1, k6VuMinutePriceCentsOverride: override }) },
    } } as unknown as Pick<typeof db, "query">;
    const metrics = await polarUsageService.getUsageMetrics("org-1", { database, additionalSreUnits: 0 });
    expect(metrics.k6VuMinutes.overageCostCents).toBe(expected);
    expect(metrics.totalOverageCostCents).toBe(expected);
  });

  it.each([
    [299, 300, 99], [300, 300, 100], [29, 100, 29], [2999.9999, 3000, 99],
    // True exhaustion must never floor to 99, even with float noise.
    [0.3, 0.3, 100], [25.86, 25.86, 100], [0.7, 0.7, 100], [3000.0001, 3000, 100],
  ])("floors usage %s of %s to %s%% so alerts never fire early", async (used, included, expected) => {
    const database = { query: {
      organization: { findFirst: jest.fn().mockResolvedValue({ subscriptionPlan: "pro", aiCreditsUsed: used, playwrightMinutesUsed: used }) },
      planLimits: { findFirst: jest.fn().mockResolvedValue({ playwrightMinutesIncluded: included, k6VuMinutesIncluded: 100, aiCreditsIncluded: included, sreInvestigationUnitsIncluded: "100" }) },
      overagePricing: { findFirst: jest.fn().mockResolvedValue({}) },
    } } as unknown as Pick<typeof db, "query">;
    const metrics = await polarUsageService.getUsageMetrics("org-1", { database, additionalSreUnits: 0 });
    expect(metrics.aiCredits.percentage).toBe(expected);
    expect(metrics.playwrightMinutes.percentage).toBe(expected);
  });

  it("floors K6 and SRE percentages and reports a zero allowance as 100%", async () => {
    const database = { query: {
      organization: { findFirst: jest.fn().mockResolvedValue({ subscriptionPlan: "plus", k6VuMinutesUsed: 19999, sreInvestigationUnitsUsed: "25", aiCreditsUsed: 0 }) },
      planLimits: { findFirst: jest.fn().mockResolvedValue({ playwrightMinutesIncluded: 3000, k6VuMinutesIncluded: 20000, aiCreditsIncluded: 0, sreInvestigationUnitsIncluded: "25" }) },
      overagePricing: { findFirst: jest.fn().mockResolvedValue({}) },
    } } as unknown as Pick<typeof db, "query">;
    const metrics = await polarUsageService.getUsageMetrics("org-1", { database, additionalSreUnits: 0 });
    expect(metrics.k6VuMinutes.percentage).toBe(99);
    expect(metrics.sreInvestigations.percentage).toBe(100);
    expect(metrics.aiCredits.percentage).toBe(100);
    expect(metrics.playwrightMinutes.percentage).toBe(0);
  });

  it("does not add a cent to an exact fractional SRE overage or trigger a premature stop", async () => {
    const database = { query: {
      organization: { findFirst: jest.fn().mockResolvedValue({ subscriptionPlan: "plus", sreInvestigationUnitsUsed: "26" }) },
      planLimits: { findFirst: jest.fn().mockResolvedValue({ playwrightMinutesIncluded: 3000, k6VuMinutesIncluded: 20000, aiCreditsIncluded: 100, sreInvestigationUnitsIncluded: "25.86" }) },
      overagePricing: { findFirst: jest.fn().mockResolvedValue({ sreInvestigationUnitPriceCents: 50 }) },
      billingSettings: { findFirst: jest.fn().mockResolvedValue({ spendingLimitSource: "custom", enableSpendingLimit: true, hardStopOnLimit: true, monthlySpendingLimitCents: 8 }) },
    } } as unknown as Pick<typeof db, "query">;
    const spending = await polarUsageService.getSpendingStatus("org-1", { database, additionalSreUnits: 0 });
    expect(spending).toMatchObject({ currentSpendingCents: 7, isAtLimit: false });
  });

  it("does not report 100% spending before the limit is reached", async () => {
    const spy = jest.spyOn(polarUsageService, "getUsageMetrics").mockResolvedValue({ totalOverageCostCents: 996 } as never);
    const database = { query: {
      billingSettings: { findFirst: jest.fn().mockResolvedValue({ spendingLimitSource: "custom", enableSpendingLimit: true, hardStopOnLimit: true, monthlySpendingLimitCents: 1000 }) },
      organization: { findFirst: jest.fn().mockResolvedValue({ subscriptionPlan: "plus" }) },
      planLimits: { findFirst: jest.fn().mockResolvedValue({ defaultSpendingLimitCents: 7000 }) },
    } } as unknown as Pick<typeof db, "query">;
    const spending = await polarUsageService.getSpendingStatus("org-1", { database, additionalSreUnits: 0 });
    spy.mockRestore();
    expect(spending).toMatchObject({ percentageUsed: 99, isAtLimit: false });
  });

  it("uses precomputed metrics without computing usage again", async () => {
    const spy = jest.spyOn(polarUsageService, "getUsageMetrics");
    const database = { query: {
      billingSettings: { findFirst: jest.fn().mockResolvedValue(undefined) },
      organization: { findFirst: jest.fn().mockResolvedValue({ subscriptionPlan: "plus" }) },
      planLimits: { findFirst: jest.fn().mockResolvedValue({ defaultSpendingLimitCents: 7000 }) },
    } } as unknown as Pick<typeof db, "query">;
    const spending = await polarUsageService.getSpendingStatus(
      "org-1", { database, additionalSreUnits: 0 }, { totalOverageCostCents: 7000 } as never,
    );
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(spending).toMatchObject({ currentSpendingCents: 7000, isAtLimit: true });
  });

  it.each([
    ["blocks at the cap", 7000, {}, true],
    ["allows one cent below the cap", 6999, {}, false],
    ["allows at the cap with the hard stop off", 7000, { hardStop: false }, false],
    ["allows any spending with the cap off", 7000, { enabled: false }, false],
  ])("%s", async (_name, totalOverageCostCents, cap, blocked) => {
    const usage = jest.spyOn(polarUsageService, "getUsageMetrics").mockResolvedValue({ totalOverageCostCents } as never);
    const limit = jest.spyOn(billingSettingsService, "getEffectiveSpendingLimit").mockResolvedValue({
      source: "custom", enabled: true, limitCents: 7000, hardStop: true, planDefaultCents: null, ...cap,
    });
    const decision = await polarUsageService.shouldBlockUsage("org-1");
    usage.mockRestore();
    limit.mockRestore();
    expect(decision.blocked).toBe(blocked);
  });

  it("applies the plan default cap when the owner has not set one", async () => {
    const spy = jest.spyOn(polarUsageService, "getUsageMetrics").mockResolvedValue({ totalOverageCostCents: 7000 } as never);
    const database = { query: {
      billingSettings: { findFirst: jest.fn().mockResolvedValue(undefined) },
      organization: { findFirst: jest.fn().mockResolvedValue({ subscriptionPlan: "plus" }) },
      planLimits: { findFirst: jest.fn().mockResolvedValue({ defaultSpendingLimitCents: 7000 }) },
    } } as unknown as Pick<typeof db, "query">;
    const spending = await polarUsageService.getSpendingStatus("org-1", { database, additionalSreUnits: 0 });
    spy.mockRestore();
    expect(spending).toMatchObject({ limitEnabled: true, hardStopEnabled: true, limitCents: 7000, isAtLimit: true });
  });

  it("reuses the usage ledger ID as external_id after a failed ingestion", async () => {
    const event = {
      id: "usage-event-1",
      organizationId: "org-1",
      eventType: "sre_investigation",
      units: "1.0000",
      unitType: "investigation_units",
      metadata: { useLiveConnectors: true },
      createdAt: new Date("2026-09-04T05:46:19.347Z"),
      billingPeriodEnd: new Date(Date.now() + 86_400_000),
    };

    mockDb.query.usageEvents.findMany.mockResolvedValue([event]);
    mockDb.query.usageEvents.findFirst.mockResolvedValue(event);
    mockDb.query.organization.findFirst.mockResolvedValue({
      polarCustomerId: "polar-customer-1",
    });

    const updateWhere = jest.fn().mockResolvedValue([]);
    const updateSet = jest.fn(() => ({ where: updateWhere }));
    mockDb.update.mockReturnValue({ set: updateSet });

    const changedWhere = jest.fn().mockResolvedValue([]);
    const changedFrom = jest.fn(() => ({ leftJoin: () => ({ where: changedWhere }) }));
    mockDb.selectDistinct.mockReturnValue({ from: changedFrom });

    const transaction = jest.fn().mockResolvedValue([{ locked: true }]);
    mockPostgresClient.begin.mockImplementation(
      async (callback: (sql: typeof transaction) => Promise<unknown>) =>
        callback(transaction),
    );

    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        text: jest.fn().mockResolvedValue("temporarily unavailable"),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 202,
        json: jest.fn().mockResolvedValue({ inserted: 1 }),
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(polarUsageService.syncPendingEvents()).resolves.toMatchObject({
      processed: 1,
      succeeded: 0,
      failed: 1,
    });
    await expect(polarUsageService.syncPendingEvents()).resolves.toMatchObject({
      processed: 1,
      succeeded: 1,
      failed: 0,
    });

    const payloads = fetchMock.mock.calls.map(([, init]) =>
      JSON.parse(String(init?.body)),
    );
    expect(payloads).toHaveLength(2);
    expect(payloads[0].events[0]).toEqual(
      expect.objectContaining({
        name: "sre_investigations",
        external_id: event.id,
      }),
    );
    expect(payloads[1].events[0].external_id).toBe(
      payloads[0].events[0].external_id,
    );
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual(
      expect.objectContaining({
        "Polar-Version": "2026-10",
      }),
    );

    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        syncedToPolar: true,
        polarEventId: event.id,
        syncError: null,
      }),
    );

    expect(withUsageSyncLease).toHaveBeenCalledTimes(2);
    expect(mockPostgresClient.begin).not.toHaveBeenCalled();
  });

  it("skips safely when another scheduler owns the renewable lease", async () => {
    jest.mocked(withUsageSyncLease).mockResolvedValueOnce(null);
    await expect(polarUsageService.syncPendingEvents()).resolves.toEqual({
      processed: 0, succeeded: 0, failed: 0, errors: [],
    });
    expect(mockDb.query.usageEvents.findMany).not.toHaveBeenCalled();
    expect(mockPostgresClient.begin).not.toHaveBeenCalled();
  });

  it("aborts recovery when the subscription scan loses its lease", async () => {
    jest.mocked(withUsageSyncLease).mockImplementationOnce(async (run) => run(() => {
      throw new Error("Usage sync lease lost");
    }));
    jest.mocked(reconcilePolarSubscriptions).mockImplementationOnce(async (assertOwned) => {
      assertOwned();
    });

    await expect(polarUsageService.syncPendingEvents()).resolves.toMatchObject({
      processed: 0, errors: ["Usage sync lease lost"],
    });
    expect(failStuckSreInvestigationRuns).not.toHaveBeenCalled();
    expect(reconcileUnbilledSreInvestigations).not.toHaveBeenCalled();
    expect(mockDb.query.usageEvents.findMany).not.toHaveBeenCalled();
  });

  it("drains multiple batches while keeping one lease", async () => {
    const sender = jest.spyOn(polarUsageService as unknown as { syncEventToPolar(id: string): Promise<boolean> }, "syncEventToPolar").mockResolvedValue(true);
    mockDb.query.usageEvents.findMany.mockReset().mockResolvedValueOnce([{ id: "a" }, { id: "b" }]).mockResolvedValueOnce([{ id: "c" }]);
    mockDb.selectDistinct.mockReturnValue({ from: () => ({ leftJoin: () => ({ where: async () => [] }) }) });
    try {
      await expect(polarUsageService.syncPendingEvents(2)).resolves.toMatchObject({ processed: 3, succeeded: 3, failed: 0 });
      expect(sender.mock.calls.map(([id]) => id)).toEqual(["a", "b", "c"]);
      expect(withUsageSyncLease).toHaveBeenCalledTimes(1);
    } finally { sender.mockRestore(); }
  });

  it("stops a drain at its time budget without attempting the remaining events", async () => {
    let now = Date.now();
    const clock = jest.spyOn(Date, "now").mockImplementation(() => now);
    const sender = jest.spyOn(polarUsageService as unknown as { syncEventToPolar(id: string): Promise<boolean> }, "syncEventToPolar")
      .mockImplementation(async () => { now += 60_000; return true; });
    mockDb.query.usageEvents.findMany.mockReset().mockResolvedValue([{ id: "a" }, { id: "b" }]);
    mockDb.selectDistinct.mockReturnValue({ from: () => ({ leftJoin: () => ({ where: async () => [] }) }) });
    try {
      await expect(polarUsageService.syncPendingEvents(2)).resolves.toMatchObject({ processed: 1, succeeded: 1 });
      expect(sender).toHaveBeenCalledTimes(1);
    } finally { sender.mockRestore(); clock.mockRestore(); }
  });

  it.each([
    ["inserted", { inserted: 1 }, true],
    ["duplicate", { inserted: 0, duplicates: 1 }, true],
    ["unacknowledged", { inserted: 0 }, false],
    ["invalid count", { inserted: 2 }, false],
    ["null", null, false],
    ["string", "ok", false],
    ["boolean", true, false],
    ["array", [], false],
    ["array with named fields", Object.assign([], { inserted: 1, duplicates: 0 }), false],
    ["fractional inserted", { inserted: 0.5, duplicates: 0.5 }, false],
    ["negative inserted", { inserted: -1, duplicates: 2 }, false],
    ["negative duplicates", { inserted: 2, duplicates: -1 }, false],
    ["string count", { inserted: "1" }, false],
  ])("handles %s ingestion acknowledgements after repeated failures", async (_name, result, succeeded) => {
    const event = { id: "retry-event", organizationId: "org-1", eventType: "sre_investigation",
      units: "1", unitType: "investigation_units", createdAt: new Date(),
      billingPeriodEnd: new Date(Date.now() + 86400000), syncAttempts: 12 };
    mockDb.query.usageEvents.findMany.mockResolvedValue([event]);
    mockDb.query.usageEvents.findFirst.mockResolvedValue(event);
    mockDb.query.organization.findFirst.mockResolvedValue({ polarCustomerId: "customer-1" });
    const updateSet = jest.fn(() => ({ where: jest.fn().mockResolvedValue([]) }));
    mockDb.update.mockReturnValue({ set: updateSet });
    mockDb.selectDistinct.mockReturnValue({ from: () => ({ leftJoin: () => ({ where: jest.fn().mockResolvedValue([]) }) }) });
    const transaction = jest.fn().mockResolvedValue([{ locked: true }]);
    mockPostgresClient.begin.mockImplementation(async (callback) => callback(transaction));
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => result });
    await expect(polarUsageService.syncPendingEvents()).resolves.toMatchObject({
      processed: 1, succeeded: succeeded ? 1 : 0, failed: succeeded ? 0 : 1,
    });
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining(
      succeeded ? { syncedToPolar: true } : { syncError: "Polar did not acknowledge the usage event" },
    ));
    if (!succeeded) expect(updateSet).not.toHaveBeenCalledWith(expect.objectContaining({ syncedToPolar: true }));
  });

  it("records that the database failed, not its error text", async () => {
    const event = { id: "event", organizationId: "org-1", eventType: "ai_credits", eventName: "ai_credits", units: "1", syncedToPolar: false, syncAttempts: 0, createdAt: new Date() };
    mockDb.query.usageEvents.findMany.mockResolvedValue([event]);
    mockDb.query.usageEvents.findFirst.mockResolvedValue(event);
    mockDb.query.organization.findFirst.mockRejectedValueOnce(new DrizzleQueryError("select secret_column", []));
    const updateSet = jest.fn(() => ({ where: jest.fn().mockResolvedValue([]) }));
    mockDb.update.mockReturnValue({ set: updateSet });
    mockDb.selectDistinct.mockReturnValue({ from: () => ({ leftJoin: () => ({ where: jest.fn().mockResolvedValue([]) }) }) });
    mockPostgresClient.begin.mockImplementation(async (callback) => callback(jest.fn().mockResolvedValue([{ locked: true }])));
    await polarUsageService.syncPendingEvents();
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ syncError: "Database error while syncing usage" }));
  });

  it("quarantines a closed period instead of charging the next invoice", async () => {
    const event = { id: "late-event", organizationId: "org-1", billingPeriodEnd: new Date(0), syncAttempts: 7 };
    mockDb.query.usageEvents.findMany.mockResolvedValue([event]);
    mockDb.query.usageEvents.findFirst.mockResolvedValue(event);
    const updateSet = jest.fn(() => ({ where: jest.fn().mockResolvedValue([]) }));
    mockDb.update.mockReturnValue({ set: updateSet });
    mockDb.selectDistinct.mockReturnValue({ from: () => ({ leftJoin: () => ({ where: jest.fn().mockResolvedValue([]) }) }) });
    const transaction = jest.fn().mockResolvedValue([{ locked: true }]);
    mockPostgresClient.begin.mockImplementation(async (callback) => callback(transaction));
    global.fetch = jest.fn();
    await expect(polarUsageService.syncPendingEvents()).resolves.toMatchObject({ failed: 1 });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({
      syncError: "Billing period closed; manual reconciliation required",
    }));
  });

  describe("usage recorded between a renewal and its webhook", () => {
    const hour = 3_600_000;
    const run = async (event: Record<string, unknown>, org: Record<string, unknown>, executeResults: unknown[][] = [[{ id: "gap-event" }]], ack: Record<string, number> = { inserted: 1 }) => {
      mockDb.query.usageEvents.findMany.mockResolvedValue([event]);
      mockDb.query.usageEvents.findFirst.mockResolvedValue(event);
      mockDb.query.organization.findFirst.mockResolvedValue({ polarCustomerId: "customer-1", ...org });
      const updateSet = jest.fn(() => ({ where: jest.fn().mockResolvedValue([]) }));
      mockDb.update.mockReturnValue({ set: updateSet });
      mockDb.execute.mockReset().mockResolvedValue([]);
      for (const rows of executeResults) mockDb.execute.mockResolvedValueOnce(rows);
      mockDb.selectDistinct.mockReturnValue({ from: () => ({ leftJoin: () => ({ where: jest.fn().mockResolvedValue([]) }) }) });
      mockPostgresClient.begin.mockImplementation(async (callback) => callback(jest.fn().mockResolvedValue([{ locked: true }])));
      global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ack });
      const result = await polarUsageService.syncPendingEvents();
      return { updateSet, result };
    };
    // The drizzle mock records template parts: flatten them into "sql" text and bound "params".
    const flatten = (node: unknown, params: unknown[]): string => {
      const n = node as { op?: string; strings?: string[]; values?: unknown[]; text?: string };
      if (n?.op === "raw") return n.text ?? "";
      if (n?.op === "sql") return (n.strings ?? []).map((part, i) => part + (i < (n.values?.length ?? 0) ? flatten(n.values![i], params) : "")).join("");
      params.push(node);
      return "$";
    };
    const executed = () => mockDb.execute.mock.calls.map(([query]) => { const params: unknown[] = []; return { sql: flatten(query, params), params }; });
    const renewedAt = new Date(Date.now() - hour);
    const stale = { id: "gap-event", organizationId: "org-1", eventType: "playwright_execution", units: "3", unitType: "minutes",
      createdAt: new Date(renewedAt.getTime() + 60_000), billingPeriodStart: new Date(renewedAt.getTime() - 30 * 24 * hour),
      billingPeriodEnd: renewedAt, syncAttempts: 2 };
    const next = { usagePeriodStart: renewedAt, usagePeriodEnd: new Date(renewedAt.getTime() + 30 * 24 * hour) };

    it("moves it into the new period, counts it there, then sends it", async () => {
      const { updateSet } = await run(stale, next);
      const [query] = executed();
      expect(query.sql).toContain("WITH moved AS (UPDATE usage_events SET billing_period_start");
      expect(query.sql).toContain("sync_attempts = 0");
      expect(query.sql).toContain("WHERE id = $::uuid AND billing_period_end = $::timestamptz");
      expect(query.sql).toMatch(/AND usage_period_start = \$::timestamptz AND usage_period_end = \$::timestamptz\)\s+RETURNING id/);
      expect(query.sql).toContain("UPDATE organization SET playwright_minutes_used = COALESCE(playwright_minutes_used, 0) +");
      expect(query.params).toEqual(expect.arrayContaining([next.usagePeriodStart.toISOString(), next.usagePeriodEnd.toISOString(),
        "gap-event", renewedAt.toISOString(), "3", "org-1"]));
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ syncedToPolar: true }));
    });
    it("records when the send started before sending, so a send that straddles a period close reads as tried in it", async () => {
      const { updateSet } = await run(stale, next);
      const started = (updateSet.mock.calls as unknown as [Record<string, unknown>][]).map(([set]) => set).find((set) => "lastSyncAttempt" in set && !("syncedToPolar" in set));
      expect(started?.lastSyncAttempt).toBeInstanceOf(Date);
      expect(mockDb.update.mock.invocationCallOrder[0]).toBeLessThan((global.fetch as jest.Mock).mock.invocationCallOrder[0]);
    });
    it("parks late in-period usage at once when the subscription was canceled, as no renewal will come", async () => {
      const { updateSet } = await run({ ...stale, createdAt: new Date(renewedAt.getTime() - 60_000) },
        { usagePeriodStart: stale.billingPeriodStart, usagePeriodEnd: renewedAt, subscriptionStatus: "canceled", subscriptionEndsAt: renewedAt });
      expect(global.fetch).not.toHaveBeenCalled();
      expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ syncError: "Billing period closed; manual reconciliation required" }));
    });
    it.each([[null, "Billing period closed; manual reconciliation required"], ["sub-1", "Billing renewal not received yet; retrying"]])(
      "with status none, parks at once only when no subscription is bound (%s), as trialing or paused ones can renew", async (subscriptionId, syncError) => {
        const { updateSet } = await run({ ...stale, createdAt: new Date(renewedAt.getTime() - 60_000) },
          { usagePeriodStart: stale.billingPeriodStart, usagePeriodEnd: renewedAt, subscriptionStatus: "none", subscriptionId });
        expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ syncError }));
      });
    it("keeps the time the send started when it fails, so a send that straddles a period close reads as tried in it", async () => {
      const event = { ...stale, createdAt: new Date(renewedAt.getTime() + 60_000) };
      mockDb.query.usageEvents.findMany.mockResolvedValue([event]);
      mockDb.query.usageEvents.findFirst.mockResolvedValue(event);
      mockDb.query.organization.findFirst.mockResolvedValue({ polarCustomerId: "customer-1", ...next });
      const updateSet = jest.fn(() => ({ where: jest.fn().mockResolvedValue([]) }));
      mockDb.update.mockReturnValue({ set: updateSet });
      mockDb.execute.mockReset().mockResolvedValue([{ id: "gap-event" }]);
      mockDb.selectDistinct.mockReturnValue({ from: () => ({ leftJoin: () => ({ where: jest.fn().mockResolvedValue([]) }) }) });
      mockPostgresClient.begin.mockImplementation(async (callback) => callback(jest.fn().mockResolvedValue([{ locked: true }])));
      global.fetch = jest.fn(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); throw new Error("timeout"); });
      await polarUsageService.syncPendingEvents();
      const sets = (updateSet.mock.calls as unknown as [Record<string, unknown>][]).map(([set]) => set);
      const started = sets.find((set) => "lastSyncAttempt" in set && !("syncError" in set))?.lastSyncAttempt as Date;
      const failed = sets.find((set) => "syncError" in set)?.lastSyncAttempt as Date;
      expect(started).toBeInstanceOf(Date);
      expect(failed).toBe(started);
    });
    it("still waits when a scheduled cancel ends after this period, as it can be undone and renew", async () => {
      const { updateSet } = await run({ ...stale, createdAt: new Date(renewedAt.getTime() - 60_000) },
        { usagePeriodStart: stale.billingPeriodStart, usagePeriodEnd: renewedAt, subscriptionStatus: "canceled", subscriptionEndsAt: null });
      expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ syncError: "Billing renewal not received yet; retrying" }));
    });
    it("does not send when a renewal moved the window after the read, so nothing was moved", async () => {
      const { updateSet } = await run(stale, next, [[], []]);
      expect(executed()).toHaveLength(2);
      expect(global.fetch).not.toHaveBeenCalled();
      expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ syncError: "Billing renewal not received yet; retrying" }));
    });
    it("sends when another sender already moved it into the current window", async () => {
      await run(stale, next, [[], [{ "?column?": 1 }]]);
      expect(executed()[1].sql).toContain("e.billing_period_start = o.usage_period_start");
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
    it("does not count it twice in a past-due window that kept its start and counters", async () => {
      await run(stale, { usagePeriodStart: stale.billingPeriodStart, usagePeriodEnd: next.usagePeriodEnd });
      const [query] = executed();
      expect(query.sql).not.toContain("UPDATE organization");
      expect(query.sql).toContain("UPDATE usage_events SET billing_period_start");
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
    it("retries while the renewal has not arrived, without parking it or failing the tick", async () => {
      const { updateSet, result } = await run(stale, { usagePeriodStart: stale.billingPeriodStart, usagePeriodEnd: renewedAt });
      expect(global.fetch).not.toHaveBeenCalled();
      expect(mockDb.execute).not.toHaveBeenCalled();
      expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ syncError: "Billing renewal not received yet; retrying" }));
      expect(result).toMatchObject({ succeeded: 0, failed: 0 });
      // Waiting is not an attempt: the counter column is left as it is, not incremented.
      expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ syncAttempts: "usageEvents.syncAttempts" }));
    });
    it("does not move it into a window that has also closed", async () => {
      const old = { ...stale, createdAt: new Date(Date.now() - 3 * hour), billingPeriodEnd: new Date(Date.now() - 4 * hour) };
      const { updateSet } = await run(old, { usagePeriodStart: old.billingPeriodEnd, usagePeriodEnd: new Date(Date.now() - hour) });
      expect(mockDb.execute).not.toHaveBeenCalled();
      expect(global.fetch).not.toHaveBeenCalled();
      expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ syncError: "Billing renewal not received yet; retrying" }));
    });
    it("still waits for usage recorded just now when the renewal is already more than a day late", async () => {
      const late = { ...stale, createdAt: new Date(Date.now() - 60_000), billingPeriodEnd: new Date(Date.now() - 30 * hour) };
      const { updateSet } = await run(late, { usagePeriodStart: late.billingPeriodStart, usagePeriodEnd: late.billingPeriodEnd });
      expect(global.fetch).not.toHaveBeenCalled();
      expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ syncError: "Billing renewal not received yet; retrying" }));
    });
    it("parks it for a person when the renewal never arrives", async () => {
      const old = { ...stale, createdAt: new Date(Date.now() - 47 * hour), billingPeriodEnd: new Date(Date.now() - 48 * hour) };
      const { updateSet } = await run(old, { usagePeriodStart: old.billingPeriodStart, usagePeriodEnd: old.billingPeriodEnd });
      expect(global.fetch).not.toHaveBeenCalled();
      expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ syncError: "Billing period closed; manual reconciliation required" }));
    });
    it("charges usage recorded inside a period that closed before it was sent in the next period", async () => {
      const { updateSet } = await run({ ...stale, createdAt: new Date(renewedAt.getTime() - 60_000) }, next);
      const [query] = executed();
      expect(query.sql).toContain("UPDATE organization SET playwright_minutes_used");
      expect(query.params).toEqual(expect.arrayContaining([next.usagePeriodStart.toISOString(), next.usagePeriodEnd.toISOString()]));
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ syncedToPolar: true }));
    });
    it("parks in-period usage that was already tried before its period closed, as it may be billed there", async () => {
      const { updateSet } = await run({ ...stale, createdAt: new Date(renewedAt.getTime() - 60_000),
        lastSyncAttempt: new Date(renewedAt.getTime() - 30_000) }, next);
      expect(mockDb.execute).not.toHaveBeenCalled();
      expect(global.fetch).not.toHaveBeenCalled();
      expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ syncError: "Billing period closed; manual reconciliation required" }));
    });
    it("waits for the renewal before charging late in-period usage", async () => {
      const { updateSet } = await run({ ...stale, createdAt: new Date(renewedAt.getTime() - 60_000) },
        { usagePeriodStart: stale.billingPeriodStart, usagePeriodEnd: renewedAt });
      expect(global.fetch).not.toHaveBeenCalled();
      expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ syncError: "Billing renewal not received yet; retrying" }));
    });
    it("sends late in-period usage in a past-due window that kept its start, without counting it twice", async () => {
      await run({ ...stale, createdAt: new Date(renewedAt.getTime() - 60_000) },
        { usagePeriodStart: stale.billingPeriodStart, usagePeriodEnd: next.usagePeriodEnd });
      expect(executed()[0].sql).not.toContain("UPDATE organization");
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });
    it("parks in-period usage for a person when its period closed more than a day ago", async () => {
      const closedAt = new Date(Date.now() - 30 * hour);
      const old = { ...stale, createdAt: new Date(closedAt.getTime() - 60_000), billingPeriodEnd: closedAt };
      const { updateSet } = await run(old, { usagePeriodStart: closedAt, usagePeriodEnd: next.usagePeriodEnd });
      expect(global.fetch).not.toHaveBeenCalled();
      expect(mockDb.execute).not.toHaveBeenCalled();
      expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ syncError: "Billing period closed; manual reconciliation required" }));
    });
    it("flushes late usage from an ended period before a cancellation instead of skipping it", async () => {
      mockDb.query.usageEvents.findMany.mockResolvedValue([]);
      await polarUsageService.flushOrganizationUsage("org-1");
      const where = JSON.stringify(mockDb.query.usageEvents.findMany.mock.calls[0][0].where);
      expect(where).not.toContain("usageEvents.billingPeriodEnd");
      expect(where).toContain("Billing period closed; manual reconciliation required");
    });
  });

  it.each([
    [422, true],
    [404, true],
    [400, true],
    [401, false],
    [403, false],
    [408, false],
    [409, false],
    [425, false],
    [429, false],
    [503, false],
  ])("handles a %i rejection without keeping the response body (parked: %s)", async (status, parked) => {
    const event = { id: "bad-event", organizationId: "org-1", eventType: "sre_investigation", units: "1.0000",
      unitType: "investigation_units", createdAt: new Date(), billingPeriodEnd: new Date(Date.now() + 86_400_000) };
    mockDb.query.usageEvents.findMany.mockResolvedValue([event]);
    mockDb.query.usageEvents.findFirst.mockResolvedValue(event);
    mockDb.query.organization.findFirst.mockResolvedValue({ polarCustomerId: "polar-customer-1" });
    const updateSet = jest.fn((_values: unknown) => ({ where: jest.fn().mockResolvedValue([]) }));
    mockDb.update.mockReturnValue({ set: updateSet });
    mockDb.selectDistinct.mockReturnValue({ from: () => ({ leftJoin: () => ({ where: jest.fn().mockResolvedValue([]) }) }) });
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status, text: async () => "Customer polar-customer-1 not found" }) as never;

    await expect(polarUsageService.syncPendingEvents()).resolves.toMatchObject({ failed: 1 });

    const set = updateSet.mock.calls.at(-1)?.[0] as unknown as { syncError: unknown };
    if (parked) {
      expect(set.syncError).toMatchObject({ op: "sql" });
      const caseCall = (jest.mocked(sql).mock.calls as unknown as [TemplateStringsArray, ...unknown[]][]).find(([strings]) => strings.join("").includes("CASE WHEN"));
      expect(caseCall?.slice(1)).toEqual([expect.anything(), 3, "Rejected by Polar; manual reconciliation required", `Polar API error (${status})`]);
    } else {
      expect(set.syncError).toBe(`Polar API error (${status})`);
    }
    expect(JSON.stringify(updateSet.mock.calls)).not.toContain("polar-customer-1");
  });

  it("excludes parked events from the pending query and continues past a failed one", async () => {
    const make = (id: string) => ({ id, organizationId: "org-1", eventType: "sre_investigation", units: "1.0000",
      unitType: "investigation_units", createdAt: new Date(), billingPeriodEnd: new Date(Date.now() + 86_400_000) });
    const [bad, good] = [make("bad"), make("good")];
    mockDb.query.usageEvents.findMany.mockResolvedValue([bad, good]);
    mockDb.query.usageEvents.findFirst.mockImplementation(async () => (global.fetch as jest.Mock).mock.calls.length ? good : bad);
    mockDb.query.organization.findFirst.mockResolvedValue({ polarCustomerId: "polar-customer-1" });
    mockDb.update.mockReturnValue({ set: () => ({ where: jest.fn().mockResolvedValue([]) }) });
    mockDb.selectDistinct.mockReturnValue({ from: () => ({ leftJoin: () => ({ where: jest.fn().mockResolvedValue([]) }) }) });
    global.fetch = jest.fn()
      .mockResolvedValueOnce({ ok: false, status: 422 })
      .mockResolvedValueOnce({ ok: true, status: 202, json: async () => ({ inserted: 1 }) }) as never;

    await expect(polarUsageService.syncPendingEvents()).resolves.toMatchObject({ processed: 2, succeeded: 1, failed: 1 });
    const where = JSON.stringify(mockDb.query.usageEvents.findMany.mock.calls[0]?.[0]?.where);
    expect(where).toContain("Rejected by Polar; manual reconciliation required");
    expect(where).toContain("Billing period closed; manual reconciliation required");
  });

});

describe("PolarUsageService ingestion contract", () => {
  const originalFetch = global.fetch;
  afterAll(() => {
    global.fetch = originalFetch;
  });

  async function syncOnce(
    response: { ok: boolean; status: number; body?: unknown; text?: string },
    eventType = "playwright_execution",
  ) {
    jest.clearAllMocks();
    jest.mocked(withUsageSyncLease).mockImplementation(async (run) => run(() => {}));
    const event = {
      id: "usage-event-9",
      organizationId: "org-1",
      eventType,
      units: "3.0000",
      unitType: "minutes",
      metadata: {},
      createdAt: new Date("2026-10-04T05:46:19.347Z"),
      billingPeriodEnd: new Date(Date.now() + 86_400_000),
    };
    mockDb.query.usageEvents.findMany.mockResolvedValue([event]);
    mockDb.query.usageEvents.findFirst.mockResolvedValue(event);
    mockDb.query.organization.findFirst.mockResolvedValue({ polarCustomerId: "cus_1" });
    const updateSet = jest.fn(() => ({ where: jest.fn().mockResolvedValue([]) }));
    mockDb.update.mockReturnValue({ set: updateSet });
    mockDb.selectDistinct.mockReturnValue({
      from: jest.fn(() => ({ leftJoin: () => ({ where: jest.fn().mockResolvedValue([]) }) })),
    });
    const fetchMock = jest.fn().mockResolvedValue({
      ok: response.ok,
      status: response.status,
      text: jest.fn().mockResolvedValue(response.text ?? ""),
      json: jest.fn().mockResolvedValue(response.body),
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    const result = await polarUsageService.syncPendingEvents();
    return { result, fetchMock, updateSet };
  }

  it.each([
    ["a newly inserted event", { inserted: 1 }],
    ["an already received duplicate", { inserted: 0, duplicates: 1 }],
  ])("marks the ledger row synced for %s", async (_name, body) => {
    const { result, updateSet } = await syncOnce({ ok: true, status: 202, body });
    expect(result).toMatchObject({ succeeded: 1, failed: 0 });
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ syncedToPolar: true, syncError: null }));
  });

  it.each([
    ["an empty acknowledgement", {}],
    ["a null acknowledgement", null],
    ["an array acknowledgement", []],
    ["a string acknowledgement", "ok"],
    ["more events than were sent", { inserted: 2 }],
    ["an inserted and duplicate total above one", { inserted: 1, duplicates: 1 }],
    ["zero inserted and zero duplicates", { inserted: 0, duplicates: 0 }],
    ["a negative count", { inserted: -1 }],
    ["a fractional count", { inserted: 0.5 }],
    ["a stringly typed count", { inserted: "1" }],
  ])("keeps the ledger row retryable for %s", async (_name, body) => {
    const { result, updateSet } = await syncOnce({ ok: true, status: 202, body });
    expect(result).toMatchObject({ succeeded: 0, failed: 1 });
    expect(updateSet).not.toHaveBeenCalledWith(expect.objectContaining({ syncedToPolar: true }));
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ syncError: "Polar did not acknowledge the usage event" }));
  });

  it.each([429, 500, 502, 503])("keeps the ledger row retryable on HTTP %i", async (status) => {
    const { result, updateSet } = await syncOnce({ ok: false, status, text: "rejected" });
    expect(result).toMatchObject({ succeeded: 0, failed: 1 });
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ syncError: `Polar API error (${status})` }));
  });

  it.each([
    ["playwright_execution", "playwright_minutes"],
    ["k6_execution", "k6_vu_minutes"],
    ["ai_usage", "ai_credits"],
    ["sre_investigation", "sre_investigations"],
  ])("sends %s usage to the %s meter at the pinned version", async (eventType, meter) => {
    const { fetchMock } = await syncOnce({ ok: true, status: 202, body: { inserted: 1 } }, eventType);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://sandbox-api.polar.sh/v1/events/ingest");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      Authorization: "Bearer sandbox-token",
      "Content-Type": "application/json",
      "Polar-Version": POLAR_API_VERSION,
    });
    const event = JSON.parse(init.body).events[0];
    expect(event).toMatchObject({ customer_id: "cus_1", name: meter, external_id: "usage-event-9" });
    expect(event.metadata).toMatchObject({ value: 3, event_id: "usage-event-9" });
    expect(Object.keys(event)).not.toEqual(expect.arrayContaining(["customerId", "externalId"]));
  });
});

describe("ingestTimeoutMs", () => {
  it("keeps the usual limit without a deadline or with plenty of budget left", () => {
    expect(ingestTimeoutMs()).toBe(15_000);
    expect(ingestTimeoutMs(100_000, 0)).toBe(15_000);
  });
  it("is cut to the remaining budget, never below 1 ms", () => {
    expect(ingestTimeoutMs(1_000, 0)).toBe(1_000);
    expect(ingestTimeoutMs(1_000, 5_000)).toBe(1);
  });
});
