import { Logger } from '@nestjs/common';
import { type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { organization } from '../../db/schema/organization';
import { FREE_PLAN_NOT_INCLUDED } from './billing-check-reasons';
import { renewedPeriod, UsageTrackerService } from './usage-tracker.service';

// Cloud sync requires an explicit Polar server; there is no default.
process.env.POLAR_SERVER = 'sandbox';

// Settlement fires a background Polar sync. Without a stub it opens a real socket to the sandbox
// API, which can still be in flight when the Jest worker finishes (an intermittent open handle).
let fetchSpy: jest.SpyInstance;
beforeEach(() => {
  fetchSpy = jest
    .spyOn(global, 'fetch')
    .mockRejectedValue(new Error('network disabled in unit tests'));
});
afterEach(() => fetchSpy.mockRestore());

describe('UsageTrackerService ledger settlement', () => {
  const originalSelfHosted = process.env.SELF_HOSTED;
  const originalToken = process.env.POLAR_ACCESS_TOKEN;
  afterEach(() => {
    if (originalSelfHosted === undefined) delete process.env.SELF_HOSTED;
    else process.env.SELF_HOSTED = originalSelfHosted;
    if (originalToken === undefined) delete process.env.POLAR_ACCESS_TOKEN;
    else process.env.POLAR_ACCESS_TOKEN = originalToken;
  });

  function fixture(existing = false, failInsert = false) {
    process.env.SELF_HOSTED = 'false';
    process.env.POLAR_ACCESS_TOKEN = 'test-token';
    const now = new Date();
    const periodStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
    );
    const periodEnd = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
    );
    const insertValues = jest.fn().mockReturnValue({
      returning: jest.fn().mockImplementation(async () => {
        if (failInsert) throw new Error('ledger unavailable');
        return [{ id: 'event-1', billingPeriodEnd: periodEnd }];
      }),
    });
    const updateSet = jest
      .fn()
      .mockReturnValue({ where: jest.fn().mockResolvedValue(undefined) });
    const tx = {
      select: jest.fn(() => ({
        from: () => ({
          where: () => ({
            for: async () => [
              {
                id: 'org-1',
                usagePeriodStart: periodStart,
                usagePeriodEnd: periodEnd,
              },
            ],
          }),
        }),
      })),
      query: {
        usageEvents: {
          findFirst: jest
            .fn()
            .mockResolvedValue(existing ? { id: 'event-1' } : null),
        },
      },
      update: jest.fn(() => ({ set: updateSet })),
      insert: jest.fn(() => ({ values: insertValues })),
    };
    const database = {
      execute: jest.fn().mockResolvedValue([]),
      transaction: jest.fn(
        async (callback: (value: typeof tx) => Promise<unknown>) =>
          callback(tx),
      ),
      query: {
        organization: { findFirst: jest.fn().mockResolvedValue(null) },
        executionEntitlements: { findFirst: jest.fn().mockResolvedValue(null) },
        executionReservations: {
          findFirst: jest.fn().mockResolvedValue(undefined),
        },
        executionUsageReceipts: {
          findFirst: jest.fn().mockResolvedValue(null),
        },
      },
    };
    return {
      database,
      tx,
      insertValues,
      periodStart,
      periodEnd,
      service: new UsageTrackerService(database as never),
    };
  }

  it.each([0, -1, Number.NaN])(
    'persists the result without a receipt when billable duration is %s',
    async (durationMs) => {
      const f = fixture();
      const persistResult = jest.fn().mockResolvedValue(undefined);
      await f.service.completeRunWithUsage(
        {
          organizationId: 'org-1',
          runId: 'run-1',
          eventType: 'playwright_execution',
          durationMs,
        },
        persistResult,
      );
      expect(persistResult).toHaveBeenCalledTimes(1);
      expect(f.tx.insert).not.toHaveBeenCalled();
      expect(f.tx.select).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      'a trial run is not billed even though the organization has since subscribed',
      'trial',
      true,
    ],
    [
      'a paid run is still billed even though a trial row lingers',
      'paid',
      false,
    ],
  ])(
    'settles by the tier the run was admitted under: %s',
    async (_label, tier, skipped) => {
      const f = fixture();
      f.database.query.executionReservations.findFirst.mockResolvedValue({
        tier,
      });
      // Today the organization has paid access and a lingering trial row.
      f.database.query.executionEntitlements.findFirst.mockResolvedValue({
        expiresAt: new Date(Date.now() + 60_000),
      });
      f.database.query.organization.findFirst.mockResolvedValue({
        id: 'org-1',
        polarCustomerId: 'cus',
        subscriptionPlan: 'plus',
        subscriptionStatus: 'active',
        subscriptionEndsAt: null,
      });
      await f.service.trackPlaywrightExecution('org-1', 61000, {
        runId: 'run-1',
      });
      expect(f.database.transaction).toHaveBeenCalledTimes(skipped ? 0 : 1);
    },
  );

  it('reads fractional database counters as numbers without truncation', () => {
    expect(
      organization.playwrightMinutesUsed.mapFromDriverValue('3598.5600'),
    ).toBe(3598.56);
  });

  it('commits rounded usage and the matching billing-period ledger in one transaction', async () => {
    const f = fixture();
    await f.service.trackPlaywrightExecution('org-1', 61000, {
      runId: 'run-1',
    });
    expect(f.database.transaction).toHaveBeenCalledTimes(1);
    expect(f.tx.update).toHaveBeenCalledTimes(1);
    expect(f.insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        units: '1.0167',
        billingPeriodStart: f.periodStart,
        billingPeriodEnd: f.periodEnd,
        metadata: { runId: 'run-1' },
      }),
    );
  });

  it.each([
    [5000, '0.0833'],
    [60000, '1'],
    [0, '0'],
  ])(
    'records %i milliseconds without a whole-minute minimum',
    async (duration, units) => {
      const f = fixture();
      await f.service.trackMonitorExecution('org-1', duration, {
        runId: 'run-1',
      });
      expect(f.insertValues).toHaveBeenCalledWith(
        expect.objectContaining({ units }),
      );
    },
  );

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
    'does not record invalid duration %s',
    async (duration) => {
      const f = fixture();
      await f.service.trackPlaywrightExecution('org-1', duration);
      expect(f.database.transaction).not.toHaveBeenCalled();
    },
  );

  it('does not increment or insert again for an already recorded run', async () => {
    const f = fixture(true);
    await f.service.trackK6Execution('org-1', 10, 60000, { runId: 'run-1' });
    expect(f.tx.update).not.toHaveBeenCalled();
    expect(f.tx.insert).not.toHaveBeenCalled();
    expect(f.database.query.organization.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    [-1, -60000],
    [-1, 60000],
    [1, -60000],
    [Number.NaN, 60000],
    [1, Number.POSITIVE_INFINITY],
  ])('rejects invalid K6 inputs (%s VUs, %s ms)', async (vus, duration) => {
    const f = fixture();
    await f.service.trackK6Execution('org-1', vus, duration, {
      runId: 'run-1',
    });
    expect(f.database.transaction).not.toHaveBeenCalled();
  });

  it.each(['true', '1'])(
    'does not create billable events in SELF_HOSTED=%s',
    async (mode) => {
      const f = fixture();
      process.env.SELF_HOSTED = mode;
      await f.service.trackPlaywrightExecution('org-1', 60000, {
        runId: 'run-1',
      });
      expect(f.tx.update).toHaveBeenCalledTimes(1);
      expect(f.tx.insert).not.toHaveBeenCalled();
      expect(f.database.query.organization.findFirst).not.toHaveBeenCalled();
    },
  );

  it('rejects the transaction on ledger failure without attempting Polar sync', async () => {
    const f = fixture(false, true);
    await f.service.trackPlaywrightExecution('org-1', 60000, {
      runId: 'run-1',
    });
    await expect(f.database.transaction.mock.results[0].value).rejects.toThrow(
      'ledger unavailable',
    );
    expect(f.database.query.organization.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    [{ inserted: 1, duplicates: 0 }, true],
    [{ inserted: 0, duplicates: 1 }, true],
    [{ inserted: 1 }, true],
    [null, false],
    ['ok', false],
    [true, false],
    [[], false],
    [Object.assign([], { inserted: 1, duplicates: 0 }), false],
    [{ inserted: 0.5, duplicates: 0.5 }, false],
    [{ inserted: -1, duplicates: 2 }, false],
    [{ inserted: '1' }, false],
    [{ inserted: 0, duplicates: 0 }, false],
    [{ inserted: 1, duplicates: -1 }, false],
  ])(
    'settles Polar acknowledgement %j (accepted: %s) with the pinned header',
    async (acknowledgement, accepted) => {
      const f = fixture();
      f.database.query.organization.findFirst.mockResolvedValue({
        polarCustomerId: 'polar-cust-1',
      });
      const settled = new Promise<string>((resolve) => {
        f.database.execute.mockImplementation(async (query: SQL) => {
          const text = new PgDialect().sqlToQuery(query).sql;
          if (text.includes('SET last_sync_attempt = $1')) {
            // Recorded before the send, so a send straddling a period close reads as tried in that period.
            sendStartRecordedBeforeFetch = fetchMock.mock.calls.length === 0;
            return [];
          }
          resolve(text);
          return [];
        });
      });

      let sendStartRecordedBeforeFetch = false;
      const originalFetch = global.fetch;
      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: jest.fn().mockResolvedValue(''),
        json: jest.fn().mockResolvedValue(acknowledgement),
      });
      global.fetch = fetchMock as never;

      try {
        await f.service.trackPlaywrightExecution('org-1', 60000, {
          runId: 'run-polar-version',
        });
        const settlementSql = await settled;
        expect(sendStartRecordedBeforeFetch).toBe(true);
        if (accepted) {
          expect(settlementSql).toContain('SET synced_to_polar = true');
        } else {
          expect(settlementSql).toContain(
            'SET sync_attempts = sync_attempts + 1',
          );
          expect(settlementSql).not.toContain('synced_to_polar = true');
        }

        expect(fetchMock).toHaveBeenCalledWith(
          expect.stringContaining('/v1/events/ingest'),
          expect.objectContaining({
            headers: expect.objectContaining({
              'Polar-Version': '2026-10',
            }),
          }),
        );
      } finally {
        global.fetch = originalFetch;
      }
    },
  );

  it.each([undefined, '', 'staging'])(
    'does not call Polar and records a failed attempt when POLAR_SERVER is %j',
    async (server) => {
      const f = fixture();
      f.database.query.organization.findFirst.mockResolvedValue({
        polarCustomerId: 'polar-cust-1',
      });
      const settled = new Promise<string>((resolve) => {
        f.database.execute.mockImplementation(async (query: SQL) => {
          resolve(new PgDialect().sqlToQuery(query).sql);
          return [];
        });
      });
      const originalFetch = global.fetch;
      const fetchMock = jest.fn();
      global.fetch = fetchMock as never;
      const original = process.env.POLAR_SERVER;
      if (server === undefined) delete process.env.POLAR_SERVER;
      else process.env.POLAR_SERVER = server;
      try {
        await f.service.trackPlaywrightExecution('org-1', 60000, {
          runId: 'run-no-server',
        });
        expect(await settled).toContain(
          'SET sync_attempts = sync_attempts + 1',
        );
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        global.fetch = originalFetch;
        process.env.POLAR_SERVER = original;
      }
    },
  );

  it('stores only the HTTP status when Polar rejects the event, never the response body', async () => {
    const f = fixture();
    f.database.query.organization.findFirst.mockResolvedValue({
      polarCustomerId: 'polar-cust-1',
    });
    const settled = new Promise<unknown[]>((resolve) => {
      f.database.execute.mockImplementation(async (query: SQL) => {
        const built = new PgDialect().sqlToQuery(query);
        // Skip the send-start record written before the request.
        if (!built.sql.includes('SET last_sync_attempt = $1'))
          resolve(built.params);
        return [];
      });
    });
    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 422,
      text: jest
        .fn()
        .mockResolvedValue('{"detail":"customer jane@example.com"}'),
    }) as never;
    try {
      await f.service.trackPlaywrightExecution('org-1', 60000, {
        runId: 'run-rejected',
      });
      const params = await settled;
      expect(params).toContain('Polar API error (422)');
      expect(JSON.stringify(params)).not.toContain('jane@example.com');
    } finally {
      global.fetch = originalFetch;
    }
  });
});

