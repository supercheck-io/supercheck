"use client";

import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { useOpenedProjectId, useProjectContext } from "@/hooks/use-project-context";
import type { CalendarShiftView, IncidentPaging, OnCallSettings, OnCallStats, PageView, PolicyView, ScheduleView } from "@/lib/on-call/manage";
import type { LostSchedule } from "@/lib/on-call/off-call";
import { PICTURES_HEADER, PROJECT_HEADER } from "@/lib/project-header";
import type { NotPaged, WhoIsPaged } from "@/lib/on-call/who-is-paged";
import type { SreSeverity } from "@/lib/sre/alert-severity";
import { getSreIncidentTimelineQueryKey } from "@/lib/sre/query-keys";

export const ON_CALL_QUERY_KEY = ["on-call"] as const;

/** A type as it arrives over HTTP: every Date is an ISO string. */
type Json<T> = T extends Date ? string : T extends Array<infer U> ? Json<U>[] : T extends object ? { [K in keyof T]: Json<T[K]> } : T;
export type Schedule = Json<ScheduleView>;
export type Shift = NonNullable<Schedule["onCallNow"]>;
export type CalendarShift = Json<CalendarShiftView>;
export type Policy = Json<PolicyView>;
export type Page = Json<PageView>;
export type Paging = Json<IncidentPaging>;
export type Person = Schedule["members"][number];

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const body = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(body.error ?? "Something went wrong. Try again.");
  return body;
}

function useOnCallQuery<T>(path: string, options: { enabled?: boolean; refetchInterval?: number | false; refetchOnWindowFocus?: "always"; init?: RequestInit } = {}) {
  const { projectId } = useProjectContext();
  return useQuery({
    queryKey: [...ON_CALL_QUERY_KEY, projectId, path],
    queryFn: () => request<T>(path, options.init),
    enabled: (options.enabled ?? true) && Boolean(projectId),
    staleTime: 10_000,
    refetchOnMount: true,
    // Who is on call changes with the clock.
    refetchInterval: options.refetchInterval ?? 60_000,
    ...(options.refetchOnWindowFocus && { refetchOnWindowFocus: options.refetchOnWindowFocus }),
    // Never restored from the browser cache: an old answer would name the wrong person.
    meta: { persist: false },
  });
}

export type OffCall = Json<LostSchedule>;

/** Schedules that would stop paging a member with this access, or once they are removed when it is null. */
export function useOffCallPreview(memberId: string | undefined, access: { role: string; selectedProjects: string[] } | null, enabled: boolean) {
  const query = new URLSearchParams(access ? [["role", access.role], ...[...access.selectedProjects].sort().map((id) => ["project", id])] : []).toString();
  return useQuery({
    queryKey: [...ON_CALL_QUERY_KEY, "off-call", memberId, query],
    // Save and Remove wait for this, so a stalled request has to end as an error.
    queryFn: async () => (await request<{ offCall: OffCall[] }>(`/api/organizations/members/${memberId}/on-call?${query}`, { signal: AbortSignal.timeout(10_000) })).offCall,
    enabled: enabled && Boolean(memberId),
    staleTime: 0,
    refetchOnMount: "always",
    // The change waits for the answer, so a failure must show at once.
    retry: false,
    meta: { persist: false },
  });
}

/** For the reads whose people are shown with their picture. */
const WITH_PICTURES = { init: { headers: { [PICTURES_HEADER]: "1" } } };

