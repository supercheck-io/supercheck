/**
 * Real-PostgreSQL test for a worker that cannot reach the database when a check starts: the check never runs, so
 * it says nothing about the target. Skipped unless MONITOR_CYCLE_TEST_DATABASE_URL is set (CI sets it).
 */
import postgres = require('postgres');
import { DelayedError, type Job } from 'bullmq';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import * as schema from '../../db/schema';
import type { DbService } from '../../db/db.service';
import type { BillingHoldService } from '../../monitor-control/billing-hold.service';
import { MonitorCycleService } from '../../monitor-control/monitor-cycle.service';
import {
  createTestDatabase,
  seedMonitor,
} from '../../monitor-control/pg-test-database';
import type { MonitorJobDataDto } from '../dto/monitor-job.dto';
import { MonitorService } from '../monitor.service';
import type { MonitorAlertService } from '../services/monitor-alert.service';
import { MonitorDynamicWorkerService } from './monitor-dynamic-worker.service';

jest.setTimeout(120_000);

const url = process.env.MONITOR_CYCLE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('a worker without a database when a check starts (PostgreSQL)', () => {
  let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  // Nothing listens on port 1, so every query fails as in an outage (ECONNREFUSED).
  const goneClient = postgres('postgres://postgres:pw@127.0.0.1:1/postgres', {
    connect_timeout: 1,
  });
  const goneDb = drizzle(goneClient, { schema });
  let away = false;

  beforeAll(async () => {
    testDb = await createTestDatabase(url!);
    ({ client, db } = testDb);
  });
  afterAll(async () => {
    await goneClient.end({ timeout: 0 });
    if (testDb) await testDb.drop();
  });

  it.each([
    ['is back when the job has used its three attempts', true],
    ['is back only before the deadline of the check', false],
  ])(
    'does not report the site down when the database %s',
    async (_name, backForFinalFailure) => {
      const { monitorId } = await seedMonitor(db, client);
      await db
        .update(schema.monitors)
        .set({ status: 'up' })
        .where(eq(schema.monitors.id, monitorId));
      const now = Date.now();
      const cycleId = `cycle-${backForFinalFailure}`;
      await db.insert(schema.monitorCycles).values({
        id: cycleId,
        monitorId,
        scheduledFor: new Date(now),
        deadlineAt: new Date(now + 120_000),
        expectedLocations: ['eu'],
        strategy: 'majority',
        threshold: 50,
      });

      const logger = {
        log: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
        error: jest.fn(),
      };
      const dbService = {
        get db() {
          return away ? goneDb : db;
        },
      } as unknown as DbService;
      const executeMonitor = jest.fn();
      const monitorService = Object.assign(
        Object.create(MonitorService.prototype) as MonitorService,
        { dbService, logger, executeMonitor },
      );
      const worker = Object.create(
        MonitorDynamicWorkerService.prototype,
      ) as MonitorDynamicWorkerService;
      Object.assign(worker, {
        dbService,
        logger,
        monitorService,
        closedSkippedGroups: new WeakSet(),
      });
      const job = {
        name: 'executeMonitorJob',
        timestamp: now,
        attemptsMade: 0,
        attemptsStarted: 0,
        opts: { attempts: 3 },
        moveToDelayed: jest.fn().mockResolvedValue(undefined),
        data: {
          monitorId,
          type: 'http_request',
          frequencyMinutes: 1,
          scheduledCheck: true,
          executionGroupId: cycleId,
          executionLocation: 'eu',
          expectedLocations: ['eu'],
          monitorCycle: true,
        },
        updateData: jest.fn().mockResolvedValue(undefined),
        getState: jest.fn().mockResolvedValue('failed'),
      };

      const run = () => {
        job.attemptsStarted++;
        return worker['processJob'](
          job as unknown as Job<MonitorJobDataDto>,
        ).then(
          () => undefined,
          (error: Error) => error,
        );
      };
      // The queue's three attempts, 5 and 10 seconds apart.
      away = true;
      let failure: Error | undefined;
      while (job.attemptsMade < 3) {
        failure = await run();
        // Delayed, not failed: the queue runs the job again later.
        if (!failure || failure instanceof DelayedError) break;
        job.attemptsMade++;
      }
      away = !backForFinalFailure;
      if (failure instanceof DelayedError) {
        // Without the database it is delayed again.
        failure = await run();
        if (away) {
          expect(failure).toBeInstanceOf(DelayedError);
          away = false;
          failure = await run();
        }
      }
      if (failure)
        await worker['handleFinalJobFailure'](
          job as unknown as Job<MonitorJobDataDto>,
          failure,
        ).catch(() => undefined);
      away = false;

      await new MonitorCycleService(
        dbService,
        {
          sendNotification: jest.fn().mockResolvedValue({ successful: 1 }),
        } as unknown as MonitorAlertService,
        {
          isHeld: jest.fn().mockResolvedValue({ blocked: false }),
        } as unknown as BillingHoldService,
      ).closeCycle(cycleId, new Date(now + 120_000));

      expect(executeMonitor).not.toHaveBeenCalled();
      const [monitor] = await db
        .select({ status: schema.monitors.status })
        .from(schema.monitors)
        .where(eq(schema.monitors.id, monitorId));
      const rows = await db
        .select({
          isUp: schema.monitorResults.isUp,
          details: schema.monitorResults.details,
        })
        .from(schema.monitorResults)
        .where(eq(schema.monitorResults.monitorId, monitorId));
      expect({ status: monitor.status, rows }).toEqual({
        status: 'up',
        rows: [],
      });
    },
  );
});
