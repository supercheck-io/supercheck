jest.mock("@/utils/db", () => ({
  db: {
    query: {
      organization: { findFirst: jest.fn() },
      usageNotifications: { findMany: jest.fn() },
    },
    insert: jest.fn(),
    select: jest.fn(),
  },
}));

jest.mock("@/db/schema", () => ({
  organization: { id: "organization.id" },
  member: {
    organizationId: "member.organizationId",
    userId: "member.userId",
    role: "member.role",
  },
  usageNotifications: {
    organizationId: "usageNotifications.organizationId",
    createdAt: "usageNotifications.createdAt",
  },
}));

jest.mock("@/db/schema/auth", () => ({
  user: {
    id: "user.id",
    email: "user.email",
  },
}));

jest.mock("drizzle-orm", () => ({
  eq: jest.fn((left, right) => ({ op: "eq", left, right })),
  and: jest.fn((...conditions) => ({ op: "and", conditions })),
  inArray: jest.fn((field, values) => ({ op: "inArray", field, values })),
  or: jest.fn((...conditions) => ({ op: "or", conditions })),
  sql: jest.fn((strings, ...values) => ({ op: "sql", strings, values })),
}));

const mockSendEmail = jest.fn().mockResolvedValue({ success: true });
jest.mock("@/lib/email-service", () => ({
  EmailService: {
    getInstance: jest.fn(() => ({ sendEmail: (...args: unknown[]) => mockSendEmail(...args) })),
  },
}));

jest.mock("@/lib/email-renderer", () => ({
  renderUsageNotificationEmail: jest.fn().mockResolvedValue({
    subject: "Usage alert",
    html: "<p>Usage alert</p>",
    text: "Usage alert",
  }),
}));

jest.mock("./billing-settings.service", () => {
  const getSettings = jest.fn();
  return {
    billingSettingsService: {
      getSettings,
      // Mirrors a custom cap: the enforced cap equals the stored fields.
      getEffectiveSpendingLimit: jest.fn(async (organizationId: string) => {
        const settings = await getSettings(organizationId);
        return {
          source: "custom",
          enabled: settings.enableSpendingLimit,
          limitCents: settings.monthlySpendingLimitCents,
          hardStop: settings.hardStopOnLimit,
          planDefaultCents: null,
        };
      }),
      hasNotificationBeenSent: jest.fn(),
      markNotificationSent: jest.fn(),
    },
  };
});

jest.mock("./polar-usage.service", () => ({
  polarUsageService: {
    getUsageMetrics: jest.fn(),
  },
}));

const mockHasActiveSubscription = jest.fn();
jest.mock("./subscription-service", () => ({
  subscriptionService: { hasActiveSubscription: (...args: unknown[]) => mockHasActiveSubscription(...args) },
}));
const mockGetActiveTrial = jest.fn();
jest.mock("@/lib/execution/trial-limits", () => ({
  getActiveTrial: (...args: unknown[]) => mockGetActiveTrial(...args),
}));

jest.mock("@/lib/feature-flags", () => ({
  isPolarEnabled: jest.fn(() => true),
}));

import { db } from "@/utils/db";
import { billingSettingsService } from "./billing-settings.service";
import { polarUsageService } from "./polar-usage.service";
import { usageNotificationService } from "./usage-notification.service";
import { renderUsageNotificationEmail } from "@/lib/email-renderer";

