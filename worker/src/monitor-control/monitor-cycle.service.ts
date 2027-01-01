import { isMonitorInMaintenance } from '../monitor/maintenance';
import { Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import { DbService } from '../db/db.service';
import * as schema from '../db/schema';
import type { MonitorCycleEvaluation } from '../db/schema';
import { evaluateCycleWarnings } from '../monitor/monitor-cycle-warnings';
import { toolsInputOf } from '../monitor/mcp-cycle-evaluation';
import { monitorDownReason } from '../monitor/monitor-down-reason';
import { MonitorAlertService } from '../monitor/services/monitor-alert.service';
import {
  MonitorEvaluator,
  tracksAlertState,
} from '../monitor/monitor-evaluator';
import type { MonitorExecutionResult } from '../monitor/types/monitor-result.type';
import { BillingHoldService } from './billing-hold.service';
import { decideMonitorCycle } from './cycle-policy';
import {
  beganBeforeResume,
  failureStart,
  nextOutageKey,
  nextSequenceCounters,
} from './sequence-counters';
import { lastResultsOf } from '../monitor/skipped-location';
import { statusToGoOnFrom } from '../monitor/status-before-unchecked';
import { markSuperseded, notSuperseded } from '../monitor/superseded-result';

/** Bounded redelivery: repair backs off by one minute per failed attempt. */
export const MAX_NOTIFY_ATTEMPTS = 5;

export type CloseOutcome =
  'noop' | 'waiting' | 'closed' | 'superseded' | 'aborted';

type ResultRow = typeof schema.monitorResults.$inferSelect;

/**
 * Closes monitor check cycles and owns their notification. One monitor row lock serializes every
 * state change for a monitor, so an older deadline can never overwrite a newer cycle's state.
 */
@Injectable()
export class MonitorCycleService {
  private readonly logger = new Logger(MonitorCycleService.name);
  private readonly evaluator: MonitorEvaluator;

  constructor(
    private readonly dbService: DbService,
    private readonly alertService: MonitorAlertService,
    private readonly billing: BillingHoldService,
  ) {
    this.evaluator = new MonitorEvaluator(dbService, alertService);
  }

  /**
   * Idempotent: a second caller sees a non-open cycle and does nothing.
   *
   * Lock order is monitor -> cycle, the same order a cascading monitor/organization delete takes,
   * so the two can never deadlock. Both locks are NO KEY UPDATE: they still exclude every other
   * closer and the legacy aggregation path (which takes FOR UPDATE on the monitor), but they do not
   * block the foreign-key checks of regional result inserts, arrival hints or the next cycle.
   */
  async closeCycle(
    cycleId: string,
    now: Date = new Date(),
  ): Promise<CloseOutcome> {
    const [peek] = await this.dbService.db
      .select({
        status: schema.monitorCycles.status,
        monitorId: schema.monitorCycles.monitorId,
      })
      .from(schema.monitorCycles)
      .where(eq(schema.monitorCycles.id, cycleId))
      .limit(1);
    if (!peek || peek.status !== 'open') return 'noop';

    return this.dbService.db.transaction(async (tx) => {
      // A transaction elsewhere holding the monitor row must not stall every tenant's closures
      // indefinitely; the poison backoff retries a timed-out closure.
      await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '30s'`);
      const [monitor] = await tx
        .select()
        .from(schema.monitors)
        .where(eq(schema.monitors.id, peek.monitorId))
        .limit(1)
        .for('no key update');
      // A deleted monitor cascades its cycles away; one being deleted ends them here so sweeps do not re-pick them.
      if (!monitor) return 'noop';
      if (monitor.deletingAt) {
        await this.finish(tx, cycleId, 'aborted', now);
        return 'aborted';
      }
      const [cycle] = await tx
        .select()
        .from(schema.monitorCycles)
        .where(eq(schema.monitorCycles.id, cycleId))
        .limit(1)
        .for('no key update');
      if (!cycle || cycle.status !== 'open') return 'noop';

      const expected = [...new Set(cycle.expectedLocations)];
      if (expected.length === 0) {
        await this.finish(tx, cycleId, 'aborted', now);
        return 'aborted';
      }

      const rows = await tx
        .select()
        .from(schema.monitorResults)
        .where(
          and(
            eq(schema.monitorResults.monitorId, cycle.monitorId),
            eq(schema.monitorResults.executionGroupId, cycle.id),
          ),
        )
        .orderBy(desc(schema.monitorResults.checkedAt));

      // An older-image worker may have aggregated this group through the legacy Redis path
      // (rollout or rollback). It already advanced the counters and alerted: never do it twice.
      const [groupReceipt] = await tx
        .select({ monitorId: schema.monitorGroupEvaluations.monitorId })
        .from(schema.monitorGroupEvaluations)
        .where(
          and(
            eq(schema.monitorGroupEvaluations.monitorId, cycle.monitorId),
            eq(schema.monitorGroupEvaluations.executionGroupId, cycle.id),
          ),
        )
        .limit(1);
      const legacyEvaluated =
        Boolean(groupReceipt) ||
        rows.some(
          (row) =>
            (row.details as { aggregationEvaluation?: unknown } | null)
              ?.aggregationEvaluation,
        ) ||
        (
          monitor.config as {
            aggregatedAlertState?: { executionGroupId?: string };
          } | null
        )?.aggregatedAlertState?.executionGroupId === cycle.id;
      if (legacyEvaluated) {
        await this.finish(tx, cycleId, 'closed', now, { notifiedAt: now });
        return 'superseded';
      }

      const latest = new Map<string, ResultRow>();
      for (const row of rows) {
        if (!latest.has(row.location)) latest.set(row.location, row);
      }
      const statuses: Record<string, boolean> = {};
      for (const location of expected) {
        const row = latest.get(location);
        if (row) statuses[location] = row.isUp;
      }

      const decide = (skipped: Record<string, boolean>) =>
        decideMonitorCycle(
          {
            expectedLocations: [...expected, ...Object.keys(skipped)],
            strategy: cycle.strategy,
            threshold: cycle.threshold,
          },
          { ...statuses, ...skipped },
          now.getTime() >= cycle.deadlineAt.getTime(),
        );
      const decision = decide({});
      if (!decision) return 'waiting';

      // Published jobs were never confirmed (crash between persist and addBulk) and nothing landed:
      // the regions were never asked, so "missing" would be a false outage. Never synthesize it.
      // Any result or arrival proves the jobs were published, so a stale flag then means nothing.
      const changesStatus = decision.status !== monitor.status;
      const arrivals =
        cycle.publishPending || changesStatus
          ? await tx
              .select({ location: schema.monitorCycleArrivals.location })
              .from(schema.monitorCycleArrivals)
              .where(eq(schema.monitorCycleArrivals.cycleId, cycle.id))
          : [];
      if (
        cycle.publishPending &&
        rows.length === 0 &&
        arrivals.length === 0 &&
        decision.closedBy === 'deadline'
      ) {
        this.logger.warn(
          `Cycle ${cycleId} aborted: its jobs were never confirmed published and no result arrived`,
        );
        await this.finish(tx, cycleId, 'aborted', now);
        return 'aborted';
      }

      // Paused, disabled or billing-held monitors must never become missing-region downtime.
      if (!monitor.enabled || monitor.status === 'paused') {
        await this.finish(tx, cycleId, 'aborted', now);
        return 'aborted';
      }
      // From before a pause: its results stay in the history, but only a check made after the resume decides.
      if (beganBeforeResume(monitor, cycle.scheduledFor)) {
        await markSuperseded(tx, cycle.monitorId, cycleId);
        await this.finish(tx, cycleId, 'aborted', now);
        return 'aborted';
      }
      // Checked on the same transaction (no second connection). A failed verification throws,
      // rolling back and leaving the cycle open for the next tick.
      const hold = await this.billing.isHeld(
        monitor.organizationId,
        monitor,
        tx,
      );
      if (hold.blocked) {
        this.logger.warn(
          `Cycle ${cycleId} not evaluated for monitor ${monitor.id}: ${hold.reason}`,
        );
        await this.finish(tx, cycleId, 'aborted', now);
        return 'aborted';
      }

      // A region that reported in without being expected any more is one whose check was skipped.
      const skipped = arrivals
        .map((arrival) => arrival.location)
        .filter((location) => !expected.includes(location));
      if (changesStatus && skipped.length > 0) {
        const withSkipped = decide(
          await lastResultsOf(tx, monitor, skipped, now),
        );
        if (!withSkipped) return 'waiting';
        if (withSkipped.status !== decision.status) {
          this.logger.warn(
            `Cycle ${cycleId} closed without a verdict: ${decision.status} only because ${skipped.join(', ')} did not run`,
          );
          if (await this.newerCycleJudged(tx, cycle))
            await markSuperseded(tx, cycle.monitorId, cycleId);
          await this.finish(tx, cycleId, 'aborted', now);
          return 'aborted';
        }
      }

      const observedAt = decision.observed
        .map((location) => latest.get(location)!.checkedAt.getTime())
        .reduce(
          (max, time) => Math.max(max, time),
          cycle.scheduledFor.getTime(),
        );
      const checkedAt = new Date(observedAt);

      // At the deadline, missing regions become explicit failed rows so uptime and status pages show
      // the outage. A decisive early arrival has not failed anyone: those regions just haven't
      // reported, and a late result stays a diagnostic row.
      const synthetic =
        decision.closedBy === 'deadline' ? decision.missing : [];
      // One check per cycle: missing-region rows inside a window are flagged and do not advance the sequence.
      const inMaintenance = await isMonitorInMaintenance(
        tx,
        cycle.monitorId,
        cycle.scheduledFor,
      );
      for (const location of synthetic) {
        const [stored] = await tx
          .select()
          .from(schema.monitorResults)
          .where(
            and(
              eq(schema.monitorResults.monitorId, cycle.monitorId),
              eq(schema.monitorResults.location, location),
              notSuperseded,
            ),
          )
          .orderBy(desc(schema.monitorResults.checkedAt))
          .limit(1);
        const { last: previous, flag } = failureStart(monitor, stored);
        const counters = nextSequenceCounters(previous, false, inMaintenance);
        await tx.insert(schema.monitorResults).values({
          monitorId: cycle.monitorId,
          location,
          checkedAt: cycle.scheduledFor,
          status: 'error',
          isUp: false,
          responseTimeMs: null,
          details: {
            synthetic: true,
            errorMessage: `No result from ${location} before the cycle deadline`,
            executionGroupId: cycle.id,
            recoverySequence: false,
            outageKey: nextOutageKey(
              previous,
              false,
              inMaintenance,
              flag === 'failureCountUnknown',
            ),
            // Like a real failed check: an outage that began inside a window sends no recovery alert.
            ...(flag
              ? { [flag]: true }
              : inMaintenance &&
                  (!previous ||
                    previous.isUp ||
                    (previous.details as { maintenanceOnly?: boolean } | null)
                      ?.maintenanceOnly === true)
                ? { maintenanceOnly: true }
                : {}),
          },
          isStatusChange: counters.isStatusChange,
          consecutiveFailureCount: counters.consecutiveFailureCount,
          consecutiveSuccessCount: counters.consecutiveSuccessCount,
          alertsSentForFailure: counters.alertsSentForFailure,
          alertsSentForRecovery: counters.alertsSentForRecovery,
          executionGroupId: cycle.id,
          inMaintenance,
        });
      }

      // A newer cycle was already applied to this monitor: keep this one's history, leave the state alone.
      if (await this.newerCycleJudged(tx, cycle)) {
        await markSuperseded(tx, cycle.monitorId, cycleId);
        await this.finish(tx, cycleId, 'closed', now, {
          closedBy: decision.closedBy,
          resultStatus: decision.status,
          observed: decision.observed,
          missing: decision.missing,
          notifiedAt: now,
        });
        return 'superseded';
      }

      // The shared alert state freezes only when every result the cycle was judged on was checked inside a window:
      // each region row carries the decision made at its own check time, and missing-region rows the one at the
      // scheduled time. A cycle with any result outside a window counts, so a real outage is never hidden, and one
      // region with a fast clock cannot freeze a cycle on its own.
      const judged = [
        ...decision.observed.map(
          (location) => latest.get(location)!.inMaintenance,
        ),
        ...synthetic.map(() => inMaintenance),
      ];
      const evaluatedInMaintenance = judged.length > 0 && judged.every(Boolean);
      const previousStatus = await statusToGoOnFrom(tx, monitor, cycle.id);
      const observedRows = decision.observed.map((location) =>
        latest.get(location)!,
      );
      const evaluation: MonitorCycleEvaluation = {
        previousStatus,
        currentStatus: decision.status,
        reason: this.buildReason(
          decision,
          expected,
          decision.observed.filter((location) => statuses[location]).length,
          observedRows
            .filter((row) => !row.isUp)
            .map((row) => this.toExecutionResult(row)),
        ),
        avgResponseTimeMs: this.averageResponse(observedRows),
        observedAt: checkedAt.toISOString(),
      };
      if (
        this.evaluator.isMultiLocationEvaluation(
          monitor.config,
          expected.length,
        )
      ) {
        evaluation.alertState = {
          ...this.evaluator.advanceAggregatedAlertState(
            tracksAlertState(monitor.alertConfig),
            monitor.config,
            previousStatus,
            decision.status,
            evaluatedInMaintenance,
            monitor,
          ),
          executionGroupId: cycle.id,
        };
      }
      await tx
        .update(schema.monitors)
        .set({
          status: decision.status,
          lastCheckAt: checkedAt,
          lastStatusChangeAt:
            monitor.status !== decision.status ? checkedAt : undefined,
          ...(evaluation.alertState
            ? {
                config: {
                  ...(monitor.config ?? {}),
                  aggregatedAlertState: evaluation.alertState,
                },
              }
            : {}),
        })
        .where(eq(schema.monitors.id, monitor.id));
      await this.finish(tx, cycleId, 'closed', now, {
        closedBy: decision.closedBy,
        resultStatus: decision.status,
        observed: decision.observed,
        missing: decision.missing,
        evaluation,
      });
      return 'closed';
    });
  }

  /**
   * At-least-once: the receipt is written only after delivery succeeded (or nothing was due, or the
   * alert was deliberately suppressed). A failed delivery leaves the cycle without a receipt so the
   * repair pass retries it with backoff; after MAX_NOTIFY_ATTEMPTS it gives up and says so loudly.
   * A crash between delivery and receipt re-sends once. The evaluator keeps recovery-once
   * semantics (zero successful deliveries stays eligible).
   */
  async notifyCycle(
    cycleId: string,
    control?: { abandoned: boolean },
  ): Promise<boolean> {
    const [cycle] = await this.dbService.db
      .select()
      .from(schema.monitorCycles)
      .where(eq(schema.monitorCycles.id, cycleId))
      .limit(1);
    if (
      !cycle ||
      cycle.status !== 'closed' ||
      cycle.notifiedAt ||
      !cycle.evaluation
    )
      return false;
    const [monitor] = await this.dbService.db
      .select()
      .from(schema.monitors)
      .where(eq(schema.monitors.id, cycle.monitorId))
      .limit(1);
    if (!monitor) return false;
    // Paused after the closure: the user stopped the monitor, so its pending alert must not go out.
    if (
      monitor.deletingAt ||
      monitor.enabled === false ||
      monitor.status === 'paused'
    ) {
      await this.dbService.db
        .update(schema.monitorCycles)
        .set({ notifiedAt: new Date() })
        .where(eq(schema.monitorCycles.id, cycleId));
      return false;
    }
    const rows = await this.dbService.db
      .select()
      .from(schema.monitorResults)
      .where(
        and(
          eq(schema.monitorResults.monitorId, cycle.monitorId),
          eq(schema.monitorResults.executionGroupId, cycle.id),
        ),
      )
      .orderBy(desc(schema.monitorResults.checkedAt));
    const evaluation = cycle.evaluation;
    const pendingEarly = cycle.closedBy === 'arrival';
    const outcome = await this.evaluator.evaluateAndSendAlert({
      monitorId: monitor.id,
      monitor,
      previousStatus: evaluation.previousStatus,
      currentStatus: evaluation.currentStatus,
      reason: evaluation.reason,
      preparedAlertState: evaluation.alertState,
      // Stored when the cycle closed; a late result or a newer cycle cannot move it. Older rows fall back to the latest result.
      observedAt: evaluation.observedAt
        ? new Date(evaluation.observedAt)
        : rows[0]?.checkedAt,
      // The row the closure judged, so a late result cannot stand in for a deadline's synthetic failure row
      // (only single-location evaluation reads it).
      resultId:
        this.frozenRow(cycle, cycle.expectedLocations[0], rows)?.id ??
        rows[0]?.id,
      metadata: {
        responseTime: evaluation.avgResponseTimeMs,
        // One entry per expected region, like the legacy path: the evaluator derives its
        // multi-location mode from this count, so it must match the mode chosen at closure.
        locationResults: [...new Set(cycle.expectedLocations)].map(
          (location) => {
            const row = this.frozenRow(cycle, location, rows);
            if (row)
              return {
                location,
                isUp: row.isUp,
                responseTime: row.responseTimeMs,
              };
            // Early closure: the region has not reported yet. At the deadline it was written as a
            // failed row above, so a missing row here only happens for early closures.
            return pendingEarly
              ? { location, isUp: false, pending: true }
              : { location, isUp: false, noResult: true };
          },
        ),
      },
    });
    for (const row of rows) {
      if ((row.details as { synthetic?: boolean } | null)?.synthetic) continue;
      await this.evaluator.checkSslExpirationAlert(
        this.toExecutionResult(row),
        monitor,
      );
    }
    // MCP tool-list and AI endpoint warnings: this path never reaches saveMonitorResults. The cycle key
    // makes a redelivery harmless, so it runs before the delivery verdict below.
    await evaluateCycleWarnings(
      this.dbService.db,
      this.alertService,
      monitor,
      cycle.id,
      cycle.scheduledFor,
      [...new Set(cycle.expectedLocations)].flatMap((location) => {
        const row = this.frozenRow(cycle, location, rows);
        return row &&
          !(row.details as { synthetic?: boolean } | null)?.synthetic
          ? [row]
          : [];
      }),
      // The closure's frozen view drives the slow streak; the tool-list part needs every expected region in.
      toolsInputOf(cycle.expectedLocations, rows),
    );
    if (outcome.deliveryFailed) {
      // The caller gave up waiting and already counted this attempt; counting it again would
      // exhaust the bounded retries early and silently drop the alert.
      if (control?.abandoned) return false;
      const attempts = cycle.notifyAttempts + 1;
      await this.dbService.db
        .update(schema.monitorCycles)
        .set({
          notifyAttempts: attempts,
          // Giving up still writes the receipt so the backlog alert clears; the log is the record.
          ...(attempts >= MAX_NOTIFY_ATTEMPTS
            ? { notifiedAt: new Date() }
            : {}),
        })
        .where(eq(schema.monitorCycles.id, cycleId));
      if (attempts >= MAX_NOTIFY_ATTEMPTS) {
        this.logger.error(
          `Giving up delivering the alert for cycle ${cycleId} after ${attempts} failed attempts`,
        );
        return true;
      }
      return false;
    }
    await this.dbService.db
      .update(schema.monitorCycles)
      .set({ notifiedAt: new Date() })
      .where(
        and(
          eq(schema.monitorCycles.id, cycleId),
          sql`${schema.monitorCycles.notifiedAt} IS NULL`,
        ),
      );
    return true;
  }

  /**
   * The row the closure judged, not whatever is newest now: a region the cycle recorded as missing
   * keeps its synthetic row, an observed one ignores results that landed after the closure. Rows
   * closed before observed/missing were stored fall back to the latest row.
   */
  private frozenRow<T extends ResultRow>(
    cycle: typeof schema.monitorCycles.$inferSelect,
    location: string,
    rows: T[],
  ): T | undefined {
    const forLocation = rows.filter((row) => row.location === location);
    const isSynthetic = (row: T) =>
      Boolean((row.details as { synthetic?: boolean } | null)?.synthetic);
    if (!cycle.observedLocations) return forLocation[0];
    if (cycle.missingLocations?.includes(location))
      return forLocation.find(isSynthetic);
    const frozenAt = cycle.evaluation?.observedAt
      ? new Date(cycle.evaluation.observedAt).getTime()
      : Infinity;
    return forLocation.find(
      (row) => !isSynthetic(row) && row.checkedAt.getTime() <= frozenAt,
    );
  }

  /** A cycle that cannot be closed (persistent verification failure) must not stay open forever. */
  async abortCycle(cycleId: string, now: Date = new Date()): Promise<void> {
    await this.dbService.db
      .update(schema.monitorCycles)
      .set({ status: 'aborted', closedAt: now, notifiedAt: now })
      .where(
        and(
          eq(schema.monitorCycles.id, cycleId),
          eq(schema.monitorCycles.status, 'open'),
        ),
      );
  }

  /**
   * A delivery step that threw (or timed out) before reporting a result still counts as an attempt,
   * so repair backs off and gives up instead of retrying on every tick.
   */
  async recordNotifyFailure(cycleId: string): Promise<void> {
    await this.dbService.db
      .update(schema.monitorCycles)
      .set({
        notifyAttempts: sql`${schema.monitorCycles.notifyAttempts} + 1`,
        notifiedAt: sql`CASE WHEN ${schema.monitorCycles.notifyAttempts} + 1 >= ${MAX_NOTIFY_ATTEMPTS} THEN now() ELSE NULL END`,
      })
      .where(
        and(
          eq(schema.monitorCycles.id, cycleId),
          eq(schema.monitorCycles.status, 'closed'),
          isNull(schema.monitorCycles.notifiedAt),
        ),
      );
  }

  /**
   * Whether a later check already decided the monitor's status. Ordered by the cycles' own scheduled time, not by
   * result timestamps, so slow regions, clock skew and app-written status updates cannot mis-order it.
   */
  private async newerCycleJudged(
    tx: Parameters<Parameters<DbService['db']['transaction']>[0]>[0],
    cycle: { monitorId: string; scheduledFor: Date },
  ): Promise<boolean> {
    const [newer] = await tx
      .select({ id: schema.monitorCycles.id })
      .from(schema.monitorCycles)
      .where(
        and(
          eq(schema.monitorCycles.monitorId, cycle.monitorId),
          gt(schema.monitorCycles.scheduledFor, cycle.scheduledFor),
          eq(schema.monitorCycles.status, 'closed'),
          isNotNull(schema.monitorCycles.evaluation),
        ),
      )
      .limit(1);
    return Boolean(newer);
  }

  private async finish(
    tx: Parameters<Parameters<DbService['db']['transaction']>[0]>[0],
    cycleId: string,
    status: 'closed' | 'aborted',
    now: Date,
    extra: {
      closedBy?: 'arrival' | 'deadline';
      resultStatus?: 'up' | 'down';
      observed?: string[];
      missing?: string[];
      evaluation?: MonitorCycleEvaluation;
      notifiedAt?: Date;
    } = {},
  ): Promise<void> {
    await tx
      .update(schema.monitorCycles)
      .set({
        status,
        closedAt: now,
        closedBy: extra.closedBy,
        resultStatus: extra.resultStatus,
        observedLocations: extra.observed,
        missingLocations: extra.missing,
        evaluation: extra.evaluation,
        // An aborted cycle has nothing to notify.
        notifiedAt: status === 'aborted' ? now : extra.notifiedAt,
      })
      .where(eq(schema.monitorCycles.id, cycleId));
  }

  private buildReason(
    decision: NonNullable<ReturnType<typeof decideMonitorCycle>>,
    expected: string[],
    upCount: number,
    failed: MonitorExecutionResult[],
  ): string {
    const total = expected.length;
    // At the deadline a silent region failed; on an early closure it simply hasn't reported yet.
    const missing = decision.missing.length
      ? decision.closedBy === 'deadline'
        ? ` (no results from ${decision.missing.join(', ')})`
        : ` (awaiting results from ${decision.missing.join(', ')})`
      : '';
    return decision.status === 'down'
      ? monitorDownReason(failed, { down: total - upCount, total }, missing)
      : total === 1
        ? 'Monitor has recovered'
        : `Monitor has recovered (${upCount}/${total} locations up)`;
  }

  /** Up regions only (> 0 ms), like the stored response-time stats: a failed region's time is not a response. */
  private averageResponse(rows: ResultRow[]): number {
    const times = rows
      .filter((row) => row.isUp && (row.responseTimeMs ?? 0) > 0)
      .map((row) => row.responseTimeMs as number);
    return times.length
      ? times.reduce((sum, ms) => sum + ms, 0) / times.length
      : 0;
  }

  private toExecutionResult(row: ResultRow): MonitorExecutionResult {
    return {
      monitorId: row.monitorId,
      location: row.location,
      status: row.status,
      checkedAt: row.checkedAt,
      responseTimeMs: row.responseTimeMs ?? undefined,
      details: (row.details as MonitorExecutionResult['details']) ?? undefined,
      isUp: row.isUp,
      testExecutionId: row.testExecutionId ?? undefined,
      testReportS3Url: row.testReportS3Url ?? undefined,
    };
  }
}
