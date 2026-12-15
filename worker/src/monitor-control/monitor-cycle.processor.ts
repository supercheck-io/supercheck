import { runPool } from './run-pool';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { and, asc, eq, isNull, lte, sql } from 'drizzle-orm';
import { DbService } from '../db/db.service';
import * as schema from '../db/schema';
import { BillingVerificationError } from './billing-hold.service';
import { MonitorCycleService } from './monitor-cycle.service';

const BATCH = 50;
/** One minute of repair grace per failed delivery attempt (also covers an in-flight first delivery). */
const REPAIR_GRACE_SECONDS = 60;
const RETENTION_SWEEP_MS = 10 * 60_000;
const RETENTION_BATCH = 500;
/** Wall-clock budget of one retention sweep: it drains a backlog of any size, a few seconds at a time. */
const RETENTION_BUDGET_MS = 5_000;
// Covers the stock raw monitor-result windows (Plus 7, Pro 30 days): uptime for an old check needs its cycle's rule.
// A deployment that keeps raw results longer (custom plan rows) should raise MISSING_CYCLE_RETENTION_DAYS to match.
const DEFAULT_RETENTION_DAYS = 30;
const POISON_MAX_BACKOFF_MS = 5 * 60_000;
/** After this many failed closures (about 1.5 h at the maximum backoff) the cycle is aborted. */
const POISON_GIVE_UP_AFTER = 20;
/** Hard age bound: an open cycle this far past its deadline is aborted whatever the error (billing included). */
const MAX_OPEN_AGE_MS = 24 * 60 * 60_000;
/**
 * Wall-clock budget for one notification. A tenant-controlled endpoint that trickles a response must
 * not stall every other organization's closures and alerts behind it.
 */
const DEFAULT_NOTIFY_BUDGET_MS = 45_000;

function notifyBudgetMs(): number {
  const raw = Number.parseInt(
    process.env.MISSING_CYCLE_NOTIFY_BUDGET_MS ?? '',
    10,
  );
  return Math.min(
    120_000,
    Math.max(500, Number.isFinite(raw) ? raw : DEFAULT_NOTIFY_BUDGET_MS),
  );
}

/** Notifications in flight at once: one slow tenant endpoint must not serialize everyone's alerts. */
const NOTIFY_CONCURRENCY = 8;

