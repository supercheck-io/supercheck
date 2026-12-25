jest.mock("@/utils/db", () => ({
  db: {
    query: {
      billingSettings: { findFirst: jest.fn() },
    },
    update: jest.fn(),
    insert: jest.fn(),
    transaction: jest.fn(),
  },
}));

jest.mock("@/db/schema", () => ({
  billingSettings: {
    organizationId: "billingSettings.organizationId",
  },
  organization: { id: "organization.id", usagePeriodStart: "organization.usagePeriodStart" },
  planLimits: { plan: "planLimits.plan" },
}));

jest.mock("drizzle-orm", () => ({
  eq: jest.fn((left, right) => ({ op: "eq", left, right })),
}));

import { db } from "@/utils/db";
import { billingSettingsService } from "./billing-settings.service";

describe("BillingSettingsService notification keys", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (db.transaction as jest.Mock).mockImplementation(async (callback) => callback({
      select: () => ({ from: () => ({ where: () => ({ for: async () => [{ usagePeriodStart: null }] }) }) }),
      query: db.query, update: db.update,
    }));
  });

  it("does not mark an old email threshold in the new billing period", async () => {
    const oldPeriod = new Date("2026-09-01T00:00:00Z");
    const locked = jest.fn().mockResolvedValue([{ usagePeriodStart: new Date("2026-10-01T00:00:00Z") }]);
    (db.transaction as jest.Mock).mockImplementation(async (callback) => callback({
      select: () => ({ from: () => ({ where: () => ({ for: locked }) }) }),
      query: db.query, update: db.update,
    }));
    await billingSettingsService.markNotificationSent("org_123", "80", "ai", oldPeriod);
    expect(locked).toHaveBeenCalledWith("update");
    expect(db.query.billingSettings.findFirst).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it("uses the existing settings when concurrent creation wins the insert", async () => {
    const existing = {
      id: "settings_123", organizationId: "org_123",
      enableSpendingLimit: true, monthlySpendingLimitCents: 1234,
      hardStopOnLimit: true,
    };
    (db.query.billingSettings.findFirst as jest.Mock)
      .mockResolvedValueOnce(undefined).mockResolvedValueOnce(existing);
    const returning = jest.fn().mockResolvedValue([]);
    const onConflictDoNothing = jest.fn().mockReturnValue({ returning });
    (db.insert as jest.Mock).mockReturnValue({
      values: jest.fn().mockReturnValue({ onConflictDoNothing }),
    });
    await expect(billingSettingsService.getSettings("org_123")).resolves.toMatchObject({
      enableSpendingLimit: true, monthlySpendingLimitDollars: 12.34, hardStopOnLimit: true,
    });
    expect(onConflictDoNothing).toHaveBeenCalledWith({ target: "billingSettings.organizationId" });
    expect(db.update).not.toHaveBeenCalled();
  });

  it("keeps legacy Playwright threshold keys readable", async () => {
    (db.query.billingSettings.findFirst as jest.Mock).mockResolvedValue({
      notificationsSentThisPeriod: [80],
      lastNotificationSentAt: null,
    });

    await expect(
      billingSettingsService.hasNotificationBeenSent(
        "org_123",
        "80",
        "playwright",
      ),
    ).resolves.toBe(true);
  });

  it.each([
    { current: { spendingLimitSource: "custom", enableSpendingLimit: true, monthlySpendingLimitCents: 1000 }, updates: { monthlySpendingLimitCents: null } },
    { current: { spendingLimitSource: "custom", enableSpendingLimit: false, monthlySpendingLimitCents: null }, updates: { enableSpendingLimit: true } },
  ])("rejects invalid partial saves after a concurrent change", async ({ current, updates }) => {
    (db.query.billingSettings.findFirst as jest.Mock).mockResolvedValue({
      enableSpendingLimit: false, monthlySpendingLimitCents: 1000,
    });
    const locked = jest.fn().mockResolvedValue([current]);
    const tx = {
      select: () => ({ from: () => ({ where: () => ({ for: locked }) }) }),
      update: jest.fn(),
    };
    (db.transaction as jest.Mock).mockImplementation(async (callback) => callback(tx));
    await expect(billingSettingsService.updateSettings("org_123", updates)).rejects.toThrow("positive monthly spending limit");
    expect(locked).toHaveBeenCalledWith("update");
    expect(tx.update).not.toHaveBeenCalled();
  });

  it("saves a valid cap and alert preferences together under the row lock", async () => {
    const current = { spendingLimitSource: "custom", enableSpendingLimit: false, monthlySpendingLimitCents: null };
    (db.query.billingSettings.findFirst as jest.Mock).mockResolvedValue(current);
    const returning = jest.fn().mockResolvedValue([{ ...current, enableSpendingLimit: true, monthlySpendingLimitCents: 1234 }]);
    const set = jest.fn(() => ({ where: () => ({ returning }) }));
    (db.transaction as jest.Mock).mockImplementation(async (callback) => callback({
      select: () => ({ from: () => ({ where: () => ({ for: async () => [current] }) }) }),
      update: () => ({ set }),
    }));
    await expect(billingSettingsService.updateSettings("org_123", {
      enableSpendingLimit: true, monthlySpendingLimitCents: 1234, notifyAt50Percent: true,
    })).resolves.toMatchObject({ monthlySpendingLimitDollars: 12.34, enableSpendingLimit: true });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ notifyAt50Percent: true, spendingLimitSource: "custom" }));
  });

  it("starts a partial edit of a plan-default cap from the plan default", async () => {
    const current = { spendingLimitSource: "plan_default", enableSpendingLimit: false, monthlySpendingLimitCents: null, hardStopOnLimit: false };
    (db.query.billingSettings.findFirst as jest.Mock).mockResolvedValue(current);
    const set = jest.fn(() => ({ where: () => ({ returning: async () => [current] }) }));
    (db.transaction as jest.Mock).mockImplementation(async (callback) => callback({
      select: () => ({ from: () => ({ where: () => ({ for: async () => [current] }) }) }),
      update: () => ({ set }),
      query: {
        billingSettings: { findFirst: async () => current },
        organization: { findFirst: async () => ({ subscriptionPlan: "plus" }) },
        planLimits: { findFirst: async () => ({ defaultSpendingLimitCents: 7000 }) },
      },
    }));
    await billingSettingsService.updateSettings("org_123", { hardStopOnLimit: false });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({
      spendingLimitSource: "custom", enableSpendingLimit: true, monthlySpendingLimitCents: 7000, hardStopOnLimit: false,
    }));
  });

  it.each([
    [{ notifyAt50Percent: true }, {}],
    [{ spendingLimitSource: "plan_default" as const }, {
      spendingLimitSource: "plan_default", enableSpendingLimit: false, monthlySpendingLimitCents: null, hardStopOnLimit: false,
    }],
  ])("only cap edits make the cap custom; a reset clears it (%j)", async (updates, expected) => {
    const current = { enableSpendingLimit: true, monthlySpendingLimitCents: 5000, spendingLimitSource: "custom" };
    (db.query.billingSettings.findFirst as jest.Mock).mockResolvedValue(current);
    const set = jest.fn(() => ({ where: () => ({ returning: async () => [current] }) }));
    (db.transaction as jest.Mock).mockImplementation(async (callback) => callback({
      select: () => ({ from: () => ({ where: () => ({ for: async () => [current] }) }) }),
      update: () => ({ set }),
    }));
    await billingSettingsService.updateSettings("org_123", updates);
    const written = (set.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    if (Object.keys(expected).length) expect(written).toMatchObject(expected);
    else expect(written).not.toHaveProperty("spendingLimitSource");
  });

  it.each([
    ["a new amount", { monthlySpendingLimitCents: 20_000 }, [80, -200001]],
    ["the same amount saved again", { monthlySpendingLimitCents: 5_000 }, undefined],
  ])("forgets alerts stored without a cap only when the cap changes: %s", async (_name, updates, kept) => {
    let row = { spendingLimitSource: "custom", enableSpendingLimit: true, monthlySpendingLimitCents: 5_000, notificationsSentThisPeriod: [-1, -2, -3, 80, -200001] };
    (db.query.billingSettings.findFirst as jest.Mock).mockImplementation(async () => row);
    const set = jest.fn((patch: object) => {
      row = { ...row, ...patch };
      return { where: () => ({ returning: async () => [row] }) };
    });
    (db.transaction as jest.Mock).mockImplementation(async (callback) => callback({
      select: () => ({ from: () => ({ where: () => ({ for: async () => [row] }) }) }),
      update: () => ({ set }),
      query: { ...db.query, organization: { findFirst: async () => ({ subscriptionPlan: null }) } },
    }));
    await billingSettingsService.updateSettings("org_123", updates);
    expect(row.notificationsSentThisPeriod).toEqual(kept ?? [-1, -2, -3, 80, -200001]);
  });

  it("does not let a Playwright threshold suppress K6, AI or SRE alerts", async () => {
    (db.query.billingSettings.findFirst as jest.Mock).mockResolvedValue({
      notificationsSentThisPeriod: [80],
      lastNotificationSentAt: null,
    });

    await expect(
      billingSettingsService.hasNotificationBeenSent("org_123", "80", "k6"),
    ).resolves.toBe(false);
    await expect(
      billingSettingsService.hasNotificationBeenSent("org_123", "80", "ai"),
    ).resolves.toBe(false);
    await expect(
      billingSettingsService.hasNotificationBeenSent("org_123", "80", "sre"),
    ).resolves.toBe(false);
  });

  it("deduplicates SRE alerts independently of Playwright", async () => {
    (db.query.billingSettings.findFirst as jest.Mock).mockResolvedValue({
      notificationsSentThisPeriod: [3090],
    });
    await expect(
      billingSettingsService.hasNotificationBeenSent("org_123", "90", "sre"),
    ).resolves.toBe(true);
    await expect(
      billingSettingsService.hasNotificationBeenSent(
        "org_123",
        "90",
        "playwright",
      ),
    ).resolves.toBe(false);
  });

  it("records a resource warning from the locked settings after a cap edit", async () => {
    const locked = jest.fn().mockResolvedValueOnce([{ usagePeriodStart: null }])
      .mockResolvedValueOnce([{ notificationsSentThisPeriod: [-100001] }]);
    (db.query.billingSettings.findFirst as jest.Mock).mockResolvedValue({ notificationsSentThisPeriod: [-1] });
    const set = jest.fn(() => ({ where: async () => undefined }));
    (db.transaction as jest.Mock).mockImplementation(async (callback) => callback({
      select: () => ({ from: () => ({ where: () => ({ for: locked }) }) }),
      query: db.query, update: () => ({ set }),
    }));
    await billingSettingsService.markNotificationSent("org_123", "80", "ai");
    expect(locked.mock.calls).toEqual([["update"], ["update"]]);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ notificationsSentThisPeriod: [-100001, 2080] }));
  });

  it.each([
    [10000, [-100001, -100002, -100003, 80, -50001]],
    [null, [80, -50001]],
  ] as const)("binds legacy warnings to the previous cap (%s) on a cap edit", async (amount, expected) => {
    const current = { spendingLimitSource: "custom", enableSpendingLimit: amount !== null,
      monthlySpendingLimitCents: amount, notificationsSentThisPeriod: [-1, -2, -3, 80, -50001] };
    (db.query.billingSettings.findFirst as jest.Mock).mockResolvedValue(current);
    const set = jest.fn(() => ({ where: () => ({ returning: async () => [current] }) }));
    (db.transaction as jest.Mock).mockImplementation(async (callback) => callback({
      select: () => ({ from: () => ({ where: () => ({ for: async () => [current] }) }) }),
      query: { billingSettings: db.query.billingSettings, organization: { findFirst: async () => ({}) } },
      update: () => ({ set }),
    }));
    await billingSettingsService.setSpendingLimit("org_123", 80, true);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({
      notificationsSentThisPeriod: expected,
    }));
  });

  it("stores resource-qualified threshold keys", async () => {
    (db.query.billingSettings.findFirst as jest.Mock).mockResolvedValue({
      notificationsSentThisPeriod: [],
    });

    const where = jest.fn().mockResolvedValue(undefined);
    const set = jest.fn().mockReturnValue({ where });
    (db.update as jest.Mock).mockReturnValue({ set });
    const periodStart = new Date("2026-10-01T00:00:00Z");
    (db.transaction as jest.Mock).mockImplementation(async (callback) => callback({
      select: () => ({ from: () => ({ where: () => ({ for: async () => [{ usagePeriodStart: periodStart }] }) }) }),
      query: db.query, update: db.update,
    }));
    await billingSettingsService.markNotificationSent("org_123", "90", "k6", periodStart);

    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({
        notificationsSentThisPeriod: [1090],
      }),
    );
  });

  it("alerts again when the cap changes in the same period, but not twice for one cap", async () => {
    let sent: number[] = [];
    (db.query.billingSettings.findFirst as jest.Mock).mockImplementation(async () => ({ notificationsSentThisPeriod: [...sent] }));
    (db.update as jest.Mock).mockReturnValue({
      set: (row: { notificationsSentThisPeriod: number[] }) => { sent = row.notificationsSentThisPeriod; return { where: async () => undefined }; },
    });
    const has = (threshold: "spending_warning" | "spending_90" | "spending_limit", cap: number) =>
      billingSettingsService.hasNotificationBeenSent("org_123", threshold, undefined, cap);
    await billingSettingsService.markNotificationSent("org_123", "spending_limit", undefined, null, 7_000);
    expect(await has("spending_limit", 7_000)).toBe(true);
    expect(await has("spending_limit", 20_000)).toBe(false);
    expect(await has("spending_warning", 7_000)).toBe(false);
    expect(await has("spending_90", 7_000)).toBe(false);
  });

  it("does not repeat a spending alert an older app version already sent this period", async () => {
    (db.query.billingSettings.findFirst as jest.Mock).mockResolvedValue({ notificationsSentThisPeriod: [-2] });
    expect(await billingSettingsService.hasNotificationBeenSent("org_123", "spending_limit", undefined, 7_000)).toBe(true);
    expect(await billingSettingsService.hasNotificationBeenSent("org_123", "spending_90", undefined, 7_000)).toBe(false);
  });
});
