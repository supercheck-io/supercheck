/**
 * Real-PostgreSQL tests for the order of alerts across cycles: the real closer, evaluator and claims with a
 * fake channel layer. Skipped unless MONITOR_CYCLE_TEST_DATABASE_URL is set (CI sets it).
 */
import postgres = require('postgres');
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from '../db/schema';
import type { DbService } from '../db/db.service';
import { MonitorAlertService } from '../monitor/services/monitor-alert.service';
import type { BillingHoldService } from './billing-hold.service';
import { MonitorCycleService } from './monitor-cycle.service';
import { createTestDatabase, seedMonitor } from './pg-test-database';

jest.mock('../common/notification-provider-crypto', () => ({
  decryptNotificationProviderConfig: jest.fn((config) => config),
}));
jest.setTimeout(120_000);

const url = process.env.MONITOR_CYCLE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('alert order across cycles (PostgreSQL)', () => {
  let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let service: MonitorCycleService;
  let monitorId: string;
  let channelDown = false;
  const sent: string[] = [];
  const triage = {
    enqueueAlertHistoryRows: jest.fn().mockResolvedValue(undefined),
    enqueueSourceRecovery: jest.fn().mockResolvedValue(true),
    enqueueSourceFailure: jest.fn().mockResolvedValue(true),
  };

  beforeAll(async () => {
    testDb = await createTestDatabase(url!);
    ({ client, db } = testDb);
    const dbService = { db } as unknown as DbService;
    const notifications = {
      sendNotificationToMultipleProviders: async (
        providers: Array<{ id: string }>,
        payload: { type: string },
      ) => {
        if (!channelDown) sent.push(...providers.map(() => payload.type));
        const results = providers.map((provider) => ({
          provider,
          success: !channelDown,
        }));
        return {
          success: channelDown ? 0 : results.length,
          failed: channelDown ? results.length : 0,
          results,
        };
      },
    };
    service = new MonitorCycleService(
      dbService,
      new MonitorAlertService(
        dbService,
        { get: () => 'https://app.example.com' } as never,
        notifications as never,
        triage as never,
      ),
      {
        isHeld: async () => ({ blocked: false }),
      } as unknown as BillingHoldService,
    );
  });
  afterAll(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    sent.length = 0;
    channelDown = false;
    let organizationId: string;
    ({ monitorId, organizationId } = await seedMonitor(db, client));
    const [project] = await db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.organizationId, organizationId));
    const [channel] = await db
      .insert(schema.notificationProviders)
      .values({
        organizationId,
        projectId: project.id,
        name: 'PagerDuty',
        type: 'webhook' as const,
        config: { url: 'https://events.example.com/v2/enqueue' } as never,
      })
      .returning();
    await db
      .insert(schema.monitorNotificationSettings)
      .values({ monitorId, notificationProviderId: channel.id });
    await db
      .update(schema.monitors)
      .set({
        config: {
          locationConfig: {
            enabled: true,
            locations: ['eu', 'us'],
            strategy: 'all',
            threshold: 100,
          },
        } as never,
      })
      .where(eq(schema.monitors.id, monitorId));
  });

  /** One check of the monitor with a result from both regions; returns the time to close it at. */
  async function checkOf(
    id: string,
    minute: number,
    isUp: boolean,
    inMaintenance = false,
  ) {
    const at = new Date(Date.UTC(2026, 9, 21, 10, minute));
    await db.insert(schema.monitorCycles).values({
      id,
      monitorId,
      scheduledFor: at,
      deadlineAt: new Date(at.getTime() + 300_000),
      expectedLocations: ['eu', 'us'],
      strategy: 'all',
      threshold: 100,
    });
    await db.insert(schema.monitorResults).values(
      ['eu', 'us'].map((location) => ({
        monitorId,
        location,
        checkedAt: new Date(at.getTime() + 1000),
        status: isUp ? ('up' as const) : ('down' as const),
        isUp,
        inMaintenance,
        executionGroupId: id,
      })),
    );
    return new Date(at.getTime() + 2000);
  }

  /** The same, closed as soon as both answered. */
  async function closeCheck(
    id: string,
    minute: number,
    isUp: boolean,
    inMaintenance = false,
  ) {
    const now = await checkOf(id, minute, isUp, inMaintenance);
    expect(await service.closeCycle(id, now)).toBe('closed');
  }

  const status = async () =>
    (
      await db
        .select()
        .from(schema.monitors)
        .where(eq(schema.monitors.id, monitorId))
    )[0].status;

  const history = async () =>
    (
      await db
        .select()
        .from(schema.alertHistory)
        .where(eq(schema.alertHistory.monitorId, monitorId))
    ).map((row) => `${row.type}:${row.status}`);

  it('does not send "Down" for an outage whose recovery was already sent', async () => {
    await closeCheck('c0', 0, true);
    await service.notifyCycle('c0');

    // 10:01 down, and the channel answers 503: the repair pass owes this alert a retry.
    channelDown = true;
    await closeCheck('c1', 1, false);
    expect(await service.notifyCycle('c1')).toBe(false);
    expect(await history()).toEqual(['monitor_failure:failed']);

    // 10:02 up again, and the channel works: the recovery goes out.
    channelDown = false;
    await closeCheck('c2', 2, true);
    expect(await service.notifyCycle('c2')).toBe(true);
    expect(sent).toEqual(['monitor_recovery']);

    // 10:03 the repair pass reaches the unsent failure of 10:01.
    await service.notifyCycle('c1');
    expect(await status()).toBe('up');
    expect(sent).toEqual(['monitor_recovery']);
  });

  it('sends the retried "Down" while that outage goes on', async () => {
    await closeCheck('d0', 0, true);
    channelDown = true;
    await closeCheck('d1', 1, false);
    expect(await service.notifyCycle('d1')).toBe(false);
    channelDown = false;
    await closeCheck('d2', 2, false);
    expect(await service.notifyCycle('d1')).toBe(true);
    await service.notifyCycle('d2');
    expect(sent).toEqual(['monitor_failure']);
  });

  it('sends only the "Down" of the new outage when the site failed again', async () => {
    await closeCheck('e0', 0, true);
    channelDown = true;
    await closeCheck('e1', 1, false);
    await service.notifyCycle('e1');
    await closeCheck('e2', 2, true);
    channelDown = false;
    await closeCheck('e3', 3, false);
    expect(await service.notifyCycle('e1')).toBe(true);
    expect(sent).toEqual([]);
    await service.notifyCycle('e3');
    expect(sent).toEqual(['monitor_failure']);
  });

  it.each([
    ['still reports', {}, 1],
    ['does not report', { incidentEnabled: false }, 0],
  ])(
    '%s an outage that ended before its first alert was tried to incidents',
    async (_name, alertConfig, signals) => {
      await client`UPDATE monitors SET alert_config = alert_config || ${JSON.stringify({ alertOnRecovery: false, ...alertConfig })}::jsonb WHERE id = ${monitorId}`;
      await closeCheck('h0', 0, true);
      await closeCheck('h1', 1, false);
      await closeCheck('h2', 2, true);
      if (signals) triage.enqueueSourceFailure.mockResolvedValueOnce(false);
      expect(await service.notifyCycle('h1')).toBe(signals === 0);
      if (signals) expect(await service.notifyCycle('h1')).toBe(true);
      expect(sent).toEqual([]);
      expect(triage.enqueueSourceFailure).toHaveBeenCalledTimes(signals * 2);
      if (signals)
        expect(triage.enqueueSourceFailure).toHaveBeenLastCalledWith(
          expect.objectContaining({
            sourceId: monitorId,
            firedAt: '2026-10-21T10:01:01.000Z',
          }),
        );
    },
  );

  it('reports an ended outage to incidents when the sender of its alert died before sending', async () => {
    await closeCheck('i0', 0, true);
    await closeCheck('i1', 1, false);
    const [{ config, projectId }] = await db
      .select()
      .from(schema.monitors)
      .where(eq(schema.monitors.id, monitorId));
    await closeCheck('i2', 2, true);
    await db.insert(schema.alertHistory).values({
      monitorId,
      projectId: projectId!,
      type: 'monitor_failure',
      message: 'down',
      target: 'site',
      targetType: 'monitor',
      provider: 'dead',
      status: 'pending',
      outageKey: (config as { aggregatedAlertState?: { outageKey?: string } })
        .aggregatedAlertState?.outageKey,
      alertOrdinal: 1,
    });
    expect(await service.notifyCycle('i1')).toBe(true);
    expect(sent).toEqual([]);
    expect(triage.enqueueSourceFailure).toHaveBeenCalledTimes(1);
  });

  describe('a monitor with several locations paused during an alerted outage', () => {
    let minute = 0;
    const setStatus = (status: 'paused' | 'pending' | 'down') =>
      db
        .update(schema.monitors)
        .set({
          status,
          enabled: status !== 'paused',
          // The app stamps every status write; worker checks never do.
          updatedAt: new Date(Date.UTC(2026, 9, 21, 10, minute, 30)),
        })
        .where(eq(schema.monitors.id, monitorId));
    const check = async (isUp: boolean, inMaintenance = false) => {
      const id = `p${(minute += 1)}`;
      await closeCheck(id, minute, isUp, inMaintenance);
      await service.notifyCycle(id);
    };

    it('alerts when the site is still down after Resume on the monitor page', async () => {
      await check(true);
      for (let i = 0; i < 20; i++) await check(false);
      expect(sent).toEqual(Array(3).fill('monitor_failure'));
      await setStatus('paused');
      // The page sends the last known result as the status (getResumeStatus), here "down".
      minute += 120;
      await setStatus('down');
      sent.length = 0;
      for (let i = 0; i < 40; i++) await check(false);
      expect(sent).toContain('monitor_failure');
    });

    it('sends the recovery when the site is up after Resume in the monitor list', async () => {
      await check(true);
      await check(false);
      expect(sent).toEqual(['monitor_failure']);
      await setStatus('paused');
      // The list sends "pending" (getResumeStatus without a result), as does the API.
      await setStatus('pending');
      for (let i = 0; i < 5; i++) await check(true);
      expect(sent).toEqual(['monitor_failure', 'monitor_recovery']);
    });

    it.each(['pending', 'down'] as const)(
      'still sends the recovery after one failed check below the threshold, resumed as "%s"',
      async (resumed) => {
        await client`UPDATE monitors SET alert_config = alert_config || '{"failureThreshold": 2}'::jsonb WHERE id = ${monitorId}`;
        await check(true);
        await check(false);
        await check(false);
        expect(sent).toEqual(['monitor_failure']);
        // Also when it happens twice.
        for (let i = 0; i < 2; i++) {
          await setStatus('paused');
          minute += 120;
          await setStatus(resumed);
          await check(false);
        }
        await check(true);
        expect(sent).toEqual(['monitor_failure', 'monitor_recovery']);
      },
    );

    it('still sends the recovery when the check after the resume failed inside a maintenance window', async () => {
      await check(true);
      await check(false);
      await setStatus('paused');
      await setStatus('pending');
      await check(false, true);
      await check(true);
      expect(sent).toEqual(['monitor_failure', 'monitor_recovery']);
    });

    it('sends no recovery after a resume and one failed check when that outage ended while alerts were off', async () => {
      const alerts = (enabled: boolean) =>
        client`UPDATE monitors SET alert_config = alert_config || ${JSON.stringify({ enabled })}::jsonb WHERE id = ${monitorId}`;
      await check(true);
      await check(false);
      await alerts(false);
      await check(true);
      await alerts(true);
      await setStatus('paused');
      await setStatus('pending');
      sent.length = 0;
      await check(false);
      await check(true);
      expect(sent).toEqual([]);
    });

    it('sends no recovery after a resume when alerts were off while the site came back', async () => {
      await check(true);
      await check(false);
      const alerts = (enabled: boolean) =>
        client`UPDATE monitors SET alert_config = alert_config || ${JSON.stringify({ enabled })}::jsonb WHERE id = ${monitorId}`;
      await alerts(false);
      await check(true);
      await alerts(true);
      await setStatus('paused');
      await setStatus('pending');
      sent.length = 0;
      await check(true);
      expect(sent).toEqual([]);
    });

    it('keeps waiting after a resume when a check from before the pause is judged', async () => {
      await check(true);
      await check(false);
      const before = await checkOf('late', (minute += 1), true);
      await setStatus('paused');
      await setStatus('pending');
      sent.length = 0;

      expect(await service.closeCycle('late', before)).toBe('aborted');
      expect(await status()).toBe('pending');
      const rows = await db
        .select()
        .from(schema.monitorResults)
        .where(eq(schema.monitorResults.executionGroupId, 'late'));
      expect(rows.map((row) => row.details)).toEqual([
        { superseded: true },
        { superseded: true },
      ]);

      // The first check made after the resume decides.
      await check(true);
      expect(await status()).toBe('up');
      expect(sent).toEqual(['monitor_recovery']);
    });
  });

  it('judges the first check of a new monitor that was edited meanwhile', async () => {
    await db
      .update(schema.monitors)
      .set({ status: 'pending', updatedAt: new Date(Date.UTC(2026, 9, 22)) })
      .where(eq(schema.monitors.id, monitorId));
    await closeCheck('n1', 1, true);
    expect(await status()).toBe('up');
  });

  describe('the first check of a new monitor with several locations fails', () => {
    beforeEach(() =>
      db
        .update(schema.monitors)
        .set({ status: 'pending' })
        .where(eq(schema.monitors.id, monitorId)),
    );
    const check = async (id: string, minute: number, isUp: boolean) => {
      await closeCheck(id, minute, isUp);
      await service.notifyCycle(id);
    };

    it('sends no "Recovered" when the next one passes: nobody was told it was down', async () => {
      await check('f1', 1, false);
      await check('f2', 2, true);
      expect(sent).toEqual([]);
      // An incident opened another way still learns that the monitor is back.
      expect(triage.enqueueSourceRecovery).toHaveBeenCalledTimes(1);
    });

    it('sends no "Recovered" either when its one location never answered', async () => {
      await db
        .update(schema.monitors)
        .set({ config: null })
        .where(eq(schema.monitors.id, monitorId));
      const at = new Date(Date.UTC(2026, 9, 21, 10, 1));
      const single = {
        monitorId,
        scheduledFor: at,
        deadlineAt: at,
        expectedLocations: ['eu'],
        strategy: 'any' as const,
        threshold: 100,
      };
      await db.insert(schema.monitorCycles).values({ id: 's1', ...single });
      expect(await service.closeCycle('s1', at)).toBe('closed');
      await service.notifyCycle('s1');
      const [row] = await db
        .select()
        .from(schema.monitorResults)
        .where(eq(schema.monitorResults.monitorId, monitorId));
      expect(row.details).toMatchObject({
        synthetic: true,
        maintenanceOnly: true,
      });
    });

    it('alerts when the next one fails too, and then sends the recovery', async () => {
      await check('g1', 1, false);
      await check('g2', 2, false);
      await check('g3', 3, true);
      expect(sent).toEqual(['monitor_failure', 'monitor_recovery']);
    });
  });
});
