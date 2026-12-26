"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { Clock } from "lucide-react";
import catalog from "@/lib/billing/plan-catalog.json";
import {
  SUBSCRIPTION_STATUS_QUERY_KEY,
  fetchSubscriptionStatus,
  type SubscriptionStatus,
  type TrialStatus,
} from "@/components/subscription-guard";

/** Days at or below which the banner turns into a call to subscribe. */
export const TRIAL_ENDING_SOON_DAYS = 3;

/** Days left in a trial: "Ends today", "1 day left", "6 days left". daysRemaining is rounded up, so an active trial with under 24 hours left reads "1 day left"; 0 only follows expiry. */
export function trialDaysLabel(daysRemaining: number): string {
  if (daysRemaining <= 0) return "Ends today";
  return daysRemaining === 1 ? "1 day left" : `${daysRemaining} days left`;
}

export function trialBannerMessage(trial: TrialStatus): string {
  if (trial.daysRemaining <= 0) return "Your free trial ends today.";
  return `Your free trial has ${trialDaysLabel(trial.daysRemaining)}.`;
}

/**
 * Shows how long the free trial lasts, with a way to subscribe. Rendered only
 * while a trial is active; paying organizations and ended trials show nothing
 * here (AccessPausedNotice and the subscribe page explain an ended trial).
 */
export function TrialBanner({
  initialStatus,
}: {
  /** The full status, because this banner fills the query cache that SubscriptionGuard also reads. */
  initialStatus: SubscriptionStatus | null;
}) {
  const { data } = useQuery({
    queryKey: SUBSCRIPTION_STATUS_QUERY_KEY,
    queryFn: fetchSubscriptionStatus,
    initialData: initialStatus?.trial ? initialStatus : undefined,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    enabled: !!initialStatus?.trial,
  });

  const trial = data?.trial;
  if (!trial?.active || data?.isActive) return null;
  const endingSoon = trial.daysRemaining <= TRIAL_ENDING_SOON_DAYS;

  return (
    <div
      role="status"
      className={`flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-sm ${
        endingSoon
          ? "bg-warning/10 text-foreground"
          : "bg-muted/50 text-muted-foreground"
      }`}
    >
      <span className="flex items-center gap-2">
        <Clock className={`h-4 w-4 shrink-0 ${endingSoon ? "text-warning" : ""}`} aria-hidden="true" />
        {trialBannerMessage(trial)} After that, the Free plan keeps up to {catalog.free.limits.maxMonitors} uptime
        monitors and {catalog.free.limits.maxStatusPages} status page running. Browser monitors, tests and jobs stop.
      </span>
      <Link
        href="/subscribe"
        className="font-medium underline underline-offset-4"
      >
        Choose a plan
      </Link>
    </div>
  );
}
