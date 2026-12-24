/**
 * Real-PostgreSQL tests for a regional check that never ran because of Supercheck itself. Skipped unless
 * MONITOR_CYCLE_TEST_DATABASE_URL is set (CI sets it).
 */
import postgres = require('postgres');
import type { Job } from 'bullmq';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { LocationService } from '../../common/location/location.service';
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
import { MonitorEvaluator } from '../monitor-evaluator';
import { CheckInterruptedError, MonitorService } from '../monitor.service';
import type { MonitorAlertService } from '../services/monitor-alert.service';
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

  /** The check before, then a new one in which only eu reports and us never runs. */
  async function checkWithoutUs(options: {
    strategy: 'all' | 'majority';
    status: 'up' | 'down';
    before: { eu: boolean; us: boolean };
    eu: boolean;
    error: Error;
    usLastSeenMinutesAgo?: number;
  }) {
    ({ monitorId } = await seedMonitor(db, client));
    const locations = ['eu', 'us'];
    await db
      .update(schema.monitors)
      .set({
        status: options.status,
        frequencyMinutes: 5,
        config: {
          locationConfig: {
            enabled: true,
            locations,
            strategy: options.strategy,
            threshold: 50,
          },
        },
      })
      .where(eq(schema.monitors.id, monitorId));
    const now = Date.now();
    const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000);
    await report('before', 'eu', options.before.eu, minutesAgo(5));
    await report(
      'before',
      'us',
      options.before.us,
      minutesAgo(options.usLastSeenMinutesAgo ?? 5),
    );
    await db.insert(schema.monitorCycles).values({
      id: 'now',
      monitorId,
      scheduledFor: new Date(now - 5_000),
      deadlineAt: new Date(now + 300_000),
      expectedLocations: locations,
      strategy: options.strategy,
      threshold: 50,
    });
    await report('now', 'eu', options.eu, new Date(now - 1_000));

    const logger = { log: jest.fn(), warn: jest.fn(), debug: jest.fn() };
    const dbService = { db } as unknown as DbService;
    const locationService = Object.create(
      LocationService.prototype,
    ) as LocationService;
    Object.assign(locationService, { logger });
    const monitorService = Object.create(
      MonitorService.prototype,
    ) as MonitorService;
    Object.assign(monitorService, {
      dbService,
      logger,
      evaluator: new MonitorEvaluator(
        dbService,
        {} as unknown as MonitorAlertService,
      ),
      locationService,
      executeMonitor: jest.fn().mockRejectedValue(options.error),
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
      timestamp: now,
      data: {
        monitorId,
        type: 'synthetic_test',
        frequencyMinutes: 5,
        executionGroupId: 'now',
        executionLocation: 'us',
        expectedLocations: locations,
        monitorCycle: true,
      },
      updateData: jest.fn().mockResolvedValue(undefined),
    } as unknown as Job<MonitorJobDataDto>);

    const sendNotification = jest.fn().mockResolvedValue({ successful: 1 });
    await new MonitorCycleService(
      dbService,
      { sendNotification } as unknown as MonitorAlertService,
      {
        isHeld: jest.fn().mockResolvedValue({ blocked: false }),
      } as unknown as BillingHoldService,
    ).closeCycle('now', new Date(now));
    const [cycle] = await db.select().from(schema.monitorCycles);
    const [monitor] = await db.select().from(schema.monitors);
    // The guard answers "unknown" when it cannot read the last results, which would hide a mistake here.
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining('Unable to read'),
    );
    return { cycle: cycle.status, monitor: monitor.status };
  }

  describe.each([
    ['its runner was lost', new CheckInterruptedError('lost')],
    ['the organization was at its limit', new ExecutionCapacityError('busy')],
  ])('because %s', (_reason, error) => {
    it('does not turn a tolerated failure elsewhere into downtime', async () => {
      await expect(
        checkWithoutUs({
          strategy: 'majority',
          status: 'up',
          before: { eu: false, us: true },
          eu: false,
          error,
        }),
      ).resolves.toEqual({ cycle: 'aborted', monitor: 'up' });
    });

    it('does not turn its own outage into a recovery', async () => {
      await expect(
        checkWithoutUs({
          strategy: 'all',
          status: 'down',
          before: { eu: true, us: false },
          eu: true,
          error,
        }),
      ).resolves.toEqual({ cycle: 'aborted', monitor: 'down' });
    });

    it('leaves the verdict to the other region when that changes nothing', async () => {
      await expect(
        checkWithoutUs({
          strategy: 'all',
          status: 'up',
          before: { eu: true, us: true },
          eu: true,
          error,
        }),
      ).resolves.toEqual({ cycle: 'closed', monitor: 'up' });
    });

    it.each([
      ['an outage', 'majority', 'up', { eu: false, us: true }, false, 'down'],
      ['a recovery', 'all', 'down', { eu: true, us: false }, true, 'up'],
    ] as const)(
      'no longer holds back %s once its last result is old',
      async (_name, strategy, status, before, eu, monitor) => {
        await expect(
          checkWithoutUs({
            strategy,
            status,
            before,
            eu,
            error,
            usLastSeenMinutesAgo: 16,
          }),
        ).resolves.toEqual({ cycle: 'closed', monitor });
      },
    );
  });
});
