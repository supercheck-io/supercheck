/**
 * Requirements Stats Hook
 * 
 * React Query hook for fetching requirements coverage stats for dashboard.
 */

import { useQuery, useIsRestoring } from "@tanstack/react-query";
import { getRequirementsDashboardStats } from "@/actions/requirements";
import { useProjectContext } from "./use-project-context";

export interface RequirementsStats {
  total: number;
  covered: number;
  failing: number;
  missing: number;
  coveragePercent: number;
  atRiskCount: number;
}

export const REQUIREMENTS_STATS_QUERY_KEY = ["requirements", "stats"] as const;

/** Stats belong to one project: the same key without the project id showed another project's counts. */
export function getRequirementsStatsQueryKey(projectId: string | null) {
  return [...REQUIREMENTS_STATS_QUERY_KEY, projectId] as const;
}

/**
 * Hook to fetch requirements stats for dashboard card.
 */
export function useRequirementsStats() {
  const isRestoring = useIsRestoring();
  const { currentProject, loading: projectLoading } = useProjectContext();
  const projectId = currentProject?.id ?? null;

  const query = useQuery({
    queryKey: getRequirementsStatsQueryKey(projectId),
    queryFn: getRequirementsDashboardStats,
    enabled: !!projectId,
    // Live counts: a persisted entry (24h) or one saved before this project's requirements
    // existed would otherwise render "No requirements" until something invalidated it.
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    meta: { persist: false },
  });

  // Waiting for the active project is loading too, not "No requirements".
  const isInitialLoading =
    query.isPending && (query.isFetching || (!projectId && projectLoading)) && !isRestoring;

  return {
    ...query,
    isLoading: isInitialLoading,
  };
}
