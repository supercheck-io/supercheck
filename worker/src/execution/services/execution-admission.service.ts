import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  OnApplicationShutdown,
  Optional,
} from '@nestjs/common';
import { and, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import * as schema from '../../db/schema';
import { DB_PROVIDER_TOKEN } from '../../db/db.constants';
import { TIMEOUTS } from '../../common/constants/timeouts.constants';
import { isSelfHostedEnvironment } from '../../common/runtime-mode';
import { getBillableMs } from '../../common/billable-ms';
import {
  ContainerExecutorService,
  EXECUTION_POD_WAIT_MS,
} from '../../common/security/container-executor.service';
import { EGRESS_GUARD_MAX_WAIT_MS } from '../../common/security/egress-guard';
import { retryWhileDatabaseIsAway } from './db-retry';
import { closedAsStalled } from './run-callback';

export function hasActiveExecutionPlan(
  org:
    | {
        polarCustomerId?: string | null;
        subscriptionPlan?: string | null;
        subscriptionStatus?: string | null;
        subscriptionEndsAt?: Date | null;
      }
    | null
    | undefined,
): boolean {
  return (
    !!org?.polarCustomerId &&
    (org.subscriptionPlan === 'plus' || org.subscriptionPlan === 'pro') &&
    (org.subscriptionStatus === 'active' ||
      org.subscriptionStatus === 'past_due' ||
      (org.subscriptionStatus === 'canceled' &&
        !!org.subscriptionEndsAt &&
        org.subscriptionEndsAt.getTime() > Date.now()))
  );
}

/** Retryable: the organization's execution slot is occupied. */
export class ExecutionCapacityError extends Error {}
/** Not retryable: the organization has no usable entitlement or allowance. */
export class ExecutionEntitlementError extends Error {}
/**
 * Pod scheduling, image start, shutdown and report export happen outside the
 * reserved run time. A limited run's pod deadline adds this headroom; the
 * allowance is still charged for the reserved time only.
 */
// Pod wait + egress guard come first, then 30s for shutdown and report export.
export const LIMITED_RUN_OVERHEAD_MS =
  EXECUTION_POD_WAIT_MS + EGRESS_GUARD_MAX_WAIT_MS + 30_000;
/**
 * Longest run time a limited reservation may hold: the overhead above must still fit
 * inside the executor's hard cap, or the run is refused before it starts.
 */
export const MAX_LIMITED_RUN_MS =
  TIMEOUTS.EXECUTION_MAX_MS - LIMITED_RUN_OVERHEAD_MS;
/** Smallest run the executor accepts (see container resource validation). */
export const MIN_RESERVED_RUN_MS = 5_000;
/**
 * A reservation holds capacity for this long without a renewal. The owner renews
 * it while the run is alive, so a crashed worker's slot frees itself within one
 * TTL instead of after the run's full timeout.
 */
export const RESERVATION_LEASE_TTL_MS = 5 * 60 * 1000;
export const RESERVATION_RENEW_INTERVAL_MS = 60 * 1000;
/** Finished reservations are kept this long for diagnosis, then pruned. */
export const RESERVATION_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
const PRUNE_BATCH = 50;
export interface ExecutionReservation {
  runId: string;
  organizationId: string;
  ownerToken: string;
  reservedMs: number;
  limited: boolean;
  k6MaxVus?: number;
  /** Set for limited load tests once the workload is parsed; charged to the load-test allowance. */
  vus?: number;
  expiresAt?: Date;
}

@Injectable()
export class ExecutionAdmissionService implements OnApplicationShutdown {
  private readonly logger = new Logger(ExecutionAdmissionService.name);
  /** Reservations this process holds, so a graceful shutdown can settle them. */
  private readonly held = new Map<string, ExecutionReservation>();

  constructor(
    @Inject(DB_PROVIDER_TOKEN)
    private readonly db: PostgresJsDatabase<typeof schema>,
    @Optional() private readonly executor?: ContainerExecutorService,
  ) {}

  async reserve(
    organizationId: string | undefined,
    runId: string,
    kind: 'playwright' | 'k6',
    requestedMs: number,
  ): Promise<ExecutionReservation | undefined> {
    if (isSelfHostedEnvironment()) return undefined;
    if (
      !organizationId ||
      !Number.isSafeInteger(requestedMs) ||
      requestedMs < 1000
    )
      throw new ExecutionEntitlementError('Execution entitlement is required');
    return this.db.transaction(async (tx) => {
      const [org] = await tx
        .select({
          id: schema.organization.id,
          customer: schema.organization.polarCustomerId,
          plan: schema.organization.subscriptionPlan,
          status: schema.organization.subscriptionStatus,
          endsAt: schema.organization.subscriptionEndsAt,
        })
        .from(schema.organization)
        .where(eq(schema.organization.id, organizationId))
        .for('update');
      if (!org)
        throw new ExecutionEntitlementError(
          'Execution entitlement is required',
        );
      await this.closeAbandoned(tx, organizationId);
      const standard = hasActiveExecutionPlan({
        polarCustomerId: org.customer,
        subscriptionPlan: org.plan,
        subscriptionStatus: org.status,
        subscriptionEndsAt: org.endsAt,
      });
      const entitlement = standard
        ? undefined
        : await tx.query.executionEntitlements.findFirst({
            where: eq(
              schema.executionEntitlements.organizationId,
              organizationId,
            ),
          });
      if (
        !standard &&
        (!entitlement || entitlement.expiresAt.getTime() <= Date.now())
      )
        throw new ExecutionEntitlementError(
          'Execution entitlement has expired or is unavailable',
        );
      const limits = standard
        ? await tx.query.planLimits.findFirst({
            where: eq(schema.planLimits.plan, org.plan!),
            columns: { runningCapacity: true },
          })
        : entitlement;
      if (
        !limits ||
        !Number.isSafeInteger(limits.runningCapacity) ||
        limits.runningCapacity < 1
      )
        throw new ExecutionEntitlementError(
          'Execution plan limits are unavailable',
        );
      const [active] = await tx
        .select({
          count: sql<number>`count(*)::integer`,
          reserved: sql<number>`coalesce(sum(case when ${schema.executionReservations.kind} = 'playwright' then ${schema.executionReservations.reservedMs} else 0 end),0)::bigint`,
        })
        .from(schema.executionReservations)
        .where(
          and(
            eq(schema.executionReservations.organizationId, organizationId),
            isNull(schema.executionReservations.finishedAt),
            sql`${schema.executionReservations.leaseExpiresAt} > now()`,
          ),
        );
      if (active.count >= limits.runningCapacity)
        throw new ExecutionCapacityError(
          'Organization execution capacity is occupied',
        );
      let reservedMs = 0;
      if (entitlement) {
        const remaining =
          kind === 'playwright'
            ? entitlement.playwrightBudgetMs -
              entitlement.playwrightUsedMs -
              Number(active.reserved)
            : requestedMs;
        reservedMs =
          Math.floor(
            Math.min(
              requestedMs,
              MAX_LIMITED_RUN_MS,
              remaining,
              entitlement.expiresAt.getTime() - Date.now(),
            ) / 1000,
          ) * 1000;
        if (
          !Number.isSafeInteger(reservedMs) ||
          reservedMs < MIN_RESERVED_RUN_MS
        )
          throw new ExecutionEntitlementError(
            'Execution allowance is exhausted',
          );
      }
      const existing = await tx.query.executionReservations.findFirst({
        where: eq(schema.executionReservations.runId, runId),
      });
      if (
        existing &&
        (existing.organizationId !== organizationId ||
          (!existing.finishedAt &&
            existing.leaseExpiresAt.getTime() > Date.now()))
      )
        throw new ExecutionCapacityError(
          'Execution already owns a reservation',
        );
      const ownerToken = randomUUID();
      const startedAt = new Date();
      const values = {
        runId,
        organizationId,
        kind,
        tier: standard ? ('paid' as const) : ('trial' as const),
        ownerToken,
        reservedMs,
        usedMs: 0,
        startedAt,
        vus: 0,
        finishedAt: null,
        leaseExpiresAt: new Date(
          startedAt.getTime() + RESERVATION_LEASE_TTL_MS,
        ),
      };
      if (existing)
        await tx
          .update(schema.executionReservations)
          .set(values)
          .where(eq(schema.executionReservations.runId, runId));
      else await tx.insert(schema.executionReservations).values(values);
      await this.pruneFinished(tx, organizationId);
      return {
        runId,
        organizationId,
        ownerToken,
        reservedMs,
        limited: !!entitlement,
        k6MaxVus: entitlement?.k6MaxVus,
        expiresAt: entitlement?.expiresAt,
      };
    });
  }

  /** Extends the lease while the run is alive. Returns false if this owner no longer holds it. */
  async renew(reservation: ExecutionReservation): Promise<boolean> {
    const renewed = await this.db
      .update(schema.executionReservations)
      .set({ leaseExpiresAt: new Date(Date.now() + RESERVATION_LEASE_TTL_MS) })
      .where(
        and(
          eq(schema.executionReservations.runId, reservation.runId),
          eq(schema.executionReservations.ownerToken, reservation.ownerToken),
          isNull(schema.executionReservations.finishedAt),
        ),
      )
      .returning({ runId: schema.executionReservations.runId });
    return renewed.length > 0;
  }

  /**
   * Closes reservations of this organization whose owner stopped renewing (a crash or a deploy that killed the
   * worker), so an owner that comes back can neither go on nor charge. They already stopped counting toward
   * capacity, and nothing is charged: our own fault cut the run off. Runs under the organization lock.
   */
  private async closeAbandoned(
    tx: Pick<PostgresJsDatabase<typeof schema>, 'update'>,
    organizationId: string,
  ): Promise<void> {
    await tx
      .update(schema.executionReservations)
      .set({
        usedMs: 0,
        finishedAt: schema.executionReservations.leaseExpiresAt,
      })
      .where(
        and(
          eq(schema.executionReservations.organizationId, organizationId),
          isNull(schema.executionReservations.finishedAt),
          sql`${schema.executionReservations.leaseExpiresAt} <= now()`,
        ),
      );
  }

  /** Adds a finished limited run to the organization's allowance. */
  private async charge(
    tx: Pick<PostgresJsDatabase<typeof schema>, 'update'>,
    organizationId: string,
    limited: boolean,
    kind: string,
    chargedMs: number,
    vus: number,
  ): Promise<void> {
    if (!limited || chargedMs <= 0) return;
    if (kind === 'playwright')
      await tx
        .update(schema.executionEntitlements)
        .set({
          playwrightUsedMs: sql`${schema.executionEntitlements.playwrightUsedMs} + ${chargedMs}`,
        })
        .where(eq(schema.executionEntitlements.organizationId, organizationId));
    else if (kind === 'k6' && vus > 0)
      await tx
        .update(schema.executionEntitlements)
        .set({
          k6UsedVuMs: sql`${schema.executionEntitlements.k6UsedVuMs} + ${chargedMs * vus}`,
        })
        .where(eq(schema.executionEntitlements.organizationId, organizationId));
  }

  /**
   * Reserves a limited load test at its VU cap, shortening its duration to whatever the remaining
   * load-test allowance covers (VUs x time, minus what other active runs have reserved).
   */
  async setK6Workload(
    reservation: ExecutionReservation,
    vus: number,
    durationMs: number,
  ): Promise<void> {
    if (!reservation.limited) return;
    await this.db.transaction(async (tx) => {
      await tx
        .select({ id: schema.organization.id })
        .from(schema.organization)
        .where(eq(schema.organization.id, reservation.organizationId))
        .for('update');
      const entitlement = await tx.query.executionEntitlements.findFirst({
        where: eq(
          schema.executionEntitlements.organizationId,
          reservation.organizationId,
        ),
      });
      const [others] = await tx
        .select({
          reserved: sql<number>`coalesce(sum(${schema.executionReservations.reservedMs} * ${schema.executionReservations.vus}),0)::bigint`,
        })
        .from(schema.executionReservations)
        .where(
          and(
            eq(
              schema.executionReservations.organizationId,
              reservation.organizationId,
            ),
            eq(schema.executionReservations.kind, 'k6'),
            isNull(schema.executionReservations.finishedAt),
            sql`${schema.executionReservations.leaseExpiresAt} > now()`,
            sql`${schema.executionReservations.runId} <> ${reservation.runId}`,
          ),
        );
      const remaining = entitlement
        ? entitlement.k6BudgetVuMs -
          entitlement.k6UsedVuMs -
          Number(others.reserved)
        : 0;
      durationMs =
        Math.floor(Math.min(durationMs, remaining / vus) / 1000) * 1000;
      if (!(vus > 0) || !(durationMs >= MIN_RESERVED_RUN_MS))
        throw new ExecutionEntitlementError(
          'Trial load-testing allowance is exhausted',
        );
      const updated = await tx
        .update(schema.executionReservations)
        .set({ vus, reservedMs: durationMs })
        .where(
          and(
            eq(schema.executionReservations.runId, reservation.runId),
            eq(schema.executionReservations.ownerToken, reservation.ownerToken),
            isNull(schema.executionReservations.finishedAt),
            sql`${schema.executionReservations.leaseExpiresAt} > now()`,
          ),
        )
        .returning({ runId: schema.executionReservations.runId });
      // The lease lapsed (and may have been settled) while this run was starting: running now
      // would be unmetered, so ask the queue to try again with a fresh reservation.
      if (!updated.length)
        throw new ExecutionCapacityError(
          'Execution reservation was lost before the workload started',
        );
    });
    reservation.vus = vus;
    reservation.reservedMs = durationMs;
  }

  /**
   * Bounded cleanup so finished reservations do not accumulate forever. Limited to the organization whose
   * lock is held.
   */
  private async pruneFinished(
    tx: Pick<PostgresJsDatabase<typeof schema>, 'select' | 'delete'>,
    organizationId: string,
  ): Promise<void> {
    const stale = await tx
      .select({ runId: schema.executionReservations.runId })
      .from(schema.executionReservations)
      .where(
        and(
          eq(schema.executionReservations.organizationId, organizationId),
          or(
            lt(
              schema.executionReservations.finishedAt,
              new Date(Date.now() - RESERVATION_RETENTION_MS),
            ),
            // A crashed run never finished; once its lease has been lapsed this long it is only clutter.
            and(
              isNull(schema.executionReservations.finishedAt),
              lt(
                schema.executionReservations.leaseExpiresAt,
                new Date(Date.now() - RESERVATION_RETENTION_MS),
              ),
            ),
          ),
        ),
      )
      .limit(PRUNE_BATCH);
    if (stale.length)
      await tx.delete(schema.executionReservations).where(
        inArray(
          schema.executionReservations.runId,
          stale.map((row) => row.runId),
        ),
      );
  }

  async finish(
    reservation: ExecutionReservation,
    observedMs: number,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx
        .select({ id: schema.organization.id })
        .from(schema.organization)
        .where(eq(schema.organization.id, reservation.organizationId))
        .for('update');
      // Locks the run, so before the reservation: organization, run, then the rest.
      const closed = reservation.limited && (await closedAsStalled(tx));
      const [current] = await tx
        .select()
        .from(schema.executionReservations)
        .where(
          and(
            eq(schema.executionReservations.runId, reservation.runId),
            eq(schema.executionReservations.ownerToken, reservation.ownerToken),
            isNull(schema.executionReservations.finishedAt),
          ),
        )
        .for('update');
      if (!current) return;
      const usedMs = Math.max(
        0,
        Math.ceil(Number.isFinite(observedMs) ? observedMs : 0),
      );
      // A run that recovery closed as stalled gives no result, so it uses no allowance.
      const chargedMs = reservation.limited
        ? closed
          ? 0
          : Math.min(usedMs, current.reservedMs)
        : usedMs;
      await this.charge(
        tx,
        reservation.organizationId,
        reservation.limited,
        current.kind,
        chargedMs,
        // The run may report the VUs it actually used; never charge more than it reserved.
        Math.min(current.vus, reservation.vus ?? current.vus),
      );
      await tx
        .update(schema.executionReservations)
        .set({ usedMs: chargedMs, finishedAt: new Date() })
        .where(eq(schema.executionReservations.runId, reservation.runId));
    });
  }

  /**
   * Keeps the lease alive. If it cannot be kept (taken over, or no successful renewal for a whole
   * lease because the database is unreachable), another run may be admitted for this organization
   * while this container still runs. So this process stops its own container. It does not use the
   * shared cancellation key: that is per run id and would also cancel the replacement attempt.
   * Returns a function that ends the renewal.
   */
  private startRenewal(reservation: ExecutionReservation): () => void {
    let lastRenewedAt = Date.now();
    let fenced = false;
    const fence = (reason: string) => {
      if (fenced) return;
      fenced = true;
      this.logger.error(
        `Execution reservation ${reservation.runId} ${reason}; stopping the run so it cannot overlap a replacement`,
      );
      if (!this.executor) {
        this.logger.error(
          `No executor is available to stop run ${reservation.runId}; it may overlap a replacement`,
        );
        return;
      }
      this.executor.abortRun(reservation.runId, true);
    };
    const timer = setInterval(() => {
      this.renew(reservation)
        .then((held) => {
          if (held) lastRenewedAt = Date.now();
          else fence('was taken over');
        })
        .catch((error: unknown) => {
          this.logger.warn(
            `Unable to renew execution reservation ${reservation.runId}: ${String(error)}`,
          );
          if (Date.now() - lastRenewedAt >= RESERVATION_LEASE_TTL_MS)
            fence('could not be renewed for a whole lease');
        });
    }, RESERVATION_RENEW_INTERVAL_MS);
    timer.unref();
    return () => {
      clearInterval(timer);
      // A renewal can still answer now. The same run may have a new attempt by then, which must not be stopped.
      fenced = true;
    };
  }

  async run<T extends { billableMs?: number }>(
    organizationId: string | undefined,
    runId: string,
    kind: 'playwright' | 'k6',
    timeoutMs: number,
    callback: (reservation: ExecutionReservation | undefined) => Promise<T>,
  ): Promise<T & { finishedAtMs: number }> {
    const reservation = await this.reserve(
      organizationId,
      runId,
      kind,
      timeoutMs,
    );
    let usedMs = 0;
    const stopRenewal = reservation
      ? this.startRenewal(reservation)
      : undefined;
    if (reservation) this.held.set(reservation.runId, reservation);
    try {
      const result = await callback(reservation);
      usedMs = result.billableMs ?? 0;
      // Taken here, because settling below may wait for the database.
      return Object.assign(result, { finishedAtMs: Date.now() });
    } catch (error) {
      usedMs = getBillableMs(error);
      throw error;
    } finally {
      stopRenewal?.();
      if (reservation) {
        this.held.delete(reservation.runId);
        this.executor?.clearAbort(reservation.runId);
        // The result is already produced (or the original error is in flight); a
        // bookkeeping failure must not replace it. The lease reclaims the slot, but then the run is not charged.
        await retryWhileDatabaseIsAway(() =>
          this.finish(reservation, usedMs),
        ).catch((error: unknown) =>
          this.logger.error(
            `Unable to release execution reservation ${reservation.runId}: ${String(error)}`,
          ),
        );
      }
    }
  }

  /**
   * A deploy stops this process while runs may still hold reservations. Release them now so the
   * organization's capacity does not stay blocked for a lease; the runs are retried by the queue.
   * Nothing is charged: our own restart cut them off.
   */
  async onApplicationShutdown(): Promise<void> {
    const reservations = [...this.held.values()];
    this.held.clear();
    await Promise.all(
      reservations.map((reservation) =>
        this.finish(reservation, 0).catch((error: unknown) =>
          this.logger.error(
            `Unable to settle execution reservation ${reservation.runId} at shutdown: ${String(error)}`,
          ),
        ),
      ),
    );
  }
}
