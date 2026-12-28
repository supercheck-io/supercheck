/** What an organization's plan says about on-call. Self-hosted installs have no limits. */
import { and, eq, sql, type AnyColumn, type SQL } from "drizzle-orm";

import { organization } from "@/db/schema";
import { isPolarEnabled } from "@/lib/feature-flags";
import { subscriptionService } from "@/lib/services/subscription-service";
import { db } from "@/utils/db";

const NOUN = { schedule: ["on-call schedule", "on-call schedules"], policy: ["escalation policy", "escalation policies"] } as const;

export type OnCallLimit = { max: number; error: string };

/**
 * How many schedules or policies the organization may create; null means no plan limit. Only for creating one: what is
 * over the limit after a move to a smaller plan keeps working and stays editable.
 */
export async function onCallLimit(organizationId: string, kind: keyof typeof NOUN): Promise<OnCallLimit | null> {
  if (!isPolarEnabled()) return null;
  const plan = await subscriptionService.getOrganizationPlan(organizationId);
  const max = kind === "schedule" ? plan.maxOnCallSchedules : plan.maxEscalationPolicies;
  if (max === null) return null;
  const name = plan.id === "trial" ? "free trial" : `${plan.plan[0]!.toUpperCase()}${plan.plan.slice(1)} plan`;
  if (max === 0) return { max, error: `On-call is not included in your ${name}. Upgrade to Plus or Pro to use it.` };
  return { max, error: `Your ${name} includes ${max} ${NOUN[kind][max === 1 ? 0 : 1]}.${plan.plan === "pro" ? "" : " Upgrade to Pro to add more."}` };
}

const paidPlan = sql`(coalesce(o.polar_customer_id, '') <> '' AND o.subscription_plan IN ('plus', 'pro')
    AND (o.subscription_status IN ('active', 'past_due') OR (o.subscription_status = 'canceled' AND o.subscription_ends_at > now())))`;

/**
 * True when the plan of organization `o` includes on-call: a paid plan or a running trial, the rules of `hasPaidAccess`
 * and `isTrialActive`. Answered by Postgres alone, so an outage of the billing provider never stops a page.
 * The limits are left out on purpose: they are for creating, and a wrong number there must not silence anyone.
 */
export const onCallIncluded = (): SQL => !isPolarEnabled() ? sql`true` : sql`(${paidPlan}
  OR EXISTS (SELECT 1 FROM execution_entitlements e WHERE e.organization_id = o.id AND e.expires_at > now()))`;

/** The same for the organization a query names by id. */
export const organizationHasOnCall = (organizationId: AnyColumn | string) => sql`EXISTS (SELECT 1 FROM organization o WHERE o.id = ${organizationId} AND ${onCallIncluded()})`;

export async function hasOnCall(organizationId: string, executor: Pick<typeof db, "execute"> = db): Promise<boolean> {
  const rows = await executor.execute(sql`SELECT 1 WHERE ${organizationHasOnCall(organizationId)}`);
  return rows.length > 0;
}

/** The organization has an escalation policy in a project that is not deleted. For the `where` of a query on `organization`. */
export const usesOnCall = sql`EXISTS (SELECT 1 FROM escalation_policies ep JOIN projects p ON p.id = ep.project_id AND p.status <> 'deleted' WHERE ep.organization_id = ${organization.id})`;

/** Whether paging that works today would stop with the running trial. */
export async function trialEndStopsPaging(organizationId: string): Promise<boolean> {
  const rows = await db.select({ id: organization.id }).from(organization)
    .where(and(eq(organization.id, organizationId), usesOnCall, organizationHasOnCall(organization.id)));
  return rows.length > 0;
}

/** Phone calls the plan of organization `o` includes in a calendar month, 0 for none. Null: no limit. Postgres alone, like `onCallIncluded`. */
export const monthlyCalls = (): SQL => !isPolarEnabled() ? sql`NULL::int` : sql`(CASE WHEN ${paidPlan} THEN (SELECT pl.max_on_call_calls FROM plan_limits pl WHERE pl.plan = o.subscription_plan) ELSE 0 END)`;

export async function monthlyCallLimit(organizationId: string, executor: Pick<typeof db, "execute"> = db): Promise<number | null> {
  const [row] = await executor.execute<{ max: number | null }>(sql`SELECT ${monthlyCalls()} AS max FROM organization o WHERE o.id = ${organizationId}::uuid`);
  return row ? row.max : 0;
}
