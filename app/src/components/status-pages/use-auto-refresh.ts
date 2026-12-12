"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

export const STATUS_PAGE_REFRESH_MS = 60_000;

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
    const refresh = () => {
      if (!canRefresh()) return;
      fetch(window.location.href, { method: "HEAD", cache: "no-store", signal: controller.signal })
        .then((res) => {
          if (res.ok && canRefresh() && !controller.signal.aborted) router.refresh();
        })
        .catch(() => {});
    };
    const timer = window.setInterval(refresh, STATUS_PAGE_REFRESH_MS);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);
    return () => {
      controller.abort();
      window.removeEventListener("online", refresh);
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [enabled, router]);
}
