"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

export const STATUS_PAGE_REFRESH_MS = 60_000;
const CHECK_TIMEOUT_MS = 10_000;

/**
 * Re-reads the server data of a public status view every minute while the tab is visible, and at once when
 * the visitor comes back to it. A refresh after a deploy sees a new build ID and Next.js reloads the page,
 * so an open tab also picks up the new build instead of posting stale server actions.
 */
export function useAutoRefresh(enabled = true) {
  const router = useRouter();
  useEffect(() => {
    if (!enabled) return;
    // A refresh that fails (offline, or a 5xx during a rollout) makes Next.js navigate the tab to the error,
    // replacing the last good status. So refresh only when online and the page answers OK right now.
    // shortcut: a failure in the moments between this check and the refresh itself still navigates; a JSON
    // status endpoint polled into client state would close that gap if it ever matters.
    const controller = new AbortController();
    const canRefresh = () => document.visibilityState === "visible" && navigator.onLine;
    // One check at a time, each with a deadline, so a stalled server never stacks requests or refreshes late.
    let inFlight: AbortController | null = null;
    const refresh = () => {
      if (inFlight || !canRefresh()) return;
      const check = new AbortController();
      inFlight = check;
      const deadline = window.setTimeout(() => check.abort(), CHECK_TIMEOUT_MS);
      fetch(window.location.href, { method: "HEAD", cache: "no-store", signal: check.signal })
        .then((res) => {
          if (res.ok && canRefresh() && !controller.signal.aborted && !check.signal.aborted) router.refresh();
        })
        .catch(() => {})
        .finally(() => {
          window.clearTimeout(deadline);
          inFlight = null;
        });
    };
    const timer = window.setInterval(refresh, STATUS_PAGE_REFRESH_MS);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);
    return () => {
      controller.abort();
      inFlight?.abort();
      window.removeEventListener("online", refresh);
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [enabled, router]);
}
