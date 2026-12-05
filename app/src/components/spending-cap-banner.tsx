"use client";

import Link from "next/link";
import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { PauseCircle } from "lucide-react";
import { useIdle } from "@/hooks/use-idle";

export const BILLING_SETTINGS_SAVED_EVENT = "supercheck:billing-settings-saved";

type UsageResponse = { spending?: { isAtLimit?: boolean; hardStopEnabled?: boolean; limitEnabled?: boolean } };

async function fetchSpending(): Promise<UsageResponse> {
  const response = await fetch("/api/billing/usage");
  // Throw so a failed check keeps the last known state instead of caching "no cap reached".
  if (!response.ok) throw new Error(`Failed to load spending status (${response.status})`);
  return response.json();
}

/** Tells org admins which work is paused while the hard-stop overage cap is reached. */
export function SpendingCapBanner({ enabled, canEditCap = false }: { enabled: boolean; canEditCap?: boolean }) {
  // A notice, not page content: ask once the page's own requests have gone out.
  const idle = useIdle();
  const { data, refetch } = useQuery({
    queryKey: ["billing-usage", "spending-cap-banner"],
    queryFn: fetchSpending,
    enabled: enabled && idle,
    staleTime: 60_000,
    // Picks up a cap raised elsewhere or a billing period reset while the app stays open.
    refetchInterval: 5 * 60_000,
    retry: false,
    // The 5-minute timer and the settings-saved event cover updates; focus refetches only add load.
    refetchOnWindowFocus: false,
    // Not restored from localStorage: a saved "cap reached" would show without a refetch after a reload.
    meta: { persist: false },
  });
  // The spending controls announce a save, so a raised cap clears the banner at once.
  useEffect(() => {
    if (!enabled) return;
    const onSaved = () => void refetch();
    window.addEventListener(BILLING_SETTINGS_SAVED_EVENT, onSaved);
    return () => window.removeEventListener(BILLING_SETTINGS_SAVED_EVENT, onSaved);
  }, [enabled, refetch]);
  const spending = data?.spending;
  if (!enabled || !spending?.limitEnabled || !spending.hardStopEnabled || !spending.isAtLimit) return null;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 border-b bg-amber-50 px-4 py-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-100"
    >
      <span className="flex items-center gap-2">
        <PauseCircle className="h-4 w-4" aria-hidden="true" />
        Spending cap reached. Browser checks, test and job runs, k6 load tests and full AI SRE
        investigations are paused. HTTP, website, ping, port and MCP monitors keep running.
      </span>
      <Link href="/org-admin?tab=subscription" className="font-medium underline underline-offset-4">
        {/* Only the owner can change the cap; admins see it read-only. */}
        {canEditCap ? "Raise the cap" : "View the cap"}
      </Link>
    </div>
  );
}
