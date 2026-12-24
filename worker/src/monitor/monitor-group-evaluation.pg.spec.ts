/**
 * Real-PostgreSQL tests for the legacy group alert receipt (monitor_group_evaluations). Skipped unless
 * MONITOR_CYCLE_TEST_DATABASE_URL is set (CI sets it). Exactly-once under concurrent preparers and the
 * jsonb receipt reads cannot be proven with a mock.
 */
import postgres = require('postgres');
import { drizzle } from 'drizzle-orm/postgres-js';
import { and, eq } from 'drizzle-orm';
import * as schema from '../db/schema';
import type { DbService } from '../db/db.service';
import { MonitorService } from './monitor.service';
import type { MonitorExecutionResult } from './types/monitor-result.type';
import {
  GROUP_NOTIFICATION_BUSY,
  GROUP_NOTIFICATION_LEASE_MS,
  MonitorEvaluator,
} from './monitor-evaluator';
import {
  createTestDatabase,
  seedMonitor,
} from '../monitor-control/pg-test-database';

jest.setTimeout(120_000);

const url = process.env.MONITOR_CYCLE_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('MonitorEvaluator group receipt (PostgreSQL)', () => {
  let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let evaluator: MonitorEvaluator;
  let monitorId: string;
  // Recent: older groups take the stale-group path (GROUP_EVALUATION_MAX_AGE_MS).
  const checkedAt = new Date(Date.now() - 60_000);

  beforeAll(async () => {
    testDb = await createTestDatabase(url!);
    ({ client, db } = testDb);
    evaluator = new MonitorEvaluator(
      { db } as unknown as DbService,
      {} as never,
    );
  });

  afterAll(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    ({ monitorId } = await seedMonitor(db, client));
    // Two regions, so the evaluation carries aggregated alert counters.
    await db
      .update(schema.monitors)
      .set({
        config: {
          locationConfig: {
            enabled: true,
            locations: ['eu', 'us'],
            strategy: 'all',
          },
        } as never,
      })
      .where(eq(schema.monitors.id, monitorId));
  });

  async function report(group: string, details?: Record<string, unknown>) {
    for (const location of ['eu', 'us']) {
      await db.insert(schema.monitorResults).values({
        monitorId,
        location,
        checkedAt,
        status: 'down',
        isUp: false,
        executionGroupId: group,
        details: { responseBody: 'body', ...(details ?? {}) } as never,
      });
    }
  }

  const receiptRows = (group: string) =>
    db
      .select()
      .from(schema.monitorGroupEvaluations)
      .where(
        and(
          eq(schema.monitorGroupEvaluations.monitorId, monitorId),
          eq(schema.monitorGroupEvaluations.executionGroupId, group),
        ),
      );

  const resultDetails = async (group: string) =>
    (
      await db
        .select({ details: schema.monitorResults.details })
        .from(schema.monitorResults)
        .where(eq(schema.monitorResults.executionGroupId, group))
    ).map((row) => row.details);

  const failureCount = async () => {
    const [monitor] = await db
      .select({ config: schema.monitors.config })
      .from(schema.monitors)
      .where(eq(schema.monitors.id, monitorId));
    return (
      monitor.config as {
        aggregatedAlertState?: { consecutiveFailureCount: number };
      }
    ).aggregatedAlertState?.consecutiveFailureCount;
  };

  describe('a group older than the last evaluated one', () => {
    // One row per region, `secondsAgo` in the order the config lists them, so results[0] is eu.
    // `tookSeconds: null` is a row from a worker that did not record when its check started.
    async function cycle(
      group: string,
      status: 'up' | 'down',
      secondsAgo: [number, number],
      tookSeconds: [number, number] | null = [0, 0],
      requestMs = 100,
      /** Replaces the details of eu, then us. */
      details: object[] = [],
    ) {
      const times = secondsAgo.map((s) => new Date(Date.now() - s * 1000));
      for (const [i, location] of ['eu', 'us'].entries()) {
        await db.insert(schema.monitorResults).values({
          monitorId,
          location,
          checkedAt: times[i],
          // The request alone; a check can take longer (certificate, retry).
          responseTimeMs: requestMs,
          status,
          isUp: status === 'up',
          executionGroupId: group,
          details: (details[i] ??
            (tookSeconds
              ? { startedAtMs: times[i].getTime() - tookSeconds[i] * 1000 }
              : {})) as never,
        });
      }
      return evaluator.prepareGroupEvaluation(
        monitorId,
        group,
        status,
        times[0],
        2,
      );
    }
    const status = async () => {
      const [monitor] = await db
        .select({ status: schema.monitors.status })
        .from(schema.monitors)
        .where(eq(schema.monitors.id, monitorId));
      return monitor.status;
    };

    it('is dropped, even when the region passed as checkedAt is its late one', async () => {
      expect(await cycle('newer', 'up', [120, 119])).not.toBeNull();
      // eu reported a minute ago, but us ran this older cycle before the newer one.
      expect(await cycle('older', 'down', [60, 180])).toBeNull();
      expect(await status()).toBe('up');
      expect(await receiptRows('older')).toHaveLength(0);
    });

    // A manual run started during a slow scheduled cycle answers in one region before that cycle times out.
    it('keeps a group that started later, even if one region answered first', async () => {
      expect(await cycle('slow', 'down', [60, 60], [60, 60])).not.toBeNull();
      // 'slow' started 120 s ago, 'manual' 110 s ago: eu took 1 s, us 60 s.
      expect(await cycle('manual', 'up', [109, 50], [1, 60])).not.toBeNull();
      expect(await status()).toBe('up');
    });

    // One region is backlogged and the prompt one lost its worker, so this cycle has only its late result.
    it('compares only the regions both groups have', async () => {
      const at = (s: number) => new Date(Date.now() - s * 1000);
      const partial = {
        monitorId,
        location: 'us',
        checkedAt: at(20),
        responseTimeMs: 100,
        status: 'up' as const,
        isUp: true,
        executionGroupId: 'partial',
        details: { startedAtMs: at(20).getTime() } as never,
      };
      await db.insert(schema.monitorResults).values(partial);
      expect(
        await evaluator.prepareGroupEvaluation(
          monitorId,
          'partial',
          'up',
          partial.checkedAt,
          2,
        ),
      ).not.toBeNull();
      // eu ran this next cycle on time, before 'partial' got its turn in us.
      expect(await cycle('next', 'down', [130, 10])).not.toBeNull();
      expect(await status()).toBe('down');
    });

    it('is dropped for a monitor checked from one location', async () => {
      await db
        .update(schema.monitors)
        .set({ config: {} })
        .where(eq(schema.monitors.id, monitorId));
      const check = async (
        group: string,
        state: 'up' | 'down',
        secondsAgo: number,
        tookSeconds: number,
      ) => {
        const checkedAt = new Date(Date.now() - secondsAgo * 1000);
        await db.insert(schema.monitorResults).values({
          monitorId,
          location: 'eu',
          checkedAt,
          responseTimeMs: tookSeconds * 1000,
          status: state,
          isUp: state === 'up',
          executionGroupId: group,
          details: {
            startedAtMs: checkedAt.getTime() - tookSeconds * 1000,
          } as never,
        });
        return evaluator.prepareGroupEvaluation(
          monitorId,
          group,
          state,
          checkedAt,
          1,
        );
      };
      // "Run now" answered while the scheduled check was still waiting for its timeout.
      expect(await check('run-now', 'up', 109, 1)).not.toBeNull();
      expect(await check('scheduled', 'down', 60, 60)).toBeNull();
      expect(await status()).toBe('up');
      // The next check decides as usual.
      expect(await check('next', 'down', 5, 1)).not.toBeNull();
      expect(await status()).toBe('down');
    });

    describe('a dropped check of a monitor with one location', () => {
      // Stored through the real save, so the alert counters are the ones production writes.
      async function check(
        group: string,
        state: 'up' | 'down',
        secondsAgo: number,
        tookSeconds = 1,
        location = 'eu',
      ) {
        const service = Object.assign(Object.create(MonitorService.prototype), {
          dbService: { db },
          logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
        }) as {
          saveMonitorResultToDb(
            result: MonitorExecutionResult,
            rethrow: boolean,
          ): Promise<boolean>;
        };
        const checkedAt = new Date(Date.now() - secondsAgo * 1000);
        await service.saveMonitorResultToDb(
          {
            monitorId,
            location,
            checkedAt,
            responseTimeMs: tookSeconds * 1000,
            status: state,
            isUp: state === 'up',
            details: {
              executionGroupId: group,
              startedAtMs: checkedAt.getTime() - tookSeconds * 1000,
            },
          },
          true,
        );
        const evaluated = await evaluator.prepareGroupEvaluation(
          monitorId,
          group,
          state,
          checkedAt,
          1,
        );
        const [row] = await db
          .select()
          .from(schema.monitorResults)
          .where(eq(schema.monitorResults.executionGroupId, group));
        return { evaluated: evaluated !== null, row };
      }
      const oneLocation = (config: object = {}) =>
        db
          .update(schema.monitors)
          .set({ config: config as never })
          .where(eq(schema.monitors.id, monitorId));

      it('does not count toward a recovery', async () => {
        await oneLocation();
        expect((await check('newer', 'down', 109)).evaluated).toBe(true);
        expect((await check('late', 'up', 60, 59)).evaluated).toBe(false);
        const { row } = await check('next', 'up', 5);
        // The first real pass: this count is what tells the incident to recover.
        expect(row.consecutiveSuccessCount).toBe(1);
        expect(row.details?.recoverySequence).toBe(true);
      });

      it('does not start an outage that never was', async () => {
        await oneLocation();
        expect((await check('newer', 'up', 109)).evaluated).toBe(true);
        expect((await check('late', 'down', 60, 59)).evaluated).toBe(false);
        const { row } = await check('next', 'up', 5);
        expect(row.consecutiveSuccessCount).toBe(2);
        expect(row.details?.recoverySequence).toBe(false);
      });

      it('does not end the outage that is going on', async () => {
        await oneLocation();
        const newer = await check('newer', 'down', 109);
        expect((await check('late', 'up', 60, 59)).evaluated).toBe(false);
        const { row } = await check('next', 'down', 5);
        expect(row.consecutiveFailureCount).toBe(2);
        expect(row.details?.outageKey).toBe(newer.row.details?.outageKey);
      });

      it('is recognised after the monitor had several locations', async () => {
        // The state of the last cycle with several locations stays behind in the config.
        await oneLocation({
          aggregatedAlertState: { executionGroupId: 'long-ago' },
        });
        expect((await check('newer', 'up', 109)).evaluated).toBe(true);
        expect((await check('late', 'down', 60, 59)).evaluated).toBe(false);
        expect(await status()).toBe('up');
      });

      it('is recognised after the monitor moved to another location', async () => {
        await oneLocation();
        expect((await check('new-place', 'up', 109, 1, 'us')).evaluated).toBe(
          true,
        );
        expect((await check('old-place', 'down', 60, 59, 'eu')).evaluated).toBe(
          false,
        );
        expect(await status()).toBe('up');
      });
    });

    it('keeps an outage seen while an older website check was still reading a slow certificate', async () => {
      expect(await cycle('slow-ssl', 'up', [60, 60], [40, 40])).not.toBeNull();
      // Started 10 s after 'slow-ssl' and timed out after it had finished.
      expect(
        await cycle('outage', 'down', [50, 50], [40, 40], 40_000),
      ).not.toBeNull();
      expect(await status()).toBe('down');
    });

    it.each([
      ['the late group', [0, 0], null],
      ['the last evaluated group', null, [0, 0]],
    ] as Array<[string, [number, number] | null, [number, number] | null]>)(
      'judges a late group when %s has no start time',
      async (_name, last, late) => {
        expect(await cycle('last', 'up', [120, 119], last)).not.toBeNull();
        expect(await cycle('late', 'down', [180, 180], late)).not.toBeNull();
        expect(await status()).toBe('down');
      },
    );

    it.each([
      ['the late group', [], [{}]],
      ['the last evaluated group', [{}], []],
    ] as Array<[string, object[], object[]]>)(
      'judges a late group when only one region of %s has a start time',
      async (_name, last, late) => {
        expect(
          await cycle('last', 'up', [120, 119], [0, 0], 100, last),
        ).not.toBeNull();
        expect(
          await cycle('late', 'down', [180, 180], [0, 0], 100, late),
        ).not.toBeNull();
        expect(await status()).toBe('down');
      },
    );

    it('orders a group by its real checks when another region failed for good', async () => {
      expect(await cycle('newer', 'up', [120, 119])).not.toBeNull();
      const failed = { workerFailure: true };
      expect(
        await cycle('older', 'down', [60, 180], [0, 0], 100, [failed]),
      ).toBeNull();
      expect(await status()).toBe('up');
      // Nothing ran in this one, so its place is unknown.
      expect(
        await cycle('failed', 'down', [180, 180], [0, 0], 100, [
          failed,
          failed,
        ]),
      ).not.toBeNull();
      expect(await status()).toBe('down');
    });

    it('does not drop the next cycle after one with a slow region', async () => {
      // The previous cycle's eu answered after this cycle had started.
      expect(await cycle('previous', 'up', [30, 180])).not.toBeNull();
      expect(await cycle('next', 'down', [120, 119])).not.toBeNull();
      expect(await status()).toBe('down');
    });
  });

  it('writes one receipt and leaves result rows untouched until the claim', async () => {
    await report('g1');
    const prepared = await evaluator.prepareGroupEvaluation(
      monitorId,
      'g1',
      'down',
      checkedAt,
      2,
    );
    expect(prepared).toMatchObject({
      receipt: { kind: 'group' },
      evaluation: { previousStatus: 'up', currentStatus: 'down' },
    });
    const [receipt] = await receiptRows('g1');
    expect(receipt).toMatchObject({
      evaluation: { previousStatus: 'up', currentStatus: 'down' },
      notificationProcessedAt: null,
    });
    expect(
      (await resultDetails('g1')).filter(
        (d) => (d as Record<string, unknown>)?.aggregationEvaluation,
      ),
    ).toHaveLength(0);
    expect(await failureCount()).toBe(1);
  });

  it('advances counters once when many workers prepare the same group concurrently', async () => {
    await report('race');
    const outcomes = await Promise.all(
      Array.from({ length: 6 }, () =>
        evaluator.prepareGroupEvaluation(
          monitorId,
          'race',
          'down',
          checkedAt,
          2,
        ),
      ),
    );
    expect(await receiptRows('race')).toHaveLength(1);
    expect(await failureCount()).toBe(1);
    // Every preparer acts on the one committed decision (jsonb may reorder keys, so compare deeply).
    for (const outcome of outcomes)
      expect(outcome!.evaluation).toEqual(outcomes[0]!.evaluation);
  });

  it('resumes after a crash before notifying, then stops once notified', async () => {
    await report('crash');
    const first = await evaluator.prepareGroupEvaluation(
      monitorId,
      'crash',
      'down',
      checkedAt,
      2,
    );
    // The worker died here: alerts were not handled. A retry resumes the same decision.
    const retry = await evaluator.prepareGroupEvaluation(
      monitorId,
      'crash',
      'down',
      checkedAt,
      2,
    );
    expect(retry!.evaluation).toEqual(first!.evaluation);
    expect(await failureCount()).toBe(1);
    const token = await evaluator.claimGroupNotification(
      monitorId,
      'crash',
      retry!.receipt,
    );
    expect(token).toEqual(expect.any(String));
    // While the lease is live a second sender is told it is busy and must not send.
    await expect(
      evaluator.claimGroupNotification(monitorId, 'crash', retry!.receipt),
    ).resolves.toBe(GROUP_NOTIFICATION_BUSY);
    // Nothing is processed and no legacy receipt exists until the send succeeds.
    expect((await receiptRows('crash'))[0].notificationProcessedAt).toBeNull();
    await evaluator.markGroupNotified(monitorId, 'crash', retry!.receipt);
    const [receipt] = await receiptRows('crash');
    expect(receipt.notificationProcessedAt).toBeInstanceOf(Date);
    // Marking dual-wrote the legacy receipt (rollback safety) onto exactly one row.
    expect(
      (await resultDetails('crash')).filter(
        (d) =>
          (d as Record<string, unknown>)?.aggregationNotificationProcessed ===
            true && (d as Record<string, unknown>)?.aggregationEvaluation,
      ),
    ).toHaveLength(1);
    // Once notified, even long after the lease, nobody claims it again.
    await db
      .update(schema.monitorGroupEvaluations)
      .set({ notificationClaimedAt: new Date(Date.now() - 3_600_000) })
      .where(eq(schema.monitorGroupEvaluations.monitorId, monitorId));
    await expect(
      evaluator.claimGroupNotification(monitorId, 'crash', retry!.receipt),
    ).resolves.toBeNull();
    expect((await receiptRows('crash'))[0].notificationProcessedAt).toEqual(
      receipt.notificationProcessedAt,
    );
    await expect(
      evaluator.prepareGroupEvaluation(
        monitorId,
        'crash',
        'down',
        checkedAt,
        2,
      ),
    ).resolves.toBeNull();
    expect(await failureCount()).toBe(1);
  });

  it('lets exactly one of many concurrent claimers send, then takes over a stale lease', async () => {
    await report('race-claim');
    const prepared = await evaluator.prepareGroupEvaluation(
      monitorId,
      'race-claim',
      'down',
      checkedAt,
      2,
    );
    const claims = await Promise.all(
      Array.from({ length: 6 }, () =>
        evaluator.claimGroupNotification(
          monitorId,
          'race-claim',
          prepared!.receipt,
        ),
      ),
    );
    const winners = claims.filter((c) => c && c !== GROUP_NOTIFICATION_BUSY);
    expect(winners).toHaveLength(1);
    // A claimer that died: its lease ages past the limit and the next retry takes over.
    await db
      .update(schema.monitorGroupEvaluations)
      .set({
        notificationClaimedAt: new Date(
          Date.now() - GROUP_NOTIFICATION_LEASE_MS - 1_000,
        ),
      })
      .where(eq(schema.monitorGroupEvaluations.monitorId, monitorId));
    const takeover = await evaluator.claimGroupNotification(
      monitorId,
      'race-claim',
      prepared!.receipt,
    );
    expect(takeover).toEqual(expect.any(String));
    expect(takeover).not.toBe(winners[0]);
    // A failed send releases its own lease so the retry claims at once.
    await evaluator.releaseGroupNotification(
      monitorId,
      'race-claim',
      prepared!.receipt,
      takeover!,
    );
    await expect(
      evaluator.claimGroupNotification(
        monitorId,
        'race-claim',
        prepared!.receipt,
      ),
    ).resolves.toEqual(expect.any(String));
  });

  it('honours a receipt an older worker wrote into a result row', async () => {
    await report('old', {
      aggregationEvaluation: {
        previousStatus: 'up',
        currentStatus: 'down',
        alertState: { consecutiveFailureCount: 7 },
      },
      aggregationNotificationProcessed: false,
    });
    // An older worker wrote its receipt into one row only.
    await db
      .update(schema.monitorResults)
      .set({ details: { responseBody: 'body' } })
      .where(
        and(
          eq(schema.monitorResults.monitorId, monitorId),
          eq(schema.monitorResults.executionGroupId, 'old'),
          eq(schema.monitorResults.location, 'us'),
        ),
      );
    const prepared = await evaluator.prepareGroupEvaluation(
      monitorId,
      'old',
      'up',
      checkedAt,
      2,
    );
    expect(prepared).toMatchObject({
      receipt: { kind: 'legacy' },
      evaluation: { alertState: { consecutiveFailureCount: 7 } },
    });
    expect(await receiptRows('old')).toHaveLength(0);
    expect(await failureCount()).toBeUndefined();
    await expect(
      evaluator.claimGroupNotification(monitorId, 'old', prepared!.receipt),
    ).resolves.toBe('legacy');
    await evaluator.markGroupNotified(monitorId, 'old', prepared!.receipt);
    const details = await resultDetails('old');
    expect(
      details.filter(
        (d) =>
          (d as Record<string, unknown>).aggregationNotificationProcessed ===
          true,
      ),
    ).toHaveLength(1);
    await expect(
      evaluator.prepareGroupEvaluation(monitorId, 'old', 'up', checkedAt, 2),
    ).resolves.toBeNull();
  });

  it('stops at a legacy receipt an older worker already marked processed', async () => {
    await report('old-done', {
      aggregationEvaluation: { previousStatus: 'up', currentStatus: 'down' },
      aggregationNotificationProcessed: true,
    });
    await expect(
      evaluator.prepareGroupEvaluation(
        monitorId,
        'old-done',
        'down',
        checkedAt,
        2,
      ),
    ).resolves.toBeNull();
    expect(await receiptRows('old-done')).toHaveLength(0);
    expect(await failureCount()).toBeUndefined();
  });

  it('ignores a legacy key that is not an evaluation object and treats odd flags as unprocessed', async () => {
    // JSON null under the key is not a receipt: the group is evaluated normally.
    await report('nullish', { aggregationEvaluation: null });
    const fresh = await evaluator.prepareGroupEvaluation(
      monitorId,
      'nullish',
      'down',
      checkedAt,
      2,
    );
    expect(fresh!.receipt).toEqual({ kind: 'group' });
    // A string flag never fails the job; only JSON true counts as processed.
    await report('odd', {
      aggregationEvaluation: { previousStatus: 'down', currentStatus: 'down' },
      aggregationNotificationProcessed: 'yes',
    });
    const odd = await evaluator.prepareGroupEvaluation(
      monitorId,
      'odd',
      'down',
      checkedAt,
      2,
    );
    expect(odd!.receipt).toMatchObject({ kind: 'legacy' });
  });

  it('claims nothing and does not throw when the monitor was deleted after preparing', async () => {
    await report('gone');
    const prepared = await evaluator.prepareGroupEvaluation(
      monitorId,
      'gone',
      'down',
      checkedAt,
      2,
    );
    await db.delete(schema.monitors).where(eq(schema.monitors.id, monitorId));
    await expect(
      evaluator.claimGroupNotification(monitorId, 'gone', prepared!.receipt),
    ).resolves.toBeNull();
    expect(await receiptRows('gone')).toHaveLength(0);
  });

  it('refuses a group with no persisted results and writes nothing', async () => {
    await expect(
      evaluator.prepareGroupEvaluation(monitorId, 'none', 'down', checkedAt, 2),
    ).rejects.toThrow('Persisted aggregation group is missing');
    expect(await receiptRows('none')).toHaveLength(0);
    expect(await failureCount()).toBeUndefined();
  });

  it('enforces one receipt per group and cascades with its monitor', async () => {
    await report('pk');
    await evaluator.prepareGroupEvaluation(
      monitorId,
      'pk',
      'down',
      checkedAt,
      2,
    );
    await expect(
      db.insert(schema.monitorGroupEvaluations).values({
        monitorId,
        executionGroupId: 'pk',
        evaluation: {},
      }),
    ).rejects.toThrow();
    await db.delete(schema.monitors).where(eq(schema.monitors.id, monitorId));
    expect(await receiptRows('pk')).toHaveLength(0);
  });

  it('rejects a receipt for a monitor that does not exist', async () => {
    await expect(
      db.insert(schema.monitorGroupEvaluations).values({
        monitorId: '00000000-0000-7000-8000-000000000000',
        executionGroupId: 'orphan',
        evaluation: {},
      }),
    ).rejects.toThrow();
  });
});
