/**
 * Real-PostgreSQL test of the incident signals a closed cycle leaves for the app. Skipped unless
 * MONITOR_CYCLE_TEST_DATABASE_URL is set (CI sets it).
 */
import type { ConfigService } from '@nestjs/config';
import { asc, eq } from 'drizzle-orm';
import * as schema from '../db/schema';
import type { DbService } from '../db/db.service';
import { MonitorAlertService } from '../monitor/services/monitor-alert.service';
import type { SreAlertTriageQueueService } from '../monitor/services/sre-alert-triage-queue.service';
import type { NotificationService } from '../notification/notification.service';
import type { BillingHoldService } from './billing-hold.service';
import {
  IncidentSignalOutboxService,
  SIGNAL_WRITE_DELAYS_MS,
} from './incident-signal-outbox.service';
import { MonitorCycleService } from './monitor-cycle.service';
import { createTestDatabase, seedMonitor } from './pg-test-database';

jest.setTimeout(120_000);

const url = process.env.MONITOR_CYCLE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('incident signals of closed cycles (PostgreSQL)', () => {
  let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
  let service: MonitorCycleService;
  let monitorId: string;

  beforeAll(async () => {
    testDb = await createTestDatabase(url!);
    const dbService = { db: testDb.db } as unknown as DbService;
    const config = { get: () => undefined } as unknown as ConfigService;
    service = new MonitorCycleService(
      dbService,
      new MonitorAlertService(
        dbService,
        config,
        {} as NotificationService,
        new IncidentSignalOutboxService(
          config,
          dbService,
        ) as unknown as SreAlertTriageQueueService,
      ),
      {
        isHeld: () => Promise.resolve({ blocked: false }),
      } as unknown as BillingHoldService,
    );
  });
  afterAll(async () => {
    if (testDb) await testDb.drop();
  });
  beforeEach(async () => {
    ({ monitorId } = await seedMonitor(testDb.db, testDb.client));
    await testDb.db
      .update(schema.monitors)
      .set({
        alertConfig: {
          enabled: false,
          incidentEnabled: true,
          failureThreshold: 1,
          recoveryThreshold: 1,
        } as never,
      })
      .where(eq(schema.monitors.id, monitorId));
  });

  const start = Date.now() - 60 * 60_000;
  const minute = (n: number) => new Date(start + n * 60_000);

  /** Runs one two-region check cycle to its alert step. */
  async function cycle(n: number, isUp: boolean, notified = true) {
    const id = `cycle-${monitorId}-${n}`;
    await testDb.db.insert(schema.monitorCycles).values({
      id,
      monitorId,
      scheduledFor: minute(n),
      deadlineAt: minute(n + 1),
      expectedLocations: ['eu', 'us'],
      strategy: 'majority',
      threshold: 50,
    });
    await testDb.db.insert(schema.monitorResults).values(
      ['eu', 'us'].map((location) => ({
        monitorId,
        location,
        executionGroupId: id,
        checkedAt: minute(n),
        status: isUp ? ('up' as const) : ('down' as const),
        isUp,
      })),
    );
    await expect(service.closeCycle(id, minute(n))).resolves.toBe('closed');
    await expect(service.notifyCycle(id)).resolves.toBe(notified);
    return id;
  }

  const signals = async () =>
    (
      await testDb.db
        .select()
        .from(schema.monitorIncidentSignals)
        .orderBy(asc(schema.monitorIncidentSignals.observedAt))
    ).map(({ kind, observedAt }) => [
      kind,
      (observedAt.getTime() - start) / 60_000,
    ]);

  it('records a one-check outage and its recovery, once each even when a cycle is delivered again', async () => {
    const down = await cycle(1, false);
    await cycle(2, true);
    expect(await signals()).toEqual([
      ['failure', 1],
      ['recovery', 2],
    ]);
    // As after a crash between the signal and the receipt.
    await testDb.db
      .update(schema.monitorCycles)
      .set({ notifiedAt: null })
      .where(eq(schema.monitorCycles.id, down));
    await service.notifyCycle(down);
    expect(await signals()).toHaveLength(2);
  });

  it('keeps the cycle owed when the recovery cannot be written, and writes it on the next attempt', async () => {
    await cycle(1, false);
    const { client } = testDb;
    await client`ALTER TABLE monitor_incident_signals ADD CONSTRAINT test_refuse CHECK (kind <> 'recovery') NOT VALID`;
    const delays = [...SIGNAL_WRITE_DELAYS_MS];
    SIGNAL_WRITE_DELAYS_MS.fill(1);
    try {
      await expect(cycle(2, true, false)).resolves.toBeDefined();
    } finally {
      SIGNAL_WRITE_DELAYS_MS.splice(0, delays.length, ...delays);
      await client`ALTER TABLE monitor_incident_signals DROP CONSTRAINT test_refuse`;
    }
    expect(await signals()).toEqual([['failure', 1]]);
    await expect(service.notifyCycle(`cycle-${monitorId}-2`)).resolves.toBe(
      true,
    );
    expect(await signals()).toEqual([
      ['failure', 1],
      ['recovery', 2],
    ]);
  });

  it('records each reminder of a continuing outage', async () => {
    for (let n = 1; n <= 7; n++) await cycle(n, false);
    // The first alert, then the reminder five failures later.
    expect(await signals()).toEqual([
      ['failure', 1],
      ['failure', 6],
    ]);
  });
});
