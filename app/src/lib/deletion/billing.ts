import { and, eq, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import { db } from "@/utils/db";
import { executionUsageReceipts, organization, usageEvents } from "@/db/schema";
import { getPolarConfig, isPolarEnabled, isSelfHosted } from "@/lib/feature-flags";
import { createPolarClient } from "@/lib/billing/polar-client";

/** Name and status only: a billing provider error message embeds the response body. */
const providerErrorSummary = (error: unknown) =>
  `${error instanceof Error ? error.name : "unknown error"} (status ${String((error as { statusCode?: unknown })?.statusCode ?? "unknown")})`;

/** Billing side of an organization deletion. Self-hosted and Polar-less installs: every function here is a no-op. */

export class BillingCancellationError extends Error {}
/** The provider failed before any change was sent, so nothing can have been cancelled on our behalf. */
export class BillingPreWriteError extends BillingCancellationError {}

type BillingOrg = { id: string; subscriptionId: string | null; polarCustomerId: string | null };
type Executor = Pick<typeof db, "select">;

/** Any bound subscription is ended: provider states such as trialing or paused are stored locally as "none". */
export function hasCancellableSubscription(org: { subscriptionId: string | null }) {
  return !!org.subscriptionId;
}

function isAlreadyGone(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("statusCode" in error)) return false;
  const { statusCode, name } = error as { statusCode: number; name?: string };
  if (statusCode === 404) return true;
  // SDK errors carry the provider error code in name/error; the message also embeds the JSON body.
  const detail = `${name ?? ""} ${JSON.stringify(error)} ${(error as { message?: string }).message ?? ""}`;
  return statusCode === 403 && /AlreadyCanceledSubscription/.test(detail);
}

const client = () => {
  const config = isPolarEnabled() ? getPolarConfig() : null;
  return config ? createPolarClient({ accessToken: config.accessToken, server: config.server }) : null;
};

/** Polar invoices usage ingested before the subscription ends, so unsent usage would never be billed. */
export async function flushFinalUsage(organizationId: string, options: { strict: boolean }): Promise<void> {
  if (!isPolarEnabled()) return;
  try {
    const { polarUsageService } = await import("@/lib/services/polar-usage.service");
    const { pending } = await polarUsageService.flushOrganizationUsage(organizationId);
    if (pending > 0) throw new BillingCancellationError("The organization's final usage is not billed yet: it is waiting on a renewal from the billing provider, still being retried, or needs manual reconciliation.");
  } catch (error) {
    if (options.strict) throw error instanceof BillingCancellationError ? error : new BillingCancellationError("Could not send the organization's final usage to the billing provider.");
    console.warn("[ORG_DELETION] Final usage flush incomplete; the usage sync keeps retrying while the organization exists:", providerErrorSummary(error));
  }
}

/**
 * Usage that was never settled would be lost with the organization (both tables cascade): a completed execution whose
 * receipt is unsettled, and a usage event parked for manual reconciliation. The purge waits (and retries) rather than losing that evidence.
 */
export async function assertNoUnsettledUsage(executor: Executor, organizationId: string): Promise<void> {
  const [receipts] = await executor.select({ count: sql<number>`count(*)::int` }).from(executionUsageReceipts)
    .where(and(eq(executionUsageReceipts.organizationId, organizationId), isNull(executionUsageReceipts.settledAt)));
  const { CLOSED_USAGE_PERIOD_ERROR } = await import("@/lib/services/polar-usage.service");
  const { REJECTED_USAGE_EVENT_ERROR } = await import("@/lib/billing/reconciliation-status");
  const [parked] = await executor.select({ count: sql<number>`count(*)::int` }).from(usageEvents)
    .where(and(eq(usageEvents.organizationId, organizationId), eq(usageEvents.syncedToPolar, false),
      or(eq(usageEvents.syncError, CLOSED_USAGE_PERIOD_ERROR), eq(usageEvents.syncError, REJECTED_USAGE_EVENT_ERROR), lte(usageEvents.billingPeriodEnd, new Date()))));
  if ((receipts?.count ?? 0) > 0 || (parked?.count ?? 0) > 0) {
    throw new BillingCancellationError("The organization still has usage that was not billed: an unsettled execution, a billing event waiting for a renewal from the billing provider (retried for up to a day), or a closed or rejected event awaiting manual reconciliation. Retry the purge after it is sent or settled.");
  }
}

