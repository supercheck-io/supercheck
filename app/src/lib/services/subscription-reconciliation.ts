import { and, asc, eq, gt, inArray, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import { organization } from "@/db/schema";
import { POLAR_API_VERSION } from "@/lib/billing/polar-client";
import { getPolarConfig, isPolarEnabled } from "@/lib/feature-flags";
import { restoreTrialSuspensions } from "@/lib/execution/trial-lifecycle";
import { createLogger } from "@/lib/logger/index";
import { getMemberUnitsFromPayload, getPlanFromProductId, getSubscriptionStatusFromPayload } from "@/lib/webhooks/polar-webhooks";
import { db } from "@/utils/db";
import { billingSettingsService } from "./billing-settings.service";
import { subscriptionService } from "./subscription-service";

const date = z.string().datetime({ offset: true });
const snapshotSchema = z.object({
  id: z.string().min(1), customer_id: z.string().min(1), product_id: z.string().min(1),
  status: z.enum(["active", "past_due", "canceled", "unpaid", "incomplete", "incomplete_expired", "trialing", "paused", "trial_ended"]),
  cancel_at_period_end: z.boolean(), created_at: date, modified_at: date.nullable(),
  current_period_start: date, current_period_end: date,
  pending_update: z.object({ product_id: z.string().nullable(), applies_at: date.nullable() }).nullish(),
  units: z.number().nullish(),
});
const logger = createLogger({ module: "subscription-reconciliation" }) as {
  error: (data: unknown, message: string) => void;
  warn: (data: unknown, message: string) => void;
};
// Bound subscriptions first, then customers that never bound one (abandoned or webhook-less checkouts).
let cursor: { bound: boolean; id?: string } = { bound: true };

/** Thrown only when the caller asks to hear about it: the customer was deleted in Polar, so only support can relink it. */
export const POLAR_CUSTOMER_REMOVED = "Polar customer was removed";

/** Read-only provider requests; no checkout, payment, product or subscription mutations. */
export async function reconcilePolarSubscription(organizationId: string, options: { failIfCustomerRemoved?: boolean } = {}): Promise<boolean> {
  if (!isPolarEnabled()) return false;
  const before = await db.query.organization.findFirst({ where: eq(organization.id, organizationId) });
  const config = getPolarConfig();
  if (!before?.polarCustomerId || !config) return false;
  const customerId = before.polarCustomerId;
  const base = config.server === "sandbox" ? "https://sandbox-api.polar.sh" : "https://api.polar.sh";
  // One budget for every lookup: a webhook that reconciles must answer Polar within its 10 s delivery limit.
  const deadline = AbortSignal.timeout(7000);
  const get = async (path: string): Promise<unknown> => {
    const response = await fetch(base + path, { headers: { Authorization: `Bearer ${config.accessToken}`, "Polar-Version": POLAR_API_VERSION }, signal: deadline });
    if (!response.ok) throw new Error(`Polar reconciliation lookup failed (${response.status})`);
    return response.json();
  };
  const currentSubscriptionId = async (reportRemoved = false) => {
    // A customer deleted in Polar has no subscription to bind, so there is nothing to reconcile.
    const stateResponse = await get(`/v1/customers/${encodeURIComponent(customerId)}/state`).catch((error: unknown) => {
      if (error instanceof Error && error.message === "Polar reconciliation lookup failed (404)") return null;
      throw error;
    });
    // Polar soft-deletes customers, so the state may also be served with deleted_at set.
    const deleted = (stateResponse as { deleted_at?: unknown } | null)?.deleted_at;
    if (stateResponse === null || (typeof deleted === "string" && deleted)) {
      // Also what a mis-linked customer id looks like, so leave a signal below error level.
      logger.warn({ organizationId }, "Polar customer not found; nothing to reconcile");
      if (reportRemoved) throw new Error(POLAR_CUSTOMER_REMOVED);
      return null;
    }
    const state = z.object({ id: z.string(), external_id: z.string().nullish(),
      active_subscriptions: z.array(z.object({ id: z.string(), product_id: z.string(), metadata: z.record(z.string(), z.unknown()).nullish() })) })
      .parse(stateResponse);
    if (state.id !== customerId) throw new Error("Polar customer state binding mismatch");
    // Checkout tags every subscription with its organization. An untagged one is ours only on a customer created
    // for this organization; a legacy user-level or reused customer may hold another organization's subscription.
    const ownCustomer = state.external_id === `organization:${organizationId}`;
    const candidates = state.active_subscriptions.filter((sub) => getPlanFromProductId(sub.product_id) &&
      (sub.metadata?.referenceId === organizationId || (ownCustomer && typeof sub.metadata?.referenceId !== "string")));
    if (candidates.length > 1) throw new Error("Multiple Polar subscriptions require manual reconciliation");
    if (!candidates.length && state.active_subscriptions.some((sub) => getPlanFromProductId(sub.product_id) && typeof sub.metadata?.referenceId !== "string")) {
      logger.warn({ organizationId }, "Untagged Polar subscription on a customer not created for this organization; needs a manual link");
    }
    return candidates[0]?.id ?? null;
  };
  // A bound organization is told its customer is gone only when its subscription is gone too; otherwise its cancellation is applied below.
  let subscriptionId = before.subscriptionId ?? await currentSubscriptionId(!!options.failIfCustomerRemoved);
  if (!subscriptionId) return false;
  const readSubscription = async (id: string) => {
    const value = snapshotSchema.parse(await get(`/v1/subscriptions/${encodeURIComponent(id)}`));
    if (value.id !== id || value.customer_id !== before.polarCustomerId) throw new Error("Polar subscription binding mismatch");
    return value;
  };
  const NOT_FOUND = "Polar reconciliation lookup failed (404)";
  let snapshot = await readSubscription(subscriptionId).catch(async (error: unknown) => {
    // The bound subscription no longer exists in Polar: look for a tagged replacement instead of failing every pass.
    if (!(error instanceof Error && error.message === NOT_FOUND) || !before.subscriptionId) throw error;
    const replacement = await currentSubscriptionId(!!options.failIfCustomerRemoved);
    if (!replacement || replacement === subscriptionId) return null;
    subscriptionId = replacement;
    return readSubscription(replacement);
  });
  if (!snapshot) {
    // Left unchanged on purpose; error level so a lost revocation reaches Sentry for a human to review.
    logger.error({ organizationId }, "Bound Polar subscription is gone and no replacement found; plan left unchanged, needs review");
    return false;
  }
  if (["canceled", "unpaid", "incomplete_expired", "trial_ended"].includes(snapshot.status)) {
    // A missed activation may have replaced a previously bound, now-ended subscription.
    const replacement = await currentSubscriptionId();
    if (replacement && replacement !== subscriptionId) {
      subscriptionId = replacement;
      snapshot = await readSubscription(subscriptionId);
    }
  }
  if (snapshot.pending_update?.product_id === snapshot.product_id && snapshot.pending_update.applies_at &&
    new Date(snapshot.pending_update.applies_at).getTime() > Date.now()) return false;
  const plan = getPlanFromProductId(snapshot.product_id);
  if (!plan) throw new Error("Unknown Polar subscription product");
  const status = getSubscriptionStatusFromPayload({ data: snapshot });
  if (!status) throw new Error("Unknown Polar subscription status");
  const periodStart = new Date(snapshot.current_period_start);
  const periodEnd = new Date(snapshot.current_period_end);
  if (periodEnd <= periodStart) throw new Error("Invalid Polar subscription period");
  const modifiedAt = new Date(snapshot.modified_at ?? snapshot.created_at);

  return db.transaction(async (tx) => {
    const [org] = await tx.select().from(organization).where(eq(organization.id, organizationId)).for("update");
    // Never let a slow provider read overwrite a webhook or a changed tenant binding.
    if (!org || org.polarCustomerId !== before.polarCustomerId || org.subscriptionId !== before.subscriptionId ||
      org.polarWebhookEventKey !== before.polarWebhookEventKey || org.memberUnits !== before.memberUnits ||
      org.polarWebhookTimestamp?.getTime() !== before.polarWebhookTimestamp?.getTime()) {
      throw new Error("Polar subscription changed during reconciliation; retry");
    }
    if (org.polarRetiredSubscriptionIds.includes(snapshot.id)) throw new Error("Retired Polar subscription cannot be restored");
    if (org.usagePeriodStart && periodStart < org.usagePeriodStart) return false;
    if (org.polarWebhookTimestamp && modifiedAt < org.polarWebhookTimestamp) {
      if (org.subscriptionId === snapshot.id && org.subscriptionStatus === status &&
        org.subscriptionPlan === (status === "none" ? null : plan) &&
        org.subscriptionStartedAt?.getTime() === periodStart.getTime() &&
        org.subscriptionEndsAt?.getTime() === periodEnd.getTime() &&
        // Past due keeps the unpaid cycle's start (applyUsagePeriod), so only the end must match.
        (status === "past_due" && org.usagePeriodStart
          ? org.usagePeriodStart <= periodStart
          : org.usagePeriodStart?.getTime() === periodStart.getTime()) &&
        // The end never moves back for the same start, so a later stored end is as current as this snapshot's.
        (org.usagePeriodEnd && org.usagePeriodEnd >= periodEnd)) return false;
      throw new Error("Polar reconciliation snapshot may be stale; retry");
    }
    const replacing = org.subscriptionId && org.subscriptionId !== snapshot.id;
    if (replacing && status === "none") throw new Error("A replacement subscription must grant paid access");
    // Same rules as the webhooks; ended or replaced subscriptions never keep their seats.
    const reported = getMemberUnitsFromPayload({ data: snapshot });
    const seats = status === "none" || (replacing && reported.memberUnits === undefined) ? { memberUnits: null } : reported;
    await subscriptionService.updateSubscription(organizationId, {
      subscriptionId: snapshot.id, subscriptionPlan: status === "none" ? null : plan, subscriptionStatus: status,
      subscriptionStartedAt: periodStart, subscriptionEndsAt: periodEnd, ...seats,
    }, tx);
    // The existing monotonic period predicate prevents duplicate or old snapshots erasing usage.
    if (await subscriptionService.applyUsagePeriod(organizationId, periodStart, periodEnd, status === "past_due", tx)) {
      await billingSettingsService.resetNotificationsForPeriod(organizationId, tx);
    }
    if (status !== "none" && (!org.subscriptionPlan || org.subscriptionStatus === "none")) {
      await restoreTrialSuspensions(organizationId, tx);
    }
    await tx.update(organization).set({
      polarWebhookTimestamp: new Date(Math.max(modifiedAt.getTime(), org.polarWebhookTimestamp?.getTime() ?? 0)),
      polarWebhookEventKey: `reconciled:${snapshot.id}:${modifiedAt.toISOString()}:${status}`,
      ...(replacing ? { polarRetiredSubscriptionIds: [...org.polarRetiredSubscriptionIds, org.subscriptionId!] } : {}),
    }).where(eq(organization.id, organizationId));
    return true;
  });
}

const OWN_ERRORS = /^(Polar reconciliation lookup failed \(\d{3}\)|Polar customer state binding mismatch|Multiple Polar subscriptions require manual reconciliation|Polar subscription binding mismatch|Unknown Polar subscription (product|status)|Invalid Polar subscription period|Polar subscription changed during reconciliation; retry|Retired Polar subscription cannot be restored|A replacement subscription must grant paid access|Polar reconciliation snapshot may be stale; retry)$/;
const isOwnReconciliationError = (message: string) => OWN_ERRORS.test(message);
/** A loggable reason: only our own messages, never an error text that could echo provider data. */
export const reconciliationErrorReason = (error: unknown) =>
  error instanceof Error && isOwnReconciliationError(error.message) ? error.message : error instanceof Error ? error.name : "unknown error";

/** Organizations whose newest provider subscriptions are not bound locally yet: a checkout whose webhook was missed. */
async function unboundNewSubscriptionOrgs(): Promise<string[]> {
  const config = getPolarConfig();
  if (!config) return [];
  const base = config.server === "sandbox" ? "https://sandbox-api.polar.sh" : "https://api.polar.sh";
  const response = await fetch(`${base}/v1/subscriptions/?status=active&status=trialing&status=past_due&sorting=-started_at&limit=10`, {
    headers: { Authorization: `Bearer ${config.accessToken}`, "Polar-Version": POLAR_API_VERSION }, signal: AbortSignal.timeout(7000),
  });
  if (!response.ok) throw new Error(`Polar reconciliation lookup failed (${response.status})`);
  const items = z.object({ items: z.array(z.object({ id: z.string(), customer_id: z.string(), status: z.string(),
    metadata: z.record(z.string(), z.unknown()).nullish() })) })
    .parse(await response.json()).items.filter((item) => ["active", "trialing", "past_due"].includes(item.status));
  if (!items.length) return [];
  const orgs = await db.query.organization.findMany({
    where: inArray(organization.polarCustomerId, [...new Set(items.map((item) => item.customer_id))]),
    columns: { id: true, polarCustomerId: true, subscriptionId: true, polarRetiredSubscriptionIds: true },
  });
  // Only a subscription checkout tagged to this organization; untagged legacy ones are left to the rotation.
  // Walk items newest first so an org that stays unrepairable cannot hold a slot ahead of a newer checkout.
  const picked = new Set<string>();
  for (const item of items) {
    const org = orgs.find((candidate) => item.customer_id === candidate.polarCustomerId &&
      item.metadata?.referenceId === candidate.id && item.id !== candidate.subscriptionId &&
      !candidate.polarRetiredSubscriptionIds.includes(item.id));
    if (org) picked.add(org.id);
    if (picked.size === 5) break;
  }
  return [...picked];
}

/**
 * Rotate over bound customers, with a per-pass time bound and no network calls under a DB lock. The 15 s budget
 * is the real limit (1-3 sequential reads per org, so at most a few hundred calls per pass against Polar's documented 500 requests/min for production); the page is only a cap,
 * large enough that the budget, not the row count, decides how far a pass gets. A 429 ends the pass.
 */
const RATE_LIMITED = "Polar reconciliation lookup failed (429)";

export async function reconcilePolarSubscriptions(assertOwned: () => void): Promise<void> {
  if (!isPolarEnabled()) return;
  const started = Date.now();
  const deadline = started + 15_000;
  // No new priority work starts after a few seconds, so unbindable organizations cannot starve the rotation.
  const priorityDeadline = started + 5_000;
  /** Returns true on a provider 429, which ends the pass. */
  const reconcile = async (organizationId: string, retried = false): Promise<boolean> => {
    try { await reconcilePolarSubscription(organizationId); return false; }
    catch (error) {
      // One slow answer is not worth an alert: try once more while the pass still has time.
      if (!retried && (error as { name?: unknown } | null)?.name === "TimeoutError" && Date.now() < deadline) {
        assertOwned();
        return reconcile(organizationId, true);
      }
      // Sentry receives only this log's message, so name the reason there: only our own messages, never an error text
      // that could echo provider data (a JSON parse error quotes the body it failed on).
      const reason = reconciliationErrorReason(error);
      logger.error({ error, organizationId }, `Polar subscription reconciliation failed: ${reason}`);
      return reason === RATE_LIMITED;
    }
  };
  // A new checkout whose webhook was lost is repaired on the next pass, not after a full rotation.
  let priority: string[] = [];
  try { priority = await unboundNewSubscriptionOrgs(); }
  catch (error) {
    const reason = reconciliationErrorReason(error);
    logger.error({ error }, `Polar new subscription lookup failed: ${reason}`);
    if (reason === RATE_LIMITED) return;
  }
  for (const organizationId of priority) {
    if (Date.now() >= priorityDeadline) break;
    assertOwned();
    if (await reconcile(organizationId)) return;
  }
  const organizations = await db.query.organization.findMany({
    where: and(isNotNull(organization.polarCustomerId), cursor.bound ? isNotNull(organization.subscriptionId) : isNull(organization.subscriptionId),
      ...(cursor.id ? [gt(organization.id, cursor.id)] : [])),
    orderBy: [asc(organization.id)], limit: 100,
  });
  if (!organizations.length) { cursor = { bound: !cursor.bound }; return; }
  for (const org of organizations) {
    if (Date.now() >= deadline) break;
    assertOwned();
    const previous = cursor;
    cursor = { bound: cursor.bound, id: org.id };
    // Retry this org first on the next pass.
    if (await reconcile(org.id)) { cursor = previous; break; }
  }
}
