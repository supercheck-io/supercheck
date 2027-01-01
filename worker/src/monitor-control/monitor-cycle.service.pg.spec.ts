/**
 * Real-PostgreSQL tests for cycle closure. Skipped unless MONITOR_CYCLE_TEST_DATABASE_URL is set
 * (CI sets it): races between closers cannot be proven with a mock. Migrations are applied by the
 * app's own runner into a throwaway database.
 */
import postgres = require('postgres');
import { drizzle } from 'drizzle-orm/postgres-js';
import { MonitorEvaluator } from '../monitor/monitor-evaluator';
import { MonitorService } from '../monitor/monitor.service';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema';
import type { DbService } from '../db/db.service';
import type { MonitorAlertService } from '../monitor/services/monitor-alert.service';
import {
  MAX_NOTIFY_ATTEMPTS,
  MonitorCycleService,
} from './monitor-cycle.service';
import {
  BillingVerificationError,
  type BillingHoldService,
} from './billing-hold.service';
import { createTestDatabase, seedMonitor } from './pg-test-database';

jest.setTimeout(120_000);

const url = process.env.MONITOR_CYCLE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('MonitorCycleService (PostgreSQL)', () => {
  let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let service: MonitorCycleService;
  let monitorId: string;
  const sendNotification = jest.fn().mockResolvedValue({ successful: 1 });
  const alertService = {
    sendNotification,
    sendSslExpirationNotification: jest.fn(),
  } as unknown as MonitorAlertService;
  const isHeld = jest.fn().mockResolvedValue({ blocked: false });
  const billing = { isHeld } as unknown as BillingHoldService;

  beforeAll(async () => {
    testDb = await createTestDatabase(url!);
    ({ client, db } = testDb);
    service = new MonitorCycleService(
      { db } as unknown as DbService,
      alertService,
      billing,
    );
  });

  afterAll(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    isHeld.mockResolvedValue({ blocked: false });
    ({ monitorId } = await seedMonitor(db, client));
    // Back to the migrated state: a test may have dropped it to stage rows written before it existed.
    await client.unsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "monitor_results_group_location_uidx" ON "monitor_results" ("monitor_id","execution_group_id","location") WHERE "execution_group_id" IS NOT NULL AND "details"->>'synthetic' IS DISTINCT FROM 'true' AND "details"->>'workerFailure' IS DISTINCT FROM 'true'`,
    );
  });

  // Rows from before the one-result-per-region index, which can hold a second real row for a region.
  const withoutResultIndex = () =>
    client.unsafe(`DROP INDEX IF EXISTS "monitor_results_group_location_uidx"`);

  const t0 = new Date('2026-10-21T10:00:00Z');
  const deadline = new Date('2026-10-21T10:05:00Z');
  const afterDeadline = new Date('2026-10-21T10:05:01Z');

  async function openCycle(
    id: string,
    options: {
      locations?: string[];
      strategy?: 'all' | 'any' | 'majority';
      threshold?: number;
      scheduledFor?: Date;
      deadlineAt?: Date;
    } = {},
  ) {
    await db.insert(schema.monitorCycles).values({
      id,
      monitorId,
      scheduledFor: options.scheduledFor ?? t0,
      deadlineAt: options.deadlineAt ?? deadline,
      expectedLocations: options.locations ?? ['eu', 'us', 'ap'],
      strategy: options.strategy ?? 'majority',
      threshold: options.threshold ?? 50,
    });
  }

  it('neutrally aborts a skipped regional group and retains observed diagnostics', async () => {
    await openCycle('skip-neutral');
    await report('skip-neutral', 'eu', false);
    const before = await db.query.monitors.findFirst({
      where: eq(schema.monitors.id, monitorId),
    });
    const worker = Object.assign(Object.create(MonitorService.prototype), {
      dbService: { db },
      logger: { warn: jest.fn() },
    }) as MonitorService;
    await worker.skipDistributedMonitorGroup(monitorId, 'skip-neutral', true);
    expect(
      await db.query.monitorCycles.findFirst({
        where: eq(schema.monitorCycles.id, 'skip-neutral'),
      }),
    ).toMatchObject({ status: 'aborted', notifiedAt: expect.any(Date) });
    await service.closeCycle('skip-neutral', afterDeadline);
    expect(
      await db.query.monitors.findFirst({
        where: eq(schema.monitors.id, monitorId),
      }),
    ).toEqual(before);
    expect(
      await db.query.monitorResults.findMany({
        where: eq(schema.monitorResults.executionGroupId, 'skip-neutral'),
      }),
    ).toHaveLength(1);
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it.each([
    [false, 'down'],
    [true, 'up'],
  ])(
    'judges a cycle over the regions that ran when another went stale (eu up=%s)',
    async (euUp, expected) => {
      const id = `stale-${expected}`;
      await openCycle(id, { locations: ['eu', 'us'], strategy: 'all' });
      await report(id, 'eu', euUp);
      const worker = Object.assign(Object.create(MonitorService.prototype), {
        dbService: { db },
        logger: { warn: jest.fn() },
      }) as MonitorService;
      await worker.dropStaleRegion(monitorId, id, 'us', true, ['eu', 'us']);
      // Decided on arrival, well before the deadline, with no synthetic row for the stale region.
      expect(await service.closeCycle(id, t0)).toBe('closed');
      expect(await cycleRow(id)).toMatchObject({ resultStatus: expected });
      expect(await results(id)).toHaveLength(1);
    },
  );

  it('keeps every concurrent stale drop, so none returns to the expected set', async () => {
    await openCycle('stale-concurrent', {
      locations: ['eu', 'us', 'ap'],
      strategy: 'all',
    });
    await report('stale-concurrent', 'ap', true);
    const worker = Object.assign(Object.create(MonitorService.prototype), {
      dbService: { db },
      logger: { warn: jest.fn() },
    }) as MonitorService;
    await Promise.all(
      ['eu', 'us'].map((region) =>
        worker.dropStaleRegion(monitorId, 'stale-concurrent', region, true),
      ),
    );
    expect((await cycleRow('stale-concurrent')).expectedLocations).toEqual([
      'ap',
    ]);
    expect(await service.closeCycle('stale-concurrent', t0)).toBe('closed');
    expect(await results('stale-concurrent')).toHaveLength(1);
  });

  it('aborts a cycle whose every region went stale', async () => {
    await openCycle('stale-all', { locations: ['eu', 'us'] });
    const worker = Object.assign(Object.create(MonitorService.prototype), {
      dbService: { db },
      logger: { warn: jest.fn() },
    }) as MonitorService;
    await worker.dropStaleRegion(monitorId, 'stale-all', 'eu', true);
    await worker.dropStaleRegion(monitorId, 'stale-all', 'us', true);
    expect(await cycleRow('stale-all')).toMatchObject({ status: 'aborted' });
  });

  it('does not write synthetic Down rows for regions never enqueued (no live worker)', async () => {
    // The app snapshots only the enqueued regions, so the skipped third region is not expected.
    await openCycle('partial-skip', {
      locations: ['eu', 'us'],
      strategy: 'all',
    });
    await report('partial-skip', 'eu', true);
    await report('partial-skip', 'us', true);
    expect(await service.closeCycle('partial-skip', afterDeadline)).toBe(
      'closed',
    );
    expect(await results('partial-skip')).toHaveLength(2);
    expect(await cycleRow('partial-skip')).toMatchObject({
      resultStatus: 'up',
    });
  });

  it('does not replace an already closed cycle with an abort', async () => {
    await openCycle('skip-after-closed');
    await db
      .update(schema.monitorCycles)
      .set({ status: 'closed', resultStatus: 'up', closedAt: afterDeadline })
      .where(eq(schema.monitorCycles.id, 'skip-after-closed'));
    const worker = Object.assign(Object.create(MonitorService.prototype), {
      dbService: { db },
      logger: { warn: jest.fn() },
    }) as MonitorService;
    await worker.skipDistributedMonitorGroup(
      monitorId,
      'skip-after-closed',
      true,
    );
    expect(
      await db.query.monitorCycles.findFirst({
        where: eq(schema.monitorCycles.id, 'skip-after-closed'),
      }),
    ).toMatchObject({ status: 'closed', resultStatus: 'up' });
  });

  async function report(
    cycleId: string,
    location: string,
    isUp: boolean,
    checkedAt = new Date(t0.getTime() + 1000),
    inMaintenance = false,
  ) {
    await db.insert(schema.monitorResults).values({
      monitorId,
      location,
      checkedAt,
      status: isUp ? 'up' : 'down',
      isUp,
      responseTimeMs: isUp ? 120 : null,
      executionGroupId: cycleId,
      // As saveMonitorResultToDb stores it: the decision at this row's own check time.
      inMaintenance,
    });
  }

  const cycleRow = async (id: string) =>
    (
      await db
        .select()
        .from(schema.monitorCycles)
        .where(eq(schema.monitorCycles.id, id))
    )[0];
  const monitorRow = async () =>
    (
      await db
        .select()
        .from(schema.monitors)
        .where(eq(schema.monitors.id, monitorId))
    )[0];
  const results = (id: string) =>
    db
      .select()
      .from(schema.monitorResults)
      .where(eq(schema.monitorResults.executionGroupId, id));

  it('waits while quorum is still undecided and the deadline has not passed', async () => {
    await openCycle('c1', { strategy: 'all' });
    await report('c1', 'eu', true);
    expect(
      await service.closeCycle('c1', new Date(t0.getTime() + 10_000)),
    ).toBe('waiting');
    expect((await cycleRow('c1')).status).toBe('open');
  });

  it('closes a missing-region cycle down at the deadline with an explicit failed row', async () => {
    await openCycle('c2', { strategy: 'all' });
    await report('c2', 'eu', true);
    await report('c2', 'us', true);
    expect(await service.closeCycle('c2', afterDeadline)).toBe('closed');
    const cycle = await cycleRow('c2');
    expect(cycle).toMatchObject({
      status: 'closed',
      closedBy: 'deadline',
      resultStatus: 'down',
      missingLocations: ['ap'],
      notifiedAt: null,
    });
    expect(cycle.evaluation).toMatchObject({
      previousStatus: 'up',
      currentStatus: 'down',
    });
    const synthetic = (await results('c2')).filter(
      (r) => (r.details as { synthetic?: boolean })?.synthetic,
    );
    expect(synthetic).toHaveLength(1);
    expect(synthetic[0]).toMatchObject({
      location: 'ap',
      isUp: false,
      responseTimeMs: null,
    });
    expect((await monitorRow()).status).toBe('down');
  });

  it('closes an all-offline cycle exactly once, down, with every region missing', async () => {
    await openCycle('c3');
    expect(await service.closeCycle('c3', afterDeadline)).toBe('closed');
    expect(await cycleRow('c3')).toMatchObject({
      resultStatus: 'down',
      observedLocations: [],
      missingLocations: ['eu', 'us', 'ap'],
    });
    expect(await results('c3')).toHaveLength(3);
    expect((await monitorRow()).status).toBe('down');
  });

  it('closes early on a decisive arrival without writing failed rows for regions yet to report', async () => {
    await openCycle('c4');
    await report('c4', 'eu', true);
    await report('c4', 'us', true);
    expect(await service.closeCycle('c4', new Date(t0.getTime() + 5000))).toBe(
      'closed',
    );
    expect(await cycleRow('c4')).toMatchObject({
      closedBy: 'arrival',
      resultStatus: 'up',
      missingLocations: ['ap'],
    });
    expect(await results('c4')).toHaveLength(2);
  });

  describe('maintenance and the shared failure count', () => {
    const at = (seconds: number) => new Date(t0.getTime() + seconds * 1000);
    async function multiRegion(
      aggregatedAlertState?: object,
      status: 'up' | 'down' = 'up',
    ) {
      await db
        .update(schema.monitors)
        .set({
          status,
          config: {
            locationConfig: {
              enabled: true,
              locations: ['eu', 'us', 'ap'],
              strategy: 'majority',
            },
            ...(aggregatedAlertState ? { aggregatedAlertState } : {}),
          } as never,
        })
        .where(eq(schema.monitors.id, monitorId));
    }
    async function window(from: Date, to: Date) {
      await client`INSERT INTO maintenance_windows (id, organization_id, project_id, title, scope, recurrence, timezone, local_start_time, duration_minutes, starts_on, occurrence_starts_at, occurrence_ends_at)
        SELECT uuidv7(), organization_id, project_id, 'Deploy', 'project', 'once', 'UTC', '10:00', 60, '2026-10-21',
          ${from.toISOString()}::timestamptz, ${to.toISOString()}::timestamptz
        FROM monitors WHERE id = ${monitorId}`;
    }
    afterEach(async () => {
      await client`DELETE FROM maintenance_windows`;
    });

    it('freezes when every result was checked inside a window that began after the cycle was scheduled, and sends no alert', async () => {
      await multiRegion();
      await window(at(30), at(3600));
      await openCycle('mw1');
      await report('mw1', 'eu', false, at(60), true);
      await report('mw1', 'us', false, at(60), true);
      expect(await service.closeCycle('mw1', at(65))).toBe('closed');
      expect((await cycleRow('mw1')).evaluation).toMatchObject({
        currentStatus: 'down',
        alertState: { consecutiveFailureCount: 0, maintenanceOnly: true },
      });
      await service.notifyCycle('mw1');
      expect(sendNotification).not.toHaveBeenCalledWith(
        monitorId,
        'failure',
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    });

    it('counts a cycle with any result checked outside the window, so a real outage is not hidden', async () => {
      await multiRegion();
      await window(at(30), at(3600));
      await openCycle('mw2');
      await report('mw2', 'eu', false, at(10), false);
      await report('mw2', 'us', false, at(40), true);
      expect(await service.closeCycle('mw2', at(45))).toBe('closed');
      expect((await cycleRow('mw2')).evaluation?.alertState).toMatchObject({
        consecutiveFailureCount: 1,
      });
      expect((await cycleRow('mw2')).evaluation?.alertState).not.toHaveProperty(
        'maintenanceOnly',
      );
    });

    it('keeps an outage that began before the window where it was, without resetting or advancing it', async () => {
      await multiRegion(
        {
          consecutiveFailureCount: 2,
          consecutiveSuccessCount: 0,
          alertsSentForFailure: 1,
          alertsSentForRecovery: 0,
        },
        'down',
      );
      await window(at(-60), at(3600));
      await openCycle('mw3');
      await report('mw3', 'eu', false, at(5), true);
      await report('mw3', 'us', false, at(5), true);
      expect(await service.closeCycle('mw3', at(10))).toBe('closed');
      expect((await cycleRow('mw3')).evaluation?.alertState).toMatchObject({
        consecutiveFailureCount: 2,
        alertsSentForFailure: 1,
      });
    });

    it('at the deadline, judges missing regions at the scheduled time', async () => {
      await multiRegion();
      // The window already covers the scheduled time: the missing region's row is inside it too, so the cycle freezes.
      await window(at(-60), at(3600));
      await openCycle('mw4');
      await report('mw4', 'eu', false, at(5), true);
      await report('mw4', 'us', true, at(5), true);
      expect(await service.closeCycle('mw4', afterDeadline)).toBe('closed');
      const synthetic = (await results('mw4')).find(
        (row) => row.location === 'ap',
      );
      expect(synthetic).toMatchObject({ isUp: false, inMaintenance: true });
      expect((await cycleRow('mw4')).evaluation?.alertState).toMatchObject({
        consecutiveFailureCount: 0,
      });
    });

    it('at the deadline, counts the cycle when the window began only after the scheduled time', async () => {
      await multiRegion();
      await window(at(30), at(3600));
      await openCycle('mw5');
      await report('mw5', 'eu', false, at(60), true);
      expect(await service.closeCycle('mw5', afterDeadline)).toBe('closed');
      expect(
        (await results('mw5')).filter(
          (row) => row.inMaintenance === false && row.isUp === false,
        ),
      ).toHaveLength(2);
      expect((await cycleRow('mw5')).evaluation?.alertState).toMatchObject({
        consecutiveFailureCount: 1,
      });
    });
  });

  it('closes a cycle once under concurrent closers and writes failed rows once', async () => {
    await openCycle('c5');
    const outcomes = await Promise.all(
      Array.from({ length: 6 }, () => service.closeCycle('c5', afterDeadline)),
    );
    expect(outcomes.filter((o) => o === 'closed')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'noop')).toHaveLength(5);
    expect(await results('c5')).toHaveLength(3);
  });

  it('serializes an arrival-driven and a deadline-driven closer into a single outcome', async () => {
    await openCycle('c6', { strategy: 'any' });
    await report('c6', 'eu', true);
    const outcomes = await Promise.all([
      service.closeCycle('c6', new Date(t0.getTime() + 2000)),
      service.closeCycle('c6', afterDeadline),
      service.closeCycle('c6', new Date(t0.getTime() + 3000)),
    ]);
    expect(outcomes.filter((o) => o === 'closed')).toHaveLength(1);
    expect(['arrival', 'deadline']).toContain((await cycleRow('c6')).closedBy);
    expect((await cycleRow('c6')).resultStatus).toBe('up');
  });

  describe('a result its cycle never judged, for a monitor with one location', () => {
    const minutes = (n: number) => new Date(t0.getTime() + n * 60_000);
    // Stored the way a worker does, so the alert counters are the ones production writes.
    async function store(cycle: string, isUp: boolean, checkedAt: Date) {
      const worker = Object.assign(Object.create(MonitorService.prototype), {
        dbService: { db },
        logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
        evaluator: new MonitorEvaluator({ db } as never, {} as never),
      }) as MonitorService;
      await worker.saveDistributedMonitorResult(
        {
          monitorId,
          location: 'eu',
          checkedAt,
          status: isUp ? 'up' : 'down',
          isUp,
          responseTimeMs: 100,
          details: {},
        } as never,
        {
          executionGroupId: cycle,
          expectedLocations: ['eu'] as never,
          monitorCycle: true,
        },
      );
      const rows = await db
        .select()
        .from(schema.monitorResults)
        .where(eq(schema.monitorResults.executionGroupId, cycle));
      return rows.find(
        (row) => !(row.details as { synthetic?: boolean } | null)?.synthetic,
      )!;
    }
    const open = (id: string, start: number) =>
      openCycle(id, {
        locations: ['eu'],
        scheduledFor: minutes(start),
        deadlineAt: minutes(start + 5),
      });

    it('does not count when it lands after the deadline closed the cycle', async () => {
      await open('missed', 0);
      expect(await service.closeCycle('missed', minutes(6))).toBe('closed');
      await store('missed', true, minutes(7));
      await open('next', 10);
      const next = await store('next', true, minutes(10));
      expect(next.consecutiveSuccessCount).toBe(1);
      expect(next.details?.recoverySequence).toBe(true);
    });

    it('does not count when a newer cycle was judged first', async () => {
      await open('older', 0);
      await open('newer', 2);
      await store('newer', false, minutes(2));
      expect(await service.closeCycle('newer', minutes(3))).toBe('closed');
      await store('older', true, minutes(4));
      expect(await service.closeCycle('older', minutes(4))).toBe('superseded');
      await open('next', 10);
      const next = await store('next', false, minutes(10));
      expect(next.consecutiveFailureCount).toBe(2);
    });

    it('still counts when it was judged and its save is retried', async () => {
      await open('judged', 0);
      await store('judged', false, minutes(1));
      expect(await service.closeCycle('judged', minutes(1))).toBe('closed');
      const worker = Object.assign(Object.create(MonitorService.prototype), {
        dbService: { db },
        logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
        evaluator: new MonitorEvaluator({ db } as never, {} as never),
      }) as MonitorService;
      const [row] = await db
        .select()
        .from(schema.monitorResults)
        .where(eq(schema.monitorResults.executionGroupId, 'judged'));
      await worker.saveDistributedMonitorResult(row as never, {
        executionGroupId: 'judged',
        expectedLocations: ['eu'] as never,
        monitorCycle: true,
        persisted: true,
      });
      await open('next', 10);
      const next = await store('next', false, minutes(10));
      expect(next.consecutiveFailureCount).toBe(2);
    });
  });

  it('keeps a late result diagnostic and never re-evaluates a closed cycle', async () => {
    await openCycle('c7', { strategy: 'all' });
    await report('c7', 'eu', true);
    await service.closeCycle('c7', afterDeadline);
    const before = await monitorRow();
    await report('c7', 'us', true, new Date(t0.getTime() + 400_000));
    expect(
      await service.closeCycle('c7', new Date(t0.getTime() + 500_000)),
    ).toBe('noop');
    const after = await monitorRow();
    expect(after.status).toBe(before.status);
    expect((await cycleRow('c7')).resultStatus).toBe('down');
  });

  it('does not let an older cycle overwrite newer monitor state', async () => {
    await openCycle('old', {
      scheduledFor: t0,
      deadlineAt: deadline,
      strategy: 'all',
    });
    const t1 = new Date(t0.getTime() + 60_000);
    await openCycle('new', {
      scheduledFor: t1,
      deadlineAt: new Date(t1.getTime() + 300_000),
      strategy: 'all',
    });
    for (const location of ['eu', 'us', 'ap'])
      await report('new', location, true, new Date(t1.getTime() + 1000));
    expect(await service.closeCycle('new', new Date(t1.getTime() + 5000))).toBe(
      'closed',
    );
    expect((await monitorRow()).status).toBe('up');
    expect(
      await service.closeCycle('old', new Date(t1.getTime() + 400_000)),
    ).toBe('superseded');
    const state = await monitorRow();
    expect(state.status).toBe('up');
    expect(state.lastCheckAt!.getTime()).toBeGreaterThanOrEqual(t1.getTime());
    expect((await cycleRow('old')).notifiedAt).not.toBeNull();
    expect(await service.notifyCycle('old')).toBe(false);
  });

  it.each([
    [
      'paused',
      async () => {
        await db
          .update(schema.monitors)
          .set({ status: 'paused' })
          .where(eq(schema.monitors.id, monitorId));
      },
    ],
    [
      'disabled',
      async () => {
        await db
          .update(schema.monitors)
          .set({ enabled: false })
          .where(eq(schema.monitors.id, monitorId));
      },
    ],
    [
      'billing-held',
      async () => {
        isHeld.mockResolvedValue({
          blocked: true,
          reason: 'An active subscription is required',
        });
      },
    ],
  ])(
    'aborts a %s monitor instead of creating false downtime',
    async (_label, arrange) => {
      await openCycle('c8');
      await arrange();
      const before = await monitorRow();
      expect(await service.closeCycle('c8', afterDeadline)).toBe('aborted');
      expect(await cycleRow('c8')).toMatchObject({
        status: 'aborted',
        notifiedAt: expect.any(Date),
      });
      expect(await results('c8')).toHaveLength(0);
      expect((await monitorRow()).status).toBe(before.status);
    },
  );

  it('delivers once per closure and treats the receipt as the idempotency boundary', async () => {
    await openCycle('c9', { strategy: 'all' });
    await service.closeCycle('c9', afterDeadline);
    expect(await service.notifyCycle('c9')).toBe(true);
    expect(await service.notifyCycle('c9')).toBe(false);
    expect((await cycleRow('c9')).notifiedAt).not.toBeNull();
    expect(sendNotification).toHaveBeenCalledTimes(1);
    expect(sendNotification).toHaveBeenCalledWith(
      monitorId,
      'failure',
      expect.stringContaining('no results from'),
      expect.anything(),
      // The key was minted when the cycle closed and is the one committed with the counters.
      { outageKey: expect.any(String), ordinal: 0 },
    );
    const [stored] = await db
      .select()
      .from(schema.monitors)
      .where(eq(schema.monitors.id, monitorId));
    expect(
      (
        stored.config as {
          aggregatedAlertState?: { outageKey?: string };
        }
      ).aggregatedAlertState?.outageKey,
    ).toBe(sendNotification.mock.calls[0][4].outageKey);
  });

  it('can repair a notification after a crash between closure and delivery', async () => {
    await openCycle('c10', { strategy: 'all' });
    await service.closeCycle('c10', afterDeadline);
    // Crash simulated: closed, evaluation committed, no receipt yet.
    expect((await cycleRow('c10')).notifiedAt).toBeNull();
    expect(await service.notifyCycle('c10')).toBe(true);
    expect(sendNotification).toHaveBeenCalledTimes(1);
  });

  it("notifies a delayed failure with the failing cycle's close-time observation, not a late result", async () => {
    await withoutResultIndex();
    await openCycle('fail', { strategy: 'all', locations: ['eu', 'us'] });
    await report('fail', 'eu', false, new Date(t0.getTime() + 1000));
    await report('fail', 'us', false, new Date(t0.getTime() + 2000));
    await service.closeCycle('fail', afterDeadline);
    const observedAt = new Date(t0.getTime() + 2000).toISOString();
    expect((await cycleRow('fail')).evaluation).toMatchObject({ observedAt });

    // The next cycle fails too, then a late result from the first one arrives.
    const later = new Date(t0.getTime() + 10 * 60_000);
    await openCycle('next', {
      strategy: 'all',
      locations: ['eu', 'us'],
      scheduledFor: later,
      deadlineAt: new Date(later.getTime() + 300_000),
    });
    await report('next', 'eu', false, new Date(later.getTime() + 1000));
    await report('next', 'us', false, new Date(later.getTime() + 2000));
    await service.closeCycle('next', new Date(later.getTime() + 400_000));
    await report('fail', 'eu', false, new Date(later.getTime() + 20_000));

    expect(await service.notifyCycle('fail')).toBe(true);
    expect(sendNotification).toHaveBeenCalledWith(
      monitorId,
      'failure',
      expect.any(String),
      expect.objectContaining({ observedAt }),
      { outageKey: expect.any(String), ordinal: 0 },
    );
  });

  describe('publish confirmation and frozen alert metadata', () => {
    const pending = (id: string) =>
      db
        .update(schema.monitorCycles)
        .set({ publishPending: true })
        .where(eq(schema.monitorCycles.id, id));

    it('aborts, never writes synthetic downs or alerts, for a cycle whose jobs were never published', async () => {
      await openCycle('unpub');
      await pending('unpub');
      expect(await service.closeCycle('unpub', afterDeadline)).toBe('aborted');
      expect(await cycleRow('unpub')).toMatchObject({ status: 'aborted' });
      expect(await results('unpub')).toHaveLength(0);
      expect(await service.notifyCycle('unpub')).toBe(false);
      expect(sendNotification).not.toHaveBeenCalled();
    });

    it('treats an arrival hint as proof of publication when the flag was never cleared', async () => {
      await openCycle('arrival-only', {
        strategy: 'all',
        locations: ['eu', 'us'],
      });
      await pending('arrival-only');
      await db
        .insert(schema.monitorCycleArrivals)
        .values({ cycleId: 'arrival-only', location: 'eu' });
      expect(await service.closeCycle('arrival-only', afterDeadline)).toBe(
        'closed',
      );
      expect(await cycleRow('arrival-only')).toMatchObject({
        resultStatus: 'down',
      });
    });

    it('still closes a cycle with results even if the published flag was never cleared', async () => {
      await openCycle('stale-flag', {
        strategy: 'all',
        locations: ['eu', 'us'],
      });
      await pending('stale-flag');
      await report('stale-flag', 'eu', true);
      expect(await service.closeCycle('stale-flag', afterDeadline)).toBe(
        'closed',
      );
      expect(await results('stale-flag')).toHaveLength(2); // us is a genuine synthetic miss
    });

    it('keeps the legacy outage when an older app persisted the cycle (flag false)', async () => {
      await openCycle('legacy', { strategy: 'all', locations: ['eu', 'us'] });
      expect(await service.closeCycle('legacy', afterDeadline)).toBe('closed');
      expect(await cycleRow('legacy')).toMatchObject({ resultStatus: 'down' });
    });

    it('does not abort an unpublished cycle before its deadline', async () => {
      await openCycle('early-unpub');
      await pending('early-unpub');
      expect(await service.closeCycle('early-unpub', t0)).toBe('waiting');
      expect(await cycleRow('early-unpub')).toMatchObject({ status: 'open' });
    });

    it('reports the synthetic missing row, not a late real up result, in the alert metadata', async () => {
      await openCycle('late-up', { strategy: 'all', locations: ['eu', 'us'] });
      await report('late-up', 'eu', false, new Date(t0.getTime() + 1000));
      await service.closeCycle('late-up', afterDeadline);
      // us missed the deadline (synthetic down); then its real result lands.
      await report('late-up', 'us', true, new Date(t0.getTime() + 400_000));
      expect(await service.notifyCycle('late-up')).toBe(true);
      const metadata = sendNotification.mock.calls[0][3] as {
        locationResults: Array<{ location: string; isUp: boolean }>;
      };
      expect(metadata.locationResults).toEqual([
        expect.objectContaining({ location: 'eu', isUp: false }),
        expect.objectContaining({ location: 'us', isUp: false }),
      ]);
    });

    it('falls back to the latest row for a cycle closed before observed locations were stored', async () => {
      await withoutResultIndex();
      await openCycle('old-row', { strategy: 'all', locations: ['eu', 'us'] });
      await report('old-row', 'eu', false, new Date(t0.getTime() + 1000));
      await report('old-row', 'us', false, new Date(t0.getTime() + 2000));
      await service.closeCycle('old-row', afterDeadline);
      await db
        .update(schema.monitorCycles)
        .set({ observedLocations: null, missingLocations: null })
        .where(eq(schema.monitorCycles.id, 'old-row'));
      await report('old-row', 'us', true, new Date(t0.getTime() + 500_000));
      await service.notifyCycle('old-row');
      const metadata = sendNotification.mock.calls[0][3] as {
        locationResults: Array<{ location: string; isUp: boolean }>;
      };
      expect(
        metadata.locationResults.find((r) => r.location === 'us')?.isUp,
      ).toBe(true);
    });

    it('keeps a region pending after an early closure even when its late result lands before the alert', async () => {
      await openCycle('early-late', {
        strategy: 'any',
        locations: ['eu', 'us'],
      });
      await report('early-late', 'eu', true, new Date(t0.getTime() + 1000));
      expect(await service.closeCycle('early-late', t0)).toBe('closed');
      await report('early-late', 'us', true, new Date(t0.getTime() + 2000));
      const rows = await results('early-late');
      const cycle = await cycleRow('early-late');
      expect(cycle.missingLocations).toEqual(['us']);
      expect(service['frozenRow'](cycle, 'us', rows)).toBeUndefined(); // reported as pending
      expect(service['frozenRow'](cycle, 'eu', rows)).toMatchObject({
        isUp: true,
      });
    });

    it('ignores a late result for an observed region when building alert metadata', async () => {
      await withoutResultIndex();
      await openCycle('late-pending', {
        strategy: 'any',
        locations: ['eu', 'us'],
      });
      await report('late-pending', 'eu', false, new Date(t0.getTime() + 1000));
      await report('late-pending', 'us', false, new Date(t0.getTime() + 2000));
      await service.closeCycle('late-pending', afterDeadline);
      await report(
        'late-pending',
        'us',
        true,
        new Date(t0.getTime() + 500_000),
      );
      await service.notifyCycle('late-pending');
      const metadata = sendNotification.mock.calls[0][3] as {
        locationResults: Array<{ location: string; isUp: boolean }>;
      };
      expect(
        metadata.locationResults.find((r) => r.location === 'us')?.isUp,
      ).toBe(false);
    });
  });

  describe('review hardening', () => {
    it('keeps the cycle without a receipt when delivery fails, backs off and gives up after bounded attempts', async () => {
      await openCycle('r1', { strategy: 'all' });
      await service.closeCycle('r1', afterDeadline);
      sendNotification.mockResolvedValue({ delivered: false, successful: 0 });
      expect(await service.notifyCycle('r1')).toBe(false);
      expect(await cycleRow('r1')).toMatchObject({
        notifiedAt: null,
        notifyAttempts: 1,
      });
      for (let attempt = 2; attempt < MAX_NOTIFY_ATTEMPTS; attempt++) {
        expect(await service.notifyCycle('r1')).toBe(false);
      }
      expect((await cycleRow('r1')).notifiedAt).toBeNull();
      // The final attempt gives up and writes the receipt so the backlog clears.
      expect(await service.notifyCycle('r1')).toBe(true);
      expect(await cycleRow('r1')).toMatchObject({
        notifyAttempts: MAX_NOTIFY_ATTEMPTS,
      });
      expect((await cycleRow('r1')).notifiedAt).not.toBeNull();
      sendNotification.mockResolvedValue({ successful: 1 });
    });

    it('does not count an attempt the caller already abandoned', async () => {
      await openCycle('r1a', { strategy: 'all' });
      await service.closeCycle('r1a', afterDeadline);
      sendNotification.mockResolvedValue({ delivered: false, successful: 0 });
      expect(await service.notifyCycle('r1a', { abandoned: true })).toBe(false);
      expect(await cycleRow('r1a')).toMatchObject({
        notifiedAt: null,
        notifyAttempts: 0,
      });
      sendNotification.mockResolvedValue({ successful: 1 });
    });

    it('fails a closure fast instead of waiting forever on a locked monitor row', async () => {
      await openCycle('lk', { strategy: 'all' });
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const holder = client.begin(async (tx) => {
        await tx.unsafe('SELECT 1 FROM monitors WHERE id = $1 FOR UPDATE', [
          monitorId,
        ]);
        await held;
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      const started = Date.now();
      await expect(service.closeCycle('lk', afterDeadline)).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(10_000);
      release();
      await holder;
      expect(await service.closeCycle('lk', afterDeadline)).toBe('closed');
    }, 20_000);

    it('treats a provider that throws like a failed delivery', async () => {
      await openCycle('r2', { strategy: 'all' });
      await service.closeCycle('r2', afterDeadline);
      sendNotification.mockRejectedValueOnce(new Error('smtp down'));
      expect(await service.notifyCycle('r2')).toBe(false);
      expect((await cycleRow('r2')).notifiedAt).toBeNull();
      expect(await service.notifyCycle('r2')).toBe(true);
      expect((await cycleRow('r2')).notifiedAt).not.toBeNull();
    });

    it('does not count a deliberately suppressed alert as a failure', async () => {
      await openCycle('r3', { strategy: 'all' });
      await service.closeCycle('r3', afterDeadline);
      sendNotification.mockResolvedValueOnce({ suppressed: true });
      expect(await service.notifyCycle('r3')).toBe(true);
      expect(await cycleRow('r3')).toMatchObject({ notifyAttempts: 0 });
    });

    it('never evaluates a cycle an older-image worker already aggregated through the legacy path', async () => {
      await openCycle('r4', { strategy: 'all' });
      await db.insert(schema.monitorResults).values({
        monitorId,
        location: 'eu',
        checkedAt: t0,
        status: 'up',
        isUp: true,
        executionGroupId: 'r4',
        details: {
          aggregationEvaluation: { previousStatus: 'up', currentStatus: 'up' },
        },
      });
      const before = await monitorRow();
      expect(await service.closeCycle('r4', afterDeadline)).toBe('superseded');
      expect((await monitorRow()).status).toBe(before.status);
      expect((await cycleRow('r4')).notifiedAt).not.toBeNull();
      expect(sendNotification).not.toHaveBeenCalled();
    });

    it('never evaluates a cycle a worker already aggregated into a group receipt', async () => {
      await openCycle('r4b', { strategy: 'all' });
      await db.insert(schema.monitorResults).values({
        monitorId,
        location: 'eu',
        checkedAt: t0,
        status: 'up',
        isUp: true,
        executionGroupId: 'r4b',
      });
      await db.insert(schema.monitorGroupEvaluations).values({
        monitorId,
        executionGroupId: 'r4b',
        evaluation: { previousStatus: 'up', currentStatus: 'up' },
      });
      const before = await monitorRow();
      expect(await service.closeCycle('r4b', afterDeadline)).toBe('superseded');
      expect((await monitorRow()).status).toBe(before.status);
      expect((await cycleRow('r4b')).notifiedAt).not.toBeNull();
      expect(sendNotification).not.toHaveBeenCalled();
    });

    it('leaves the cycle open and untouched when billing cannot be verified', async () => {
      await openCycle('r5');
      isHeld.mockRejectedValueOnce(
        new BillingVerificationError('Unable to verify monitor quota'),
      );
      await expect(
        service.closeCycle('r5', afterDeadline),
      ).rejects.toBeInstanceOf(BillingVerificationError);
      expect((await cycleRow('r5')).status).toBe('open');
      expect(await results('r5')).toHaveLength(0);
      expect((await monitorRow()).status).toBe('up');
      expect(await service.closeCycle('r5', afterDeadline)).toBe('closed');
    });

    it('orders cycles by scheduled time, so a slow older region cannot mask a newer outage', async () => {
      await openCycle('slow', {
        scheduledFor: t0,
        deadlineAt: deadline,
        strategy: 'all',
      });
      const t1 = new Date(t0.getTime() + 60_000);
      await openCycle('next', {
        scheduledFor: t1,
        deadlineAt: new Date(t1.getTime() + 300_000),
        strategy: 'all',
      });
      // The older cycle's region finishes AFTER the newer cycle was scheduled.
      await report('slow', 'eu', true, new Date(t1.getTime() + 20_000));
      await report('slow', 'us', true, new Date(t1.getTime() + 20_000));
      await report('slow', 'ap', true, new Date(t1.getTime() + 20_000));
      expect(
        await service.closeCycle('next', new Date(t1.getTime() + 400_000)),
      ).toBe('closed');
      expect((await monitorRow()).status).toBe('down');
      expect(
        await service.closeCycle('slow', new Date(t1.getTime() + 410_000)),
      ).toBe('superseded');
      expect((await monitorRow()).status).toBe('down');
    });

    it('does not deadlock with a monitor delete that cascades to its cycles', async () => {
      for (let round = 0; round < 6; round++) {
        const { monitorId: id } = await seedMonitor(db, client);
        monitorId = id;
        await openCycle(`d${round}`);
        const settled = await Promise.allSettled([
          service.closeCycle(`d${round}`, afterDeadline),
          db.delete(schema.monitors).where(eq(schema.monitors.id, id)),
        ]);
        for (const outcome of settled) {
          if (outcome.status === 'rejected') {
            expect(String(outcome.reason)).not.toMatch(/deadlock/i);
          }
        }
      }
    });

    it('aborts a cycle with no expected regions instead of closing it down', async () => {
      await openCycle('r6', { locations: [] });
      expect(await service.closeCycle('r6', afterDeadline)).toBe('aborted');
      expect(await results('r6')).toHaveLength(0);
    });

    it('handles a single-region monitor through the same path and notifies', async () => {
      await openCycle('r7', { locations: ['eu'], strategy: 'any' });
      expect(await service.closeCycle('r7', afterDeadline)).toBe('closed');
      expect(await cycleRow('r7')).toMatchObject({
        resultStatus: 'down',
        missingLocations: ['eu'],
      });
      expect(await service.notifyCycle('r7')).toBe(true);
      expect(sendNotification).toHaveBeenCalledTimes(1);
    });

    it('alerts on the deadline failure even when a late up result lands before the alert', async () => {
      await openCycle('late-single', { locations: ['eu'], strategy: 'any' });
      await service.closeCycle('late-single', afterDeadline);
      await report('late-single', 'eu', true, new Date(t0.getTime() + 400_000));
      expect(await service.notifyCycle('late-single')).toBe(true);
      expect(sendNotification).toHaveBeenCalledWith(
        monitorId,
        'failure',
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
    });

    it('marks a deadline failure inside a maintenance window so its recovery sends no alert', async () => {
      await client`INSERT INTO maintenance_windows (id, organization_id, project_id, title, scope, recurrence, timezone, local_start_time, duration_minutes, starts_on, occurrence_starts_at, occurrence_ends_at)
        SELECT uuidv7(), organization_id, project_id, 'Deploy', 'project', 'once', 'UTC', '10:00', 60, '2026-10-21',
          ${t0.toISOString()}::timestamptz, ${new Date(t0.getTime() + 3_600_000).toISOString()}::timestamptz
        FROM monitors WHERE id = ${monitorId}`;
      try {
        await openCycle('mw-deadline', { locations: ['eu'], strategy: 'any' });
        await service.closeCycle('mw-deadline', afterDeadline);
        const [row] = await results('mw-deadline');
        expect(row.details).toMatchObject({
          synthetic: true,
          maintenanceOnly: true,
        });
      } finally {
        await client`DELETE FROM maintenance_windows`;
      }
    });

    it('sends no alert for a monitor paused after the cycle closed', async () => {
      await openCycle('paused-after', { locations: ['eu'], strategy: 'any' });
      await service.closeCycle('paused-after', afterDeadline);
      await db
        .update(schema.monitors)
        .set({ enabled: false, status: 'paused' })
        .where(eq(schema.monitors.id, monitorId));
      expect(await service.notifyCycle('paused-after')).toBe(false);
      expect(sendNotification).not.toHaveBeenCalled();
      expect((await cycleRow('paused-after')).notifiedAt).not.toBeNull();
    });

    it('stores one real result per region per cycle, and lets a late real one sit beside the synthetic row', async () => {
      const insert = (location: string, details?: { synthetic: true }) =>
        db
          .insert(schema.monitorResults)
          .values({
            monitorId,
            location,
            checkedAt: t0,
            status: 'up',
            isUp: true,
            executionGroupId: 'dup-cycle',
            ...(details ? { details } : {}),
          })
          .onConflictDoNothing()
          .returning({ id: schema.monitorResults.id });
      expect(await insert('eu')).toHaveLength(1);
      expect(await insert('eu')).toHaveLength(0);
      expect(await insert('us')).toHaveLength(1);
      expect(await insert('ap', { synthetic: true })).toHaveLength(1);
      expect(await insert('ap')).toHaveLength(1);
      expect(await results('dup-cycle')).toHaveLength(4);
    });

    it('lets a late real result land beside a worker-failure error row, and decides on it', async () => {
      await openCycle('wf', { strategy: 'all', locations: ['eu'] });
      const insert = (
        isUp: boolean,
        at: number,
        details?: { workerFailure: true },
      ) =>
        db
          .insert(schema.monitorResults)
          .values({
            monitorId,
            location: 'eu',
            checkedAt: new Date(t0.getTime() + at),
            status: isUp ? 'up' : 'error',
            isUp,
            executionGroupId: 'wf',
            ...(details ? { details } : {}),
          })
          .onConflictDoNothing()
          .returning({ id: schema.monitorResults.id });
      expect(await insert(false, 1000, { workerFailure: true })).toHaveLength(
        1,
      );
      // A stalled worker finishes after the final-failure row was written.
      expect(await insert(true, 2000)).toHaveLength(1);
      expect(await results('wf')).toHaveLength(2);
      expect(
        await service.closeCycle('wf', new Date(t0.getTime() + 3000)),
      ).toBe('closed');
      expect(await cycleRow('wf')).toMatchObject({ resultStatus: 'up' });
    });

    it('a duplicate delivery loses the insert against the real index and still leaves the arrival hint', async () => {
      await openCycle('dup', { strategy: 'all', locations: ['eu'] });
      const worker = Object.assign(Object.create(MonitorService.prototype), {
        dbService: { db },
        logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
      }) as MonitorService;
      const result = () => ({
        monitorId,
        location: 'eu' as const,
        checkedAt: new Date(t0.getTime() + 1000),
        status: 'up' as const,
        isUp: true,
      });
      const options = { executionGroupId: 'dup', monitorCycle: true };
      await worker.saveDistributedMonitorResult(result(), options);
      expect(await results('dup')).toHaveLength(1);
      // The winner's hint is consumed (or never written); the loser must write its own.
      await client.unsafe(
        `DELETE FROM monitor_cycle_arrivals WHERE cycle_id = 'dup'`,
      );
      await worker.saveDistributedMonitorResult(result(), options);
      expect(await results('dup')).toHaveLength(1);
      expect(
        await client.unsafe(
          `SELECT 1 FROM monitor_cycle_arrivals WHERE cycle_id = 'dup' AND location = 'eu'`,
        ),
      ).toHaveLength(1);
    });

    it('describes regions that have not reported yet as awaiting, not failed, on an early closure', async () => {
      await openCycle('r8', { strategy: 'all' });
      await report('r8', 'eu', false);
      await service.closeCycle('r8', new Date(t0.getTime() + 3000));
      expect((await cycleRow('r8')).evaluation?.reason).toMatch(
        /awaiting results from us, ap/,
      );
      expect(await results('r8')).toHaveLength(1);
    });
  });
});
