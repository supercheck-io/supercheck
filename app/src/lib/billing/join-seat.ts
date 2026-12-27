import { eq, sql } from "drizzle-orm";
import { member, organization, planLimits } from "@/db/schema";
import { getActiveTrial, hasPaidAccess } from "@/lib/execution/trial-limits";
import { isPolarEnabled } from "@/lib/feature-flags";
import type { db } from "@/utils/db";
import { getFreeLimits, hasNoSubscription } from "./free-plan";
import { effectiveMemberLimit } from "./member-seats";

/** What `canAddMember` needs from the organization; the caller reads it under its own lock. */
export const joinSeatColumns = {
  id: organization.id,
  subscriptionPlan: organization.subscriptionPlan, polarCustomerId: organization.polarCustomerId,
  subscriptionStatus: organization.subscriptionStatus, subscriptionEndsAt: organization.subscriptionEndsAt,
  memberUnits: organization.memberUnits,
};

/**
 * True when one more person can join by accepting an invitation. Only members count: the seat an open invitation
 * reserves is its own. Without Polar (self-hosted, dev, e2e) there are no plans to enforce.
 */
export async function canAddMember(
  tx: Pick<typeof db, "select" | "query">,
  org: Pick<typeof organization.$inferSelect, keyof typeof joinSeatColumns> | undefined,
): Promise<boolean> {
  if (!isPolarEnabled()) return true;
  if (!org) return false;
  // A paid plan sets the cap; without one it is the trial's cap, then the Free plan's.
  let maxMembers: number | undefined;
  if (hasPaidAccess(org, new Date())) {
    const [limits] = await tx.select({ max: planLimits.maxTeamMembers }).from(planLimits)
      .where(eq(planLimits.plan, org.subscriptionPlan as "plus" | "pro")).limit(1);
    maxMembers = limits
      ? effectiveMemberLimit({ plan: org.subscriptionPlan ?? "", maxTeamMembers: limits.max }, org.memberUnits)
      : undefined;
  } else {
    maxMembers = (await getActiveTrial(org.id, tx))?.maxTeamMembers;
    if (maxMembers === undefined && hasNoSubscription(org)) maxMembers = (await getFreeLimits(tx)).maxTeamMembers;
  }
  if (maxMembers === undefined) return false;
  const [members] = await tx.select({ count: sql<number>`count(*)::int` }).from(member)
    .where(eq(member.organizationId, org.id));
  return Number(members?.count ?? 0) < maxMembers;
}
