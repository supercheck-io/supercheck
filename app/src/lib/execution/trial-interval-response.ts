import { NextResponse } from "next/server";
import {
  SubscriptionAccessDeniedError,
  subscriptionService,
} from "@/lib/services/subscription-service";
import type { MonitorConfig } from "@/db/schema";
import { FREE_BROWSER_MONITOR_MESSAGE, FREE_MAX_LOCATIONS, isOnFreePlan } from "@/lib/billing/free-plan";
import { trialCheckIntervalViolation } from "./trial-limits";

/** The 400 every monitor write route answers when a trial or Free org asks for a faster check than it may have. */
export async function trialIntervalErrorResponse(
  organizationId: string | null | undefined,
  frequencyMinutes: unknown,
  type?: string,
): Promise<NextResponse | null> {
  const violation = await trialCheckIntervalViolation(
    organizationId,
    frequencyMinutes,
  );
  // Free never slows a heartbeat (see free-plan.ts), so saving one again must work too.
  if (!violation || (violation.plan === "free" && type === "heartbeat")) return null;
  if (violation.plan === "free") {
    return NextResponse.json(
      {
        error: "Check interval too short for the Free plan",
        details: `On the Free plan, monitors run at most every ${violation.minimumMinutes} minutes. Upgrade to Plus for 1-minute checks.`,
      },
      { status: 400 },
    );
  }
  return NextResponse.json(
    {
      error: "Check interval too short for a trial",
      details: `During the trial, monitors run at most every ${violation.minimumMinutes} minutes. Subscribe for 1-minute checks.`,
    },
    { status: 400 },
  );
}

/**
 * The 402 for turning a paused monitor back on while billing could not be confirmed. A Free organization may
 * choose which monitors run; the plan limit is checked with the write.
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
    await subscriptionService.blockUntilSubscribed(organizationId, { allowFree: true });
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

/** The 403 for a browser monitor or more than one location on the Free plan. Only what the write sends is checked. */
export async function freeMonitorErrorResponse(
  organizationId: string | null | undefined,
  write: { type?: unknown; config?: unknown },
): Promise<NextResponse | null> {
  const locationConfig = (write.config as MonitorConfig | null | undefined)?.locationConfig;
  const browser = write.type === "synthetic_test";
  const tooManyLocations = !!locationConfig?.enabled && (locationConfig.locations?.length ?? 0) > FREE_MAX_LOCATIONS;
  if (!organizationId || (!browser && !tooManyLocations) || !(await isOnFreePlan(organizationId))) return null;
  return NextResponse.json(
    {
      error: browser ? FREE_BROWSER_MONITOR_MESSAGE : "On the Free plan, a monitor runs from one location. Upgrade to Plus for more.",
      code: "plan_limit",
      currentPlan: "free",
      upgrade: "plus",
    },
    { status: 403 },
  );
}

/** Re-checks subscription access for a resume; used under the plan lock, where the paused status is certain. */
export async function ensureSubscribedForResume(organizationId: string): Promise<void> {
  await subscriptionService.blockUntilSubscribed(organizationId, { allowFree: true });
}

/** The 402 for a denied subscription check; null for any other error. */
export function subscriptionDeniedResponse(error: unknown): NextResponse | null {
  if (!(error instanceof SubscriptionAccessDeniedError)) return null;
  return NextResponse.json({ error: error.message, code: error.reason }, { status: 402 });
}
