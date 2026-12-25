"use client";

import { useEffect, useRef } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";

import { getSreCopilotChatHistories } from "@/actions/sre-ai";
import {
  getSreIncidentAnalytics,
  getSreIncidentDetails,
  getSreIncidents,
} from "@/actions/sre-incidents";
import {
  getSreIncidentAssignees,
  getSreIncidentTimeline,
} from "@/actions/sre-incident-lifecycle";
import { getSreSimilarIncidents } from "@/actions/sre-similar-incidents";
import { getSreServiceDetail, getSreServiceMap, getSreServices } from "@/actions/sre-services";
import { useProjectContext } from "@/hooks/use-project-context";
import {
  getSreCopilotHistoriesQueryKey,
  getSreIncidentAnalyticsQueryKey,
  getSreIncidentAssigneesQueryKey,
  getSreIncidentDetailQueryKey,
  getSreIncidentTimelineQueryKey,
  getSreIncidentsQueryKey,
  getSreSimilarIncidentsQueryKey,
  getSreServiceDetailQueryKey,
  getSreServiceMapQueryKey,
} from "@/lib/sre/query-keys";

const MEMORY_ONLY_QUERY = { persist: false } as const;
// The app-wide default never refetches on mount, so a page opened again would keep showing data that a
// change made elsewhere had already marked stale.
const LIVE_QUERY = { refetchOnMount: true, meta: MEMORY_ONLY_QUERY } as const;
// Teammates, alerts and recoveries change an open incident while someone is looking at it.
const OPEN_INCIDENT_POLL_MS = 60_000;

export function useSreIncidents(scope: "active" | "all" = "active") {
  const { projectId } = useProjectContext();
  return useQuery({
    // Scope is appended so invalidating getSreIncidentsQueryKey(projectId) hits both.
    queryKey: [...getSreIncidentsQueryKey(projectId), scope],
    queryFn: () => getSreIncidents({ scope }),
    // Keep the list mounted (and its filters) while the other scope loads.
    placeholderData: keepPreviousData,
    enabled: Boolean(projectId),
    staleTime: 30_000,
    ...LIVE_QUERY,
  });
}

export function useSreIncidentAnalytics() {
  const { projectId } = useProjectContext();
  return useQuery({
    queryKey: getSreIncidentAnalyticsQueryKey(projectId),
    queryFn: getSreIncidentAnalytics,
    enabled: Boolean(projectId),
    staleTime: 60_000,
    ...LIVE_QUERY,
  });
}

export function useSreIncidentPageData(incidentId: string) {
  const { projectId } = useProjectContext();
  return useQuery({
    queryKey: getSreIncidentDetailQueryKey(projectId, incidentId),
    queryFn: async () => {
      const [incidentResult, servicesResult] = await Promise.all([
        getSreIncidentDetails(incidentId),
        getSreServices(),
      ]);
      return { incidentResult, servicesResult };
    },
    enabled: Boolean(projectId && incidentId),
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    refetchInterval: (query) => {
      const detail = query.state.data?.incidentResult.detail;
      if (!detail) return false;
      if (detail.latestInvestigation?.status === "running") return 5_000;
      return detail.incident.status === "resolved" ? false : OPEN_INCIDENT_POLL_MS;
    },
    ...LIVE_QUERY,
  });
}

/** `live`: the incident is open or an investigation runs, so entries can still appear on their own. */
export function useSreIncidentTimeline(incidentId: string, live: boolean) {
  const { projectId } = useProjectContext();
  const query = useQuery({
    queryKey: getSreIncidentTimelineQueryKey(projectId, incidentId),
    queryFn: () => getSreIncidentTimeline(incidentId),
    enabled: Boolean(projectId && incidentId),
    staleTime: 15_000,
    refetchOnWindowFocus: true,
    refetchInterval: live ? OPEN_INCIDENT_POLL_MS : false,
    ...LIVE_QUERY,
  });
  const { refetch } = query;
  const wasLive = useRef(live);
  useEffect(() => {
    // One last load, for the entry that says how it ended.
    if (wasLive.current && !live) void refetch();
    wasLive.current = live;
  }, [live, refetch]);
  return query;
}

/** History changes rarely: cached for minutes and never part of the investigation polling. */
export function useSreSimilarIncidents(incidentId: string) {
  const { projectId } = useProjectContext();
  return useQuery({
    queryKey: getSreSimilarIncidentsQueryKey(projectId, incidentId),
    queryFn: () => getSreSimilarIncidents(incidentId),
    enabled: Boolean(projectId && incidentId),
    staleTime: 5 * 60_000,
    ...LIVE_QUERY,
  });
}

export function useSreIncidentAssignees(enabled = true) {
  const { projectId } = useProjectContext();
  return useQuery({
    queryKey: getSreIncidentAssigneesQueryKey(projectId),
    queryFn: getSreIncidentAssignees,
    enabled: Boolean(projectId) && enabled,
    staleTime: 60_000,
    ...LIVE_QUERY,
  });
}

export function useSreServiceMap() {
  const { projectId } = useProjectContext();
  return useQuery({
    queryKey: getSreServiceMapQueryKey(projectId),
    queryFn: () => getSreServiceMap(projectId ?? undefined),
    enabled: Boolean(projectId),
    staleTime: 60_000,
    // Dependencies and incidents change on other pages, and nothing invalidates this key; refetch on every visit.
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    meta: MEMORY_ONLY_QUERY,
  });
}

export function useSreServiceDetail(serviceId: string) {
  const { projectId } = useProjectContext();
  return useQuery({
    queryKey: getSreServiceDetailQueryKey(projectId, serviceId),
    queryFn: () => getSreServiceDetail({ id: serviceId }),
    enabled: Boolean(projectId && serviceId),
    staleTime: 60_000,
    // Health, incidents and alerts change elsewhere; the page has no Refresh button.
    refetchOnWindowFocus: true,
    refetchInterval: 60_000,
    ...LIVE_QUERY,
  });
}

export function useSreCopilotHistories(options?: { enabled?: boolean; incidentId?: string | null }) {
  const { projectId } = useProjectContext();
  const incidentId = options?.incidentId ?? null;
  return useQuery({
    queryKey: getSreCopilotHistoriesQueryKey(projectId, incidentId),
    queryFn: () => getSreCopilotChatHistories(incidentId),
    enabled: Boolean(projectId) && options?.enabled !== false,
    staleTime: 30_000,
    ...LIVE_QUERY,
  });
}
