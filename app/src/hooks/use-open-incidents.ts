import { useQuery } from "@tanstack/react-query";
import { useProjectContext } from "./use-project-context";
import { isOpenIncident } from "@/lib/dashboard/recent-failures";

export interface OpenIncident {
  id: string;
  incidentNumber: number;
  title: string;
  severity: string;
  status: string;
  primaryServiceName: string | null;
  updatedAt: string;
}

export type OpenIncidentsResult =
  | { available: true; incidents: OpenIncident[] }
  | { available: false };

/**
 * Open (unresolved) SRE incidents for the current project. The endpoint is
 * permission- and feature-gated, so any non-OK response (401/402/403/404/5xx)
 * resolves to `available: false` and the dashboard hides the panel.
 */
export async function fetchOpenIncidents(projectId: string | null = null): Promise<OpenIncidentsResult> {
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (projectId) headers["x-project-id"] = projectId;
    const response = await fetch("/api/sre/incidents?status=open", {
      headers,
    });
    if (!response.ok) return { available: false };
    const body = (await response.json()) as { incidents?: OpenIncident[] };
    const incidents = Array.isArray(body.incidents)
      ? body.incidents.filter(isOpenIncident)
      : [];
    return { available: true, incidents };
  } catch {
    return { available: false };
  }
}

/** Under "dashboard" so monitor and test changes, which invalidate that prefix, refresh it too. */
export function getOpenIncidentsQueryKey(projectId: string | null) {
  return ["dashboard", "open-incidents", projectId] as const;
}

/** `refetchInterval` keeps a long-lived reader (the sidebar badge) current. */
export function useOpenIncidents({ refetchInterval }: { refetchInterval?: number } = {}) {
  const { currentProject } = useProjectContext();
  const projectId = currentProject?.id ?? null;

  return useQuery({
    queryKey: getOpenIncidentsQueryKey(projectId),
    queryFn: () => fetchOpenIncidents(projectId),
    enabled: !!projectId,
    staleTime: 60 * 1000,
    refetchOnWindowFocus: false,
    retry: false,
    // Live counts: the app-wide defaults (30 min stale, no refetch on mount, 24 h persistence)
    // would keep showing the incidents of an earlier visit.
    refetchOnMount: true,
    refetchInterval,
    meta: { persist: false },
  });
}