export const useSchedules = () => useOnCallQuery<{ schedules: Schedule[] }>("/api/on-call/schedules", WITH_PICTURES);
export const useSchedule = (id: string) => useOnCallQuery<{ schedule: Schedule }>(`/api/on-call/schedules/${id}`, WITH_PICTURES);
export const useScheduleCalendar = (id: string, from: Date, to: Date) => useOnCallQuery<{ shifts: CalendarShift[] }>(`/api/on-call/schedules/${id}/calendar?from=${from.toISOString()}&to=${to.toISOString()}`, WITH_PICTURES);
export const usePolicies = () => useOnCallQuery<{ policies: Policy[] } & OnCallSettings>("/api/on-call/policies");
export const usePageLog = () => useOnCallQuery<{ pages: Page[]; stats: OnCallStats }>("/api/on-call/pages?limit=200", WITH_PICTURES);
export const useOnCallPeople = (enabled = true) => useOnCallQuery<{
  people: Array<Person & { inProject: boolean; emailOnly?: boolean }>;
  viewersNotOnCall?: number;
  pendingInvitations?: number;
}>("/api/on-call/people", { ...WITH_PICTURES, enabled, refetchInterval: false });
/** `calls` is null where no phone calls are made. `noNumber`: people without a verified number. */
export const useCallSetup = () => useOnCallQuery<{ calls: { included: boolean; noNumber: string[] } | null }>("/api/on-call/calls/setup", { refetchInterval: false });
/** `live`: it needs someone. While it is `open` whoever took it may be asked if they are still on it. */
export function useIncidentPaging(incidentId: string, { live, open }: { live: boolean; open: boolean }) {
  const query = useOnCallQuery<{ paging: Paging | null; notPaged?: NotPaged | null }>(`/api/sre/incidents/${incidentId}/paging`, { refetchInterval: live ? 10_000 : open ? 30_000 : false });
  const { refetch } = query;
  const wasLive = useRef(live);
  useEffect(() => {
    // Someone just took the incident: read once more, since that may be why nobody was paged.
    if (wasLive.current && !live) void refetch();
    wasLive.current = live;
  }, [live, refetch]);
  return query;
}

/** Who an incident of this severity would page first, and with `next` also who comes after them. Off without a severity. Refused when another project was opened since: its answer would name the wrong person. */
export function useWhoIsPaged(severity: SreSeverity | undefined, source: { monitorId?: string; jobId?: string; next?: "true" }) {
  const openedProjectId = useOpenedProjectId();
  const query = new URLSearchParams(Object.entries({ severity, ...source }).filter((entry): entry is [string, string] => Boolean(entry[1])));
  return useOnCallQuery<{ who: WhoIsPaged }>(`/api/on-call/who-is-paged?${query}`, {
    enabled: Boolean(severity),
    // The policy is edited in another tab.
    refetchOnWindowFocus: "always",
    init: openedProjectId ? { headers: { [PROJECT_HEADER]: openedProjectId } } : undefined,
  });
}

/** One write at a time: `save` shows the result and refreshes every on-call view. Resolves to the response, or null when it failed. */
export function useOnCallSave() {
  const queryClient = useQueryClient();
  const { projectId } = useProjectContext();
  const openedProjectId = useOpenedProjectId();
  const [pending, setPending] = useState(false);
  const sending = useRef<string | null>(null);

  async function save<T extends object>(
    method: "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: unknown,
    options: { success?: string | ((result: T) => string); incidentId?: string } = {},
  ): Promise<T | null> {
    // A double click arrives before `pending` can disable the control. Only a repeat of the last change is dropped, never a different one.
    const change = JSON.stringify([method, path, body]);
    if (sending.current === change) return null;
    sending.current = change;
    setPending(true);
    try {
      const result = await request<T>(path, {
        method,
        headers: { "Content-Type": "application/json", ...(openedProjectId ? { [PROJECT_HEADER]: openedProjectId } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const { success } = options;
      if (success) toast.success(typeof success === "string" ? success : success(result));
      return result;
    } catch (error) {
      // The refresh below can take longer than the person needs to try again.
      sending.current = null;
      toast.error(error instanceof Error ? error.message : "Something went wrong. Try again.");
      return null;
    } finally {
      // Also after a failure: "already moved on" means this view is out of date. Pending until it is fresh, so the next click builds on this one.
      void queryClient.invalidateQueries({ queryKey: ON_CALL_QUERY_KEY }).finally(() => {
        if (sending.current === change) sending.current = null;
        setPending(false);
      });
      if (options.incidentId) void queryClient.invalidateQueries({ queryKey: getSreIncidentTimelineQueryKey(projectId, options.incidentId) });
    }
  }
  return { save, pending };
}