// Ids travel as one jsonb parameter, so a large outage cannot exceed the postgres.js bind limit.
const idList = (ids: string[]) =>
  sql`(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;

/** Drizzle wraps driver errors; the cause (connection, TLS, SQLSTATE) is what operators need. */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause =
    error.cause instanceof Error ? ` (cause: ${error.cause.message})` : '';
  return `${error.message.split('\n')[0]}${cause}`;
}

export type ProcessorSnapshot = {
  started: boolean;
  intervalMs: number;
  lastTickAt: number | null;
  lastSuccessAt: number | null;
  consecutiveFailures: number;
  arrivalLagSeconds: number;
  overdueSeconds: number;
  unnotifiedClosed: number;
  closed: Record<string, number>;
  notifyFailures: number;
  cycleFailures: number;
  abortedCycles: number;
  retentionDeleted: number;
};

/**
 * Polls three bounded partial indexes (pending arrival hints, overdue open cycles, closed cycles
 * without a delivery receipt). No startup sweep: nothing scans monitors or results. Cycles are
 * processed one at a time, which keeps the database connection budget at a handful of connections.
 * An arrival hint is claimed BEFORE results are read, so a re-armed hint written meanwhile is
 * never lost; a lost hint only delays closure to the deadline.
 *
 * Run a single replica: closure is idempotent under row locks, but two replicas could both repair
 * the same undelivered notification (at-least-once delivery).
 */
@Injectable()
export class MonitorCycleProcessor implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MonitorCycleProcessor.name);
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> = Promise.resolve();
  private stopping = false;
  private lastRetentionAt = 0;
  /** Closed this tick; notified only after every due cycle has been closed. */
  private toNotify: string[] = [];
  /** Cycles whose closure keeps throwing: skipped with backoff so they cannot starve a batch. */
  private readonly failing = new Map<
    string,
    { failures: number; billingFailures: number; nextAt: number }
  >();
  private readonly state: ProcessorSnapshot = {
    started: false,
    intervalMs: this.pollInterval(),
    lastTickAt: null,
    lastSuccessAt: null,
    consecutiveFailures: 0,
    arrivalLagSeconds: 0,
    overdueSeconds: 0,
    unnotifiedClosed: 0,
    closed: {},
    notifyFailures: 0,
    cycleFailures: 0,
    abortedCycles: 0,
    retentionDeleted: 0,
  };

  constructor(
    private readonly dbService: DbService,
    private readonly cycles: MonitorCycleService,
  ) {}

  onModuleInit(): void {
    this.state.started = true;
    this.schedule(0);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running; // let an in-flight cycle finish its transaction
  }

  snapshot(): ProcessorSnapshot {
    return { ...this.state, closed: { ...this.state.closed } };
  }

  private pollInterval(): number {
    const raw = Number.parseInt(process.env.MISSING_CYCLE_POLL_MS ?? '', 10);
    return Math.min(30_000, Math.max(500, Number.isFinite(raw) ? raw : 2000));
  }

  private schedule(delay: number): void {
    if (this.stopping) return;
    this.timer = setTimeout(() => {
      this.running = this.tick().then((more) =>
        this.schedule(more ? 0 : this.state.intervalMs),
      );
    }, delay);
  }

  /**
   * One bounded pass. Exposed for tests; never throws. Returns true when a full batch suggests
   * more work is waiting, so the next pass starts immediately instead of after the poll interval.
   */
  async tick(now: Date = new Date()): Promise<boolean> {
    this.state.lastTickAt = now.getTime();
    let more = false;
    try {
      const arrivals = await this.processArrivals(now);
      const deadlines = await this.processDeadlines(now);
      await this.flushNotifications();
      await this.repairNotifications(now);
      await this.sweepRetention(now);
      await this.refreshLag(now);
      more = arrivals >= BATCH || deadlines >= BATCH;
      this.beat();
      this.state.consecutiveFailures = 0;
    } catch (error) {
      this.state.consecutiveFailures += 1;
      this.logger.error(
        `Cycle processing tick failed: ${describeError(error)}`,
      );
    }
    return more;
  }

  /** Progress heartbeat: a long tick (slow webhooks) must not look like a stalled loop. */
  private beat(): void {
    this.state.lastSuccessAt = Date.now();
  }

  private async processArrivals(now: Date): Promise<number> {
    // Cycles in backoff keep their hints unclaimed, so a failing closure is retried on its schedule.
    const backedOff = [...this.failing]
      .filter(([, state]) => state.nextAt > Date.now())
      .map(([id]) => id);
    const claimed = await this.dbService.db.execute<{ cycle_id: string }>(sql`
      UPDATE monitor_cycle_arrivals SET processed_at = ${now.toISOString()}::timestamptz
      WHERE id IN (
        SELECT id FROM monitor_cycle_arrivals WHERE processed_at IS NULL
        ${backedOff.length ? sql`AND cycle_id NOT IN ${idList(backedOff)}` : sql``}
        ORDER BY created_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED
      ) RETURNING cycle_id`);
    const ids = [...new Set(Array.from(claimed, (row) => row.cycle_id))];
    // The deadline bounds a cycle's age on this path too, or a closure failing forever (billing) never expires.
    // A failed lookup must not strand the claimed hints: close without deadlines this tick (the next tick has them).
    const deadlines = new Map<string, Date>(
      ids.length
        ? await this.dbService.db
            .select({
              id: schema.monitorCycles.id,
              deadlineAt: schema.monitorCycles.deadlineAt,
            })
            .from(schema.monitorCycles)
            .where(sql`${schema.monitorCycles.id} in ${idList(ids)}`)
            .then((rows) =>
              rows.map((row) => [row.id, row.deadlineAt] as const),
            )
            .catch((error: unknown) => {
              this.logger.error(
                `Loading cycle deadlines failed: ${describeError(error)}`,
              );
              return [];
            })
        : [],
    );
    for (const id of ids) {
      // Stopping leaves the rest unclosed: their hints go back too, or they would wait for the deadline.
      if (this.stopping || !(await this.close(id, now, deadlines.get(id)))) {
        try {
          await this.dbService.db.execute(sql`
            UPDATE monitor_cycle_arrivals SET processed_at = NULL
            WHERE cycle_id = ${id} AND processed_at = ${now.toISOString()}::timestamptz`);
        } catch (error) {
          // The deadline still closes it; one failed re-arm must not strand the rest of the batch.
          this.logger.error(
            `Re-arming arrivals of cycle ${id} failed: ${describeError(error)}`,
          );
        }
      }
    }
    return claimed.length;
  }

  private async processDeadlines(now: Date): Promise<number> {
    const failingIds = [...this.failing.keys()];
    // Cycles in backoff are excluded in SQL, so they can never crowd healthy ones out of the batch.
    const backedOff = [...this.failing]
      .filter(([, state]) => state.nextAt > Date.now())
      .map(([id]) => id);
    const due = await this.dbService.db
      .select({
        id: schema.monitorCycles.id,
        deadlineAt: schema.monitorCycles.deadlineAt,
      })
      .from(schema.monitorCycles)
      .where(
        and(
          eq(schema.monitorCycles.status, 'open'),
          lte(schema.monitorCycles.deadlineAt, now),
          backedOff.length
            ? sql`${schema.monitorCycles.id} not in ${idList(backedOff)}`
            : undefined,
        ),
      )
      .orderBy(asc(schema.monitorCycles.deadlineAt))
      .limit(BATCH);
    if (failingIds.length) {
      // Forget entries whose cycle was closed, deleted or aborted outside close(), on every pass.
      const stillOpen = new Set(
        (
          await this.dbService.db
            .select({ id: schema.monitorCycles.id })
            .from(schema.monitorCycles)
            .where(
              and(
                eq(schema.monitorCycles.status, 'open'),
                sql`${schema.monitorCycles.id} in ${idList(failingIds)}`,
              ),
            )
        ).map((row) => row.id),
      );
      for (const id of failingIds)
        if (!stillOpen.has(id)) this.failing.delete(id);
    }
    let processed = 0;
    for (const { id, deadlineAt } of due) {
      if (this.stopping || processed >= BATCH) break;
      if ((this.failing.get(id)?.nextAt ?? 0) > Date.now()) continue;
      processed += 1;
      await this.close(id, now, deadlineAt);
    }
    return processed;
  }

  private async repairNotifications(now: Date): Promise<void> {
    const pending = await this.dbService.db
      .select({ id: schema.monitorCycles.id })
      .from(schema.monitorCycles)
      .where(
        and(
          eq(schema.monitorCycles.status, 'closed'),
          isNull(schema.monitorCycles.notifiedAt),
          sql`${schema.monitorCycles.closedAt} + (${schema.monitorCycles.notifyAttempts} + 1) * ${REPAIR_GRACE_SECONDS} * interval '1 second' <= ${now.toISOString()}::timestamptz`,
        ),
      )
      .orderBy(asc(schema.monitorCycles.closedAt))
      .limit(BATCH);
    await runPool(pending, NOTIFY_CONCURRENCY, async ({ id }) => {
      if (!this.stopping) await this.notify(id);
    });
  }

  private async close(
    id: string,
    now: Date,
    deadlineAt?: Date,
  ): Promise<boolean> {
    const expiresAt = deadlineAt
      ? deadlineAt.getTime() + MAX_OPEN_AGE_MS
      : Infinity;
    const expired = now.getTime() > expiresAt;
    try {
      const outcome = await this.cycles.closeCycle(id, now);
      this.failing.delete(id);
      this.state.closed[outcome] = (this.state.closed[outcome] ?? 0) + 1;
      if (outcome === 'closed') this.toNotify.push(id);
      return true;
    } catch (error) {
      this.state.cycleFailures += 1;
      // Billing outages and other failures are counted apart: a few transient errors (a lock
      // timeout) after a long outage must not tip the cycle over the lower non-billing limit.
      const previous = this.failing.get(id);
      const billing = error instanceof BillingVerificationError;
      const failures = (previous?.failures ?? 0) + (billing ? 0 : 1);
      const billingFailures =
        (previous?.billingFailures ?? 0) + (billing ? 1 : 0);
      const backoffMs = Math.min(
        POISON_MAX_BACKOFF_MS,
        2000 * 2 ** Math.min(failures + billingFailures, 20),
      );
      this.failing.set(id, {
        failures,
        billingFailures,
        // Before the age bound, never back off past it, so the abort runs on time. The bound is measured
        // on the tick clock (`now`) and the backoff on the wall clock, so cap by the time remaining.
        nextAt:
          Date.now() +
          (expired
            ? backoffMs
            : Math.min(backoffMs, expiresAt - now.getTime())),
      });
      this.logger.error(
        `Closing cycle ${id} failed (attempt ${failures + billingFailures}): ${describeError(error)}`,
      );
      // A billing-verification outage is never a reason to abort: every cycle fails until billing
      // answers, so dropping them would lose their alerts. They stay open and retryable while the
      // close-failures metric alerts operators; only a genuine hold aborts (in closeCycle), or the
      // 24 h age bound (so a deterministic billing error cannot pile up open cycles forever).
      if (failures >= POISON_GIVE_UP_AFTER || expired) {
        try {
          await this.cycles.abortCycle(id);
          this.failing.delete(id);
        } catch (abortError) {
          // Left open with its backoff kept, so a failing abort cannot be retried on every pass.
          this.logger.error(
            `Aborting cycle ${id} failed: ${describeError(abortError)}`,
          );
          return false;
        }
        this.state.abortedCycles += 1;
        this.logger.error(
          `Aborted cycle ${id} after ${failures + billingFailures} failed closures; investigate the cause above`,
        );
      }
      return false;
    } finally {
      this.beat();
    }
  }

  private async flushNotifications(): Promise<void> {
    const ids = this.toNotify;
    this.toNotify = [];
    await runPool(ids, NOTIFY_CONCURRENCY, async (id) => {
      if (!this.stopping) await this.notify(id);
    });
  }

  private async notify(id: string): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const control = { abandoned: false };
    try {
      await Promise.race([
        this.cycles.notifyCycle(id, control),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(new Error(`notification exceeded ${notifyBudgetMs()} ms`)),
            notifyBudgetMs(),
          );
        }),
      ]);
    } catch (error) {
      // No receipt: the repair pass retries with backoff, and each failure counts as an attempt
      // (bounded), so a hanging or throwing delivery cannot loop on every tick.
      control.abandoned = true;
      this.state.notifyFailures += 1;
      this.logger.error(
        `Notifying cycle ${id} failed: ${describeError(error)}`,
      );
      await this.cycles.recordNotifyFailure(id).catch(() => undefined);
    } finally {
      if (timer) clearTimeout(timer);
      this.beat();
    }
  }

  private async sweepRetention(now: Date): Promise<void> {
    if (now.getTime() - this.lastRetentionAt < RETENTION_SWEEP_MS) return;
    this.lastRetentionAt = now.getTime();
    const days = Number.parseInt(
      process.env.MISSING_CYCLE_RETENTION_DAYS ?? '',
      10,
    );
    const cutoff = new Date(
      now.getTime() -
        (Number.isFinite(days) && days > 0 ? days : DEFAULT_RETENTION_DAYS) *
          86_400_000,
    );
    // Catch up in batches within a time budget: one cycle exists per scheduled check, so a single small delete
    // per sweep would never keep pace on a busy installation.
    const startedAt = Date.now();
    while (!this.stopping && Date.now() - startedAt < RETENTION_BUDGET_MS) {
      const deleted = await this.dbService.db.execute(sql`
        DELETE FROM monitor_cycles WHERE id IN (
          SELECT id FROM monitor_cycles
          WHERE closed_at IS NOT NULL AND closed_at < ${cutoff.toISOString()}::timestamptz
          ORDER BY closed_at LIMIT ${RETENTION_BATCH}
        )`);
      this.state.retentionDeleted += deleted.count ?? 0;
      if ((deleted.count ?? 0) < RETENTION_BATCH) break;
    }
  }

  private async refreshLag(now: Date): Promise<void> {
    // Computed in SQL: the driver returns timestamp text that Node would parse inconsistently.
    const at = now.toISOString();
    const [lag] = await this.dbService.db.execute<{
      arrival: string | null;
      overdue: string | null;
      unnotified: string;
    }>(sql`
      SELECT
        (SELECT EXTRACT(EPOCH FROM (${at}::timestamptz - min(created_at))) FROM monitor_cycle_arrivals WHERE processed_at IS NULL) AS arrival,
        (SELECT EXTRACT(EPOCH FROM (${at}::timestamptz - min(deadline_at))) FROM monitor_cycles WHERE status = 'open' AND deadline_at <= ${at}::timestamptz) AS overdue,
        (SELECT count(*) FROM monitor_cycles WHERE status = 'closed' AND notified_at IS NULL) AS unnotified`);
    this.state.arrivalLagSeconds = Math.max(0, Number(lag.arrival ?? 0));
    this.state.overdueSeconds = Math.max(0, Number(lag.overdue ?? 0));
    this.state.unnotifiedClosed = Number(lag.unnotified);
  }
}
