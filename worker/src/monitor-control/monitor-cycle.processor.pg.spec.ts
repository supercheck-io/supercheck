/** Real-PostgreSQL tests for the polling processor. Skipped without MONITOR_CYCLE_TEST_DATABASE_URL. */

import { MonitorService } from '../monitor/monitor.service';
import postgres = require('postgres');
import { drizzle } from 'drizzle-orm/postgres-js';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema';
import type { DbService } from '../db/db.service';
import type { MonitorAlertService } from '../monitor/services/monitor-alert.service';
import { MonitorCycleProcessor } from './monitor-cycle.processor';
import { BillingVerificationError } from './billing-hold.service';
import { MonitorCycleService } from './monitor-cycle.service';
import type { BillingHoldService } from './billing-hold.service';
import { createTestDatabase, seedMonitor } from './pg-test-database';

jest.setTimeout(120_000);

const url = process.env.MONITOR_CYCLE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('MonitorCycleProcessor (PostgreSQL)', () => {
  let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let processor: MonitorCycleProcessor;
  let monitorId: string;
  const sendNotification = jest.fn().mockResolvedValue({ successful: 1 });
  const alertService = {
    sendNotification,
    sendSslExpirationNotification: jest.fn(),
  } as unknown as MonitorAlertService;
  const billing = {
    isHeld: jest.fn().mockResolvedValue({ blocked: false }),
  } as unknown as BillingHoldService;

  const t0 = new Date('2026-10-21T10:00:00Z');
  const deadline = new Date('2026-10-21T10:05:00Z');

  beforeAll(async () => {
    testDb = await createTestDatabase(url!);
    ({ client, db } = testDb);
    const dbService = { db } as unknown as DbService;
    processor = new MonitorCycleProcessor(
      dbService,
      new MonitorCycleService(dbService, alertService, billing),
    );
  });
  afterAll(async () => {
    if (testDb) await testDb.drop();
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    ({ monitorId } = await seedMonitor(db, client));
  });

  const open = (id: string, strategy: 'all' | 'any' | 'majority' = 'all') =>
    db.insert(schema.monitorCycles).values({
      id,
      monitorId,
      scheduledFor: t0,
      deadlineAt: deadline,
      expectedLocations: ['eu', 'us'],
      strategy,
      threshold: 50,
    });
  const report = (id: string, location: string, isUp = true) =>
    db.insert(schema.monitorResults).values({
      monitorId,
      location,
      checkedAt: new Date(t0.getTime() + 1000),
      status: isUp ? 'up' : 'down',
      isUp,
      executionGroupId: id,
    });
  const hint = (cycleId: string, location: string) =>
    db.insert(schema.monitorCycleArrivals).values({ cycleId, location });
  const cycle = async (id: string) =>
    (
      await db
        .select()
        .from(schema.monitorCycles)
        .where(eq(schema.monitorCycles.id, id))
    )[0];

  it('closes a cycle by arrival from a stale-drop hint, before the deadline', async () => {
    await open('p-stale', 'all');
    await report('p-stale', 'eu');
    const worker = Object.assign(Object.create(MonitorService.prototype), {
      dbService: { db },
      logger: { warn: jest.fn() },
    }) as MonitorService;
    await worker.dropStaleRegion(monitorId, 'p-stale', 'us', true);
    await processor.tick(new Date(t0.getTime() + 3000));
    expect(await cycle('p-stale')).toMatchObject({
      status: 'closed',
      closedBy: 'arrival',
      resultStatus: 'up',
    });
  });

  it('closes a decisive cycle from an arrival hint without waiting for the deadline, and notifies once', async () => {
    await open('p1', 'any');
    await report('p1', 'eu');
    await hint('p1', 'eu');
    await processor.tick(new Date(t0.getTime() + 5000));
    expect(await cycle('p1')).toMatchObject({
      status: 'closed',
      closedBy: 'arrival',
      resultStatus: 'up',
    });
    expect((await cycle('p1')).notifiedAt).not.toBeNull();
    const [arrival] =
      await client`SELECT processed_at FROM monitor_cycle_arrivals WHERE cycle_id = 'p1'`;
    expect(arrival.processed_at).not.toBeNull();
    // Recovery from up->up sends nothing; status stays up.
    expect((await db.select().from(schema.monitors))[0].status).toBe('up');
  });

  it('leaves an undecided cycle open and closes it at the deadline even when every hint was lost', async () => {
    await open('p2');
    await report('p2', 'eu');
    await processor.tick(new Date(t0.getTime() + 10_000));
    expect((await cycle('p2')).status).toBe('open');
    await processor.tick(new Date(deadline.getTime() + 1000));
    expect(await cycle('p2')).toMatchObject({
      status: 'closed',
      closedBy: 'deadline',
      resultStatus: 'down',
      missingLocations: ['us'],
    });
    expect(sendNotification).toHaveBeenCalledTimes(1);
  });

  it('closes an all-offline cycle with no results and no hints at the deadline', async () => {
    await open('p3');
    await processor.tick(new Date(deadline.getTime() + 1000));
    expect(await cycle('p3')).toMatchObject({
      status: 'closed',
      observedLocations: [],
      missingLocations: ['eu', 'us'],
    });
    expect(sendNotification).toHaveBeenCalledTimes(1);
  });

  it('keeps a hint re-armed after it was claimed, so the retried result is evaluated next tick', async () => {
    await open('p4');
    await report('p4', 'eu', false);
    await hint('p4', 'eu');
    await processor.tick(new Date(t0.getTime() + 2000));
    expect((await cycle('p4')).status).toBe('closed'); // all strategy: one down is decisive
    // A later retry upserts the hint again; it must be pending, not erased.
    await client`UPDATE monitor_cycle_arrivals SET processed_at = NULL WHERE cycle_id = 'p4'`;
    const [pending] =
      await client`SELECT count(*)::int AS n FROM monitor_cycle_arrivals WHERE processed_at IS NULL`;
    expect(pending.n).toBe(1);
    await processor.tick(new Date(t0.getTime() + 4000));
    expect(await cycle('p4')).toMatchObject({ status: 'closed' });
    expect(sendNotification).toHaveBeenCalledTimes(1);
  });

  it('repairs a closed cycle whose notification step crashed, once the grace period passes', async () => {
    await open('p5');
    // A crash after the closure commit but before delivery leaves no receipt.
    const crash = jest
      .spyOn(MonitorCycleService.prototype, 'notifyCycle')
      .mockRejectedValueOnce(new Error('process died'));
    await processor.tick(new Date(deadline.getTime() + 1000));
    crash.mockRestore();
    expect((await cycle('p5')).status).toBe('closed');
    expect((await cycle('p5')).notifiedAt).toBeNull();
    expect(processor.snapshot().notifyFailures).toBeGreaterThanOrEqual(1);
    // Inside the grace period nothing is retried.
    await processor.tick(new Date(deadline.getTime() + 20_000));
    expect((await cycle('p5')).notifiedAt).toBeNull();
    // The crash counted as one attempt, so repair waits two minutes after closure.
    await processor.tick(new Date(deadline.getTime() + 130_000));
    expect((await cycle('p5')).notifiedAt).not.toBeNull();
    expect(sendNotification).toHaveBeenCalledTimes(1);
  });

  it('isolates a failing cycle so the rest of the batch still closes', async () => {
    await open('p6');
    await open('p7');
    const spy = jest
      .spyOn(MonitorCycleService.prototype, 'closeCycle')
      .mockImplementationOnce(() => Promise.reject(new Error('poison')));
    await processor.tick(new Date(deadline.getTime() + 1000));
    spy.mockRestore();
    const statuses = [
      (await cycle('p6')).status,
      (await cycle('p7')).status,
    ].sort();
    expect(statuses).toEqual(['closed', 'open']);
    expect(processor.snapshot().cycleFailures).toBeGreaterThanOrEqual(1);
  });

  it('re-arms an arrival hint when its closure failed, so the cycle is retried before the deadline', async () => {
    await open('p-rearm', 'any');
    await report('p-rearm', 'eu');
    await hint('p-rearm', 'eu');
    const spy = jest
      .spyOn(MonitorCycleService.prototype, 'closeCycle')
      .mockImplementationOnce(() => Promise.reject(new Error('transient')));
    await processor.tick(new Date(t0.getTime() + 5000));
    spy.mockRestore();
    expect((await cycle('p-rearm')).status).toBe('open');
    const [armed] =
      await client`SELECT processed_at FROM monitor_cycle_arrivals WHERE cycle_id = 'p-rearm'`;
    expect(armed.processed_at).toBeNull();
    // Retried once its backoff passes, still before the deadline.
    (processor as unknown as { failing: Map<string, unknown> }).failing.clear();
    await processor.tick(new Date(t0.getTime() + 6000));
    expect(await cycle('p-rearm')).toMatchObject({
      status: 'closed',
      closedBy: 'arrival',
    });
  });

  it('re-arms the hints it claimed but did not close when it is stopping', async () => {
    await open('p-stop', 'any');
    await report('p-stop', 'eu');
    await hint('p-stop', 'eu');
    const internals = processor as unknown as {
      stopping: boolean;
      processArrivals(now: Date): Promise<number>;
    };
    internals.stopping = true;
    try {
      await internals.processArrivals(new Date(t0.getTime() + 5000));
    } finally {
      internals.stopping = false;
    }
    expect((await cycle('p-stop')).status).toBe('open');
    const [armed] =
      await client`SELECT processed_at FROM monitor_cycle_arrivals WHERE cycle_id = 'p-stop'`;
    expect(armed.processed_at).toBeNull();
  });

  it('still closes claimed cycles when loading their deadlines fails', async () => {
    await open('p-dl', 'any');
    await report('p-dl', 'eu');
    await hint('p-dl', 'eu');
    const db = (
      processor as unknown as {
        dbService: { db: { select: (...a: unknown[]) => unknown } };
      }
    ).dbService.db;
    const spy = jest.spyOn(db, 'select').mockImplementationOnce(() => ({
      from: () => ({ where: () => Promise.reject(new Error('lookup failed')) }),
    }));
    await (
      processor as unknown as { processArrivals(now: Date): Promise<number> }
    ).processArrivals(new Date(t0.getTime() + 5000));
    spy.mockRestore();
    expect(await cycle('p-dl')).toMatchObject({
      status: 'closed',
      closedBy: 'arrival',
    });
  });

  it('reports arrival lag and overdue age and deletes finished cycles past retention', async () => {
    await open('p8');
    await hint('p8', 'eu');
    await client`UPDATE monitor_cycle_arrivals SET created_at = ${new Date(t0.getTime() - 30_000).toISOString()}::timestamptz WHERE cycle_id = 'p8'`;
    await client`UPDATE monitor_cycles SET status = 'closed', closed_by = 'deadline', result_status = 'down', closed_at = ${new Date(t0.getTime() - 40 * 86_400_000).toISOString()}::timestamptz, notified_at = ${t0.toISOString()}::timestamptz WHERE id = 'p8'`;
    await open('p9');
    // Retention sweeps are rate-limited to every 10 minutes; move the clock past that window.
    await processor.tick(new Date(deadline.getTime() + 3_600_000));
    const [gone] =
      await client`SELECT count(*)::int AS n FROM monitor_cycles WHERE id = 'p8'`;
    expect(gone.n).toBe(0);
    expect(processor.snapshot().retentionDeleted).toBeGreaterThanOrEqual(1);
    expect((await cycle('p9')).status).toBe('closed');
  });

  describe('review hardening', () => {
    it('keeps retention caught up when more than one batch is eligible', async () => {
      // Dated from t0, not the wall clock: the tick below runs at a fixed time.
      const daysBefore = (days: number) =>
        new Date(t0.getTime() - days * 86_400_000).toISOString();
      await client`INSERT INTO monitor_cycles (id, monitor_id, scheduled_for, deadline_at, expected_locations, strategy, threshold, status, closed_at, closed_by, result_status, notified_at)
        SELECT 'old-' || g, ${monitorId}::uuid, ${daysBefore(40)}::timestamptz, ${daysBefore(40)}::timestamptz, '["eu"]'::jsonb, 'all', 100, 'closed', ${daysBefore(39)}::timestamptz, 'deadline', 'down', ${t0.toISOString()}::timestamptz
        FROM generate_series(1, 1200) g`;
      // Later than every earlier tick in this file: sweeps are rate-limited to every 10 minutes.
      await processor.tick(new Date(deadline.getTime() + 86_400_000));
      const [left] =
        await client`SELECT count(*)::int AS n FROM monitor_cycles WHERE id LIKE 'old-%'`;
      expect(left.n).toBe(0);
      expect(processor.snapshot().retentionDeleted).toBeGreaterThanOrEqual(
        1200,
      );
    });

    it('drains a backlog larger than the old fixed batch cap', async () => {
      const daysBefore = (days: number) =>
        new Date(t0.getTime() - days * 86_400_000).toISOString();
      await client`INSERT INTO monitor_cycles (id, monitor_id, scheduled_for, deadline_at, expected_locations, strategy, threshold, status, closed_at, closed_by, result_status, notified_at)
        SELECT 'big-' || g, ${monitorId}::uuid, ${daysBefore(40)}::timestamptz, ${daysBefore(40)}::timestamptz, '["eu"]'::jsonb, 'all', 100, 'closed', ${daysBefore(39)}::timestamptz, 'deadline', 'down', ${t0.toISOString()}::timestamptz
        FROM generate_series(1, 10600) g`;
      // A sweep stops at its wall-clock budget, so a slow runner may need another (10 minutes apart).
      let left = 10_600;
      for (let sweep = 0; sweep < 5 && left > 0; sweep++) {
        await processor.tick(
          new Date(deadline.getTime() + 2 * 86_400_000 + sweep * 11 * 60_000),
        );
        [{ n: left }] =
          await client`SELECT count(*)::int AS n FROM monitor_cycles WHERE id LIKE 'big-%'`;
      }
      expect(left).toBe(0);
    }, 60_000);

    it('backs a repeatedly failing cycle off so healthy cycles still close', async () => {
      await open('poison');
      await open('healthy');
      const original = MonitorCycleService.prototype.closeCycle;
      const spy = jest
        .spyOn(MonitorCycleService.prototype, 'closeCycle')
        .mockImplementation(function (
          this: MonitorCycleService,
          id: string,
          at?: Date,
        ) {
          return id === 'poison'
            ? Promise.reject(new Error('deterministic failure'))
            : original.call(this, id, at);
        });
      const at = new Date(deadline.getTime() + 1000);
      await processor.tick(at);
      const firstCalls = spy.mock.calls.filter(
        ([id]) => id === 'poison',
      ).length;
      await processor.tick(at);
      // Second tick lands inside the backoff window: the poison cycle is not retried.
      expect(spy.mock.calls.filter(([id]) => id === 'poison').length).toBe(
        firstCalls,
      );
      expect((await cycle('healthy')).status).toBe('closed');
      expect((await cycle('poison')).status).toBe('open');
      spy.mockRestore();
    });

    it('closes a ready cycle when more than a batch of earlier cycles are in backoff, and forgets closed ones', async () => {
      await client`INSERT INTO monitor_cycles (id, monitor_id, scheduled_for, deadline_at, expected_locations, strategy, threshold)
        SELECT 'bo-' || g, ${monitorId}::uuid, ${t0.toISOString()}::timestamptz, ${new Date(deadline.getTime() - 60_000).toISOString()}::timestamptz, '["eu"]'::jsonb, 'any', 100
        FROM generate_series(1, 260) g`;
      await open('ready');
      const failing = (
        processor as unknown as { failing: Map<string, unknown> }
      ).failing;
      for (let g = 1; g <= 260; g++)
        failing.set(`bo-${g}`, {
          failures: 1,
          billingFailures: 0,
          nextAt: Date.now() + 60_000,
        });
      failing.set('gone', { failures: 1, billingFailures: 0, nextAt: 0 });
      await processor.tick(new Date(deadline.getTime() + 1000));
      expect((await cycle('ready')).status).toBe('closed');
      expect((await cycle('bo-1')).status).toBe('open');
      expect(failing.has('gone')).toBe(false);
      expect(failing.has('bo-1')).toBe(true);
    });

    it.each([
      [
        'a billing outage below its limit stays open',
        () => new BillingVerificationError('down'),
        { failures: 0, billingFailures: 19 },
        'open',
      ],
      [
        'a prolonged billing outage is never aborted',
        () => new BillingVerificationError('down'),
        { failures: 0, billingFailures: 500 },
        'open',
      ],
      [
        'another persistent failure at its limit is aborted',
        () => new Error('poison'),
        { failures: 19, billingFailures: 0 },
        'aborted',
      ],
      [
        'a transient error after a long outage does not trip the lower limit',
        () => new Error('lock timeout'),
        { failures: 2, billingFailures: 60 },
        'open',
      ],
      [
        'a billing error on a cycle open past 24 h is aborted',
        () => new BillingVerificationError('no plan limits'),
        { failures: 0, billingFailures: 3 },
        'aborted',
        25 * 3_600_000,
      ],
    ])('%s', async (_name, makeError, seed, status, ageMs = 1000) => {
      await open('limit');
      const spy = jest
        .spyOn(MonitorCycleService.prototype, 'closeCycle')
        .mockRejectedValue(makeError());
      (processor as unknown as { failing: Map<string, unknown> }).failing.set(
        'limit',
        { ...seed, nextAt: 0 },
      );
      const before = processor.snapshot();
      await processor.tick(new Date(deadline.getTime() + ageMs));
      expect((await cycle('limit')).status).toBe(status);
      const after = processor.snapshot();
      // Billing outages count as close failures too, so operators are alerted before an abort.
      expect(after.cycleFailures - before.cycleFailures).toBe(1);
      expect(after.abortedCycles - before.abortedCycles).toBe(
        status === 'aborted' ? 1 : 0,
      );
      spy.mockRestore();
    });

    it('aborts a cycle past 24 h whose closure keeps failing on billing, even when it retries through arrival hints', async () => {
      await open('arrival-age', 'any');
      await report('arrival-age', 'eu');
      await hint('arrival-age', 'eu');
      const spy = jest
        .spyOn(MonitorCycleService.prototype, 'closeCycle')
        .mockRejectedValue(new BillingVerificationError('down'));
      await processor.tick(new Date(deadline.getTime() + 25 * 3_600_000));
      spy.mockRestore();
      expect((await cycle('arrival-age')).status).toBe('aborted');
    });

    it('does not count an abort that failed to persist', async () => {
      await open('abort-fails');
      const close = jest
        .spyOn(MonitorCycleService.prototype, 'closeCycle')
        .mockRejectedValue(new Error('poison'));
      const abort = jest
        .spyOn(MonitorCycleService.prototype, 'abortCycle')
        .mockRejectedValue(new Error('db down'));
      (processor as unknown as { failing: Map<string, unknown> }).failing.set(
        'abort-fails',
        { failures: 19, billingFailures: 0, nextAt: 0 },
      );
      const before = processor.snapshot().abortedCycles;
      await processor.tick(new Date(deadline.getTime() + 1000));
      expect(processor.snapshot().abortedCycles).toBe(before);
      expect((await cycle('abort-fails')).status).toBe('open');
      // The backoff survives the failed abort, so the cycle is not retried on every pass.
      const kept = (
        processor as unknown as { failing: Map<string, { nextAt: number }> }
      ).failing.get('abort-fails');
      expect(kept?.nextAt).toBeGreaterThan(Date.now());
      close.mockRestore();
      abort.mockRestore();
    });

    it('never backs a young cycle off past the 24 h age bound', async () => {
      await open('near-bound');
      const close = jest
        .spyOn(MonitorCycleService.prototype, 'closeCycle')
        .mockRejectedValue(new Error('poison'));
      (processor as unknown as { failing: Map<string, unknown> }).failing.set(
        'near-bound',
        { failures: 10, billingFailures: 0, nextAt: 0 },
      );
      // 30 s before the bound; a 5 min backoff would otherwise overshoot it.
      const now = new Date(deadline.getTime() + 24 * 60 * 60_000 - 30_000);
      const realNow = Date.now;
      Date.now = () => now.getTime();
      try {
        await processor.tick(now);
      } finally {
        Date.now = realNow;
      }
      const state = (
        processor as unknown as { failing: Map<string, { nextAt: number }> }
      ).failing.get('near-bound');
      expect(state?.nextAt).toBe(deadline.getTime() + 24 * 60 * 60_000);
      close.mockRestore();
    });

    it('asks for an immediate next pass when a full batch of overdue cycles was found', async () => {
      await client`INSERT INTO monitor_cycles (id, monitor_id, scheduled_for, deadline_at, expected_locations, strategy, threshold)
        SELECT 'bulk-' || g, ${monitorId}::uuid, ${t0.toISOString()}::timestamptz, ${deadline.toISOString()}::timestamptz, '["eu"]'::jsonb, 'any', 100
        FROM generate_series(1, 60) g`;
      expect(await processor.tick(new Date(deadline.getTime() + 1000))).toBe(
        true,
      );
      expect(await processor.tick(new Date(deadline.getTime() + 2000))).toBe(
        false,
      );
      const [open] =
        await client`SELECT count(*)::int AS n FROM monitor_cycles WHERE status = 'open'`;
      expect(open.n).toBe(0);
    });

    it('waits one minute per failed attempt before repairing a notification', async () => {
      await open('backoff');
      await processor.tick(new Date(deadline.getTime() + 1000));
      await client`UPDATE monitor_cycles SET notified_at = NULL, notify_attempts = 2, closed_at = ${deadline.toISOString()}::timestamptz WHERE id = 'backoff'`;
      sendNotification.mockClear();
      await processor.tick(new Date(deadline.getTime() + 150_000)); // inside 3 minutes
      expect((await cycle('backoff')).notifiedAt).toBeNull();
      await processor.tick(new Date(deadline.getTime() + 200_000)); // past 3 minutes
      expect((await cycle('backoff')).notifiedAt).not.toBeNull();
    });

    it('does not let one hanging notification stall other cycles, and counts it as an attempt', async () => {
      process.env.MISSING_CYCLE_NOTIFY_BUDGET_MS = '600';
      await open('hang');
      await open('quick');
      const original = MonitorCycleService.prototype.notifyCycle;
      const spy = jest
        .spyOn(MonitorCycleService.prototype, 'notifyCycle')
        .mockImplementation(function (this: MonitorCycleService, id: string) {
          return id === 'hang'
            ? new Promise<boolean>(() => undefined)
            : original.call(this, id);
        });
      const started = Date.now();
      await processor.tick(new Date(deadline.getTime() + 1000));
      spy.mockRestore();
      delete process.env.MISSING_CYCLE_NOTIFY_BUDGET_MS;
      expect(Date.now() - started).toBeLessThan(10_000);
      expect((await cycle('quick')).status).toBe('closed');
      expect((await cycle('quick')).notifiedAt).not.toBeNull();
      expect(await cycle('hang')).toMatchObject({
        status: 'closed',
        notifiedAt: null,
        notifyAttempts: 1,
      });
    });

    it('closes every due cycle before sending any notification', async () => {
      await open('o1');
      await open('o2');
      const order: string[] = [];
      const closeSpy = jest.spyOn(MonitorCycleService.prototype, 'closeCycle');
      const notifySpy = jest.spyOn(
        MonitorCycleService.prototype,
        'notifyCycle',
      );
      closeSpy.mockImplementation((id: string) => {
        order.push(`close:${id}`);
        return Promise.resolve('closed' as const);
      });
      notifySpy.mockImplementation(async (id: string) => {
        order.push(`notify:${id}`);
        return true;
      });
      await processor.tick(new Date(deadline.getTime() + 1000));
      closeSpy.mockRestore();
      notifySpy.mockRestore();
      const firstNotify = order.findIndex((entry) =>
        entry.startsWith('notify:'),
      );
      const lastClose = order
        .map((entry) => entry.startsWith('close:'))
        .lastIndexOf(true);
      expect(firstNotify).toBeGreaterThan(lastClose);
    });

    it('aborts an open cycle explicitly and records thrown notification failures as bounded attempts', async () => {
      await open('abortme');
      await processor['cycles'].abortCycle('abortme');
      expect(await cycle('abortme')).toMatchObject({ status: 'aborted' });
      await open('failing');
      await processor['cycles'].closeCycle(
        'failing',
        new Date(deadline.getTime() + 1000),
      );
      for (let i = 0; i < 5; i++)
        await processor['cycles'].recordNotifyFailure('failing');
      expect(await cycle('failing')).toMatchObject({ notifyAttempts: 5 });
      expect((await cycle('failing')).notifiedAt).not.toBeNull();
    });
  });
});
