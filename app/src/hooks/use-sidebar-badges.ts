"use client";

import { useQuery } from "@tanstack/react-query";

import { useExecutions } from "@/hooks/use-executions";
import { useHydrated } from "@/hooks/use-hydrated";
import { MONITORS_QUERY_KEY } from "@/hooks/use-monitors";
import { useOpenIncidents } from "@/hooks/use-open-incidents";
import { useProjectContextSafe } from "@/hooks/use-project-context";

/** Badges refresh every minute while the app is open (runs are live through the executions feed). */
const BADGE_REFRESH_MS = 60_000;

export async function fetchMonitorsDown(projectId: string): Promise<number> {
  const response = await fetch("/api/monitors/down-count", { headers: { "x-project-id": projectId } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return Number(((await response.json()) as { down?: unknown }).down) || 0;
}

export interface SidebarBadges {
  monitorsDown: number;
  openIncidents: number;
  activeRuns: number;
}

/**
 * Counts for the sidebar badges. Under MONITORS_QUERY_KEY, so monitor changes refresh it. Nothing
 * is persisted and every count is 0 until hydration, so the server HTML and first render match.
 */
export function useSidebarBadges(): SidebarBadges {
  const projectId = useProjectContextSafe()?.currentProject?.id ?? null;
  const hydrated = useHydrated();
  const { data: monitorsDown } = useQuery({
    queryKey: [...MONITORS_QUERY_KEY, "down-count", projectId],
    queryFn: () => fetchMonitorsDown(projectId!),
    enabled: !!projectId,
    staleTime: 30_000,
    refetchInterval: BADGE_REFRESH_MS,
    retry: false,
    meta: { persist: false },
  });
  const { data: incidents } = useOpenIncidents({ refetchInterval: BADGE_REFRESH_MS });
  const { runningCount, queuedCount } = useExecutions();
  if (!hydrated) return { monitorsDown: 0, openIncidents: 0, activeRuns: 0 };
  return {
    monitorsDown: monitorsDown ?? 0,
    openIncidents: incidents?.available ? incidents.incidents.length : 0,
    activeRuns: runningCount + queuedCount,
  };
}
