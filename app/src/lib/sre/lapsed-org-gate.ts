import { SubscriptionAccessDeniedError, subscriptionService } from "@/lib/services/subscription-service";

export type SubscriptionRequiredResult = { ok: false; code: "subscription_required"; error: string };

/**
 * Declaring incidents and scheduling maintenance are part of every plan, Free included. They are refused only when
 * billing could not be confirmed; reads, acknowledging, resolving and ending or cancelling windows stay open even then.
 * Self-hosted (Polar disabled) is never blocked. Null when allowed; other errors propagate.
 */
export async function lapsedWriteBlock(organizationId: string): Promise<SubscriptionRequiredResult | null> {
  try {
    await subscriptionService.blockUntilSubscribed(organizationId, { allowFree: true });
    return null;
  } catch (error) {
    if (error instanceof SubscriptionAccessDeniedError) return { ok: false, code: "subscription_required", error: error.message };
    throw error;
  }
}
