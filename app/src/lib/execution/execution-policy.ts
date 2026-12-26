import { and, eq, isNull, sql } from "drizzle-orm";
import { executionEntitlements, executionReservations } from "@/db/schema";
import { db } from "@/utils/db";
import { FREE_RUN_MESSAGE, isOnFreePlan } from "@/lib/billing/free-plan";
import { isCloudHosted, isPolarEnabled } from "@/lib/feature-flags";
import { subscriptionService, SubscriptionAccessDeniedError } from "@/lib/services/subscription-service";

export class ExecutionWorkloadError extends Error {
  constructor(message: string, readonly status: 400 | 402 | 503 = 400,
    // True when the run would be admitted if in-flight reservations were released: queued promotion keeps it waiting.
    readonly inFlightOnly = false) { super(message); this.name = "ExecutionWorkloadError"; }
}

interface ExecutionCapacity {
  runningCapacity: number;
  queuedCapacity: number;
}
export type ExecutionPolicy = ExecutionCapacity & (
  | { tier: "paid"; priority: 0 }
  | { tier: "trial"; priority: 1; expiresAt: Date; k6MaxVus: number; k6RemainingVuMs: number; playwrightRemainingMs: number }
);

/**
 * Self-hosted capacity: RUNNING_CAPACITY / QUEUED_CAPACITY, defaulting to one worker (1 running, 10 queued),
 * the same defaults the Compose files and .env.example document. The plan row is not read here: the
 * self-hosted plan is unlimited and would show 999/9999 for a stack that runs one worker.
 */
export function selfHostedCapacity(): ExecutionCapacity {
  // Running must be at least 1 or no run ever starts; a queue of 0 is valid (reject instead of queueing).
  const read = (value: string | undefined, fallback: number, min: number) => {
    const parsed = /^\d+$/.test(value?.trim() ?? "") ? Number(value) : Number.NaN;
    return Number.isSafeInteger(parsed) && parsed >= min ? parsed : fallback;
  };
  return { runningCapacity: read(process.env.RUNNING_CAPACITY, 1, 1), queuedCapacity: read(process.env.QUEUED_CAPACITY, 10, 0) };
}

// One request resolves the policy several times (route, enqueue, slot reservation, promotion), and each
// resolution runs several queries and can call the billing provider. The queue processor promotes every
// 5 seconds for every organization with waiting runs, so the TTL has to outlast that interval or the cache
// is always cold on the very path it exists for. Entitlements are still checked fresh when a run reserves
// time in the worker, so a change takes effect for admission within this window. Failures are never cached.
export const POLICY_TTL_MS = 30_000;
const policyCache = new Map<string, { policy: ExecutionPolicy; expires: number }>();

export function clearExecutionPolicyCache(): void {
  policyCache.clear();
}

export async function getExecutionPolicy(organizationId: string): Promise<ExecutionPolicy> {
  const cached = policyCache.get(organizationId);
  if (cached && cached.expires > Date.now()) return cached.policy;
  const policy = Object.freeze(await resolveExecutionPolicy(organizationId)) as ExecutionPolicy;
  policyCache.set(organizationId, { policy, expires: Date.now() + POLICY_TTL_MS });
  if (policyCache.size > 1000) for (const [key, entry] of policyCache) if (entry.expires <= Date.now()) policyCache.delete(key);
  return policy;
}

/** No trial left and no paid plan: the Free plan, or a subscription that could not be confirmed. */
async function noRunAccessError(organizationId: string): Promise<ExecutionWorkloadError> {
  return new ExecutionWorkloadError(
    (await isOnFreePlan(organizationId)) ? FREE_RUN_MESSAGE : "Execution entitlement required or trial expired", 402);
}

