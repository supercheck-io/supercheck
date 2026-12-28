/** @jest-environment node */

import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

jest.mock("@/lib/feature-flags", () => ({
  isPolarEnabled: jest.fn(),
}));

jest.mock("@/lib/execution/trial-limits", () => ({
  getActiveTrial: jest.fn().mockResolvedValue(undefined),
  countTrialInvestigations: jest.fn().mockResolvedValue(0),
  countTrialTriageRuns: jest.fn().mockResolvedValue(0),
  TRIAL_TRIAGE_RUNS: 20,
}));

jest.mock("@/lib/services/subscription-service", () => ({
  subscriptionService: {
    hasActiveSubscription: jest.fn(),
    getOrganizationPlanSafe: jest.fn(),
  },
}));

jest.mock("@/lib/services/polar-usage.service", () => ({
  polarUsageService: {
    shouldBlockUsage: jest.fn(),
    getSpendingStatus: jest.fn(),
  },
}));

jest.mock("@/utils/db", () => ({
  db: {
    select: jest.fn(),
    update: jest.fn(),
    transaction: jest.fn(),
    query: {
      organization: { findFirst: jest.fn() },
      sreInvestigationRuns: { findFirst: jest.fn() },
    },
  },
}));

import { isPolarEnabled } from "@/lib/feature-flags";
import {
  countTrialInvestigations,
  countTrialTriageRuns,
  getActiveTrial,
} from "@/lib/execution/trial-limits";
import { polarUsageService } from "@/lib/services/polar-usage.service";
import { subscriptionService } from "@/lib/services/subscription-service";
import { db } from "@/utils/db";

import {
  assertCanStartSreInvestigation,
  withSreTriageAdmission,
  consumeSreInvestigationCredit,
  failStuckSreInvestigationRuns,
  getSreInvestigationUsage,
  reconcileUnbilledSreInvestigations,
  SreInvestigationBillingError,
  withSreInvestigationAdmission,
} from "./investigation-billing";

const mockIsPolarEnabled = isPolarEnabled as jest.Mock;
const mockSubscriptionService = subscriptionService as jest.Mocked<
  typeof subscriptionService
>;
const mockPolarUsageService = polarUsageService as jest.Mocked<
  typeof polarUsageService
>;
const mockDb = db as unknown as {
  select: jest.Mock;
  update: jest.Mock;
  transaction: jest.Mock;
  query: { organization: { findFirst: jest.Mock }; sreInvestigationRuns: { findFirst: jest.Mock } };
};

function lockedOrganizationSelect() {
  return {
    from: jest
      .fn()
      .mockReturnValue({
        where: jest
          .fn()
          .mockReturnValue({
            for: jest.fn().mockResolvedValue([{ id: "org-1" }]),
          }),
      }),
  };
}

const planFixture = {
  id: "plan-1",
  plan: "plus" as const,
  maxMonitors: 10,
  minCheckIntervalMinutes: 5,
  playwrightMinutesIncluded: 100,
  k6VuMinutesIncluded: 100,
  aiCreditsIncluded: 10,
  sreInvestigationUnitsIncluded: "10.0000",
  defaultSpendingLimitCents: null,
  runningCapacity: 1,
  queuedCapacity: 10,
  maxTeamMembers: 3,
  maxOrganizations: 1,
  maxProjects: 3,
  maxStatusPages: 1,
  maxStatusPageSubscribers: 500,
  maxOnCallSchedules: 1,
  maxEscalationPolicies: 1,
  maxOnCallCalls: 0,
  customDomains: false,
  dataRetentionDays: 30,
  aggregatedDataRetentionDays: 30,
  jobDataRetentionDays: 30,
  createdAt: new Date("2026-06-01T00:00:00Z"),
  updatedAt: new Date("2026-06-01T00:00:00Z"),
};

