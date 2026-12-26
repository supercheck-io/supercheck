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
      parkedEventsKey: sql<string | null>`md5(string_agg(${usageEvents.id}::text, ',' ORDER BY ${usageEvents.id}) FILTER (WHERE ${usageEvents.syncError} IN (${CLOSED_USAGE_PERIOD_ERROR}, ${REJECTED_USAGE_EVENT_ERROR})))`,
      oldestPendingAt: sql<Date | null>`min(${usageEvents.createdAt}) FILTER (WHERE ${usageEvents.syncError} IS NULL OR ${usageEvents.syncError} NOT IN (${CLOSED_USAGE_PERIOD_ERROR}, ${REJECTED_USAGE_EVENT_ERROR}, ${RENEWAL_PENDING_USAGE_ERROR}))`,
    }).from(usageEvents).where(eq(usageEvents.syncedToPolar, false)),
    db.select({
      pendingReceipts: sql<number>`count(*)::int`,
      parkedReceipts: sql<number>`count(*) FILTER (WHERE ${executionUsageReceipts.nextAttemptAt} IS NULL)::int`,
      parkedReceiptsKey: sql<string | null>`md5(string_agg(${executionUsageReceipts.id}::text, ',' ORDER BY ${executionUsageReceipts.id}) FILTER (WHERE ${executionUsageReceipts.nextAttemptAt} IS NULL))`,
    }).from(executionUsageReceipts).where(isNull(executionUsageReceipts.settledAt)),
  ]);
  if (!events || !receipts) throw new Error("Billing reconciliation status unavailable");
  const overdue = events.oldestPendingAt !== null && Date.now() - new Date(events.oldestPendingAt).getTime() > 15 * 60_000;
  return { ...events, ...receipts, overdue, requiresAttention: events.parkedEvents > 0 || receipts.parkedReceipts > 0 || overdue };
}

// shortcut: kept per app process, so each replica and each restart reports once; store it if that gets noisy.
let lastProblem = "";
let lastReportedAt = 0;

/**
 * True the first time a problem is seen, when it changes, and once a day while it stays open, in case an alert got
 * lost: the check runs every 5 minutes, and each error log is an alert.
 */
export function isNewReconciliationProblem(status: Awaited<ReturnType<typeof getBillingReconciliationStatus>>): boolean {
  const problem = status.requiresAttention ? `${status.parkedEventsKey}:${status.parkedReceiptsKey}:${status.overdue}` : "";
  const isNew = problem !== "" && (problem !== lastProblem || Date.now() - lastReportedAt >= 24 * 3600_000);
  lastProblem = problem;
  if (isNew) lastReportedAt = Date.now();
  return isNew;
}