async function resolveExecutionPolicy(organizationId: string): Promise<ExecutionPolicy> {
  if (!isCloudHosted()) return { tier: "paid", priority: 0, ...selfHostedCapacity() };
  if (isPolarEnabled()) {
    try {
      // Paid access only: a trial is resolved separately below.
      await subscriptionService.blockUntilSubscribed(organizationId, { allowTrial: false });
      await subscriptionService.requireValidPolarCustomer(organizationId, { allowTrial: false });
      const plan = await subscriptionService.getOrganizationPlan(organizationId);
      return { tier: "paid", priority: 0, runningCapacity: plan.runningCapacity, queuedCapacity: plan.queuedCapacity };
    } catch (error) {
      if (!(error instanceof SubscriptionAccessDeniedError)) throw error;
    }
  }
  const trial = await db.query.executionEntitlements.findFirst({ where: eq(executionEntitlements.organizationId, organizationId) });
  if (!trial || !Number.isFinite(trial.expiresAt.getTime()) || trial.expiresAt.getTime() <= Date.now()) {
    throw await noRunAccessError(organizationId);
  }
  return {
    tier: "trial", priority: 1, runningCapacity: trial.runningCapacity, queuedCapacity: trial.queuedCapacity,
    expiresAt: trial.expiresAt, k6MaxVus: trial.k6MaxVus,
    k6RemainingVuMs: Math.max(0, trial.k6BudgetVuMs - trial.k6UsedVuMs),
    playwrightRemainingMs: Math.max(0, trial.playwrightBudgetMs - trial.playwrightUsedMs),
  };
}

/**
 * Allowance left right now, read fresh and net of in-flight reservations exactly as worker admission
 * computes it. The cached policy knows neither a reservation taken since it was cached nor a change of
 * usage, so the quota answer must not come from it.
 */
async function freshTrialRemaining(organizationId: string) {
  const entitlement = await db.query.executionEntitlements.findFirst({ where: eq(executionEntitlements.organizationId, organizationId) });
  // Mirrors worker admission: an expired entitlement has no allowance.
  if (!entitlement || entitlement.expiresAt.getTime() <= Date.now()) throw await noRunAccessError(organizationId);
  const [held] = await db
    .select({
      playwrightHeldMs: sql<number>`coalesce(sum(case when ${executionReservations.kind} = 'playwright' then ${executionReservations.reservedMs} else 0 end),0)::bigint`,
      k6HeldVuMs: sql<number>`coalesce(sum(case when ${executionReservations.kind} = 'k6' then ${executionReservations.reservedMs} * ${executionReservations.vus} else 0 end),0)::bigint`,
    })
    .from(executionReservations)
    .where(and(
      eq(executionReservations.organizationId, organizationId),
      isNull(executionReservations.finishedAt),
      sql`${executionReservations.leaseExpiresAt} > now()`,
    ));
  const playwrightHeldMs = Number(held.playwrightHeldMs);
  const k6HeldVuMs = Number(held.k6HeldVuMs);
  return {
    playwrightRemainingMs: entitlement.playwrightBudgetMs - entitlement.playwrightUsedMs - playwrightHeldMs,
    k6RemainingVuMs: entitlement.k6BudgetVuMs - entitlement.k6UsedVuMs - k6HeldVuMs,
    playwrightHeldMs, k6HeldVuMs, expiresAt: entitlement.expiresAt,
  };
}

/**
 * Trials run the same Playwright and k6 scripts as paid plans. They are bounded
 * only by their remaining browser time and VU-minutes (the worker sizes and
 * meters each run) and by their concurrency. Neither path asks for domain
 * ownership: the cluster egress policy remains the network boundary.
 */
export async function assertExecutionWorkload(
  organizationId: string, policy: ExecutionPolicy, kind: "playwright" | "k6",
): Promise<void> {
  if (policy.tier !== "trial") return;
  const remaining = await freshTrialRemaining(organizationId);
  if (kind === "playwright") {
    if (remaining.playwrightRemainingMs <= 0) {
      throw new ExecutionWorkloadError("Trial browser execution quota exhausted", 402, remaining.playwrightRemainingMs + remaining.playwrightHeldMs > 0);
    }
    return;
  }
  // Mirrors worker admission: a trial run needs at least 5 seconds at its VU cap, before the trial ends.
  const minimumVuMs = policy.k6MaxVus * 5_000;
  const expiringSoon = remaining.expiresAt.getTime() - Date.now() < 5_000;
  if (remaining.k6RemainingVuMs < minimumVuMs || expiringSoon) {
    // Only held VU-ms can clear; an expiring trial never will, so it is rejected outright.
    throw new ExecutionWorkloadError("Trial load-testing allowance exhausted", 402, !expiringSoon && remaining.k6RemainingVuMs + remaining.k6HeldVuMs >= minimumVuMs);
  }
}
