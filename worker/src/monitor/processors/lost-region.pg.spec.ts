/**
 * Real-PostgreSQL tests for a regional check that never ran because of Supercheck itself. Skipped unless
 * MONITOR_CYCLE_TEST_DATABASE_URL is set (CI sets it).
 */
import postgres = require('postgres');
import type { Job } from 'bullmq';
import { eq, not } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from '../../db/schema';
import type { DbService } from '../../db/db.service';
import { ExecutionCapacityError } from '../../execution/services/execution-admission.service';
import type { BillingHoldService } from '../../monitor-control/billing-hold.service';
import { MonitorCycleService } from '../../monitor-control/monitor-cycle.service';
import {
  createTestDatabase,
  seedMonitor,
} from '../../monitor-control/pg-test-database';
import type { MonitorJobDataDto } from '../dto/monitor-job.dto';
import { CheckInterruptedError, MonitorService } from '../monitor.service';
import type { MonitorAlertService } from '../services/monitor-alert.service';
import { markSuperseded, notSuperseded } from '../superseded-result';
import { MonitorDynamicWorkerService } from './monitor-dynamic-worker.service';

jest.setTimeout(120_000);

const url = process.env.MONITOR_CYCLE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('A regional check that never ran (PostgreSQL)', () => {
  let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let monitorId: string;

  beforeAll(async () => {
    testDb = await createTestDatabase(url!);
    ({ client, db } = testDb);
  });
  afterAll(async () => {
    if (testDb) await testDb.drop();
  });

  const report = (group: string, location: string, isUp: boolean, at: Date) =>
    db.insert(schema.monitorResults).values({
      monitorId,
      location,
      checkedAt: at,
      status: isUp ? 'up' : 'down',
      isUp,
      executionGroupId: group,
    });

  async function seed(options: {
    strategy: 'all' | 'any' | 'majority';
    status: 'up' | 'down';
    locations: string[];
    /** Without a location setting the check runs in the default locations. */
    configured?: boolean;
    frequencyMinutes?: number;
  }) {
    ({ monitorId } = await seedMonitor(db, client));
    await db
      .update(schema.monitors)
      .set({
        status: options.status,
        frequencyMinutes: options.frequencyMinutes ?? 5,
        config:
          options.configured === false
            ? {}
            : {
                locationConfig: {
                  enabled: true,
                  locations: options.locations,
                  strategy: options.strategy,
                  threshold: 50,
                },
              },
      })
      .where(eq(schema.monitors.id, monitorId));
  }

  const openCycle = (
    id: string,
    at: number,
    strategy: 'all' | 'any' | 'majority',
    locations: string[],
  ) =>
    db.insert(schema.monitorCycles).values({
      id,
      monitorId,
      scheduledFor: new Date(at),
      deadlineAt: new Date(at + 300_000),
      expectedLocations: locations,
      strategy,
      threshold: 50,
    });

  /** The worker's own path for a region whose check ends with `error`. */
  async function skip(
    group: string,
    location: string,
    locations: string[],
    error: Error,
  ) {
    const logger = { log: jest.fn(), warn: jest.fn(), debug: jest.fn() };
    const dbService = { db } as unknown as DbService;
    const monitorService = Object.create(
      MonitorService.prototype,
    ) as MonitorService;
    Object.assign(monitorService, {
      dbService,
      logger,
      executeMonitor: jest.fn().mockRejectedValue(error),
    });
    const worker = Object.create(
      MonitorDynamicWorkerService.prototype,
    ) as MonitorDynamicWorkerService;
    Object.assign(worker, {
      dbService,
      logger,
      monitorService,
      closedSkippedGroups: new WeakSet(),
      assertBrowserCapability: jest.fn().mockResolvedValue(undefined),
    });
    await worker['processJob']({
      name: 'executeMonitorJob',
      timestamp: Date.now(),
      data: {
        monitorId,
        type: 'synthetic_test',
        frequencyMinutes: 5,
        executionGroupId: group,
        executionLocation: location,
        expectedLocations: locations,
        monitorCycle: true,
      },
      updateData: jest.fn().mockResolvedValue(undefined),
    } as unknown as Job<MonitorJobDataDto>);
  }

  const close = (id: string, at: number) =>
    new MonitorCycleService(
      { db } as unknown as DbService,
      {
        sendNotification: jest.fn().mockResolvedValue({ successful: 1 }),
      } as unknown as MonitorAlertService,
      {
        isHeld: jest.fn().mockResolvedValue({ blocked: false }),
      } as unknown as BillingHoldService,
    ).closeCycle(id, new Date(at));

  const state = async (id: string) => {
    const [cycle] = await db
      .select()
      .from(schema.monitorCycles)
      .where(eq(schema.monitorCycles.id, id));
    const [monitor] = await db.select().from(schema.monitors);
    return {
      cycle: cycle.status,
      monitor: monitor.status,
      failures: (
        monitor.config as {
          aggregatedAlertState?: { consecutiveFailureCount?: number };
        } | null
      )?.aggregatedAlertState?.consecutiveFailureCount,
    };
  };

  /** One check: each step is a region that reports up or down, or whose check is skipped, in that order. */
  async function check(options: {
    strategy: 'all' | 'any' | 'majority';
    status: 'up' | 'down';
    before: Record<string, boolean>;
    steps: [location: string, result: 'up' | 'down' | 'skipped'][];
    error: Error;
    configured?: boolean;
    frequencyMinutes?: number;
    /** Age of the skipped regions' last result. */
    minutesAgo?: number;
    atDeadline?: boolean;
  }) {
    const locations = Object.keys(options.before);
    await seed({ ...options, locations });
    const now = Date.now();
    for (const [location, isUp] of Object.entries(options.before))
      await report(
        'before',
        location,
        isUp,
        new Date(now - (options.minutesAgo ?? 5) * 60_000),
      );
    await openCycle('now', now - 5_000, options.strategy, locations);
    for (const [index, [location, result]] of options.steps.entries()) {
      if (result === 'skipped')
        await skip('now', location, locations, options.error);
      else
        await report(
          'now',
          location,
          result === 'up',
          new Date(now - 1_000 + index),
        );
      // The control plane may look after every step.
      await close('now', now);
    }
    if (options.atDeadline) await close('now', now + 300_000);
    const { cycle, monitor } = await state('now');
    return { cycle, monitor };
  }

  describe.each([
    ['its runner was lost', new CheckInterruptedError('lost')],
    ['there was no free run slot', new ExecutionCapacityError('busy')],
  ])('because %s', (_reason, error) => {
    it.each([
      ['reports first', ['eu', 'down'], ['us', 'skipped']],
      ['reports last', ['us', 'skipped'], ['eu', 'down']],
    ] as const)(
      'does not turn a tolerated failure into downtime when the failing region %s',
      async (_name, first, second) => {
        for (const eu of [true, false])
          await expect(
            check({
              strategy: 'majority',
              status: 'up',
              before: { eu, us: true },
              steps: [[...first], [...second]],
              error,
            }),
          ).resolves.toEqual({ cycle: 'aborted', monitor: 'up' });
      },
    );

    it('counts every region that was skipped in the same check', async () => {
      for (const strategy of ['majority', 'any'] as const)
        await expect(
          check({
            strategy,
            status: 'up',
            before: { a: true, b: true, c: false },
            steps: [
              ['a', 'skipped'],
              ['c', 'down'],
              ['b', 'skipped'],
            ],
            error,
          }),
        ).resolves.toEqual({ cycle: 'aborted', monitor: 'up' });
    });

    it('also without a location setting', async () => {
      await expect(
        check({
          strategy: 'any',
          status: 'up',
          before: { eu: false, us: true },
          steps: [
            ['us', 'skipped'],
            ['eu', 'down'],
          ],
          error,
          configured: false,
        }),
      ).resolves.toEqual({ cycle: 'aborted', monitor: 'up' });
    });

    it('does not report a region without a result as down when the skipped one had been up', async () => {
      await expect(
        check({
          strategy: 'majority',
          status: 'up',
          before: { eu: true, us: true },
          steps: [['us', 'skipped']],
          error,
          atDeadline: true,
        }),
      ).resolves.toEqual({ cycle: 'aborted', monitor: 'up' });
      expect(await db.select().from(schema.monitorResults)).toHaveLength(2);
    });

    it('does not turn its own outage into a recovery', async () => {
      await expect(
        check({
          strategy: 'all',
          status: 'down',
          before: { eu: true, us: false },
          steps: [
            ['us', 'skipped'],
            ['eu', 'up'],
          ],
          error,
        }),
      ).resolves.toEqual({ cycle: 'aborted', monitor: 'down' });
    });

    it('waits for the regions still running before it reports a recovery', async () => {
      const before = { a: false, b: false, c: false };
      await expect(
        check({
          strategy: 'majority',
          status: 'down',
          before,
          steps: [
            ['a', 'skipped'],
            ['b', 'up'],
          ],
          error,
        }),
      ).resolves.toEqual({ cycle: 'open', monitor: 'down' });
      await expect(
        check({
          strategy: 'majority',
          status: 'down',
          before,
          steps: [
            ['a', 'skipped'],
            ['b', 'up'],
            ['c', 'up'],
          ],
          error,
        }),
      ).resolves.toEqual({ cycle: 'closed', monitor: 'up' });
    });

    it('leaves the verdict to the other regions when its last result changes nothing', async () => {
      await expect(
        check({
          strategy: 'all',
          status: 'up',
          before: { eu: true, us: true },
          steps: [
            ['us', 'skipped'],
            ['eu', 'down'],
          ],
          error,
        }),
      ).resolves.toEqual({ cycle: 'closed', monitor: 'down' });
    });

    it.each([
      ['an outage', 'majority', 'up', { eu: false, us: true }, 'down', 'down'],
      ['a recovery', 'all', 'down', { eu: true, us: false }, 'up', 'up'],
    ] as const)(
      'no longer holds back %s once its last result is old',
      async (_name, strategy, status, before, eu, monitor) => {
        await expect(
          check({
            strategy,
            status,
            before,
            steps: [
              ['us', 'skipped'],
              ['eu', eu],
            ],
            error,
            minutesAgo: 16,
          }),
        ).resolves.toEqual({ cycle: 'closed', monitor });
      },
    );

    it('keeps counting an outage towards its alert threshold while a region is skipped every time', async () => {
      const locations = ['eu', 'us'];
      await seed({ strategy: 'all', status: 'up', locations });
      // All within the time in which the skipped region's last result still counts.
      const start = Date.now() - 4 * 60_000;
      const failures: (number | undefined)[] = [];
      for (let index = 0; index < 4; index++) {
        const at = start + index * 60_000;
        await openCycle(`check-${index}`, at, 'all', locations);
        if (index === 0)
          await report('check-0', 'us', false, new Date(at + 1_000));
        else await skip(`check-${index}`, 'us', locations, error);
        await report(`check-${index}`, 'eu', false, new Date(at + 2_000));
        await close(`check-${index}`, at + 3_000);
        failures.push((await state(`check-${index}`)).failures);
      }
      expect(failures).toEqual([1, 2, 3, 4]);
    });

    it('closes the check when the status stays the same', async () => {
      await expect(
        check({
          strategy: 'all',
          status: 'up',
          before: { eu: true, us: false },
          steps: [
            ['us', 'skipped'],
            ['eu', 'up'],
          ],
          error,
        }),
      ).resolves.toEqual({ cycle: 'closed', monitor: 'up' });
    });

    it('goes by the newest result of the skipped region that counted', async () => {
      const now = Date.now();
      await seed({ strategy: 'any', status: 'up', locations: ['eu', 'us'] });
      const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000);
      await report('oldest', 'us', false, minutesAgo(12));
      await report('newest', 'us', true, minutesAgo(7));
      await report('late', 'us', false, minutesAgo(6));
      await markSuperseded(db, monitorId, 'late');
      await openCycle('now', now - 5_000, 'any', ['eu', 'us']);
      await skip('now', 'us', ['eu', 'us'], error);
      await report('now', 'eu', false, new Date(now - 1_000));
      await close('now', now);
      expect(await state('now')).toMatchObject({
        cycle: 'aborted',
        monitor: 'up',
      });
    });

    it.each([
      ['still counts at the deadline', 5, 5, 'up'],
      ['is too old at the deadline', 5, 12, 'down'],
      ['counts for 15 minutes when checks run every minute', 1, 9, 'up'],
    ] as const)(
      'the last result of a skipped region %s',
      async (_name, frequencyMinutes, minutesAgo, monitor) => {
        await expect(
          check({
            strategy: 'any',
            status: 'up',
            before: { eu: true, us: true, silent: true },
            steps: [
              ['us', 'skipped'],
              ['eu', 'down'],
            ],
            error,
            frequencyMinutes,
            minutesAgo,
            atDeadline: true,
          }),
        ).resolves.toEqual({
          cycle: monitor === 'up' ? 'aborted' : 'closed',
          monitor,
        });
      },
    );

    it('does not let an older check without a verdict count after a newer one', async () => {
      const now = Date.now();
      const locations = ['eu', 'us'];
      await seed({ strategy: 'any', status: 'up', locations });
      await openCycle('older', now - 60_000, 'any', locations);
      await openCycle('newer', now - 30_000, 'any', locations);
      await skip('older', 'us', locations, error);
      for (const location of locations)
        await report('newer', location, true, new Date(now - 20_000));
      await close('newer', now - 15_000);
      await report('older', 'eu', false, new Date(now - 10_000));
      await close('older', now);

      expect(await state('older')).toMatchObject({
        cycle: 'aborted',
        monitor: 'up',
      });
      const counting = await db
        .select({ group: schema.monitorResults.executionGroupId })
        .from(schema.monitorResults)
        .where(notSuperseded);
      expect(counting).toEqual([{ group: 'newer' }, { group: 'newer' }]);
    });

    it('keeps the results of a check without a verdict while no newer one was judged', async () => {
      const now = Date.now();
      const locations = ['eu', 'us'];
      await seed({ strategy: 'any', status: 'up', locations });
      await report('before', 'us', true, new Date(now - 120_000));
      await openCycle('this', now - 60_000, 'any', locations);
      await openCycle('still running', now - 30_000, 'any', locations);
      await skip('this', 'us', locations, error);
      await report('this', 'eu', false, new Date(now - 50_000));
      await close('this', now);

      expect((await state('this')).cycle).toBe('aborted');
      const superseded = await db
        .select()
        .from(schema.monitorResults)
        .where(not(notSuperseded));
      expect(superseded).toEqual([]);
    });
  });
});
