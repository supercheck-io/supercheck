"use client";

import { useEffect } from "react";
import { startAnalytics } from "@/lib/analytics/track";
import type { AnalyticsBrowserConfig } from "@/lib/analytics/config";

/** Starts funnel analytics once per page load. Rendered only when the server config has a key. */
export function PostHogBrowser({ config }: { config: AnalyticsBrowserConfig }) {
  useEffect(() => {
    startAnalytics(config);
  }, [config]);
  return null;
}
