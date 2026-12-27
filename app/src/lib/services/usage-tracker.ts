/**
 * Usage Tracker Service
 *
 * Tracks AI credit usage for billing purposes. This service is used by the
 * Next.js app for enforcing AI credit limits with atomic operations.
 *
 * ARCHITECTURE NOTE:
 * - AI usage: Uses atomic increment-and-check to prevent TOCTOU race conditions.
 *   No overage billing - users get a fixed quota per billing cycle.
 * - Playwright/K6 usage tracking and Polar sync are handled entirely by the
 *   worker's UsageTrackerService, which has direct access to execution timing.
 */

import { subscriptionService } from "./subscription-service";
import { FREE_UPGRADE_MESSAGE } from "@/lib/billing/free-plan";
import { isCloudHosted, isPolarEnabled } from "@/lib/feature-flags";
import { db } from "@/utils/db";
import { organization } from "@/db/schema";
import { and, eq, gt, isNotNull, or, sql } from "drizzle-orm";

export class UsageTracker {
  /**
   * Atomically consume an AI credit and check if within limit
   *
   * This method uses a single atomic SQL statement to prevent TOCTOU race conditions.
   * The increment only happens if the current value is below the limit.
   *
   * @returns { allowed: true } if credit was consumed successfully
   * @returns { allowed: false, reason: string } if limit exceeded (no credit consumed)
   */
  async consumeAICredit(
    organizationId: string,
    actionType: "ai_fix" | "ai_create" | "ai_analyze"
  ): Promise<{ allowed: boolean; reason?: string; used?: number; limit?: number; status?: 429 | 503 }> {
    // Validate input
    if (!organizationId || typeof organizationId !== "string") {
      console.error("[UsageTracker] Invalid organizationId for consumeAICredit");
      return { allowed: false, reason: "A valid organization is required", status: 503 };
    }

    // Self-hosted mode - unlimited AI credits, no tracking needed
    if (!isCloudHosted()) {
      return { allowed: true };
    }
    if (!isPolarEnabled()) {
      return { allowed: false, reason: "Cloud billing is not configured", status: 503 };
    }

    try {
      // Get the plan limits first
      const plan = await subscriptionService.getOrganizationPlan(organizationId);
      const limit = plan.aiCreditsIncluded;

      // A trial has no subscription row to recheck; its allowance is the entitlement.
      if (plan.id === "trial") {
        const trialResult = await db
          .update(organization)
          .set({ aiCreditsUsed: sql`COALESCE(${organization.aiCreditsUsed}, 0) + 1` })
          .where(and(eq(organization.id, organizationId), sql`COALESCE(${organization.aiCreditsUsed}, 0) < ${limit}`))
          .returning({ aiCreditsUsed: organization.aiCreditsUsed });
        if (trialResult.length > 0) return { allowed: true, used: trialResult[0].aiCreditsUsed ?? 0, limit };
        return {
          allowed: false,
          reason: `You've used all ${limit} AI credits included in your trial. Subscribe to keep using AI features.`,
          used: limit,
          limit,
          status: 429,
        };
      }

      if (plan.plan === "free") {
        return { allowed: false, reason: FREE_UPGRADE_MESSAGE, used: 0, limit: 0, status: 429 };
      }

      // ATOMIC: Increment only if under limit by putting the condition in WHERE.
      // If the WHERE doesn't match (already at/above limit), no rows are returned,
      // giving us a clear signal that the limit was reached without consuming a credit.
      const result = await db
        .update(organization)
        .set({
          aiCreditsUsed: sql`COALESCE(${organization.aiCreditsUsed}, 0) + 1`,
        })
        .where(
          and(
            eq(organization.id, organizationId),
            // Recheck the validated subscription in the same statement as the
            // credit write; a downgrade or revocation may have won the race.
            eq(organization.subscriptionPlan, plan.plan),
            isNotNull(organization.polarCustomerId),
            or(
              eq(organization.subscriptionStatus, "active"),
              eq(organization.subscriptionStatus, "past_due"),
              and(eq(organization.subscriptionStatus, "canceled"),
                gt(organization.subscriptionEndsAt, new Date())),
            ),
            sql`COALESCE(${organization.aiCreditsUsed}, 0) < ${limit}`
          )
        )
        .returning({ aiCreditsUsed: organization.aiCreditsUsed });

      if (result.length > 0) {
        // Credit consumed successfully
        return { allowed: true, used: result[0].aiCreditsUsed ?? 0, limit };
      }

      // No rows updated — either org not found or limit reached.
      // Query current usage to distinguish and provide accurate feedback.
      const current = await db
        .select({ aiCreditsUsed: organization.aiCreditsUsed, subscriptionPlan: organization.subscriptionPlan })
        .from(organization)
        .where(eq(organization.id, organizationId))
        .limit(1);

      if (!current.length) {
        console.error(`[UsageTracker] Organization not found: ${organizationId.slice(0, 8)}...`);
        return { allowed: false, reason: "Unable to verify AI credits. Please retry.", status: 503 };
      }

      const used = current[0].aiCreditsUsed ?? 0;
      if (current[0].subscriptionPlan !== plan.plan || used < limit) {
        return { allowed: false, reason: "Subscription changed while checking AI credits. Please retry.", status: 503 };
      }
      return {
        allowed: false,
        reason: `You've used all ${limit} AI credits included in your ${plan.plan} plan this month. Credits reset at the start of your next billing cycle.${plan.plan === "plus" ? " Upgrade to Pro for more." : ""}`,
        used,
        limit,
        status: 429,
      };
    } catch (error) {
      // A failed quota read/write must never grant unmetered cloud AI usage.
      console.error("[UsageTracker] Failed to consume AI credit:", error);
      return { allowed: false, reason: "Unable to verify AI credits. Please retry.", status: 503 };
    }
  }

  /**
   * Return a credit reserved by consumeAICredit when the provider produced no
   * output. Atomic and floored at 0; callers guard against double refunds
   * (see reserveAICredit). A usage reset in between simply floors at 0.
   */
  async refundAICredit(
    organizationId: string,
    _actionType: "ai_fix" | "ai_create" | "ai_analyze"
  ): Promise<void> {
    if (!organizationId || !isCloudHosted() || !isPolarEnabled()) return;
    await db
      .update(organization)
      .set({ aiCreditsUsed: sql`GREATEST(COALESCE(${organization.aiCreditsUsed}, 0) - 1, 0)` })
      .where(and(eq(organization.id, organizationId), sql`COALESCE(${organization.aiCreditsUsed}, 0) > 0`));
  }
}

// Export singleton instance
export const usageTracker = new UsageTracker();