describe('UsageTrackerService execution blocking', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalSelfHosted = process.env.SELF_HOSTED;
  const originalPolarAccessToken = process.env.POLAR_ACCESS_TOKEN;

  function admissionFixture() {
    process.env.SELF_HOSTED = 'false';
    process.env.POLAR_ACCESS_TOKEN = 'test-token';
    const org = {
      polarCustomerId: 'customer-1',
      subscriptionPlan: 'plus',
      subscriptionStatus: 'active',
      subscriptionEndsAt: new Date(Date.now() + 60_000),
      playwrightMinutesUsed: 3000,
      k6VuMinutesUsed: 20000,
      sreInvestigationUnitsUsed: '27',
    };
    const query = {
      organization: { findFirst: jest.fn().mockResolvedValue(org) },
      executionEntitlements: { findFirst: jest.fn().mockResolvedValue(null) },
      executionReservations: {
        findFirst: jest.fn().mockResolvedValue(undefined),
      },
      billingSettings: {
        findFirst: jest.fn().mockResolvedValue({
          spendingLimitSource: 'custom',
          enableSpendingLimit: true,
          hardStopOnLimit: true,
          monthlySpendingLimitCents: 100,
        }),
      },
      planLimits: {
        findFirst: jest.fn().mockResolvedValue({
          playwrightMinutesIncluded: 3000,
          k6VuMinutesIncluded: 20000,
          sreInvestigationUnitsIncluded: '25',
        }),
      },
      overagePricing: {
        findFirst: jest.fn().mockResolvedValue({
          playwrightMinutePriceCents: 3,
          k6VuMinutePriceCents: 1,
          sreInvestigationUnitPriceCents: 50,
        }),
      },
    };
    const execute = jest.fn(async () => {
      const settings = (await query.billingSettings.findFirst()) as
        { spendingLimitSource?: string } | undefined;
      const plan = (await query.planLimits.findFirst()) as
        { defaultSpendingLimitCents?: number | null } | undefined;
      return [
        {
          source: settings?.spendingLimitSource ?? null,
          default_cents: plan?.defaultSpendingLimitCents ?? null,
        },
      ];
    });
    return {
      org,
      query,
      execute,
      service: new UsageTrackerService({ query, execute } as never),
    };
  }

  it.each(['true', '1', 'True', 'TRUE', ' true '])(
    'never blocks a run in SELF_HOSTED=%p',
    async (mode) => {
      const { service } = admissionFixture();
      process.env.SELF_HOSTED = mode;
      await expect(service.shouldBlockExecution('org-1')).resolves.toEqual({
        blocked: false,
      });
    },
  );

  it('enforces the current monitor quota deterministically and resumes on upgrade', async () => {
    const f = admissionFixture();
    const limit = jest.fn().mockResolvedValue([{ id: 'oldest-monitor' }]);
    const query = {
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit,
    };
    const db = { query: f.query, select: jest.fn().mockReturnValue(query) };
    f.query.planLimits.findFirst.mockResolvedValue({ maxMonitors: 1 });
    const service = new UsageTrackerService(db as never);
    expect(
      await service.shouldBlockExecution('org-1', {
        monitorId: 'new-monitor',
        checkSpendingLimit: false,
      }),
    ).toMatchObject({ blocked: true });
    expect(query.orderBy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
    );
    f.query.planLimits.findFirst.mockResolvedValue({ maxMonitors: 2 });
    limit.mockResolvedValue([{ id: 'oldest-monitor' }, { id: 'new-monitor' }]);
    expect(
      await service.shouldBlockExecution('org-1', {
        monitorId: 'new-monitor',
        checkSpendingLimit: false,
      }),
    ).toEqual({ blocked: false });
    expect(limit).toHaveBeenLastCalledWith(2);
  });

  it('includes SRE investigation overage in the execution spending cap', async () => {
    const f = admissionFixture();
    await expect(
      f.service.shouldBlockExecution('org-1'),
    ).resolves.toMatchObject({
      blocked: true,
      reason: expect.stringContaining('Current spending: $1.00'),
    });
    f.org.sreInvestigationUnitsUsed = '26';
    await expect(f.service.shouldBlockExecution('org-1')).resolves.toEqual({
      blocked: false,
    });
  });

  it('applies the plan default cap with hard stop when no custom cap is set', async () => {
    const f = admissionFixture();
    f.query.billingSettings.findFirst.mockResolvedValue(undefined);
    f.query.planLimits.findFirst.mockResolvedValue({
      playwrightMinutesIncluded: 3000,
      k6VuMinutesIncluded: 20000,
      sreInvestigationUnitsIncluded: '25',
      defaultSpendingLimitCents: 100,
    });
    await expect(
      f.service.shouldBlockExecution('org-1'),
    ).resolves.toMatchObject({
      blocked: true,
      reason: expect.stringContaining('$1.00 reached'),
    });
    f.query.planLimits.findFirst.mockResolvedValue({
      playwrightMinutesIncluded: 3000,
      k6VuMinutesIncluded: 20000,
      sreInvestigationUnitsIncluded: '25',
      defaultSpendingLimitCents: 101,
    });
    await expect(f.service.shouldBlockExecution('org-1')).resolves.toEqual({
      blocked: false,
    });
  });

  it('lets an owner turn the cap off', async () => {
    const f = admissionFixture();
    f.query.billingSettings.findFirst.mockResolvedValue({
      spendingLimitSource: 'custom',
      enableSpendingLimit: false,
      hardStopOnLimit: false,
      monthlySpendingLimitCents: null,
    });
    await expect(f.service.shouldBlockExecution('org-1')).resolves.toEqual({
      blocked: false,
    });
  });

  it('keeps the stored cap while migration 0071 is pending, and fails closed on other errors', async () => {
    const f = admissionFixture();
    f.query.billingSettings.findFirst.mockResolvedValue({
      enableSpendingLimit: true,
      hardStopOnLimit: true,
      monthlySpendingLimitCents: 100,
    });
    const warning = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    try {
      f.execute.mockRejectedValueOnce(
        Object.assign(
          new Error('column "spending_limit_source" does not exist'),
          { code: '42703' },
        ),
      );
      await expect(
        f.service.shouldBlockExecution('org-1'),
      ).resolves.toMatchObject({
        blocked: true,
        reason: expect.stringContaining('$1.00 reached'),
      });
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining('Migration 0071 is pending'),
      );
      f.execute.mockRejectedValueOnce(new Error('connection reset'));
      await expect(
        f.service.shouldBlockExecution('org-1'),
      ).resolves.toMatchObject({
        blocked: true,
        reason: expect.stringContaining('Unable to verify'),
      });
    } finally {
      warning.mockRestore();
    }
  });

  it('does not block early at an exact fractional SRE overage boundary', async () => {
    const f = admissionFixture();
    f.org.sreInvestigationUnitsUsed = '26';
    f.query.planLimits.findFirst.mockResolvedValue({
      playwrightMinutesIncluded: 3000,
      k6VuMinutesIncluded: 20000,
      sreInvestigationUnitsIncluded: '25.86',
    });
    f.query.billingSettings.findFirst.mockResolvedValue({
      spendingLimitSource: 'custom',
      enableSpendingLimit: true,
      hardStopOnLimit: true,
      monthlySpendingLimitCents: 8,
    });
    await expect(f.service.shouldBlockExecution('org-1')).resolves.toEqual({
      blocked: false,
    });
  });

  it.each([
    [null, true],
    [0.25, false],
    [0.5, true],
    [0, false],
  ])(
    'uses K6 override %s consistently for spending admission',
    async (override, blocked) => {
      const f = admissionFixture();
      f.org.k6VuMinutesUsed = 20199;
      f.org.sreInvestigationUnitsUsed = '25';
      f.query.overagePricing.findFirst.mockResolvedValue({
        playwrightMinutePriceCents: 3,
        k6VuMinutePriceCents: 1,
        k6VuMinutePriceCentsOverride: override,
        sreInvestigationUnitPriceCents: 50,
      });
      await expect(
        f.service.shouldBlockExecution('org-1'),
      ).resolves.toMatchObject({ blocked });
    },
  );

  it('does not falsely block a custom rate at an exact-cent boundary', async () => {
    const f = admissionFixture();
    f.org.k6VuMinutesUsed = 20400;
    f.org.sreInvestigationUnitsUsed = '25';
    f.query.billingSettings.findFirst.mockResolvedValue({
      spendingLimitSource: 'custom',
      enableSpendingLimit: true,
      hardStopOnLimit: true,
      monthlySpendingLimitCents: 8,
    });
    f.query.overagePricing.findFirst.mockResolvedValue({
      playwrightMinutePriceCents: 3,
      k6VuMinutePriceCents: 1,
      k6VuMinutePriceCentsOverride: 0.0175,
      sreInvestigationUnitPriceCents: 50,
    });
    await expect(f.service.shouldBlockExecution('org-1')).resolves.toEqual({
      blocked: false,
    });
  });

  it('rate-limits migration warnings without caching admission pricing', async () => {
    const f = admissionFixture();
    f.org.sreInvestigationUnitsUsed = '25';
    const missing = Object.assign(
      new Error('column k6_vu_minute_price_cents_override does not exist'),
      { code: '42703' },
    );
    f.query.overagePricing.findFirst.mockImplementation(({ columns }) =>
      columns
        ? Promise.resolve({
            playwrightMinutePriceCents: 3,
            k6VuMinutePriceCents: 1,
            sreInvestigationUnitPriceCents: 50,
          })
        : Promise.reject(missing),
    );
    const warning = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => {});
    try {
      await f.service.shouldBlockExecution('org-1');
      await f.service.shouldBlockExecution('org-1');
      expect(warning).toHaveBeenCalledTimes(1);
      expect(f.query.overagePricing.findFirst).toHaveBeenCalledTimes(4);
    } finally {
      warning.mockRestore();
    }
  });

  it.each(['none', 'canceled'])(
    'rejects queued work after a subscription becomes %s',
    async (status) => {
      const f = admissionFixture();
      f.org.subscriptionStatus = status;
      f.org.subscriptionEndsAt = new Date(Date.now() - 1);
      await expect(
        f.service.shouldBlockExecution('org-1'),
      ).resolves.toMatchObject({
        blocked: true,
        reason: FREE_PLAN_NOT_INCLUDED,
      });
      expect(f.query.billingSettings.findFirst).not.toHaveBeenCalled();
    },
  );

  it('runs only the oldest uptime monitors on the Free plan, never a browser check', async () => {
    const f = admissionFixture();
    f.org.subscriptionStatus = 'none';
    f.query.planLimits.findFirst.mockResolvedValue({ maxMonitors: 3 });
    const limit = jest.fn().mockResolvedValue([{ id: 'oldest' }]);
    const query = {
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit,
    };
    const service = new UsageTrackerService({
      query: f.query,
      select: jest.fn().mockReturnValue(query),
    } as never);
    const check = (monitorId?: string, checkSpendingLimit?: boolean) =>
      service.shouldBlockExecution('org-1', { monitorId, checkSpendingLimit });
    const refused = { blocked: true, reason: FREE_PLAN_NOT_INCLUDED };
    await expect(check('oldest', false)).resolves.toEqual({ blocked: false });
    await expect(check('fourth', false)).resolves.toEqual(refused);
    await expect(check('oldest', true)).resolves.toEqual(refused);
    await expect(check('oldest')).resolves.toEqual(refused);
    await expect(check(undefined, false)).resolves.toEqual(refused);
    expect(limit).toHaveBeenCalledWith(3);
    // Workers can start before the plan row exists.
    f.query.planLimits.findFirst.mockResolvedValue(undefined);
    await expect(check('oldest', false)).resolves.toEqual(refused);
  });

  it('keeps an unconfirmed subscription blocked instead of treating it as Free', async () => {
    const f = admissionFixture();
    f.org.subscriptionPlan = null as never;
    await expect(
      f.service.shouldBlockExecution('org-1', {
        monitorId: 'oldest',
        checkSpendingLimit: false,
      }),
    ).resolves.toEqual({
      blocked: true,
      reason: 'An active subscription is required',
    });
  });

  it.each([false, true])(
    'uses legacy pricing before migration 0025 (wrapped=%s)',
    async (wrapped) => {
      const f = admissionFixture();
      f.org.sreInvestigationUnitsUsed = '25';
      const missing = Object.assign(
        new Error('column "k6_vu_minute_price_cents_override" does not exist'),
        { code: '42703' },
      );
      const error = wrapped
        ? Object.assign(new Error('Failed query'), { cause: missing })
        : missing;
      f.query.overagePricing.findFirst.mockRejectedValueOnce(error);
      await expect(f.service.shouldBlockExecution('org-1')).resolves.toEqual({
        blocked: false,
      });
      expect(f.query.overagePricing.findFirst).toHaveBeenLastCalledWith(
        expect.objectContaining({
          columns: { k6VuMinutePriceCentsOverride: false },
        }),
      );
      // The bridge does not cache the legacy rate after migration finishes.
      f.org.k6VuMinutesUsed = 20199;
      f.query.overagePricing.findFirst.mockResolvedValue({
        playwrightMinutePriceCents: 3,
        k6VuMinutePriceCents: 1,
        k6VuMinutePriceCentsOverride: 0.25,
        sreInvestigationUnitPriceCents: 50,
      });
      await expect(f.service.shouldBlockExecution('org-1')).resolves.toEqual({
        blocked: false,
      });
      expect(f.query.overagePricing.findFirst).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ columns: expect.anything() }),
      );
    },
  );

  it.each([
    Object.assign(new Error('column "other_column" does not exist'), {
      code: '42703',
    }),
    Object.assign(new Error('k6_vu_minute_price_cents_override timeout'), {
      code: '57014',
    }),
  ])('does not bypass admission on unrelated DB errors', async (error) => {
    const f = admissionFixture();
    f.query.overagePricing.findFirst.mockRejectedValue(error);
    await expect(
      f.service.shouldBlockExecution('org-1'),
    ).resolves.toMatchObject({
      blocked: true,
      reason: 'Unable to verify the organization spending limit',
    });
    expect(f.query.overagePricing.findFirst).toHaveBeenCalledTimes(1);
  });

  it.each(['past_due', 'canceled'])(
    'preserves authorized %s grace access',
    async (status) => {
      const f = admissionFixture();
      f.org.subscriptionStatus = status;
      f.org.sreInvestigationUnitsUsed = '25';
      await expect(f.service.shouldBlockExecution('org-1')).resolves.toEqual({
        blocked: false,
      });
    },
  );

  it('authorizes a current execution entitlement without changing standard plan limits', async () => {
    const f = admissionFixture();
    f.org.subscriptionStatus = 'none';
    f.query.executionEntitlements.findFirst.mockResolvedValue({
      expiresAt: new Date(Date.now() + 60000),
    });
    await expect(f.service.shouldBlockExecution('org-1')).resolves.toEqual({
      blocked: false,
    });
    delete process.env.POLAR_ACCESS_TOKEN;
    await expect(f.service.shouldBlockExecution('org-1')).resolves.toEqual({
      blocked: false,
    });
    f.org.subscriptionStatus = 'active';
    await expect(
      f.service.shouldBlockExecution('org-1'),
    ).resolves.toMatchObject({ blocked: true });
  });

  describe('monitors during a trial', () => {
    const trialFixture = (eligibleIds: string[]) => {
      const f = admissionFixture();
      f.org.subscriptionStatus = 'none';
      f.query.executionEntitlements.findFirst.mockResolvedValue({
        expiresAt: new Date(Date.now() + 60000),
        maxMonitors: 5,
      });
      const limit = jest
        .fn()
        .mockResolvedValue(eligibleIds.map((id) => ({ id })));
      const select = {
        from: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        limit,
      };
      const service = new UsageTrackerService({
        query: f.query,
        select: jest.fn().mockReturnValue(select),
      } as never);
      return { f, service, limit, select };
    };

    it.each([
      ['with billing configured', true],
      ['without billing configured', false],
    ])(
      'runs a monitor inside the trial allowance %s',
      async (_label, billing) => {
        const { service } = trialFixture(['m1', 'm2']);
        if (!billing) delete process.env.POLAR_ACCESS_TOKEN;
        await expect(
          service.shouldBlockExecution('org-1', { monitorId: 'm2' }),
        ).resolves.toEqual({ blocked: false });
      },
    );

    it.each([true, false])(
      'skips a monitor beyond the allowance (billing configured: %s)',
      async (billing) => {
        const { service } = trialFixture(['m1', 'm2', 'm3', 'm4', 'm5']);
        if (!billing) delete process.env.POLAR_ACCESS_TOKEN;
        await expect(
          service.shouldBlockExecution('org-1', { monitorId: 'm6' }),
        ).resolves.toEqual({
          blocked: true,
          reason: 'Monitor exceeds the trial monitor allowance',
        });
      },
    );

    it('bounds the allowance by the entitlement, oldest monitors first, ignoring paused ones', async () => {
      const { service, limit, select } = trialFixture(['m1']);
      await service.shouldBlockExecution('org-1', { monitorId: 'm1' });
      expect(limit).toHaveBeenCalledWith(5);
      expect(select.orderBy).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
      );
    });

    it.each([true, false])(
      'holds a browser check once the trial browser allowance is used up, but not an HTTP check (billing configured: %s)',
      async (billing) => {
        const { f, service } = trialFixture(['m1']);
        if (!billing) delete process.env.POLAR_ACCESS_TOKEN;
        f.query.executionEntitlements.findFirst.mockResolvedValue({
          expiresAt: new Date(Date.now() + 60000),
          maxMonitors: 5,
          playwrightBudgetMs: 100000,
          playwrightUsedMs: 98000,
        });
        await expect(
          service.shouldBlockExecution('org-1', {
            monitorId: 'm1',
            checkSpendingLimit: true,
          }),
        ).resolves.toEqual({
          blocked: true,
          reason: 'Trial browser allowance is used up',
        });
        await expect(
          service.shouldBlockExecution('org-1', {
            monitorId: 'm1',
            checkSpendingLimit: false,
          }),
        ).resolves.toEqual({ blocked: false });
      },
    );

    it('does not apply a monitor allowance to on-demand runs', async () => {
      const { service, limit } = trialFixture([]);
      await expect(service.shouldBlockExecution('org-1')).resolves.toEqual({
        blocked: false,
      });
      expect(limit).not.toHaveBeenCalled();
    });

    it('still refuses once the trial has expired', async () => {
      const { f, service } = trialFixture(['m1']);
      f.query.executionEntitlements.findFirst.mockResolvedValue({
        expiresAt: new Date(Date.now() - 1),
        maxMonitors: 5,
      });
      await expect(
        service.shouldBlockExecution('org-1', { monitorId: 'm1' }),
      ).resolves.toMatchObject({ blocked: true });
    });
  });

  it('keeps non-metered probes running at the cap but enforces their subscription', async () => {
    const f = admissionFixture();
    await expect(
      f.service.shouldBlockExecution('org-1', { checkSpendingLimit: false }),
    ).resolves.toEqual({ blocked: false });
    f.org.subscriptionStatus = 'none';
    await expect(
      f.service.shouldBlockExecution('org-1', { checkSpendingLimit: false }),
    ).resolves.toMatchObject({ blocked: true });
  });

  it('denies execution when an enabled cap cannot be calculated', async () => {
    const f = admissionFixture();
    f.query.overagePricing.findFirst.mockResolvedValue(null);
    await expect(
      f.service.shouldBlockExecution('org-1'),
    ).resolves.toMatchObject({
      blocked: true,
      reason: 'Unable to verify the organization spending limit',
    });
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    if (originalSelfHosted === undefined) delete process.env.SELF_HOSTED;
    else process.env.SELF_HOSTED = originalSelfHosted;
    if (originalPolarAccessToken === undefined) {
      delete process.env.POLAR_ACCESS_TOKEN;
    } else {
      process.env.POLAR_ACCESS_TOKEN = originalPolarAccessToken;
    }
  });

  it('fails closed when cloud production billing is not configured', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.SELF_HOSTED;
    delete process.env.POLAR_ACCESS_TOKEN;
    const db = { execute: jest.fn() };
    const service = new UsageTrackerService(db as never);

    await expect(service.shouldBlockExecution('org-1')).resolves.toEqual({
      blocked: true,
      reason: 'Cloud billing enforcement is not configured',
    });
    expect(db.execute).not.toHaveBeenCalled();
  });

  it.each(['true', '1'])(
    'keeps SELF_HOSTED=%s independent of Polar',
    async (mode) => {
      process.env.NODE_ENV = 'production';
      process.env.SELF_HOSTED = mode;
      delete process.env.POLAR_ACCESS_TOKEN;
      const service = new UsageTrackerService({ execute: jest.fn() } as never);

      await expect(service.shouldBlockExecution('org-1')).resolves.toEqual({
        blocked: false,
      });
    },
  );

  it('fails closed when a configured cloud billing check errors', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.SELF_HOSTED;
    process.env.POLAR_ACCESS_TOKEN = 'configured-for-test';
    const service = new UsageTrackerService({
      execute: jest.fn().mockRejectedValue(new Error('database unavailable')),
    } as never);

    await expect(service.shouldBlockExecution('org-1')).resolves.toEqual({
      blocked: true,
      reason: 'Unable to verify the organization spending limit',
    });
  });
});