/**
 * The subscription id to end. Normally the stored one; when checkout finished but its webhook has not stored the id yet,
 * ask the provider for the customer's active subscriptions. Only ones tagged to this organization are ended; an untagged
 * one (legacy) cannot be attributed, so the operation is refused (fail closed).
 */
async function resolveSubscriptionId(org: BillingOrg): Promise<string | null> {
  if (org.subscriptionId) return org.subscriptionId;
  const polar = org.polarCustomerId ? client() : null;
  if (!org.polarCustomerId || !polar) return null;
  try {
    const state = await polar.customers.getState(org.polarCustomerId);
    const owned = state.active_subscriptions.filter((subscription) => {
      const referenceId = (subscription.metadata as Record<string, unknown> | undefined)?.referenceId;
      if (typeof referenceId !== "string") throw new BillingCancellationError("The billing customer has a subscription that cannot be matched to this organization. Contact support.");
      return referenceId === org.id;
    });
    if (owned.length > 1) throw new BillingCancellationError("The organization has several active subscriptions. Contact support.");
    return owned[0]?.id ?? null;
  } catch (error) {
    if (error instanceof BillingCancellationError) throw error;
    console.error("[ORG_DELETION] Failed to look up the customer's subscriptions:", providerErrorSummary(error));
    throw new BillingCancellationError("Could not check the organization's subscription with the billing provider. Retry once billing is available.");
  }
}

export type CancelAtPeriodEndResult = { status: "skipped" | "none" | "already" | "cancelled"; subscriptionId: string | null };

/**
 * Request time: stop renewal but keep service to the end of the paid period. Idempotent: a subscription that already
 * shows cancel-at-period-end (our earlier call, or the customer's own webhook-visible cancel) is left alone, so
 * repeated calls and concurrent pods never cancel twice.
 */
export async function cancelSubscriptionAtPeriodEnd(org: BillingOrg): Promise<CancelAtPeriodEndResult> {
  const polar = client();
  if (!polar) return { status: "skipped", subscriptionId: null };
  let subscriptionId: string | null;
  let current: Awaited<ReturnType<NonNullable<ReturnType<typeof client>>["subscriptions"]["get"]>>;
  try {
    subscriptionId = await resolveSubscriptionId(org);
    if (!subscriptionId) return { status: "none", subscriptionId: null };
    current = await polar.subscriptions.get(subscriptionId);
  } catch (error) {
    if (isAlreadyGone(error)) return { status: "already", subscriptionId: org.subscriptionId };
    console.error("[ORG_DELETION] Failed to read the subscription before cancelling it:", providerErrorSummary(error));
    throw new BillingPreWriteError(error instanceof BillingCancellationError ? error.message : "Could not check the subscription with the billing provider. Nothing was changed; retry once billing is available.");
  }
  try {
    if (current.cancel_at_period_end || current.status === "canceled") return { status: "already", subscriptionId };
    await polar.subscriptions.update(subscriptionId, { cancel_at_period_end: true });
    return { status: "cancelled", subscriptionId };
  } catch (error) {
    if (isAlreadyGone(error)) return { status: "already", subscriptionId };
    console.error(`[ORG_DELETION] Failed to cancel subscription ${subscriptionId} at period end:`, providerErrorSummary(error));
    throw new BillingCancellationError("Could not cancel the subscription with the billing provider. Nothing was changed; retry once billing is available.");
  }
}

