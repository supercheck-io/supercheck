/**
 * Real-PostgreSQL tests for the order of alerts across cycles: the real closer, evaluator and claims with a
 * fake channel layer. Skipped unless MONITOR_CYCLE_TEST_DATABASE_URL is set (CI sets it).
 */
import postgres = require('postgres');
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from '../db/schema';
import type { DbService } from '../db/db.service';
import { MonitorEvaluator } from '../monitor/monitor-evaluator';
import { MonitorService } from '../monitor/monitor.service';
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
  /** Stores the results, as a location's worker does. */
  let worker: MonitorService;
  let monitorId: string;
  let channelDown = false;
  let downChannelId = '';
  let locations: string[] = [];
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
        const results = providers.map((provider) => ({
          provider,
          success: !channelDown && provider.id !== downChannelId,
        }));
        const delivered = results.filter((result) => result.success);
        sent.push(...delivered.map(() => payload.type));
        return {
          success: delivered.length,
          failed: results.length - delivered.length,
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
    worker = Object.assign(Object.create(MonitorService.prototype), {
      dbService,
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      evaluator: new MonitorEvaluator(dbService, {} as never),
    }) as MonitorService;
  });
  afterAll(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    sent.length = 0;
    channelDown = false;
    downChannelId = '';
    locations = ['eu', 'us'];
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

  /** One check of the monitor with a result from every region; returns the time to close it at. */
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
      expectedLocations: locations,
      strategy: 'all',
      threshold: 100,
    });
    if (inMaintenance)
      await client`INSERT INTO maintenance_windows (id, organization_id, project_id, title, scope, recurrence, timezone, local_start_time, duration_minutes, starts_on, occurrence_starts_at, occurrence_ends_at)
        SELECT uuidv7(), organization_id, project_id, 'Deploy', 'project', 'once', 'UTC', '10:00', 60, '2026-10-21',
          ${at.toISOString()}::timestamptz, ${new Date(at.getTime() + 30_000).toISOString()}::timestamptz
        FROM monitors WHERE id = ${monitorId}`;
    for (const location of locations)
      await worker['saveMonitorResultToDb'](
        {
          monitorId,
          location,
          checkedAt: new Date(at.getTime() + 1000),
          status: isUp ? 'up' : 'down',
          isUp,
          details: { executionGroupId: id },
        },
        true,
      );
    return new Date(at.getTime() + 2000);
  }

  /** The same, closed as soon as all answered. */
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

  describe.each(['one location', 'several locations'])(
    'the "Recovered" of a monitor with %s',
    (name) => {
      beforeEach(async () => {
        if (name === 'several locations') return;
        locations = ['eu'];
        await db
          .update(schema.monitors)
          .set({ config: null })
          .where(eq(schema.monitors.id, monitorId));
      });
      /** Its "Recovered" finds no channel, and the site fails again before the retry. */
      const failAgainBeforeRetry = async () => {
        await closeCheck('r0', 0, true);
        await closeCheck('r1', 1, false);
        await service.notifyCycle('r1');
        channelDown = true;
        await closeCheck('r2', 2, true);
        expect(await service.notifyCycle('r2')).toBe(false);
        channelDown = false;
        await closeCheck('r3', 3, false);
        await service.notifyCycle('r3');
        expect(sent).toEqual(['monitor_failure', 'monitor_failure']);
      };

      it('is not sent while the next outage is on, and only that one gets its recovery', async () => {
        await failAgainBeforeRetry();
        expect(await service.notifyCycle('r2')).toBe(true);
        expect(sent).toEqual(['monitor_failure', 'monitor_failure']);
        // Incidents still hear about it, with the time of that recovery.
        expect(triage.enqueueSourceRecovery).toHaveBeenCalledTimes(2);
        expect(triage.enqueueSourceRecovery).toHaveBeenLastCalledWith(
          expect.objectContaining({ recoveredAt: '2026-10-21T10:02:01.000Z' }),
        );
        await closeCheck('r4', 4, true);
        await service.notifyCycle('r4');
        expect(sent).toEqual([
          'monitor_failure',
          'monitor_failure',
          'monitor_recovery',
        ]);
      });

      let minute = 0;
      const configure = (alertConfig: object) =>
        client`UPDATE monitors SET alert_config = alert_config || ${JSON.stringify(alertConfig)}::jsonb WHERE id = ${monitorId}`;
      /** One check per letter: P passed, F failed, N never answered; in a maintenance window: W passed, M failed. */
      const checks = async (pattern: string) => {
        for (const letter of pattern) {
          const id = `k${(minute += 1)}`;
          if (letter === 'N') {
            const at = new Date(Date.UTC(2026, 9, 21, 10, minute));
            await db.insert(schema.monitorCycles).values({
              id,
              monitorId,
              scheduledFor: at,
              deadlineAt: at,
              expectedLocations: locations,
              strategy: 'all',
              threshold: 100,
            });
            expect(await service.closeCycle(id, at)).toBe('closed');
          } else
            await closeCheck(
              id,
              minute,
              'PW'.includes(letter),
              'WM'.includes(letter),
            );
          await service.notifyCycle(id);
        }
      };
      const [down, up] = ['monitor_failure', 'monitor_recovery'];

      it.each([
        ['a failed check', 'PFFPFPPP', [down, up]],
        ['two of them', 'PFFPFPFPPP', [down, up]],
        ['a check that never answered', 'PFFPNPPP', [down, up]],
        ['a failed check in a maintenance window', 'PFFPMPPP', [down, up]],
        ['a new outage, which is told too', 'PFFPFFFPPP', [down, down, up]],
      ])(
        'still goes out, once, after %s interrupted it',
        async (_name, pattern, expected) => {
          await configure({ failureThreshold: 2, recoveryThreshold: 2 });
          await checks(pattern);
          expect(sent).toEqual(expected);
          // The incident is resolved once, by the recovery that lasted.
          expect(triage.enqueueSourceRecovery).toHaveBeenCalledTimes(1);
        },
      );

      const pauseAndResume = async () => {
        for (const status of ['paused', 'pending'] as const)
          await db
            .update(schema.monitors)
            .set({
              status,
              updatedAt: new Date(Date.UTC(2026, 9, 21, 10, minute, 30)),
            })
            .where(eq(schema.monitors.id, monitorId));
      };

      it('still goes out when the monitor was paused and failed once after the resume', async () => {
        await configure({ failureThreshold: 2, recoveryThreshold: 2 });
        await checks('PFFP');
        await pauseAndResume();
        await checks('FPPP');
        expect(sent).toEqual([down, up]);
      });

      it.each([
        ['too short to alert', {}, 'PFPFPPP'],
        ['only in a maintenance window', {}, 'PMMPFPPP'],
        ['while alerts are off', { enabled: false }, 'PFFPFPPP'],
      ])(
        'does not go out for an outage nobody was told about: %s',
        async (_name, alertConfig, pattern) => {
          await configure({
            failureThreshold: 2,
            recoveryThreshold: 2,
            ...alertConfig,
          });
          await checks(pattern);
          expect(sent).toEqual([]);
        },
      );

      it('still goes out after an interrupted recovery when the failure alert reached only one of two channels', async () => {
        const [first] = await db.select().from(schema.notificationProviders);
        const [second] = await db
          .insert(schema.notificationProviders)
          .values({
            organizationId: first.organizationId,
            projectId: first.projectId,
            name: 'Second',
            type: 'webhook' as const,
            config: { url: 'https://second.example.com/hook' } as never,
          })
          .returning();
        await db
          .insert(schema.monitorNotificationSettings)
          .values({ monitorId, notificationProviderId: second.id });
        downChannelId = second.id;
        await configure({ failureThreshold: 2, recoveryThreshold: 2 });
        await checks('PFFPFPPP');
        expect(sent).toEqual([down, up]);
      });

      it('goes out once per outage when one passed check is enough', async () => {
        await configure({ failureThreshold: 2 });
        await checks('PFFPFPFP');
        expect(sent).toEqual([down, up]);
      });

      it.each(['PFFWWWWWWWFP', 'PFFWWWWWWWMP', 'PFFWMWWWWWWWP'])(
        'goes out once when a long maintenance window held it and a failed check followed: %s',
        async (pattern) => {
          await configure({ failureThreshold: 2 });
          await checks(pattern);
          expect(sent).toEqual([down, up]);
        },
      );

      it('is not owed any more once it was given up', async () => {
        await configure({ failureThreshold: 2 });
        await checks('PFF');
        channelDown = true;
        await checks('PPPPPPP');
        channelDown = false;
        await checks('FP');
        expect(sent).toEqual([down]);
      });

      describe.each([
        ['below the failure threshold', 'F'],
        ['in a maintenance window', 'M'],
      ])('found no channel, then a check failed %s', (_name, letter) => {
        let late: string;
        beforeEach(async () => {
          await configure({ failureThreshold: 2 });
          await checks('PFF');
          channelDown = true;
          await checks('P');
          late = `k${minute}`;
          channelDown = false;
          await checks(letter);
        });

        it('goes out once when it is tried again before the next passed check', async () => {
          expect(await service.notifyCycle(late)).toBe(true);
          expect(sent).toEqual([down]);
          await checks('PP');
          expect(sent).toEqual([down, up]);
        });

        it('goes out once when the monitor is paused and resumed before it is tried again', async () => {
          await pauseAndResume();
          expect(await service.notifyCycle(late)).toBe(true);
          await checks('PP');
          expect(sent).toEqual([down, up]);
        });

        it('goes out once when it is tried again after the next passed check', async () => {
          await checks('P');
          await service.notifyCycle(late);
          expect(sent).toEqual([down, up]);
        });
      });

      it('goes out late during a failed check that an older worker stored, which gets none', async () => {
        await configure({ failureThreshold: 2 });
        await checks('PFF');
        channelDown = true;
        await checks('P');
        const late = `k${minute}`;
        channelDown = false;
        await checks('F');
        await client`UPDATE monitors SET config = config #- '{aggregatedAlertState,failureCountUnknown}' WHERE id = ${monitorId}`;
        await client`UPDATE monitor_results SET details = details - 'failureCountUnknown' WHERE monitor_id = ${monitorId}`;
        expect(await service.notifyCycle(late)).toBe(true);
        await checks('P');
        expect(sent).toEqual([down, up]);
      });

      it('is tried again only while incidents have not heard about it', async () => {
        await failAgainBeforeRetry();
        triage.enqueueSourceRecovery.mockResolvedValueOnce(false);
        expect(await service.notifyCycle('r2')).toBe(false);
        expect(await service.notifyCycle('r2')).toBe(true);
        expect(sent).toEqual(['monitor_failure', 'monitor_failure']);
      });
    },
  );

  it('goes on with the same outage when the monitor is edited and checks are missed during it', async () => {
    const outageKey = async () => {
      const [{ config }] = await db
        .select()
        .from(schema.monitors)
        .where(eq(schema.monitors.id, monitorId));
      return (config as { aggregatedAlertState?: { outageKey?: string } })
        .aggregatedAlertState?.outageKey;
    };
    await closeCheck('m0', 0, true);
    await closeCheck('m1', 1, false);
    await service.notifyCycle('m1');
    const key = await outageKey();
    expect(key).toBeDefined();
    await db
      .update(schema.monitors)
      .set({ updatedAt: new Date(Date.UTC(2026, 9, 21, 10, 2)) })
      .where(eq(schema.monitors.id, monitorId));
    await closeCheck('m2', 120, false);
    await service.notifyCycle('m2');
    expect(await outageKey()).toBe(key);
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
    const setStatus = (status: 'paused' | 'pending') =>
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

    it('alerts when the site is still down after the resume', async () => {
      await check(true);
      for (let i = 0; i < 20; i++) await check(false);
      expect(sent).toEqual(Array(3).fill('monitor_failure'));
      await setStatus('paused');
      minute += 120;
      await setStatus('pending');
      sent.length = 0;
      for (let i = 0; i < 40; i++) await check(false);
      expect(sent).toContain('monitor_failure');
    });

    it('sends the recovery when the site is up after the resume', async () => {
      await check(true);
      await check(false);
      expect(sent).toEqual(['monitor_failure']);
      await setStatus('paused');
      await setStatus('pending');
      for (let i = 0; i < 5; i++) await check(true);
      expect(sent).toEqual(['monitor_failure', 'monitor_recovery']);
    });

    it('still sends the recovery after one failed check below the threshold', async () => {
      await client`UPDATE monitors SET alert_config = alert_config || '{"failureThreshold": 2}'::jsonb WHERE id = ${monitorId}`;
      await check(true);
      await check(false);
      await check(false);
      expect(sent).toEqual(['monitor_failure']);
      // Also when it happens twice.
      for (let i = 0; i < 2; i++) {
        await setStatus('paused');
        minute += 120;
        await setStatus('pending');
        await check(false);
      }
      await check(true);
      expect(sent).toEqual(['monitor_failure', 'monitor_recovery']);
    });

    it.each([
      ['its outage', false],
      ['the outage before', true],
    ])(
      'sends a late recovery of %s only with the next passed check',
      async (_name, newOutage) => {
        await client`UPDATE monitors SET alert_config = alert_config || ${JSON.stringify({ failureThreshold: newOutage ? 2 : 1 })}::jsonb WHERE id = ${monitorId}`;
        await check(true);
        await check(false);
        await check(false);
        channelDown = true;
        await check(true);
        const late = `p${minute}`;
        channelDown = false;
        if (newOutage) for (let i = 0; i < 2; i++) await check(false);
        await setStatus('paused');
        await setStatus('pending');
        await check(false);
        await service.notifyCycle(late);
        const failures = Array(newOutage ? 2 : 1).fill('monitor_failure');
        expect(sent).toEqual(failures);
        await check(true);
        expect(sent).toEqual([...failures, 'monitor_recovery']);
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
      expect(rows.map((row) => row.details)).toMatchObject([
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

  describe.each(['one location', 'several locations'])(
    'a monitor with %s whose checks could not run for a while',
    (name) => {
      beforeEach(async () => {
        if (name === 'several locations') return;
        locations = ['eu'];
        await db
          .update(schema.monitors)
          .set({ config: null })
          .where(eq(schema.monitors.id, monitorId));
      });
      const check = async (id: string, minute: number, isUp: boolean) => {
        await closeCheck(id, minute, isUp);
        await service.notifyCycle(id);
      };
      /** What the app stores when no location is left to run a check in (recordSchedulingFailure). */
      async function couldNotRun(minute: number, statusBefore: 'up' | 'down') {
        const at = new Date(Date.UTC(2026, 9, 21, 10, minute));
        await db
          .update(schema.monitors)
          .set({ status: 'down', lastCheckAt: at })
          .where(eq(schema.monitors.id, monitorId));
        await db.insert(schema.monitorResults).values({
          monitorId,
          location: 'eu',
          checkedAt: at,
          status: 'error',
          isUp: false,
          details: {
            notChecked: true,
            superseded: true,
            statusBefore,
          } as never,
        });
      }

      it('sends no "Recovered" when the first check after that passes', async () => {
        await check('u1', 1, true);
        await couldNotRun(2, 'up');
        await couldNotRun(3, 'up');
        await check('u4', 4, true);
        await check('u5', 5, true);
        expect(sent).toEqual([]);
        expect(await status()).toBe('up');
      });

      it('alerts after as many failed checks as the threshold asks, and sends the recovery', async () => {
        await client`UPDATE monitors SET alert_config = alert_config || '{"failureThreshold": 2}'::jsonb WHERE id = ${monitorId}`;
        await check('v1', 1, true);
        await couldNotRun(2, 'up');
        await couldNotRun(3, 'up');
        await check('v4', 4, false);
        expect(sent).toEqual([]);
        await check('v5', 5, false);
        expect(sent).toEqual(['monitor_failure']);
        await check('v6', 6, true);
        expect(sent).toEqual(['monitor_failure', 'monitor_recovery']);
      });

      it('still sends the recovery of an outage people were told about before that', async () => {
        await check('w1', 1, true);
        await check('w2', 2, false);
        await couldNotRun(3, 'down');
        await check('w4', 4, true);
        expect(sent).toEqual(['monitor_failure', 'monitor_recovery']);
      });

      it('sends no "Recovered" when a late result of an earlier check was stored meanwhile', async () => {
        await check('x1', 1, true);
        await couldNotRun(2, 'up');
        await db
          .update(schema.monitorResults)
          .set({ checkedAt: new Date(Date.UTC(2026, 9, 21, 10, 3)) })
          .where(
            and(
              eq(schema.monitorResults.executionGroupId, 'x1'),
              eq(schema.monitorResults.location, locations.at(-1)!),
            ),
          );
        await check('x4', 4, true);
        expect(sent).toEqual([]);
      });

      it('sends the recovery of a failed check that was stored before and judged after', async () => {
        await check('y1', 1, true);
        const closeAt = await checkOf('y2', 2, false);
        await couldNotRun(3, 'up');
        expect(await service.closeCycle('y2', closeAt)).toBe('closed');
        await service.notifyCycle('y2');
        await check('y4', 4, true);
        expect(sent).toEqual(['monitor_failure', 'monitor_recovery']);
      });
    },
  );

  it('the group receipt path also goes on from the status before checks that could not run', async () => {
    const at = (minutesAgo: number) =>
      new Date(Date.now() - minutesAgo * 60_000);
    const uncheckedAt = at(2);
    await db
      .update(schema.monitors)
      .set({ status: 'down', lastCheckAt: uncheckedAt })
      .where(eq(schema.monitors.id, monitorId));
    const row = { monitorId, location: 'eu' };
    await db.insert(schema.monitorResults).values([
      {
        ...row,
        checkedAt: uncheckedAt,
        status: 'error' as const,
        isUp: false,
        details: {
          notChecked: true,
          superseded: true,
          statusBefore: 'up',
        } as never,
      },
      {
        ...row,
        checkedAt: at(1),
        status: 'up' as const,
        isUp: true,
        executionGroupId: 'back',
      },
    ]);
    const prepared = await worker['evaluator'].prepareGroupEvaluation(
      monitorId,
      'back',
      'up',
      at(1),
      1,
    );
    expect(prepared?.evaluation.previousStatus).toBe('up');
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
