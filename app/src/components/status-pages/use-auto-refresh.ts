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
    const refresh = () => {
      if (document.visibilityState !== "visible" || !navigator.onLine) return;
      fetch(window.location.href, { method: "HEAD", cache: "no-store" })
        .then((res) => {
          if (res.ok) router.refresh();
        })
        .catch(() => {});
    };
    const timer = window.setInterval(refresh, STATUS_PAGE_REFRESH_MS);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);
    return () => {
      window.removeEventListener("online", refresh);
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [enabled, router]);
}
