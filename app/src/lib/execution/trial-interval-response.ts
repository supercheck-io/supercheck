import { NextResponse } from "next/server";
import type { PlanLimitTransaction } from "@/lib/middleware/plan-limit-lock";
import {
  SubscriptionAccessDeniedError,
  subscriptionService,
} from "@/lib/services/subscription-service";
import { trialCheckIntervalViolation } from "./trial-limits";

/** The 400 every monitor write route answers when a trial org asks for a faster check than it may have. */
export async function trialIntervalErrorResponse(
  organizationId: string | null | undefined,
  frequencyMinutes: unknown,
): Promise<NextResponse | null> {
  const violation = await trialCheckIntervalViolation(
    organizationId,
    frequencyMinutes,
  );
  if (!violation) return null;
  return NextResponse.json(
    {
      error: "Check interval too short for a trial",
      details: `During the trial, monitors run at most every ${violation.minimumMinutes} minutes. Subscribe for 1-minute checks.`,
    },
    { status: 400 },
  );
}

/**
 * The 402 for turning a paused monitor back on without a plan. A trial that has ended pauses the
 * organization's monitors, and only subscribing brings them back, so the write routes must not undo it.
 */
export async function monitorResumeBlockedResponse(
  organizationId: string | null | undefined,
  currentStatus: string,
  change: { enabled?: unknown; status?: unknown },
): Promise<NextResponse | null> {
  const resuming =
    change.enabled === true ||
    (typeof change.status === "string" && change.status !== "paused");
  if (!organizationId || currentStatus !== "paused" || !resuming) return null;
  try {
    await subscriptionService.blockUntilSubscribed(organizationId);
  } catch (error) {
    if (!(error instanceof SubscriptionAccessDeniedError)) throw error;
    return NextResponse.json(
      { error: error.message, code: error.reason },
      { status: 402 },
    );
  }
  // The plan-limit check runs with the write, under the plan-limit lock (withResumeWithinPlan).
  return null;
}

/** Re-checks subscription access for a resume; used under the plan lock, where the paused status is certain. */
export async function ensureSubscribedForResume(organizationId: string, tx: PlanLimitTransaction): Promise<void> {
  await subscriptionService.blockUntilSubscribed(organizationId, { database: tx });
}

/** The 402 for a denied subscription check; null for any other error. */
export function subscriptionDeniedResponse(error: unknown): NextResponse | null {
  if (!(error instanceof SubscriptionAccessDeniedError)) return null;
  return NextResponse.json({ error: error.message, code: error.reason }, { status: 402 });
}