describe("SRE investigation billing", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsPolarEnabled.mockReturnValue(true);
    mockDb.query.sreInvestigationRuns.findFirst.mockResolvedValue({ billingTier: "paid", status: "completed", agentType: "investigation" });
    mockSubscriptionService.hasActiveSubscription.mockResolvedValue(true);
    mockSubscriptionService.getOrganizationPlanSafe.mockResolvedValue(
      planFixture,
    );
    mockPolarUsageService.shouldBlockUsage.mockResolvedValue({
      blocked: false,
    });
  });

  it("marks investigations beyond the recovery window as failed", async () => {
    const returning = jest.fn().mockResolvedValue([{ id: "stuck-run" }]);
    const where = jest.fn(() => ({ returning }));
    const set: jest.Mock = jest.fn(() => ({ where }));
    mockDb.update.mockReturnValue({ set });

    await expect(
      failStuckSreInvestigationRuns({ olderThanMinutes: 15 }),
    ).resolves.toEqual({ failed: 1 });

    const payload = set.mock.calls[0]?.[0] as {
      status: string;
      completedAt: unknown;
      durationMs: unknown;
      agentStateSnapshot: { mode?: string };
    };
    expect(payload.status).toBe("failed");
    expect(payload.completedAt).not.toBeInstanceOf(Date);
    expect(payload.agentStateSnapshot).toEqual(
      expect.objectContaining({
        mode: "sre_investigation_recovery",
      }),
    );

    const dialect = new PgDialect();
    expect(dialect.sqlToQuery(sql`${payload.completedAt}`).sql).toContain(
      "now()",
    );
    expect(dialect.sqlToQuery(sql`${payload.durationMs}`).sql).toContain(
      'now() - "sre_investigation_runs"."started_at"',
    );
  });

  it.each([
    { projected: 100, hardStop: true, allowed: true },
    { projected: 101, hardStop: true, allowed: false },
    { projected: 101, hardStop: false, allowed: true },
  ])(
    "checks reservations plus the new run before admission ($projected/$hardStop)",
    async ({ projected, hardStop, allowed }) => {
      const locked = jest
        .fn()
        .mockResolvedValue([
          {
            id: "org-1",
            subscriptionPlan: "plus",
            subscriptionStatus: "active",
          },
        ]);
      const pendingWhere = jest.fn().mockResolvedValue([{ count: 2 }]);
      const tx = {
        insert: jest.fn(),
        select: jest
          .fn()
          .mockReturnValueOnce({
            from: () => ({ where: () => ({ for: locked }) }),
          })
          .mockReturnValueOnce({
            from: () => ({ leftJoin: () => ({ where: pendingWhere }) }),
          }),
      };
      mockDb.transaction.mockImplementation(async (callback) => callback(tx));
      mockPolarUsageService.getSpendingStatus.mockResolvedValue({
        currentSpendingCents: projected,
        limitCents: 100,
        limitEnabled: true,
        hardStopEnabled: hardStop,
        isAtLimit: projected >= 100,
        percentageUsed: projected,
        remainingCents: 0,
      });
      const create = jest.fn().mockResolvedValue("run-1");
      const admission = withSreInvestigationAdmission("org-1", create);
      if (allowed) await expect(admission).resolves.toBe("run-1");
      else
        await expect(admission).rejects.toMatchObject({
          code: "spending_limit",
        });
      expect(locked).toHaveBeenCalledWith("update");
      expect(mockPolarUsageService.getSpendingStatus).toHaveBeenCalledWith(
        "org-1",
        { database: tx, additionalSreUnits: 3 },
      );
      expect(create).toHaveBeenCalledTimes(allowed ? 1 : 0);
    },
  );

  it("does not reserve or check billing for self-hosted admission", async () => {
    mockIsPolarEnabled.mockReturnValue(false);
    const create = jest.fn().mockResolvedValue("run-1");
    await expect(withSreInvestigationAdmission("org-1", create)).resolves.toBe(
      "run-1",
    );
    expect(create).toHaveBeenCalledWith(db, "paid");
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  it("admits only one of two competing runs when one charge remains (transaction simulation)", async () => {
    let reservations = 0;
    let tail = Promise.resolve();
    mockDb.transaction.mockImplementation(async (callback) => {
      let release: (() => void) | undefined;
      const tx = {
        insert: jest.fn(),
        select: jest.fn((fields) =>
          fields
            ? {
                from: () => ({
                  leftJoin: () => ({
                    where: async () => [{ count: reservations }],
                  }),
                }),
              }
            : {
                from: () => ({
                  where: () => ({
                    for: async () => {
                      const previous = tail;
                      tail = new Promise<void>((resolve) => {
                        release = resolve;
                      });
                      await previous;
                      return [
                        {
                          id: "org-1",
                          subscriptionPlan: "plus",
                          subscriptionStatus: "active",
                        },
                      ];
                    },
                  }),
                }),
              },
        ),
      };
      try {
        return await callback(tx);
      } finally {
        release?.();
      }
    });
    mockPolarUsageService.getSpendingStatus.mockImplementation(
      async (_org, projection) => ({
        currentSpendingCents: (projection?.additionalSreUnits ?? 0) * 50,
        limitCents: 50,
        limitEnabled: true,
        hardStopEnabled: true,
        isAtLimit: false,
        percentageUsed: 0,
        remainingCents: 50,
      }),
    );
    const create = jest.fn(async () => {
      reservations += 1;
      return "run-1";
    });
    const outcomes = await Promise.allSettled([
      withSreInvestigationAdmission("org-1", create),
      withSreInvestigationAdmission("org-1", create),
    ]);
    expect(outcomes.map((result) => result.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("skips billing in self-hosted mode", async () => {
    mockIsPolarEnabled.mockReturnValue(false);

    await expect(assertCanStartSreInvestigation("org-1")).resolves.toEqual({
      billable: false,
    });
    await expect(
      consumeSreInvestigationCredit({
        organizationId: "org-1",
        projectId: "project-1",
        userId: "user-1",
        incidentId: "incident-1",
        investigationRunId: "run-1",
        useLiveConnectors: false,
      }),
    ).resolves.toEqual({ billed: false });
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  it("blocks when subscription is inactive", async () => {
    mockSubscriptionService.hasActiveSubscription.mockResolvedValue(false);

    await expect(assertCanStartSreInvestigation("org-1")).rejects.toMatchObject(
      {
        code: "subscription_required",
      } satisfies Partial<SreInvestigationBillingError>,
    );
  });

  describe("triage admission", () => {
    const create = jest.fn(async (_database: unknown, tier: string) => tier);
    beforeEach(() => {
      create.mockClear();
      mockSubscriptionService.hasActiveSubscription.mockResolvedValue(false);
      mockDb.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => callback(lockedTx()));
    });
    afterEach(() => jest.mocked(getActiveTrial).mockResolvedValue(undefined));

    function lockedTx() {
      return { select: jest.fn(() => ({ from: () => ({ where: () => ({ for: async () => [{ id: "org-1" }] }) }) })) };
    }

    it("creates the run under the trial tier, inside the lock, until the triage runs are used", async () => {
      jest.mocked(getActiveTrial).mockResolvedValue({ expiresAt: new Date(Date.now() + 86_400_000), trialStartedAt: new Date() } as never);
      await expect(withSreTriageAdmission("org-1", create)).resolves.toBe("trial");
      expect(mockDb.transaction).toHaveBeenCalledTimes(1);
      jest.mocked(countTrialTriageRuns).mockResolvedValueOnce(20);
      await expect(withSreTriageAdmission("org-1", create)).rejects.toMatchObject({ code: "trial_limit" });
      expect(create).toHaveBeenCalledTimes(1);
    });

    it("refuses an organization with no subscription and no active trial instead of letting it triage for free", async () => {
      jest.mocked(getActiveTrial).mockResolvedValue(undefined);
      await expect(withSreTriageAdmission("org-1", create)).rejects.toMatchObject({ code: "subscription_required" });
      expect(create).not.toHaveBeenCalled();
    });

    it("lets a subscriber through as paid without taking the lock", async () => {
      mockSubscriptionService.hasActiveSubscription.mockResolvedValue(true);
      await expect(withSreTriageAdmission("org-1", create)).resolves.toBe("paid");
      expect(mockDb.transaction).not.toHaveBeenCalled();
    });
  });

  describe("during a trial", () => {
    const trial = {
      expiresAt: new Date(Date.now() + 86_400_000),
      sreInvestigationUnits: 5,
    };
    const startedInvestigations = (count: number) => {
      jest.mocked(countTrialInvestigations).mockResolvedValue(count);
    };
    beforeEach(() => {
      mockSubscriptionService.hasActiveSubscription.mockResolvedValue(false);
      jest.mocked(getActiveTrial).mockResolvedValue(trial as never);
      mockDb.query.sreInvestigationRuns.findFirst.mockResolvedValue({ billingTier: "trial", status: "completed", agentType: "investigation" });
    });
    afterEach(() => jest.mocked(getActiveTrial).mockResolvedValue(undefined));

    it("admits an investigation within the allowance without billing", async () => {
      startedInvestigations(4);
      await expect(assertCanStartSreInvestigation("org-1")).resolves.toEqual({
        billable: false,
      });
      expect(mockPolarUsageService.shouldBlockUsage).not.toHaveBeenCalled();
    });

    it("stops at the allowance with a trial-specific code", async () => {
      startedInvestigations(5);
      await expect(
        assertCanStartSreInvestigation("org-1"),
      ).rejects.toMatchObject({ code: "trial_limit" });
    });

    it("never bills a trial investigation", async () => {
      await expect(
        consumeSreInvestigationCredit({
          organizationId: "org-1",
          projectId: "p",
          userId: null,
          incidentId: "i",
          investigationRunId: "r",
          useLiveConnectors: false,
        }),
      ).resolves.toEqual({ billed: false });
      expect(mockDb.transaction).not.toHaveBeenCalled();
    });

    it("reports usage as investigations started with no overage", async () => {
      mockDb.query.organization.findFirst.mockResolvedValue({
        sreInvestigationUnitsUsed: "0",
      });
      mockSubscriptionService.getOrganizationPlanSafe.mockResolvedValue({
        sreInvestigationUnitsIncluded: "5",
      } as never);
      startedInvestigations(3);
      await expect(getSreInvestigationUsage("org-1")).resolves.toEqual({
        used: 3,
        included: 5,
        overage: 0,
      });
    });

    it("rechecks the allowance under the organization lock when admitting a run", async () => {
      // One slot is free when the request is first checked, but a concurrent
      // start takes it before the locked recheck.
      jest
        .mocked(countTrialInvestigations)
        .mockResolvedValueOnce(4)
        .mockResolvedValueOnce(5);
      const tx = {
        select: jest.fn(() => ({
          from: jest.fn(() => ({
            where: jest.fn(() => ({
              for: jest.fn().mockResolvedValue([{ id: "org-1" }]),
            })),
          })),
        })),
      };
      mockDb.transaction.mockImplementation(
        async (callback: (tx: unknown) => unknown) => callback(tx),
      );
      const createRun = jest.fn();
      await expect(
        withSreInvestigationAdmission("org-1", createRun),
      ).rejects.toMatchObject({ code: "trial_limit" });
      expect(createRun).not.toHaveBeenCalled();
    });

    it("creates the run inside the lock while the allowance is free, and never touches billing", async () => {
      jest.mocked(countTrialInvestigations).mockResolvedValue(1);
      const tx = {
        select: jest.fn(() => ({
          from: jest.fn(() => ({
            where: jest.fn(() => ({
              for: jest.fn().mockResolvedValue([{ id: "org-1" }]),
            })),
          })),
        })),
      };
      mockDb.transaction.mockImplementation(
        async (callback: (tx: unknown) => unknown) => callback(tx),
      );
      const createRun = jest.fn().mockResolvedValue("run");
      await expect(
        withSreInvestigationAdmission("org-1", createRun),
      ).resolves.toBe("run");
      expect(createRun).toHaveBeenCalledWith(tx, "trial");
      expect(mockPolarUsageService.getSpendingStatus).not.toHaveBeenCalled();
    });
  });

  it("blocks when the organization hard spending limit is reached", async () => {
    mockPolarUsageService.shouldBlockUsage.mockResolvedValue({
      blocked: true,
      reason: "Monthly spending limit reached",
    });

    await expect(assertCanStartSreInvestigation("org-1")).rejects.toMatchObject(
      {
        message: "Monthly spending limit reached",
        code: "spending_limit",
      } satisfies Partial<SreInvestigationBillingError>,
    );

    expect(mockSubscriptionService.hasActiveSubscription).toHaveBeenCalledWith(
      "org-1",
    );
    expect(mockPolarUsageService.shouldBlockUsage).toHaveBeenCalledWith(
      "org-1",
    );
  });

  it("records usage event and increments organization counter", async () => {
    const updateWhere = jest.fn().mockResolvedValue([]);
    const updateSet = jest.fn(() => ({ where: updateWhere }));
    const insertReturning = jest.fn().mockResolvedValue([{ id: "event-1" }]);
    const insertValues = jest.fn(() => ({ returning: insertReturning }));
    const tx = {
      select: jest.fn(lockedOrganizationSelect),
      execute: jest.fn().mockResolvedValue([]),
      query: {
        organization: {
          findFirst: jest.fn().mockResolvedValue({
            id: "org-1",
            usagePeriodStart: new Date("2026-06-01T00:00:00Z"),
            usagePeriodEnd: new Date("2026-07-01T00:00:00Z"),
          }),
        },
        usageEvents: {
          findFirst: jest.fn().mockResolvedValue(null),
        },
      },
      update: jest.fn(() => ({ set: updateSet })),
      insert: jest.fn(() => ({ values: insertValues })),
    };
    mockDb.transaction.mockImplementation(
      async (callback: (transaction: typeof tx) => Promise<unknown>) =>
        callback(tx),
    );

    await expect(
      consumeSreInvestigationCredit({
        organizationId: "org-1",
        projectId: "project-1",
        userId: "user-1",
        incidentId: "incident-1",
        investigationRunId: "run-1",
        useLiveConnectors: true,
      }),
    ).resolves.toEqual({
      billed: true,
      usageEventId: "event-1",
      duplicate: false,
    });

    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({ sreInvestigationUnitsUsed: expect.anything() }),
    );
    expect(insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "sre_investigation",
        eventName: "sre_investigations",
        units: "1.0000",
        unitType: "investigation_units",
        metadata: expect.objectContaining({
          investigationRunId: "run-1",
          useLiveConnectors: true,
        }),
      }),
    );
  });

  it("does not charge the same investigation run twice", async () => {
    const tx = {
      execute: jest.fn().mockResolvedValue([]),
      query: {
        usageEvents: {
          findFirst: jest.fn().mockResolvedValue({ id: "event-existing" }),
        },
        organization: { findFirst: jest.fn() },
      },
      update: jest.fn(),
      insert: jest.fn(),
    };
    mockDb.transaction.mockImplementation(
      async (callback: (transaction: typeof tx) => Promise<unknown>) =>
        callback(tx),
    );

    await expect(
      consumeSreInvestigationCredit({
        organizationId: "org-1",
        projectId: "project-1",
        userId: "user-1",
        incidentId: "incident-1",
        investigationRunId: "run-1",
        useLiveConnectors: false,
      }),
    ).resolves.toEqual({
      billed: true,
      usageEventId: "event-existing",
      duplicate: true,
    });

    expect(tx.update).not.toHaveBeenCalled();
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it("never charges a trial-admitted investigation after an upgrade", async () => {
    mockDb.query.sreInvestigationRuns.findFirst.mockResolvedValue({ billingTier: "trial", status: "completed", agentType: "investigation" });
    await expect(consumeSreInvestigationCredit({ organizationId: "org-1", projectId: "p", userId: null,
      incidentId: "i", investigationRunId: "r", useLiveConnectors: false })).resolves.toEqual({ billed: false });
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  it("settles a paid-admitted investigation even after revocation with an unexpired trial", async () => {
    mockSubscriptionService.hasActiveSubscription.mockResolvedValue(false);
    jest.mocked(getActiveTrial).mockResolvedValueOnce({ expiresAt: new Date(Date.now() + 86400000) } as never);
    const tx = { execute: jest.fn(), query: { usageEvents: { findFirst: jest.fn().mockResolvedValue({ id: "already-billed" }) } } };
    mockDb.transaction.mockImplementation(async (callback) => callback(tx));
    await expect(consumeSreInvestigationCredit({ organizationId: "org-1", projectId: "p", userId: null,
      incidentId: "i", investigationRunId: "r", useLiveConnectors: false })).resolves.toMatchObject({ billed: true, duplicate: true });
    expect(mockDb.query.sreInvestigationRuns.findFirst).toHaveBeenCalled();
  });

  it.each([null, { billingTier: "paid", status: "failed", agentType: "investigation" },
    { billingTier: "paid", status: "completed", agentType: "triage" }])("refuses settlement without a completed full investigation: %p", async (run) => {
    mockDb.query.sreInvestigationRuns.findFirst.mockResolvedValue(run);
    await expect(consumeSreInvestigationCredit({ organizationId: "org-1", projectId: "p", userId: null,
      incidentId: "i", investigationRunId: "r", useLiveConnectors: false })).rejects.toThrow("completed full investigation");
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  it("returns current usage against plan allowance", async () => {
    mockDb.query.organization.findFirst.mockResolvedValue({
      sreInvestigationUnitsUsed: "12.0000",
    });

    await expect(getSreInvestigationUsage("org-1")).resolves.toEqual({
      used: 12,
      included: 10,
      overage: 2,
    });
  });

  it("reconciles only full investigations and preserves live-connector metadata", async () => {
    const candidateQuery = {
      from: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([
        {
          id: "run-investigation",
          organizationId: "org-1",
          projectId: "project-1",
          incidentId: "incident-1",
          userId: "user-1",
          agentType: "investigation",
          promptInput: { liveConnectorsEnabled: true },
        },
        {
          id: "run-triage",
          organizationId: "org-1",
          projectId: "project-1",
          incidentId: "incident-1",
          userId: "user-1",
          agentType: "triage",
          promptInput: { mode: "sre_triage_api" },
        },
      ]),
    };
    mockDb.select.mockReturnValue(candidateQuery);

    const updateWhere = jest.fn().mockResolvedValue([]);
    const updateSet = jest.fn(() => ({ where: updateWhere }));
    const insertReturning = jest.fn().mockResolvedValue([{ id: "event-1" }]);
    const insertValues = jest.fn(() => ({ returning: insertReturning }));
    const tx = {
      execute: jest.fn().mockResolvedValue([]),
      query: {
        organization: {
          findFirst: jest.fn().mockResolvedValue({
            id: "org-1",
            usagePeriodStart: new Date("2026-06-01T00:00:00Z"),
            usagePeriodEnd: new Date("2026-07-01T00:00:00Z"),
          }),
        },
        usageEvents: { findFirst: jest.fn().mockResolvedValue(null) },
      },
      select: jest.fn(lockedOrganizationSelect),
      update: jest.fn(() => ({ set: updateSet })),
      insert: jest.fn(() => ({ values: insertValues })),
    };
    mockDb.transaction.mockImplementation(
      async (callback: (transaction: typeof tx) => Promise<unknown>) =>
        callback(tx),
    );

    await expect(reconcileUnbilledSreInvestigations()).resolves.toEqual({
      processed: 1,
      failed: 0,
    });

    const joinPredicate = candidateQuery.leftJoin.mock.calls[0]?.[1];
    const compiledJoinPredicate = new PgDialect().sqlToQuery(
      sql`${joinPredicate}`,
    ).sql;
    expect(compiledJoinPredicate).toContain(
      `->>'investigationRunId' = CAST("sre_investigation_runs"."id" AS text)`,
    );

    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          investigationRunId: "run-investigation",
          useLiveConnectors: true,
        }),
      }),
    );
  });
});
