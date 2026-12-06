import { eq, isNull, sql } from "drizzle-orm";
import { executionUsageReceipts, usageEvents } from "@/db/schema";
import { db } from "@/utils/db";

/** Marker for usage events whose billing period closed before they were sent; they are parked for a person. */
export const CLOSED_USAGE_PERIOD_ERROR = "Billing period closed; manual reconciliation required";
/** Usage stamped with a period that ended before it was recorded: its renewal has not reached us yet, so it is retried. */
export const RENEWAL_PENDING_USAGE_ERROR = "Billing renewal not received yet; retrying";
/** Marker for usage events Polar permanently rejected; they are parked, not retried. */
export const REJECTED_USAGE_EVENT_ERROR = "Rejected by Polar; manual reconciliation required";

/** Global aggregates are for server logs and the authenticated admin sync endpoint only. */
export async function getBillingReconciliationStatus() {
  const [[events], [receipts]] = await Promise.all([
    db.select({
      pendingEvents: sql<number>`count(*)::int`,
      // Parked = needs a person. Usage waiting for a renewal is pending, not parked, and is left out of the age check:
      // it is parked after 24 h, which then alerts.
      parkedEvents: sql<number>`count(*) FILTER (WHERE ${usageEvents.syncError} IN (${CLOSED_USAGE_PERIOD_ERROR}, ${REJECTED_USAGE_EVENT_ERROR}))::int`,
      oldestPendingAt: sql<Date | null>`min(${usageEvents.createdAt}) FILTER (WHERE ${usageEvents.syncError} IS NULL OR ${usageEvents.syncError} NOT IN (${CLOSED_USAGE_PERIOD_ERROR}, ${REJECTED_USAGE_EVENT_ERROR}, ${RENEWAL_PENDING_USAGE_ERROR}))`,
    }).from(usageEvents).where(eq(usageEvents.syncedToPolar, false)),
    db.select({
      pendingReceipts: sql<number>`count(*)::int`,
      parkedReceipts: sql<number>`count(*) FILTER (WHERE ${executionUsageReceipts.nextAttemptAt} IS NULL)::int`,
    }).from(executionUsageReceipts).where(isNull(executionUsageReceipts.settledAt)),
  ]);
  if (!events || !receipts) throw new Error("Billing reconciliation status unavailable");
  return {
    ...events, ...receipts,
    requiresAttention: events.parkedEvents > 0 || receipts.parkedReceipts > 0 ||
      (events.oldestPendingAt !== null && Date.now() - new Date(events.oldestPendingAt).getTime() > 15 * 60_000),
  };
}
