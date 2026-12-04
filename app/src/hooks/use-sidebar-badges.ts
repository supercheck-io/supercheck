"use client";

import { useQuery } from "@tanstack/react-query";

import { useExecutions } from "@/hooks/use-executions";
import { useHydrated } from "@/hooks/use-hydrated";
import { useOpenIncidents } from "@/hooks/use-open-incidents";
import { useProjectContextSafe } from "@/hooks/use-project-context";

/** Badges refresh every minute while the app is open (runs are live through the executions feed). */
const BADGE_REFRESH_MS = 60_000;

export async function fetchMonitorsDown(projectId: string): Promise<number> {
  const response = await fetch("/api/monitors/down-count", { headers: { "x-project-id": projectId } });
  if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
  return Number(((await response.json()) as { down?: unknown }).down) || 0;
}

export interface SidebarBadges {
  monitorsDown: number;
  openIncidents: number;
  activeRuns: number;
}

/**
 * Counts for the sidebar badges. Its own key, not under MONITORS_QUERY_KEY: the monitors list's
 * optimistic updaters assume every entry there is a page of monitors. Nothing
 * is persisted and every count is 0 until hydration, so the server HTML and first render match.
 */
export function useSidebarBadges(): SidebarBadges {
  const projectId = useProjectContextSafe()?.currentProject?.id ?? null;
  const hydrated = useHydrated();
  const { data: monitorsDown } = useQuery({
    queryKey: ["sidebar-badges", "monitors-down", projectId],
    queryFn: () => fetchMonitorsDown(projectId!),
    enabled: !!projectId,
    staleTime: 30_000,
    // No access stops polling until the next page load; a server error (a deploy's 502) keeps polling so the count recovers.
    refetchInterval: (query) => {
      const status = (query.state.error as { status?: number } | null)?.status;
      return status === 401 || status === 403 ? false : BADGE_REFRESH_MS;
    },
    retry: false,
    meta: { persist: false },
  });
  const { data: incidents } = useOpenIncidents({ refetchInterval: BADGE_REFRESH_MS });
  const { running, queued } = useExecutions();
  if (!hydrated) return { monitorsDown: 0, openIncidents: 0, activeRuns: 0 };
  return {
    monitorsDown: monitorsDown ?? 0,
    openIncidents: incidents?.available ? incidents.incidents.length : 0,
    // Only job runs: playground and single-test executions never appear on the Runs page.
    // The runs feed is org-wide for org admins; the badge, like the Runs page, counts this project only.
    activeRuns: [...running, ...queued].filter((item) => item.jobId !== null && (!item.projectId || item.projectId === projectId)).length,
  };
}
