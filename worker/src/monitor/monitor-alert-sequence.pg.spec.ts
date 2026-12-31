/**
 * Real-PostgreSQL tests for alert sequences as the worker writes them without a persisted cycle: real result
 * rows, counters, evaluator and claims with a fake channel layer. Skipped unless
 * MONITOR_CYCLE_TEST_DATABASE_URL is set (CI sets it).
 */
import { randomUUID } from 'node:crypto';
import postgres = require('postgres');
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from '../db/schema';
import type { DbService } from '../db/db.service';
import { LocationService } from '../common/location/location.service';
import {
  createTestDatabase,
  seedMonitor,
} from '../monitor-control/pg-test-database';
import { MonitorEvaluator } from './monitor-evaluator';
import { MonitorService } from './monitor.service';
import { MonitorAlertService } from './services/monitor-alert.service';

jest.mock('../common/notification-provider-crypto', () => ({
  decryptNotificationProviderConfig: jest.fn((config) => config),
}));
jest.setTimeout(120_000);

const url = process.env.MONITOR_CYCLE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('alert sequences without a persisted cycle (PostgreSQL)', () => {
  let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let service: MonitorService;
  let monitorId: string;
  let channelDown = false;
  let clock = 0;
  const sent: string[] = [];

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
    const alerts = new MonitorAlertService(
      dbService,
      { get: () => 'https://app.example.com' } as never,
      notifications as never,
      {
        enqueueAlertHistoryRows: jest.fn().mockResolvedValue(undefined),
        enqueueSourceRecovery: jest.fn().mockResolvedValue(true),
        enqueueSourceFailure: jest.fn().mockResolvedValue(true),
      } as never,
    );
    const attempts = {
      incr: () => attempts,
      expire: () => attempts,
      exec: async () => [
        [null, 1],
        [null, 1],
      ],
    };
    service = Object.assign(Object.create(MonitorService.prototype), {
      dbService,
      logger: {
        log: jest.fn(),
        debug: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      },
      evaluator: new MonitorEvaluator(dbService, alerts),
      monitorAlertService: alerts,
      locationService: Object.assign(Object.create(LocationService.prototype), {
        logger: { debug: jest.fn() },
      }),
      redisService: {
        getClient: () => ({ multi: () => attempts, del: async () => 1 }),
      },
    }) as MonitorService;
  });
  afterAll(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    sent.length = 0;
    channelDown = false;
    clock = Date.now() - 6 * 3_600_000;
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
        name: 'Ops',
        type: 'webhook' as const,
        config: { url: 'https://hooks.example.com/ops' } as never,
      })
      .returning();
    await db
      .insert(schema.monitorNotificationSettings)
      .values({ monitorId, notificationProviderId: channel.id });
  });

  const setMonitor = (values: Partial<typeof schema.monitors.$inferInsert>) =>
    db
      .update(schema.monitors)
      .set(values)
      .where(eq(schema.monitors.id, monitorId));
  const status = async () =>
    (
      await db
        .select()
        .from(schema.monitors)
        .where(eq(schema.monitors.id, monitorId))
    )[0].status;

  /** The next one-minute check of a monitor with one location. */
  const check = (isUp: boolean) =>
    service.saveMonitorResults(
      [
        {
          monitorId,
          location: 'us-east',
          checkedAt: new Date((clock += 60_000)),
          status: isUp ? 'up' : 'down',
          isUp,
          responseTimeMs: 100,
          details: {},
        },
      ],
      { rethrow: true },
    );

  describe('a monitor paused during an outage and resumed later', () => {
    // As the status route writes them.
    const pause = () => setMonitor({ status: 'paused', enabled: false });
    const resume = async () => {
      await setMonitor({ status: 'pending', enabled: true });
      clock += 2 * 3_600_000;
      sent.length = 0;
    };
    const longOutage = async () => {
      await check(true);
      for (let i = 0; i < 20; i++) await check(false);
      expect(sent).toEqual(Array(3).fill('monitor_failure'));
    };

    it('alerts when the site is up after the resume and then fails (control)', async () => {
      await longOutage();
      await pause();
      await resume();
      await check(true);
      for (let i = 0; i < 3; i++) await check(false);
      expect(sent).toContain('monitor_failure');
    });

    it('alerts when the site is still down after the resume', async () => {
      await longOutage();
      await pause();
      await resume();
      // An hour of failed checks after the resume.
      for (let i = 0; i < 60; i++) await check(false);
      expect(await status()).toBe('down');
      expect(sent).toContain('monitor_failure');
    });

    it('sends the recovery when the site is up after the resume, once', async () => {
      await longOutage();
      await pause();
      await resume();
      for (let i = 0; i < 3; i++) await check(true);
      expect(sent).toEqual(['monitor_recovery']);
      await pause();
      await resume();
      for (let i = 0; i < 3; i++) await check(true);
      expect(sent).toEqual([]);
    });

    describe.each([1, 2])('with a failure threshold of %i', (threshold) => {
      beforeEach(
        () =>
          client`UPDATE monitors SET alert_config = alert_config || ${JSON.stringify({ failureThreshold: threshold })}::jsonb WHERE id = ${monitorId}`,
      );

      it('still sends the recovery after one more failed check, as the outage was announced', async () => {
        await longOutage();
        // Also when it happens twice.
        for (let i = 0; i < 2; i++) {
          await pause();
          await resume();
          await check(false);
        }
        await check(true);
        expect(sent).toEqual(['monitor_recovery']);
      });

      it('still sends it when that failed check was inside a maintenance window', async () => {
        await longOutage();
        await pause();
        await resume();
        await client`INSERT INTO maintenance_windows (id, organization_id, project_id, title, scope, recurrence, timezone, local_start_time, duration_minutes, starts_on, occurrence_starts_at, occurrence_ends_at)
          SELECT uuidv7(), organization_id, project_id, 'Deploy', 'project', 'once', 'UTC', '10:00', 60, '2026-10-21',
            ${new Date(clock).toISOString()}::timestamptz, ${new Date(clock + 90_000).toISOString()}::timestamptz
          FROM monitors WHERE id = ${monitorId}`;
        await check(false);
        await check(true);
        expect(sent).toEqual(['monitor_recovery']);
      });
    });
  });

  it('does not repeat "Down" when the monitor is edited during an outage', async () => {
    await check(true);
    await check(false);
    await setMonitor({ updatedAt: new Date(clock + 1000) });
    await check(false);
    expect(sent).toEqual(['monitor_failure']);
  });

  it('goes on with the same outage when checks are missed after such an edit', async () => {
    await check(true);
    await check(false);
    await setMonitor({ updatedAt: new Date(clock + 1000) });
    clock += 2 * 3_600_000;
    await check(false);
    const failures = await db
      .select()
      .from(schema.monitorResults)
      .where(
        and(
          eq(schema.monitorResults.monitorId, monitorId),
          eq(schema.monitorResults.isUp, false),
        ),
      )
      .orderBy(schema.monitorResults.checkedAt);
    expect(failures.map((row) => row.consecutiveFailureCount)).toEqual([1, 2]);
    expect(failures[0].details?.outageKey).toBeDefined();
    expect(failures[1].details?.outageKey).toBe(failures[0].details?.outageKey);
    expect(sent).toEqual(['monitor_failure']);
  });

  describe('the first check of a new monitor fails', () => {
    beforeEach(() => setMonitor({ status: 'pending' }));

    it('sends no "Recovered" when the next one passes: nobody was told it was down', async () => {
      await check(false);
      await check(true);
      expect(sent).toEqual([]);
    });

    it('alerts when the next one fails too, and then sends the recovery', async () => {
      await check(false);
      await check(false);
      await check(true);
      expect(sent).toEqual(['monitor_failure', 'monitor_recovery']);
    });
  });

  describe('with several locations', () => {
    const locations = ['eu', 'us'] as never[];
    beforeEach(() =>
      setMonitor({
        config: {
          locationConfig: {
            enabled: true,
            locations,
            strategy: 'all',
            threshold: 100,
          },
        } as never,
      }),
    );
    const group = async (id: string, isUp: boolean) => {
      const checkedAt = new Date((clock += 60_000));
      const results = locations.map((location) => ({
        monitorId,
        location,
        checkedAt,
        status: isUp ? ('up' as const) : ('down' as const),
        isUp,
        responseTimeMs: 100,
        details: { startedAtMs: checkedAt.getTime() - 100 } as never,
      }));
      await db
        .insert(schema.monitorResults)
        .values(results.map((r) => ({ ...r, executionGroupId: id })));
      return () =>
        service.saveMonitorResults(results, {
          persisted: true,
          executionGroupId: id,
          expectedLocations: locations,
        });
    };
    it('sends no "Recovered" after a first failed check that nobody was told about', async () => {
      await setMonitor({ status: 'pending' });
      await (
        await group(randomUUID(), false)
      )();
      await (
        await group(randomUUID(), true)
      )();
      expect(sent).toEqual([]);
    });

    it('keeps waiting after a resume when a check from before the pause is judged', async () => {
      await (
        await group(randomUUID(), true)
      )();
      const late = await group(randomUUID(), true);
      // As the status route writes them.
      await setMonitor({ status: 'paused', updatedAt: new Date(clock + 1) });
      await setMonitor({ status: 'pending', updatedAt: new Date(clock + 2) });
      await late();
      expect(await status()).toBe('pending');
      await (
        await group(randomUUID(), true)
      )();
      expect(await status()).toBe('up');
    });

    it('sends the first "Down" of a run outside the schedule, whose counters nobody stored yet', async () => {
      await (
        await group(randomUUID(), true)
      )();
      await service.saveMonitorResults(
        locations.map((location) => ({
          monitorId,
          location,
          checkedAt: new Date((clock += 60_000)),
          status: 'down' as const,
          isUp: false,
          details: {},
        })),
        { expectedLocations: locations },
      );
      expect(sent).toEqual(['monitor_failure']);
    });

    it('does not send "Down" for an outage whose recovery was already sent', async () => {
      await (
        await group(randomUUID(), true)
      )();

      channelDown = true;
      const evaluateFailure = await group(randomUUID(), false);
      // Fails as busy, so BullMQ runs the job again in a minute.
      await expect(evaluateFailure()).rejects.toThrow('lease is busy');

      channelDown = false;
      await (
        await group(randomUUID(), true)
      )();
      expect(sent).toEqual(['monitor_recovery']);

      await evaluateFailure();
      expect(await status()).toBe('up');
      expect(sent).toEqual(['monitor_recovery']);
    });
  });
});
