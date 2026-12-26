/** What an organization's plan says about on-call. Self-hosted installs have no limits. */
import { sql, type SQL } from "drizzle-orm";

import { isPolarEnabled } from "@/lib/feature-flags";
import { subscriptionService } from "@/lib/services/subscription-service";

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

/**
 * True when the plan of organization `o` includes on-call: a paid plan or a running trial, the rules of `hasPaidAccess`
 * and `isTrialActive`. Answered by Postgres alone, so an outage of the billing provider never stops a page.
 */
export const onCallIncluded = (): SQL => !isPolarEnabled() ? sql`true` : sql`(
  (coalesce(o.polar_customer_id, '') <> '' AND o.subscription_plan IN ('plus', 'pro')
    AND (o.subscription_status IN ('active', 'past_due') OR (o.subscription_status = 'canceled' AND o.subscription_ends_at > now()))
    AND NOT EXISTS (SELECT 1 FROM plan_limits pl WHERE pl.plan = o.subscription_plan AND pl.max_on_call_schedules = 0))
  OR EXISTS (SELECT 1 FROM execution_entitlements e WHERE e.organization_id = o.id AND e.expires_at > now()))`;