/** Cancel-deletion: undo only a cancellation this flow made. Returns "ended" when the period already finished (the owner must resubscribe). */
export async function reinstateSubscription(org: BillingOrg): Promise<"reinstated" | "ended" | "skipped"> {
  const polar = client();
  if (!polar) return "skipped";
  const subscriptionId = await resolveSubscriptionId(org);
  if (!subscriptionId) return "ended";
  try {
    const current = await polar.subscriptions.get(subscriptionId);
    if (current.status === "canceled" && !current.cancel_at_period_end) return "ended";
    if (!current.cancel_at_period_end) return "reinstated";
    await polar.subscriptions.update(subscriptionId, { cancel_at_period_end: false });
    return "reinstated";
  } catch (error) {
    if (isAlreadyGone(error)) return "ended";
    console.error(`[ORG_DELETION] Failed to reinstate subscription ${subscriptionId}:`, providerErrorSummary(error));
    throw new BillingCancellationError("Could not reinstate the subscription with the billing provider.");
  }
}

/** Purge: end whatever is left immediately. An already-ended or missing subscription counts as done. */
export async function revokeRemainingSubscription(org: BillingOrg): Promise<{ subscriptionId: string | null }> {
  const polar = client();
  if (!polar) {
    // A billing subscription must never outlive its organization silently.
    // A provider customer without a stored subscription id may still have one (checkout finished before its webhook): fail closed.
    if ((hasCancellableSubscription(org) || org.polarCustomerId) && !isSelfHosted()) throw new BillingCancellationError("Billing is not configured, so the subscription cannot be cancelled");
    return { subscriptionId: null };
  }
  // Also when one is stored: it may have ended, and a replacement that never reached us would keep charging.
  const state = org.polarCustomerId
    ? await polar.customers.getState(org.polarCustomerId).catch((error: unknown) => {
        if (isAlreadyGone(error)) return null;
        console.error("[ORG_DELETION] Failed to look up the customer's subscriptions:", providerErrorSummary(error));
        throw new BillingCancellationError("Could not check the organization's subscription with the billing provider. The purge retries.");
      })
    : null;
  const ids = new Set(org.subscriptionId ? [org.subscriptionId] : []);
  const active = (state?.active_subscriptions ?? []).map(({ id, metadata }) => ({
    id, reference: String((metadata as Record<string, unknown> | undefined)?.referenceId ?? ""),
  }));
  for (const { id, reference } of active) if (reference === org.id) ids.add(id);
  const others = active.length
    ? await db.select({ id: organization.id, subscriptionId: organization.subscriptionId }).from(organization).where(and(
        ne(organization.id, org.id),
        or(inArray(sql<string>`${organization.id}::text`, active.map((s) => s.reference)), inArray(organization.subscriptionId, active.map((s) => s.id))),
      ))
    : [];
  // Before anything is ended: one that no other organization owns may be this one's (the oldest checkouts name a person),
  // and would keep charging once the organization is gone.
  // One that names this organization but is stored on another is not this one's to end.
  for (const { id, reference } of active) {
    const isOthers = others.some((other) => other.id === reference || other.subscriptionId === id);
    if (reference === org.id ? isOthers : isOthers === (id === org.subscriptionId)) {
      console.error(`[ORG_DELETION] Subscription ${id} of the customer cannot be matched to an organization`);
      throw new BillingCancellationError("The billing customer has a subscription that cannot be matched to an organization. Contact support.");
    }
  }
  for (const id of ids) {
    try {
      await polar.subscriptions.revoke(id);
    } catch (error) {
      if (isAlreadyGone(error)) continue;
      console.error(`[ORG_DELETION] Failed to revoke subscription ${id}:`, providerErrorSummary(error));
      throw new BillingCancellationError("Could not cancel the subscription with the billing provider. Organization records are unchanged; the purge retries.");
    }
  }
  return { subscriptionId: [...ids][0] ?? null };
}
