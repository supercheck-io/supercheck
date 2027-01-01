"use client";

import { useQuery } from "@tanstack/react-query";

import { useHydrated } from "@/hooks/use-hydrated";
import { useOpenedProjectId } from "@/hooks/use-project-context";
import type { MonitorWhenItFails } from "@/lib/monitor-when-it-fails";
import { PROJECT_HEADER } from "@/lib/project-header";

export const MONITOR_WHEN_IT_FAILS_KEY = ["monitor-when-it-fails"] as const;

/** The channels, services and status pages of one monitor. */
export function useMonitorWhenItFails(monitorId: string) {
  const openedProjectId = useOpenedProjectId();
  const query = useQuery({
    queryKey: [...MONITOR_WHEN_IT_FAILS_KEY, monitorId],
    queryFn: async (): Promise<MonitorWhenItFails> => {
      const response = await fetch(`/api/monitors/${monitorId}/when-it-fails`, { headers: openedProjectId ? { [PROJECT_HEADER]: openedProjectId } : {} });
      if (!response.ok) throw new Error(`Failed to load what a monitor failure does: ${response.status}`);
      return response.json();
    },
    staleTime: 30_000,
    refetchOnMount: "always",
    refetchInterval: 60_000,
    // Never restored from the browser cache: an old answer would name the wrong channel.
    meta: { persist: false },
  });
  const hydrated = useHydrated();
  return { data: hydrated ? query.data : undefined, isError: hydrated && query.isError && !query.data };
}