describe('renewal gap', () => {
  const hour = 3_600_000;
  const renewedAt = new Date('2026-12-10T00:00:00Z');
  const next = {
    usagePeriodStart: renewedAt,
    usagePeriodEnd: new Date('2027-01-10T00:00:00Z'),
  };
  const now = renewedAt.getTime() + hour;

  it('moves a receipt recorded after its stamped period ended into the renewed period', () => {
    const receipt = {
      createdAt: new Date(renewedAt.getTime() + 60_000),
      billingPeriodEnd: renewedAt,
    };
    expect(renewedPeriod(receipt, next, now)).toEqual({
      start: next.usagePeriodStart,
      end: next.usagePeriodEnd,
    });
  });

  it('retries while the renewal has not arrived, then parks it after a day', () => {
    const receipt = {
      createdAt: new Date(renewedAt.getTime() + 60_000),
      billingPeriodEnd: renewedAt,
    };
    const stale = {
      usagePeriodStart: new Date('2026-11-10T00:00:00Z'),
      usagePeriodEnd: renewedAt,
    };
    expect(() => renewedPeriod(receipt, stale, now)).toThrow(
      'Billing renewal not received yet; retrying',
    );
    expect(() =>
      renewedPeriod(receipt, stale, renewedAt.getTime() + 25 * hour),
    ).toThrow(
      'Execution usage billing period closed; manual reconciliation required',
    );
  });

  it('charges a run that started before its period ended in the next period', () => {
    const receipt = {
      createdAt: new Date(renewedAt.getTime() - 60_000),
      billingPeriodEnd: renewedAt,
    };
    expect(renewedPeriod(receipt, next, now)).toEqual({
      start: next.usagePeriodStart,
      end: next.usagePeriodEnd,
    });
  });

  it('holds in-period usage for review when the window changes before its period ends', () => {
    const receipt = {
      createdAt: new Date(renewedAt.getTime() - 60_000),
      billingPeriodEnd: renewedAt,
    };
    expect(() =>
      renewedPeriod(receipt, next, renewedAt.getTime() - 30_000),
    ).toThrow(
      'Execution usage billing period closed; manual reconciliation required',
    );
  });

  it('parks at once, not retries, when no window fits before the stamped period ends', () => {
    const receipt = {
      createdAt: new Date(renewedAt.getTime() - 2 * hour),
      billingPeriodEnd: renewedAt,
    };
    // A new subscription started between the receipt and its stamped end.
    const restarted = {
      usagePeriodStart: new Date(renewedAt.getTime() - hour),
      usagePeriodEnd: new Date('2027-01-09T23:00:00Z'),
    };
    expect(() =>
      renewedPeriod(receipt, restarted, renewedAt.getTime() - 30 * 60_000),
    ).toThrow(
      'Execution usage billing period closed; manual reconciliation required',
    );
  });

  it('moves an in-period receipt into a past-due window that kept its start', () => {
    const receipt = {
      createdAt: new Date(renewedAt.getTime() - 60_000),
      billingPeriodEnd: renewedAt,
    };
    const pastDue = {
      usagePeriodStart: new Date('2026-11-10T00:00:00Z'),
      usagePeriodEnd: next.usagePeriodEnd,
    };
    expect(renewedPeriod(receipt, pastDue, now)).toEqual({
      start: pastDue.usagePeriodStart,
      end: pastDue.usagePeriodEnd,
    });
  });

  it('waits for the renewal, then parks in-period usage a day after its period closed', () => {
    const receipt = {
      createdAt: new Date(renewedAt.getTime() - 60_000),
      billingPeriodEnd: renewedAt,
    };
    const stale = {
      usagePeriodStart: new Date('2026-11-10T00:00:00Z'),
      usagePeriodEnd: renewedAt,
    };
    expect(() => renewedPeriod(receipt, stale, now)).toThrow(
      'Billing renewal not received yet; retrying',
    );
    expect(() =>
      renewedPeriod(receipt, next, renewedAt.getTime() + 25 * hour),
    ).toThrow(
      'Execution usage billing period closed; manual reconciliation required',
    );
  });

  it('leaves a closed or not-yet-renewed event to the scheduler instead of parking it', async () => {
    const execute = jest.fn();
    const findFirst = jest.fn();
    const service = new UsageTrackerService({
      execute,
      query: { organization: { findFirst } },
    } as never);
    const originalToken = process.env.POLAR_ACCESS_TOKEN;
    process.env.POLAR_ACCESS_TOKEN = 'test-token';
    try {
      await (
        service as unknown as {
          syncEventToPolar: (...args: unknown[]) => Promise<void>;
        }
      ).syncEventToPolar(
        'org-1',
        'event-1',
        'playwright_minutes',
        1,
        new Date(),
        new Date(Date.now() - 1000),
      );
    } finally {
      if (originalToken === undefined) delete process.env.POLAR_ACCESS_TOKEN;
      else process.env.POLAR_ACCESS_TOKEN = originalToken;
    }
    expect(execute).not.toHaveBeenCalled();
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('waits for a receipt recorded just now even when the renewal is already a day late', () => {
    const hour = 3_600_000;
    const now = Date.now();
    const receipt = {
      createdAt: new Date(now - 60_000),
      billingPeriodEnd: new Date(now - 30 * hour),
    };
    const notRenewed = {
      usagePeriodStart: new Date(now - 60 * 24 * hour),
      usagePeriodEnd: receipt.billingPeriodEnd,
    };
    expect(() => renewedPeriod(receipt, notRenewed, now)).toThrow(
      'Billing renewal not received yet; retrying',
    );
  });

  it('does not move a receipt into a replacement window that has already ended', () => {
    const hour = 3_600_000;
    const now = Date.now();
    const receipt = {
      createdAt: new Date(now - 3 * hour),
      billingPeriodEnd: new Date(now - 4 * hour),
    };
    const ended = {
      usagePeriodStart: receipt.billingPeriodEnd,
      usagePeriodEnd: new Date(now - hour),
    };
    expect(() => renewedPeriod(receipt, ended, now)).toThrow(
      'Billing renewal not received yet; retrying',
    );
  });

  it.each([
    ['Billing renewal not received yet; retrying', 'retries in a minute'],
    [
      'Execution usage billing period closed; manual reconciliation required',
      'parks it',
    ],
  ])('a receipt failing with "%s" %s', async (error, outcome) => {
    const set = jest.fn(() => ({ where: jest.fn().mockResolvedValue([]) }));
    const service = new UsageTrackerService({
      query: {
        executionUsageReceipts: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'receipt-1',
            organizationId: 'org-1',
            runId: 'run-1',
            eventType: 'playwright_execution',
            units: '1',
            metadata: {},
            settledAt: null,
          }),
        },
      },
      update: jest.fn(() => ({ set })),
    } as never);
    jest
      .spyOn(
        service as unknown as { recordUsageEvent: () => Promise<void> },
        'recordUsageEvent',
      )
      .mockRejectedValue(new Error(error));
    const before = Date.now();
    await (
      service as unknown as {
        settleExecutionReceipt: (id: string) => Promise<void>;
      }
    ).settleExecutionReceipt('receipt-1');
    const { nextAttemptAt } = (
      set.mock.calls[0] as unknown as [{ nextAttemptAt: Date | null }]
    )[0];
    if (outcome === 'parks it') expect(nextAttemptAt).toBeNull();
    else
      expect(nextAttemptAt!.getTime()).toBeGreaterThanOrEqual(before + 60_000);
  });
});
