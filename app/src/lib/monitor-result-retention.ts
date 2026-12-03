import { asc, eq } from "drizzle-orm";
import { db } from "@/utils/db";
import { organization, planLimits } from "@/db/schema";
import { isPolarEnabled } from "@/lib/feature-flags";
import catalog from "@/lib/billing/plan-catalog.json";
import { resolveRawRetention, type RawRetentionDecision } from "@/lib/raw-retention";

/** How many days of raw check results the organization keeps, and whether the window comes from a paid plan. */
export interface RawResultRetention {
  days: number;
  onPlan: boolean;
}

/**
 * Raw monitor-result retention for one organization, by the same rule the cleanup sweep applies
 * (`resolveRawRetention`). Undefined when cleanup leaves the organization alone (cleanup off, a plan without a
 * row, a subscription whose plan is not set yet) or the lookup fails: the caller must not narrow the UI then.
 * Database only (no Polar call), and never throws.
 * Status-change rows (first failure, recovery) outlive the window; the window describes every other check.
 */
export async function getRawResultRetention(organizationId: string): Promise<RawResultRetention | undefined> {
  // Same switch and parsing as the cleanup sweep: with it off nothing is deleted.
  if (/^(false|0|no)$/.test((process.env.MONITOR_CLEANUP_ENABLED ?? "").trim().toLowerCase())) return undefined;
  try {
    const planDays = async (plan: "plus" | "pro" | "unlimited") =>
      (
        await db
          .select({ days: planLimits.dataRetentionDays })
          .from(planLimits)
          .where(eq(planLimits.plan, plan))
          .limit(1)
      )[0]?.days;

    let decision;
    if (!isPolarEnabled()) {
      decision = resolveRawRetention({ selfHosted: true, unlimitedDays: await planDays("unlimited") });
    } else {
      const org = await db.query.organization.findFirst({
        columns: { subscriptionPlan: true, subscriptionStatus: true },
        where: eq(organization.id, organizationId),
      });
      if (!org) return undefined;
      decision = resolveRawRetention({
        selfHosted: false,
        subscriptionPlan: org.subscriptionPlan,
        subscriptionStatus: org.subscriptionStatus,
        planDays: org.subscriptionPlan ? await planDays(org.subscriptionPlan) : undefined,
      });
    }
    return "skip" in decision ? undefined : decision;
  } catch {
    return undefined;
  }
}

/**
 * Days of hourly and daily aggregates the aggregate cleanup keeps for one organization, by the rule of
 * getOrganizationAggregatedRetentionSettings (data-lifecycle-service): the plan row's aggregatedDataRetentionDays
 * (self-hosted: the `unlimited` row), 365 without a row or while a paid plan is not set yet, and the shortest
 * plan's window without a plan. Undefined when that cleanup is off or the lookup fails. Never throws.
 */
export async function getAggregateRetentionDays(organizationId: string): Promise<number | undefined> {
  if (/^(false|0|no)$/.test((process.env.MONITOR_AGGREGATES_CLEANUP_ENABLED ?? "").trim().toLowerCase())) return undefined;
  const NO_ROW_DAYS = 365;
  try {
    // A row with an invalid count (not a whole number of days >= 1) makes the cleanup skip the org: nothing is cut.
    const planDays = async (plan: string): Promise<number | null | undefined> => {
      const row = (
        await db
          .select({ days: planLimits.aggregatedDataRetentionDays })
          .from(planLimits)
          .where(eq(planLimits.plan, plan as "plus"))
          .limit(1)
      )[0];
      if (!row) return undefined;
      return Number.isInteger(row.days) && row.days >= 1 ? row.days : null;
    };
    const orKeep = (days: number | null | undefined) => (days === null ? undefined : (days ?? NO_ROW_DAYS));
    if (!isPolarEnabled()) return orKeep(await planDays("unlimited"));
    const org = await db.query.organization.findFirst({
      columns: { subscriptionPlan: true, subscriptionStatus: true },
      where: eq(organization.id, organizationId),
    });
    if (!org) return undefined;
    if (org.subscriptionPlan) return orKeep(await planDays(org.subscriptionPlan));
    if (org.subscriptionStatus === "active" || org.subscriptionStatus === "past_due") return NO_ROW_DAYS;
    return Math.min(catalog.plus.limits.aggregatedDataRetentionDays, catalog.pro.limits.aggregatedDataRetentionDays, catalog.trial.retention.aggregatedDataRetentionDays);
  } catch {
    return undefined;
  }
}

/**
 * The raw-retention decision of every organization, in id order, from two queries (organizations and plan rows).
 * Used by cleanup. Throws on a failed lookup.
 */
export async function getRawRetentionByOrganization(): Promise<Map<string, { plan: string; decision: RawRetentionDecision }>> {
  const out = new Map<string, { plan: string; decision: RawRetentionDecision }>();
  if (!isPolarEnabled()) {
    const orgs = await db.select({ id: organization.id }).from(organization).orderBy(asc(organization.id));
    const [unlimited] = await db
      .select({ dataRetentionDays: planLimits.dataRetentionDays })
      .from(planLimits)
      .where(eq(planLimits.plan, "unlimited"))
      .limit(1);
    const decision = resolveRawRetention({ selfHosted: true, unlimitedDays: unlimited?.dataRetentionDays });
    for (const org of orgs) out.set(org.id, { plan: "unlimited", decision });
    return out;
  }
  const orgs = await db
    .select({ organizationId: organization.id, subscriptionPlan: organization.subscriptionPlan, subscriptionStatus: organization.subscriptionStatus })
    .from(organization)
    .orderBy(asc(organization.id));
  const plans = new Map(
    (await db.select({ plan: planLimits.plan, dataRetentionDays: planLimits.dataRetentionDays }).from(planLimits)).map((p) => [p.plan, p.dataRetentionDays]),
  );
  for (const org of orgs) {
    out.set(org.organizationId, {
      plan: org.subscriptionPlan ?? "none",
      decision: resolveRawRetention({
        selfHosted: false,
        subscriptionPlan: org.subscriptionPlan,
        subscriptionStatus: org.subscriptionStatus,
        planDays: org.subscriptionPlan ? plans.get(org.subscriptionPlan) : undefined,
      }),
    });
  }
  return out;
}
