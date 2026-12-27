import {
  hasActiveExecutionPlan,
  MIN_RESERVED_RUN_MS,
} from './execution-admission.service';
import { ceilUsageCostCents } from '../../common/utils/usage-cost';
import { isSelfHostedEnvironment } from '../../common/runtime-mode';
import { v7 as uuidv7 } from 'uuid';
import {
  Injectable,
  Logger,
  Inject,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { and, asc, eq, isNull, lte, sql } from 'drizzle-orm';
import { liveMonitor } from '../../db/deletion-visibility';
import * as schema from '../../db/schema';
import { DB_PROVIDER_TOKEN } from './db.service';
import { resolveSpendingLimit } from './spending-limit';
import { closedAsStalled } from './run-callback';
import {
  ExecutionUsageCompletion,
  ExecutionUsageTransaction,
  persistExecutionReceipt,
} from './execution-usage-receipts';
import {
  BILLING_NOT_CONFIGURED,
  BILLING_VERIFICATION_FAILED,
  FREE_PLAN_NOT_INCLUDED,
  SPENDING_LIMIT_REACHED,
} from './billing-check-reasons';
export {
  BILLING_NOT_CONFIGURED,
  BILLING_VERIFICATION_FAILED,
  isBillingCheckUnavailable,
} from './billing-check-reasons';

// Polar API version pinned to match stable quarterly release
const POLAR_API_VERSION = '2026-10';

// Check if Polar is enabled (cloud mode)
function isPolarEnabled(): boolean {
  return !isSelfHostedEnvironment() && !!process.env.POLAR_ACCESS_TOKEN;
}

/**
 * Usage Tracker Service for Worker
 *
 * Tracks Playwright and K6 usage and updates organization usage counters.
 * Also records usage events for Polar billing integration.
 *
 * ARCHITECTURE:
 * - Updates local database counters immediately
 * - Records usage events to usage_events table for audit trail
 * - Syncs events to Polar API for billing (async, non-blocking)
 *
 * The spending limit check (shouldBlockExecution) runs BEFORE execution
 * starts and provides a "best effort" check based on current recorded usage.
 */
/** Shown when a trial's monitor allowance does not cover this monitor. */
export const TRIAL_BROWSER_ALLOWANCE_EXHAUSTED =
  'Trial browser allowance is used up';
const TRIAL_MONITOR_ALLOWANCE_EXCEEDED =
  'Monitor exceeds the trial monitor allowance';

const CLOSED_RECEIPT_ERROR =
  'Execution usage billing period closed; manual reconciliation required';
const RENEWAL_PENDING_RECEIPT_ERROR =
  'Billing renewal not received yet; retrying';
/** How long usage waits for a missed renewal before it is parked for a person. Same as the app's sender. */
const RENEWAL_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * A receipt recorded after its stamped period ended belongs to the next period: the renewal had not reached us
 * when it was stamped. One recorded inside a period that closed before it settled (a run across the period end)
 * is charged in the next period too, for a day after the close; Polar bills by receipt time. Use the organization's
 * window once it has advanced; retry until then, then park.
 */
export function renewedPeriod(
  receipt: { createdAt: Date; billingPeriodEnd: Date },
  org: { usagePeriodStart: Date | null; usagePeriodEnd: Date | null },
  now = Date.now(),
): { start: Date; end: Date } {
  const stampedEnd = receipt.billingPeriodEnd;
  const inPeriod = receipt.createdAt < stampedEnd;
  const waitFrom = inPeriod ? stampedEnd : receipt.createdAt;
  // In-period usage moves only once its own period has ended; a window changed mid-period is held for review.
  if (
    inPeriod &&
    (stampedEnd.getTime() > now ||
      now - stampedEnd.getTime() >= RENEWAL_GRACE_MS)
  ) {
    throw new Error(CLOSED_RECEIPT_ERROR);
  }
  const { usagePeriodStart: start, usagePeriodEnd: end } = org;
  if (
    start &&
    end &&
    end > stampedEnd &&
    // The window holds the usage (a past-due window kept its start) or, for in-period usage, follows its period.
    (start <= receipt.createdAt || (inPeriod && start >= stampedEnd)) &&
    receipt.createdAt < end &&
    // Polar bills by receipt time: a replacement window that has already ended is closed too.
    end.getTime() > now
  ) {
    return { start, end };
  }
  throw new Error(
    // The wait runs from when the receipt was recorded (or its period closed), as in the app's sender.
    now - waitFrom.getTime() < RENEWAL_GRACE_MS
      ? RENEWAL_PENDING_RECEIPT_ERROR
      : CLOSED_RECEIPT_ERROR,
  );
}

@Injectable()
export class UsageTrackerService implements OnModuleInit, OnModuleDestroy {
  private lastMigrationWarningAt = Number.NEGATIVE_INFINITY;

  private readonly logger = new Logger(UsageTrackerService.name);
  // Plans already reported as missing a default cap, so the log is not flooded per execution.
  private readonly uncappedPlansWarned = new Set<string>();
  private recoveryTimer?: ReturnType<typeof setInterval>;
  private recovering = false;

  constructor(
    @Inject(DB_PROVIDER_TOKEN)
    private readonly db: PostgresJsDatabase<typeof schema>,
  ) {}

  onModuleInit(): void {
    this.recoveryTimer = setInterval(() => {
      void this.reconcilePendingExecutionUsage().catch((error: unknown) => {
        this.logger.error(`Execution usage recovery failed: ${String(error)}`);
      });
    }, 60_000);
    this.recoveryTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.recoveryTimer) clearInterval(this.recoveryTimer);
  }

  /**
   * Whether this execution was admitted under a free trial. The reservation records the tier the run
   * was admitted under, so a customer who subscribes (or whose trial ends) while it runs is still
   * settled the way it was admitted. Without a reservation, fall back to the organization's current state.
   */
  private async isLimitedRun(
    organizationId: string,
    runId?: string,
  ): Promise<boolean> {
    if (runId) {
      const reservation = await this.db.query.executionReservations.findFirst({
        where: and(
          eq(schema.executionReservations.runId, runId),
          eq(schema.executionReservations.organizationId, organizationId),
        ),
        columns: { tier: true },
      });
      if (reservation) return reservation.tier === 'trial';
    }
    return this.isLimitedOrganization(organizationId);
  }

  private async isLimitedOrganization(
    organizationId: string,
  ): Promise<boolean> {
    const entitlement = await this.db.query.executionEntitlements.findFirst({
      where: eq(schema.executionEntitlements.organizationId, organizationId),
    });
    if (!entitlement) return false;
    const org = await this.db.query.organization.findFirst({
      where: eq(schema.organization.id, organizationId),
    });
    return !!org && !hasActiveExecutionPlan(org);
  }

  async completeRunWithUsage(
    input: ExecutionUsageCompletion,
    persistResult: (tx: ExecutionUsageTransaction) => Promise<void>,
  ): Promise<void> {
    // No Polar billing, or no evidence the execution container ever ran:
    // persist the result without a receipt so nothing is charged.
    if (!isPolarEnabled() || !(input.durationMs > 0)) {
      await this.db.transaction(persistResult);
      return;
    }
    if (await this.isLimitedRun(input.organizationId, input.runId)) {
      await this.db.transaction(persistResult);
      return;
    }
    const receiptId = await persistExecutionReceipt(
      this.db,
      input,
      persistResult,
    );
    // Failure here leaves a durable receipt; another worker can settle it.
    await this.settleExecutionReceipt(receiptId);
  }

  async reconcilePendingExecutionUsage(): Promise<number> {
    if (!isPolarEnabled() || this.recovering) return 0;
    this.recovering = true;
    try {
      const pending = await this.db.query.executionUsageReceipts.findMany({
        where: and(
          isNull(schema.executionUsageReceipts.settledAt),
          lte(schema.executionUsageReceipts.nextAttemptAt, new Date()),
        ),
        orderBy: [asc(schema.executionUsageReceipts.nextAttemptAt)],
        limit: 50,
      });
      for (const receipt of pending)
        await this.settleExecutionReceipt(receipt.id);
      return pending.length;
    } finally {
      this.recovering = false;
    }
  }

  private async settleExecutionReceipt(id: string): Promise<void> {
    try {
      const receipt = await this.db.query.executionUsageReceipts.findFirst({
        where: eq(schema.executionUsageReceipts.id, id),
      });
      if (
        !receipt ||
        receipt.settledAt ||
        receipt.metadata?.requiresAllocationReconciliation === true
      )
        return;
      const k6 = receipt.eventType === 'k6_execution';
      await this.recordUsageEvent(
        receipt.organizationId,
        receipt.eventType,
        k6 ? 'k6_vu_minutes' : 'playwright_minutes',
        Number(receipt.units),
        k6 ? 'vu_minutes' : 'minutes',
        { ...receipt.metadata, runId: receipt.runId },
        id,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Execution usage receipt ${id} remains unsettled: ${message}`,
      );
      await this.db
        .update(schema.executionUsageReceipts)
        .set({
          lastError: message,
          nextAttemptAt:
            message === CLOSED_RECEIPT_ERROR
              ? null
              : new Date(Date.now() + 60_000),
        })
        .where(
          and(
            eq(schema.executionUsageReceipts.id, id),
            isNull(schema.executionUsageReceipts.settledAt),
          ),
        )
        .catch((updateError: unknown) => {
          this.logger.error(
            `Could not record execution usage retry: ${String(updateError)}`,
          );
        });
    }
  }

  private async settleRecordedRun(
    organizationId: string,
    eventType: 'playwright_execution' | 'k6_execution',
    runId: unknown,
  ): Promise<boolean> {
    if (!isPolarEnabled() || typeof runId !== 'string') return false;
    const receipt = await this.db.query.executionUsageReceipts.findFirst({
      where: and(
        eq(schema.executionUsageReceipts.organizationId, organizationId),
        eq(schema.executionUsageReceipts.eventType, eventType),
        eq(schema.executionUsageReceipts.runId, runId),
      ),
    });
    // No receipt on purpose: the run was closed as stalled, so it is not counted here either.
    if (!receipt) return closedAsStalled(this.db);
    await this.settleExecutionReceipt(receipt.id);
    return true;
  }

  /**
   * Track Playwright execution time
   * Updates local database usage counter and records usage event
   */
  async trackPlaywrightExecution(
    organizationId: string,
    executionTimeMs: number,
    metadata?: Record<string, any>,
  ): Promise<{ blocked: boolean; reason?: string }> {
    try {
      if (!Number.isFinite(executionTimeMs) || executionTimeMs < 0) {
        throw new Error('Invalid Playwright execution duration');
      }
      if (
        isPolarEnabled() &&
        (await this.isLimitedRun(
          organizationId,
          typeof metadata?.runId === 'string' ? metadata.runId : undefined,
        ))
      )
        return { blocked: false };
      // Match the four-decimal ledger precision before updating either sink.
      // No whole-minute minimum: a five-second check uses 0.0833 minutes.
      const minutes = Math.round((executionTimeMs / 60_000) * 10_000) / 10_000;

      if (
        await this.settleRecordedRun(
          organizationId,
          'playwright_execution',
          metadata?.runId,
        )
      )
        return { blocked: false };

      await this.recordUsageEvent(
        organizationId,
        'playwright_execution',
        'playwright_minutes',
        minutes,
        'minutes',
        metadata,
      );

      this.logger.debug(
        `[Usage] Tracked ${minutes} Playwright minutes for org ${organizationId?.slice(0, 8)}...`,
      );

      return { blocked: false };
    } catch (error) {
      // Don't fail the execution if tracking fails - graceful degradation
      this.logger.error(
        `[Usage] Failed to track Playwright usage for org ${organizationId}:`,
        error instanceof Error ? error.message : String(error),
      );
      return { blocked: false };
    }
  }

  /**
   * Track K6 load testing execution
   * Calculates VU minutes from virtual users and duration
   * Formula: ceil(VUs * duration in minutes)
   */
  async trackK6Execution(
    organizationId: string,
    virtualUsers: number,
    durationMs: number,
    metadata?: Record<string, any>,
  ): Promise<{ blocked: boolean; reason?: string }> {
    try {
      if (
        !Number.isFinite(virtualUsers) ||
        virtualUsers < 0 ||
        !Number.isFinite(durationMs) ||
        durationMs < 0
      ) {
        throw new Error('Invalid K6 execution usage');
      }
      if (
        isPolarEnabled() &&
        (await this.isLimitedRun(
          organizationId,
          typeof metadata?.runId === 'string' ? metadata.runId : undefined,
        ))
      )
        return { blocked: false };
      // Calculate VU minutes: ceil(VUs * duration in minutes)
      const durationMinutes = durationMs / 1000 / 60;
      const vuMinutes = Math.ceil(virtualUsers * durationMinutes);

      if (
        await this.settleRecordedRun(
          organizationId,
          'k6_execution',
          metadata?.runId,
        )
      )
        return { blocked: false };

      await this.recordUsageEvent(
        organizationId,
        'k6_execution',
        'k6_vu_minutes',
        vuMinutes,
        'vu_minutes',
        metadata,
      );

      this.logger.debug(
        `[Usage] Tracked ${vuMinutes} K6 VU minutes for org ${organizationId?.slice(0, 8)}...`,
      );

      return { blocked: false };
    } catch (error) {
      this.logger.error(
        `[Usage] Failed to track K6 usage for org ${organizationId}:`,
        error instanceof Error ? error.message : String(error),
      );
      return { blocked: false };
    }
  }

  /**
   * Track monitor execution (counts as Playwright minutes)
   * Monitors are Playwright tests that run on a schedule
   */
  async trackMonitorExecution(
    organizationId: string,
    executionTimeMs: number,
    metadata?: Record<string, any>,
  ): Promise<{ blocked: boolean; reason?: string }> {
    return this.trackPlaywrightExecution(organizationId, executionTimeMs, {
      type: 'monitor',
      ...metadata,
    });
  }

  /**
   * Record a usage event and sync to Polar
   */
  private async recordUsageEvent(
    organizationId: string,
    eventType: 'playwright_execution' | 'k6_execution' | 'monitor_execution',
    eventName: string,
    units: number,
    unitType: string,
    metadata: Record<string, any> | undefined,
    receiptId?: string,
  ): Promise<void> {
    if (!Number.isFinite(units) || units < 0) {
      throw new Error('Invalid execution usage amount');
    }
    const billable = isPolarEnabled();
    let now = new Date();
    const event = await this.db.transaction(async (tx) => {
      // Serialize with subscription rollover and other usage writers before
      // reading the period. Counter and durable ledger must commit together.
      const [org] = await tx
        .select()
        .from(schema.organization)
        .where(eq(schema.organization.id, organizationId))
        .for('update');
      if (!org) throw new Error('Billing organization not found');

      const receipt = receiptId
        ? await tx.query.executionUsageReceipts.findFirst({
            where: and(
              eq(schema.executionUsageReceipts.id, receiptId),
              eq(schema.executionUsageReceipts.organizationId, organizationId),
            ),
          })
        : undefined;
      if (receiptId && !receipt)
        throw new Error('Execution usage receipt not found');
      if (receipt?.settledAt) return null;
      if (receipt) now = receipt.createdAt;
      const markSettled = async () => {
        if (receipt)
          await tx
            .update(schema.executionUsageReceipts)
            .set({
              settledAt: new Date(),
              nextAttemptAt: null,
              lastError: null,
            })
            .where(eq(schema.executionUsageReceipts.id, receipt.id));
      };

      const runId = typeof metadata?.runId === 'string' ? metadata.runId : null;
      if (billable && runId) {
        const existing = await tx.query.usageEvents.findFirst({
          where: and(
            eq(schema.usageEvents.organizationId, organizationId),
            eq(schema.usageEvents.eventType, eventType),
            sql`${schema.usageEvents.metadata}->>'runId' = ${runId}`,
          ),
        });
        // The scheduler will retry any unsynced existing event.
        if (existing) {
          await markSettled();
          return null;
        }
      }

      // Never silently move a recovered charge into a new subscription period.
      let period = receipt
        ? { start: receipt.billingPeriodStart, end: receipt.billingPeriodEnd }
        : undefined;
      if (
        receipt &&
        (receipt.billingPeriodEnd.getTime() <= Date.now() ||
          (org.usagePeriodStart &&
            org.usagePeriodStart.getTime() !==
              receipt.billingPeriodStart.getTime()) ||
          (org.usagePeriodEnd &&
            org.usagePeriodEnd.getTime() !==
              receipt.billingPeriodEnd.getTime()))
      ) {
        period = renewedPeriod(receipt, org);
      }

      await tx
        .update(schema.organization)
        .set(
          eventType === 'k6_execution'
            ? {
                k6VuMinutesUsed: sql`COALESCE(${schema.organization.k6VuMinutesUsed}, 0) + ${units}`,
              }
            : {
                playwrightMinutesUsed: sql`COALESCE(${schema.organization.playwrightMinutesUsed}, 0) + ${units}`,
              },
        )
        .where(eq(schema.organization.id, organizationId));

      if (!billable) return null;
      const [created] = await tx
        .insert(schema.usageEvents)
        .values({
          id: receipt?.id ?? uuidv7(),
          organizationId,
          eventType,
          eventName,
          units: String(units),
          unitType,
          metadata,
          syncedToPolar: false,
          billingPeriodStart: period?.start ?? org.usagePeriodStart ?? now,
          billingPeriodEnd:
            period?.end ??
            org.usagePeriodEnd ??
            new Date(now.getFullYear(), now.getMonth() + 1, 1),
          createdAt: now,
        })
        .returning({
          id: schema.usageEvents.id,
          billingPeriodEnd: schema.usageEvents.billingPeriodEnd,
        });
      if (!created) throw new Error('Usage ledger insert returned no event');
      await markSettled();
      return created;
    });

    // External requests happen only after the ledger transaction commits.
    if (event) {
      this.syncEventToPolar(
        organizationId,
        event.id,
        eventName,
        units,
        now,
        event.billingPeriodEnd,
      ).catch((error: unknown) =>
        this.logger.warn(
          `[Usage] Failed to sync to Polar: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    }
  }

  /**
   * Sync a usage event directly to Polar API
   */
  private async syncEventToPolar(
    organizationId: string,
    eventId: string,
    meterName: string,
    units: number,
    timestamp: Date,
    billingPeriodEnd: Date,
  ): Promise<void> {
    const accessToken = process.env.POLAR_ACCESS_TOKEN;
    if (!accessToken) {
      this.logger.debug(
        `[Usage] POLAR_ACCESS_TOKEN not configured, skipping Polar sync`,
      );
      return;
    }

    // A closed or not-yet-renewed period is the app scheduler's call (re-stamp, retry or park), not this fast path's.
    if (!billingPeriodEnd || billingPeriodEnd.getTime() <= Date.now()) return;
    // When the send started, recorded before it: a send that may have reached Polar before the period closed must
    // read as tried in that period even if its reply comes (or times out) after the close.
    let sendStartedAt: Date | null = null;
    try {
      // Get organization's Polar customer ID
      const org = await this.db.query.organization.findFirst({
        where: eq(schema.organization.id, organizationId),
        columns: { polarCustomerId: true },
      });

      if (!org?.polarCustomerId) {
        this.logger.warn(
          `[Usage] No Polar customer ID for org ${organizationId?.slice(0, 8)}..., skipping sync.`,
        );
        return;
      }

      this.logger.debug(
        `[Usage] Syncing ${meterName}=${units} to Polar for customer ${org.polarCustomerId?.slice(0, 8)}...`,
      );

      // Determine Polar API URL
      // No default: an unset value must not silently target the live API.
      const polarServer = process.env.POLAR_SERVER;
      if (polarServer !== 'sandbox' && polarServer !== 'production') {
        throw new Error('POLAR_SERVER must be "production" or "sandbox"');
      }
      const polarUrl =
        polarServer === 'sandbox'
          ? 'https://sandbox-api.polar.sh'
          : 'https://api.polar.sh';

      sendStartedAt = new Date();
      await this.db.execute(sql`
        UPDATE usage_events SET last_sync_attempt = ${sendStartedAt.toISOString()}::timestamptz
        WHERE id = ${eventId}::uuid AND synced_to_polar = false
      `);
      // Sync to Polar using the /v1/events/ingest endpoint
      const response = await fetch(`${polarUrl}/v1/events/ingest`, {
        signal: AbortSignal.timeout(10000),
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'Polar-Version': POLAR_API_VERSION,
        },
        body: JSON.stringify({
          events: [
            {
              customer_id: org.polarCustomerId,
              name: meterName,
              // Use the durable local ledger ID as Polar's deduplication key.
              // Scheduler retries send this same external_id.
              external_id: eventId,
              timestamp: timestamp.toISOString(),
              metadata: {
                event_id: eventId,
                value: units,
              },
            },
          ],
        }),
      });

      if (!response.ok) {
        // Status only, like the app's sender: Polar bodies can echo customer identifiers into sync_error.
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`Polar API error (${response.status})`);
      }
      const result: unknown = await response.json();
      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        throw new Error('Polar did not acknowledge the usage event');
      }
      const inserted = 'inserted' in result ? result.inserted : undefined;
      const duplicates = 'duplicates' in result ? (result.duplicates ?? 0) : 0;
      if (
        typeof inserted !== 'number' ||
        !Number.isInteger(inserted) ||
        inserted < 0 ||
        typeof duplicates !== 'number' ||
        !Number.isInteger(duplicates) ||
        duplicates < 0 ||
        inserted + duplicates !== 1
      ) {
        throw new Error('Polar did not acknowledge the usage event');
      }

      // Mark as synced
      await this.db.execute(sql`
        UPDATE usage_events 
        SET synced_to_polar = true, last_sync_attempt = NOW(), sync_error = NULL
        WHERE id = ${eventId}::uuid
      `);

      this.logger.debug(
        `[Usage] ✅ Synced event ${eventId.substring(0, 8)}... to Polar`,
      );
    } catch (error) {
      // Update sync error but don't fail
      await this.db
        .execute(
          sql`
        UPDATE usage_events 
        SET sync_attempts = sync_attempts + 1,
            last_sync_attempt = COALESCE(${sendStartedAt?.toISOString() ?? null}::timestamptz, NOW()),
            sync_error = ${error instanceof Error ? error.message : 'Unknown error'}
        WHERE id = ${eventId}::uuid
      `,
        )
        .catch(() => {
          /* ignore */
        });

      throw error;
    }
  }

  /**
   * The 0071 cap columns are read here, outside the worker's Drizzle schema, so every other
   * plan and settings query keeps working while workers roll out before the app migrates.
   * Until then the stored cap fields apply as before (source "custom", no plan default).
   */
  private async getCapConfig(
    organizationId: string,
    plan: 'plus' | 'pro',
  ): Promise<{ source: string; defaultCents: number | null }> {
    try {
      const [row] = await this.db.execute<{
        source: string | null;
        default_cents: number | null;
      }>(sql`
        SELECT
          (SELECT spending_limit_source FROM billing_settings WHERE organization_id = ${organizationId}) AS source,
          (SELECT default_spending_limit_cents FROM plan_limits WHERE plan = ${plan}) AS default_cents`);
      return {
        source: row?.source ?? 'plan_default',
        defaultCents: row?.default_cents ?? null,
      };
    } catch (error) {
      const cause: unknown =
        error instanceof Error && error.cause ? error.cause : error;
      if (
        !cause ||
        typeof cause !== 'object' ||
        !('code' in cause) ||
        cause.code !== '42703' ||
        !('message' in cause) ||
        typeof cause.message !== 'string' ||
        !/\b(spending_limit_source|default_spending_limit_cents)\b/.test(
          cause.message,
        )
      ) {
        throw error;
      }
      const now = Date.now();
      if (now - this.lastMigrationWarningAt >= 60_000) {
        this.lastMigrationWarningAt = now;
        this.logger.warn(
          '[Usage] Migration 0071 is pending; admission uses the stored spending cap',
        );
      }
      return { source: 'custom', defaultCents: null };
    }
  }

  /**
   * Read pricing during the worker-first additive migration window.
   */
  private async getAdmissionPricing(plan: 'plus' | 'pro') {
    const where = eq(schema.overagePricing.plan, plan);
    try {
      return await this.db.query.overagePricing.findFirst({ where });
    } catch (error) {
      // Workers roll out before the app runs additive migrations. Only the
      // known new column may fall back; DB outages/other schema errors still
      // fail closed. Do not cache this, so migration completion takes effect
      // on the next admission check.
      const cause: unknown =
        error instanceof Error && error.cause ? error.cause : error;
      if (
        !cause ||
        typeof cause !== 'object' ||
        !('code' in cause) ||
        cause.code !== '42703' ||
        !('message' in cause) ||
        typeof cause.message !== 'string' ||
        !/\bk6_vu_minute_price_cents_override\b/.test(cause.message)
      ) {
        throw error;
      }
      const now = Date.now();
      if (now - this.lastMigrationWarningAt >= 60_000) {
        this.lastMigrationWarningAt = now;
        this.logger.warn(
          '[Usage] Migration 0025 is pending; admission uses legacy K6 pricing',
        );
      }
      const legacy = await this.db.query.overagePricing.findFirst({
        where,
        columns: { k6VuMinutePriceCentsOverride: false },
      });
      return legacy
        ? { ...legacy, k6VuMinutePriceCentsOverride: null }
        : legacy;
    }
  }

  private async checkSpendingLimit(
    organizationId: string,
    org: typeof schema.organization.$inferSelect,
  ): Promise<{ blocked: boolean; reason?: string }> {
    const settings = await this.db.query.billingSettings.findFirst({
      where: eq(schema.billingSettings.organizationId, organizationId),
    });

    const plan = org.subscriptionPlan;
    if (plan !== 'plus' && plan !== 'pro') {
      throw new Error('Invalid cloud subscription plan');
    }
    const [limits, prices] = await Promise.all([
      this.db.query.planLimits.findFirst({
        where: eq(schema.planLimits.plan, plan),
      }),
      this.getAdmissionPricing(plan),
    ]);
    if (!limits || !prices) {
      throw new Error('Billing plan or pricing is unavailable');
    }
    // shouldBlockExecution reaches here only for plus/pro orgs with an active plan.
    const capConfig = await this.getCapConfig(organizationId, plan);
    const cap = resolveSpendingLimit(
      settings ? { ...settings, spendingLimitSource: capConfig.source } : null,
      plan,
      capConfig.defaultCents,
    );
    if (
      cap.source === 'plan_default' &&
      cap.planDefaultCents === null &&
      !this.uncappedPlansWarned.has(plan)
    ) {
      this.uncappedPlansWarned.add(plan);
      this.logger.warn(
        `[Usage] plan_limits.${plan} has no default spending cap; orgs on the plan default run uncapped`,
      );
    }
    if (!cap.enabled || !cap.hardStop) return { blocked: false };
    if (!cap.limitCents || cap.limitCents <= 0) {
      throw new Error('Invalid spending limit configuration');
    }

    // Match the app's estimate: the cap covers all billable meters, including
    // completed SRE investigations. AI credits have no overage charge.
    const playwrightOverage = Math.max(
      0,
      (org.playwrightMinutesUsed ?? 0) - limits.playwrightMinutesIncluded,
    );
    const k6Overage = Math.max(
      0,
      (org.k6VuMinutesUsed ?? 0) - limits.k6VuMinutesIncluded,
    );
    const sreOverage = Math.max(
      0,
      Number(org.sreInvestigationUnitsUsed ?? 0) -
        Number(limits.sreInvestigationUnitsIncluded),
    );
    const totalOverageCents =
      playwrightOverage * prices.playwrightMinutePriceCents +
      ceilUsageCostCents(
        k6Overage,
        prices.k6VuMinutePriceCentsOverride ?? prices.k6VuMinutePriceCents,
      ) +
      ceilUsageCostCents(sreOverage, prices.sreInvestigationUnitPriceCents);
    if (!Number.isFinite(totalOverageCents)) {
      throw new Error('Invalid usage or pricing configuration');
    }

    if (totalOverageCents >= cap.limitCents) {
      return {
        blocked: true,
        reason:
          `${SPENDING_LIMIT_REACHED} $${(cap.limitCents / 100).toFixed(2)} reached. ` +
          `Current spending: $${(totalOverageCents / 100).toFixed(2)}.`,
      };
    }
    return { blocked: false };
  }

  /**
   * A trial may run only its first `allowance` monitors (oldest first, paused
   * ones excluded), the same rule as the paid plan quota. Checked at execution,
   * not only at creation, so existing monitors cannot exceed it.
   */
  private async checkTrialMonitorAllowance(
    organizationId: string,
    allowance: number,
    monitorId?: string,
    browserRemainingMs?: number,
  ): Promise<{ blocked: boolean; reason?: string }> {
    // A browser check that cannot get even the smallest run is held, so the missing-region cycle
    // closes as skipped instead of recording the unrun check as downtime.
    if (
      browserRemainingMs !== undefined &&
      browserRemainingMs < MIN_RESERVED_RUN_MS
    )
      return { blocked: true, reason: TRIAL_BROWSER_ALLOWANCE_EXHAUSTED };
    if (!monitorId) return { blocked: false };
    const eligible = await this.db
      .select({ id: schema.monitors.id })
      .from(schema.monitors)
      .where(
        and(
          eq(schema.monitors.organizationId, organizationId),
          sql`${schema.monitors.status} <> 'paused'`,
          liveMonitor(),
        ),
      )
      .orderBy(asc(schema.monitors.createdAt), asc(schema.monitors.id))
      .limit(allowance);
    return eligible.some((monitor) => monitor.id === monitorId)
      ? { blocked: false }
      : { blocked: true, reason: TRIAL_MONITOR_ALLOWANCE_EXCEEDED };
  }

  /**
   * No paid plan and no active trial: the Free plan, which runs only its oldest uptime monitors. An
   * `active` or `past_due` organization that fails the paid check is a billing problem and stays held.
   */
  private async checkFreePlan(
    org: typeof schema.organization.$inferSelect | undefined,
    options: { checkSpendingLimit?: boolean; monitorId?: string },
  ): Promise<{ blocked: boolean; reason?: string }> {
    if (
      !org ||
      org.subscriptionPlan === 'unlimited' ||
      org.subscriptionStatus === 'active' ||
      org.subscriptionStatus === 'past_due'
    )
      return { blocked: true, reason: 'An active subscription is required' };
    const blocked = { blocked: true, reason: FREE_PLAN_NOT_INCLUDED };
    // Callers pass checkSpendingLimit: false only for checks that use no metered minutes.
    if (!options.monitorId || options.checkSpendingLimit !== false)
      return blocked;
    const limits = await this.db.query.planLimits.findFirst({
      where: eq(schema.planLimits.plan, 'free'),
    });
    if (!limits) return blocked;
    const eligible = await this.db
      .select({ id: schema.monitors.id })
      .from(schema.monitors)
      .where(
        and(
          eq(schema.monitors.organizationId, org.id),
          sql`${schema.monitors.status} <> 'paused'`,
          sql`${schema.monitors.type} <> 'synthetic_test'`,
          liveMonitor(),
        ),
      )
      .orderBy(asc(schema.monitors.createdAt), asc(schema.monitors.id))
      .limit(limits.maxMonitors);
    return eligible.some((monitor) => monitor.id === options.monitorId)
      ? { blocked: false }
      : blocked;
  }

  /**
   * Check if execution should be blocked before starting
   * Call this before starting a new execution
   */
  async shouldBlockExecution(
    organizationId: string,
    options: { checkSpendingLimit?: boolean; monitorId?: string } = {},
  ): Promise<{ blocked: boolean; reason?: string }> {
    if (isSelfHostedEnvironment()) return { blocked: false };
    if (!process.env.POLAR_ACCESS_TOKEN) {
      try {
        const org = await this.db.query.organization.findFirst({
          where: eq(schema.organization.id, organizationId),
        });
        if (org && !hasActiveExecutionPlan(org)) {
          const entitlement =
            await this.db.query.executionEntitlements.findFirst({
              where: eq(
                schema.executionEntitlements.organizationId,
                organizationId,
              ),
            });
          if (entitlement && entitlement.expiresAt.getTime() > Date.now())
            return this.checkTrialMonitorAllowance(
              organizationId,
              entitlement.maxMonitors,
              options.monitorId,
              options.checkSpendingLimit
                ? entitlement.playwrightBudgetMs - entitlement.playwrightUsedMs
                : undefined,
            );
        }
      } catch {
        // Only an explicit, verifiable grant can run without the standard plan configuration.
      }
      return { blocked: true, reason: BILLING_NOT_CONFIGURED };
    }

    try {
      // Recheck at execution time: queued jobs and recurring monitors can
      // outlive the subscription that originally authorized them.
      const org = await this.db.query.organization.findFirst({
        where: eq(schema.organization.id, organizationId),
      });
      const hasAccess = hasActiveExecutionPlan(org);
      if (!hasAccess || !org) {
        const entitlement = org
          ? await this.db.query.executionEntitlements.findFirst({
              where: eq(
                schema.executionEntitlements.organizationId,
                organizationId,
              ),
            })
          : undefined;
        if (entitlement && entitlement.expiresAt.getTime() > Date.now())
          return this.checkTrialMonitorAllowance(
            organizationId,
            entitlement.maxMonitors,
            options.monitorId,
            options.checkSpendingLimit
              ? entitlement.playwrightBudgetMs - entitlement.playwrightUsedMs
              : undefined,
          );
        return this.checkFreePlan(org, options);
      }
      if (options.monitorId) {
        const limits = await this.db.query.planLimits.findFirst({
          where: eq(schema.planLimits.plan, org.subscriptionPlan!),
        });
        if (!limits)
          return {
            blocked: true,
            reason: `${BILLING_VERIFICATION_FAILED} monitor quota`,
          };
        const eligible = await this.db
          .select({ id: schema.monitors.id })
          .from(schema.monitors)
          .where(
            and(
              eq(schema.monitors.organizationId, organizationId),
              sql`${schema.monitors.status} <> 'paused'`,
              liveMonitor(),
            ),
          )
          .orderBy(asc(schema.monitors.createdAt), asc(schema.monitors.id))
          .limit(limits.maxMonitors);
        if (!eligible.some((monitor) => monitor.id === options.monitorId)) {
          return {
            blocked: true,
            reason: 'Monitor exceeds the current plan quota',
          };
        }
      }
      if (options.checkSpendingLimit === false) return { blocked: false };
      return await this.checkSpendingLimit(organizationId, org);
    } catch (error) {
      this.logger.error(
        `[Usage] Failed to check billing for org ${organizationId?.slice(0, 8)}...: ${error instanceof Error ? error.message : String(error)}`,
      );
      return {
        blocked: true,
        reason: `${BILLING_VERIFICATION_FAILED} the organization spending limit`,
      };
    }
  }
}