describe("UsageNotificationService", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockHasActiveSubscription.mockResolvedValue(true);
    mockGetActiveTrial.mockResolvedValue(undefined);

    (db.query.organization.findFirst as jest.Mock).mockResolvedValue({
      id: "org_123",
      name: "Test Org",
      usagePeriodStart: new Date("2026-06-01T00:00:00.000Z"),
      usagePeriodEnd: new Date("2026-07-01T00:00:00.000Z"),
    });

    const returning = jest.fn().mockResolvedValue([{ id: "notif_123" }]);
    const values = jest.fn().mockReturnValue({ returning });
    (db.insert as jest.Mock).mockReturnValue({ values });

    const where = jest.fn().mockResolvedValue([{ email: "admin@example.com" }]);
    const innerJoin = jest.fn().mockReturnValue({ where });
    const from = jest.fn().mockReturnValue({ innerJoin });
    (db.select as jest.Mock).mockReturnValue({ from });

    (billingSettingsService.getSettings as jest.Mock).mockResolvedValue({
      enableSpendingLimit: true,
      monthlySpendingLimitCents: 10_000,
      hardStopOnLimit: true,
      notifyAt50Percent: false,
      notifyAt80Percent: true,
      notifyAt90Percent: true,
      notifyAt100Percent: false,
      notificationEmails: [],
    });
    (billingSettingsService.hasNotificationBeenSent as jest.Mock).mockResolvedValue(false);
    (billingSettingsService.markNotificationSent as jest.Mock).mockResolvedValue(undefined);

    (polarUsageService.getUsageMetrics as jest.Mock).mockResolvedValue({
      playwrightMinutes: {
        used: 0,
        included: 100,
        overage: 0,
        overageCostCents: 0,
        percentage: 0,
      },
      k6VuMinutes: {
        used: 0,
        included: 100,
        overage: 0,
        overageCostCents: 0,
        percentage: 0,
      },
      aiCredits: {
        used: 0,
        included: 100,
        overage: 0,
        overageCostCents: 0,
        percentage: 0,
      },
      sreInvestigations: {
        used: 0,
        included: 10,
        overage: 0,
        overageCostCents: 0,
        percentage: 0,
      },
      totalOverageCostCents: 9_000,
      periodStart: new Date("2026-06-01T00:00:00.000Z"),
      periodEnd: new Date("2026-07-01T00:00:00.000Z"),
    });
  });

  it("marks hard-stop 90% spending warnings with the checked key", async () => {
    await usageNotificationService.checkAndNotify("org_123");

    expect(billingSettingsService.hasNotificationBeenSent).toHaveBeenCalledWith(
      "org_123",
      "spending_90",
      undefined,
      10_000,
    );
    expect(billingSettingsService.markNotificationSent).toHaveBeenCalledWith(
      "org_123",
      "spending_90",
      undefined,
      expect.any(Date),
      10_000,
    );
  });

  it("links to billing with an absolute URL and states the period end with a time zone, with no app URL configured (F3, F14)", async () => {
    const prev = { a: process.env.NEXT_PUBLIC_APP_URL, b: process.env.APP_URL, c: process.env.BETTER_AUTH_URL };
    delete process.env.NEXT_PUBLIC_APP_URL;
    delete process.env.APP_URL;
    delete process.env.BETTER_AUTH_URL;
    try {
      await usageNotificationService.checkAndNotify("org_123");
      const params = (renderUsageNotificationEmail as jest.Mock).mock.calls.at(-1)[0];
      expect(params.billingPageUrl).toBe("http://localhost:3000/org-admin?tab=subscription");
      expect(params.periodEndDate).toBe("Wed, 01 Jul 2026 00:00:00 UTC");
    } finally {
      for (const [key, value] of [["NEXT_PUBLIC_APP_URL", prev.a], ["APP_URL", prev.b], ["BETTER_AUTH_URL", prev.c]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("alerts on the plan default cap when the stored cap fields are off", async () => {
    (billingSettingsService.getSettings as jest.Mock).mockResolvedValue({
      enableSpendingLimit: false, monthlySpendingLimitCents: null, hardStopOnLimit: false,
      notifyAt80Percent: true, notifyAt90Percent: true, notifyAt100Percent: true, notificationEmails: [],
    });
    (billingSettingsService.getEffectiveSpendingLimit as jest.Mock).mockResolvedValueOnce({
      source: "plan_default", enabled: true, limitCents: 10_000, hardStop: true, planDefaultCents: 10_000,
    });
    await usageNotificationService.checkAndNotify("org_123");
    expect(billingSettingsService.markNotificationSent).toHaveBeenCalledWith(
      "org_123", "spending_90", undefined, expect.any(Date), 10_000,
    );
  });

  it("does not send the limit-reached alert before the limit is reached", async () => {
    (polarUsageService.getUsageMetrics as jest.Mock).mockResolvedValueOnce({
      ...(await (polarUsageService.getUsageMetrics as jest.Mock)()),
      totalOverageCostCents: 9_996,
    });
    await usageNotificationService.checkAndNotify("org_123");
    const keys = (billingSettingsService.markNotificationSent as jest.Mock).mock.calls.map(c => c[1]);
    expect(keys).toEqual(["spending_90"]);
  });

  const setOverage = async (cents: number) =>
    (polarUsageService.getUsageMetrics as jest.Mock).mockResolvedValue({
      ...(await (polarUsageService.getUsageMetrics as jest.Mock)()),
      totalOverageCostCents: cents,
    });
  const withSettings = (over: Record<string, unknown>) =>
    (billingSettingsService.getSettings as jest.Mock).mockResolvedValue({
      enableSpendingLimit: true,
      monthlySpendingLimitCents: 10_000,
      hardStopOnLimit: true,
      notifyAt50Percent: false,
      notifyAt80Percent: true,
      notifyAt90Percent: true,
      notifyAt100Percent: false,
      notificationEmails: [],
      ...over,
    });
  const sentKeys = () =>
    (billingSettingsService.markNotificationSent as jest.Mock).mock.calls.map(c => c[1]);

  it("skips the hard-stop 90% spending warning when the 90% toggle is off", async () => {
    withSettings({ notifyAt90Percent: false, notifyAt80Percent: false });
    await usageNotificationService.checkAndNotify("org_123");
    expect(sentKeys()).toEqual([]);
  });

  it("falls through to the 80% warning when only the 90% toggle is off", async () => {
    await setOverage(9_200);
    withSettings({ notifyAt90Percent: false });
    await usageNotificationService.checkAndNotify("org_123");
    expect(sentKeys()).toEqual(["spending_warning"]);
  });

  it("sends the 80% spending warning only when the 80% toggle is on", async () => {
    await setOverage(8_500);
    withSettings({ hardStopOnLimit: false });
    await usageNotificationService.checkAndNotify("org_123");
    expect(sentKeys()).toEqual(["spending_warning"]);

    jest.clearAllMocks();
    withSettings({ hardStopOnLimit: false, notifyAt80Percent: false });
    (billingSettingsService.hasNotificationBeenSent as jest.Mock).mockResolvedValue(false);
    await usageNotificationService.checkAndNotify("org_123");
    expect(sentKeys()).toEqual([]);
  });

  it("always sends the limit-reached alert even with every toggle off", async () => {
    await setOverage(10_000);
    withSettings({ notifyAt80Percent: false, notifyAt90Percent: false, notifyAt100Percent: false });
    await usageNotificationService.checkAndNotify("org_123");
    expect(sentKeys()).toEqual(["spending_limit"]);
  });

  it("does not send the same spending threshold notification twice", async () => {
    (billingSettingsService.hasNotificationBeenSent as jest.Mock)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    await expect(
      usageNotificationService.checkAndNotify("org_123"),
    ).resolves.toEqual([
      expect.objectContaining({ sent: true, notificationId: "notif_123" }),
    ]);
    await expect(
      usageNotificationService.checkAndNotify("org_123"),
    ).resolves.toEqual([]);

    expect(db.insert).toHaveBeenCalledTimes(1);
    expect(billingSettingsService.markNotificationSent).toHaveBeenCalledTimes(1);
    expect(billingSettingsService.markNotificationSent).toHaveBeenCalledWith(
      "org_123",
      "spending_90",
      undefined,
      expect.any(Date),
      10_000,
    );
  });

  it("sends the 100% alert once usage reaches the included quota", async () => {
    (billingSettingsService.getSettings as jest.Mock).mockResolvedValue({
      enableSpendingLimit: false,
      monthlySpendingLimitCents: null,
      hardStopOnLimit: false,
      notifyAt50Percent: false,
      notifyAt80Percent: true,
      notifyAt90Percent: true,
      notifyAt100Percent: true,
      notificationEmails: [],
    });
    (polarUsageService.getUsageMetrics as jest.Mock).mockResolvedValue({
      playwrightMinutes: { used: 0, included: 100, percentage: 0 },
      k6VuMinutes: { used: 0, included: 100, percentage: 0 },
      aiCredits: { used: 100, included: 100, percentage: 100 },
      sreInvestigations: { used: 0, included: 10, percentage: 0 },
      totalOverageCostCents: 0,
    });

    await usageNotificationService.checkAndNotify("org_123");

    expect(billingSettingsService.markNotificationSent).toHaveBeenCalledWith(
      "org_123",
      "100",
      "ai",
      expect.any(Date),
      undefined,
    );
  });

  it("sends AI SRE investigation quota notifications", async () => {
    (billingSettingsService.getSettings as jest.Mock).mockResolvedValue({
      enableSpendingLimit: false,
      monthlySpendingLimitCents: null,
      hardStopOnLimit: false,
      notifyAt50Percent: false,
      notifyAt80Percent: true,
      notifyAt90Percent: false,
      notifyAt100Percent: false,
      notificationEmails: [],
    });
    (polarUsageService.getUsageMetrics as jest.Mock).mockResolvedValue({
      playwrightMinutes: { used: 0, included: 100, percentage: 0 },
      k6VuMinutes: { used: 0, included: 100, percentage: 0 },
      aiCredits: { used: 0, included: 100, percentage: 0 },
      sreInvestigations: { used: 8, included: 10, percentage: 80 },
      totalOverageCostCents: 0,
    });

    const result = await usageNotificationService.checkAndNotify("org_123");

    expect(result).toEqual([
      expect.objectContaining({ sent: true, notificationId: "notif_123" }),
    ]);
    expect(billingSettingsService.markNotificationSent).toHaveBeenCalledWith(
      "org_123",
      "80",
      "sre",
      expect.any(Date),
      undefined,
    );
  });

  it("sends no usage or spending email to a lapsed organization", async () => {
    mockHasActiveSubscription.mockResolvedValue(false);
    (polarUsageService.getUsageMetrics as jest.Mock).mockResolvedValue({
      playwrightMinutes: { used: 5, included: 0, percentage: 100 },
      k6VuMinutes: { used: 0, included: 0, percentage: 100 },
      aiCredits: { used: 0, included: 0, percentage: 100 },
      sreInvestigations: { used: 0, included: 0, percentage: 100 },
      totalOverageCostCents: 50_000,
    });

    await expect(usageNotificationService.checkAndNotify("org_123")).resolves.toEqual([]);
    expect(mockGetActiveTrial).toHaveBeenCalledWith("org_123");
    expect(polarUsageService.getUsageMetrics).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it("still checks usage for an organization on an active trial", async () => {
    mockHasActiveSubscription.mockResolvedValue(false);
    mockGetActiveTrial.mockResolvedValue({ id: "trial_1" });

    await usageNotificationService.checkAndNotify("org_123");
    expect(polarUsageService.getUsageMetrics).toHaveBeenCalledWith("org_123");
  });

  describe("included usage notices", () => {
    const usageAt = async (percentage: number, off: Record<string, false> = {}) => {
      withSettings({ enableSpendingLimit: false, notifyAt50Percent: true, notifyAt100Percent: true, ...off });
      (polarUsageService.getUsageMetrics as jest.Mock).mockResolvedValue({
        ...(await (polarUsageService.getUsageMetrics as jest.Mock)()),
        playwrightMinutes: { used: percentage, included: 100, percentage },
      });
      await usageNotificationService.checkAndNotify("org_123");
      return (billingSettingsService.markNotificationSent as jest.Mock).mock.calls.map(([, key, resource]) => [key, resource]);
    };

    it.each([
      [49, []], [50, ["50"]], [79, ["50"]], [80, ["80"]], [89, ["80"]], [90, ["90"]], [99, ["90"]], [100, ["100"]], [140, ["100"]],
    ])("at %i%% records %j and sends that many emails", async (percentage, keys) => {
      expect(await usageAt(percentage)).toEqual(keys.map((key) => [key, "playwright"]));
      expect(mockSendEmail).toHaveBeenCalledTimes(keys.length);
    });

    it.each([
      [50, { notifyAt50Percent: false }, []],
      [90, { notifyAt90Percent: false }, ["80"]],
      [90, { notifyAt50Percent: false, notifyAt80Percent: false, notifyAt90Percent: false }, []],
    ] as const)("at %i%% with %j records %j", async (percentage, off, keys) => {
      expect(await usageAt(percentage, off)).toEqual(keys.map((key) => [key, "playwright"]));
      expect(mockSendEmail).toHaveBeenCalledTimes(keys.length);
    });

    it("sends and stores nothing when this period's notice already went out", async () => {
      (billingSettingsService.hasNotificationBeenSent as jest.Mock).mockResolvedValue(true);
      expect(await usageAt(90)).toEqual([]);
      expect(billingSettingsService.hasNotificationBeenSent).toHaveBeenCalledWith("org_123", "90", "playwright");
      expect(mockSendEmail).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
    });
  });
});
