import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";

import { api, fetchPicture } from "@/lib/api";
import { getPreferences, setPreferences, useSession } from "@/lib/session";
import type {
  Alert, DeviceSettings, HistoryRange, Home, IncidentDetail, IncidentRow, IncidentStatus, Me, Monitor, MonitorHistory, MonitorResult, MonitorStats, Page, PageStatus,
  Permissions, Project, Run, RunRow, RunStatus, Severity,
} from "@/lib/types";

const LIVE = 30_000;
const NO_PERMISSIONS: Permissions = { updateIncidents: false, updateMonitors: false, runJobs: false, cancelRuns: false, postStatus: false };

export const useMe = () => useQuery({ queryKey: ["me"], queryFn: ({ signal }) => api<Me>("/api/mobile/me", { signal }), staleTime: 60_000 });

export function pickProject(projects: Project[], preferred: string | null): Project | undefined {
  return projects.find((project) => project.id === preferred) ?? projects.find((project) => project.isDefault) ?? projects[0];
}

/** The project on screen. Every request names it, so changing it on the web never changes what the phone shows. */
export function useProject() {
  const { preferences } = useSession();
  const me = useMe();
  const project = me.data && pickProject(me.data.projects, preferences.projectId);
  return { me, project, projectId: project?.id, can: project?.can ?? NO_PERMISSIONS };
}

/** Shows another project, for example the one an alert is about. */
export function openProject(projectId: string) {
  if (getPreferences().projectId !== projectId) setPreferences({ projectId });
}

function useProjectQuery<T>(key: QueryKey, path: string, options: { live?: boolean | ((data: T | undefined) => number | false); staleTime?: number } = {}) {
  const { projectId } = useProject();
  const { live } = options;
  return useQuery({
    queryKey: ["project", projectId, ...key],
    queryFn: ({ signal }) => api<T>(path, { projectId, signal }),
    enabled: Boolean(projectId),
    refetchInterval: typeof live === "function" ? (query) => live(query.state.data as T | undefined) : live ? LIVE : false,
    ...(options.staleTime === undefined ? {} : { staleTime: options.staleTime }),
  });
}

export const useHome = () => useProjectQuery<Home>(["home"], "/api/mobile/home", { live: true });
export const useIncident = (id: string) => useProjectQuery<IncidentDetail>(["incident", id], `/api/mobile/incidents/${encodeURIComponent(id)}`, { live: true });

type StoredIncident = Omit<IncidentRow, "number" | "displayStatus" | "assigneeName"> & { incidentNumber: number; statusLabel: string; severity: Severity };

export function useIncidents(status: "open" | "resolved", mine: boolean) {
  const { projectId } = useProject();
  return useQuery({
    queryKey: ["project", projectId, "incidents", status, mine],
    queryFn: async ({ signal }): Promise<{ rows: IncidentRow[]; truncated: boolean }> => {
      const { incidents, truncated = false } = await api<{ incidents: StoredIncident[]; truncated?: boolean }>(`/api/sre/incidents?status=${status}${mine ? "&assignee=me" : ""}`, { projectId, signal });
      const rows = incidents.map(({ incidentNumber, statusLabel, ...row }) => ({ ...row, number: incidentNumber, displayStatus: statusLabel.toLowerCase() as IncidentStatus, assigneeName: null }));
      // Open: most severe first, then the one that has waited longest, as on Home. Resolved: newest first.
      rows.sort((a, b) =>
        status === "open" ? a.severity.localeCompare(b.severity) || Date.parse(a.createdAt) - Date.parse(b.createdAt) : Date.parse(b.resolvedAt ?? b.createdAt) - Date.parse(a.resolvedAt ?? a.createdAt),
      );
      return { rows, truncated };
    },
    enabled: Boolean(projectId),
    placeholderData: (data, previous) => previous?.queryKey[1] === projectId ? data : undefined,
    refetchInterval: status === "open" ? LIVE : false,
  });
}

/** All monitors, so search and the state filters work on the whole list. */
export function useMonitors() {
  const { projectId } = useProject();
  return useQuery({
    queryKey: ["project", projectId, "monitors"],
    queryFn: async ({ signal }) => {
      const all: Monitor[] = [];
      for (let page = 1; ; page++) {
        const { data, pagination } = await api<Page<Monitor>>(`/api/monitors?page=${page}&limit=100`, { projectId, signal });
        all.push(...data);
        if (!pagination.hasNextPage) return all;
      }
    },
    enabled: Boolean(projectId),
    refetchInterval: LIVE,
  });
}

const monitorPath = (id: string) => `/api/monitors/${encodeURIComponent(id)}`;
export const useMonitor = (id: string) => useProjectQuery<Monitor>(["monitor", id], monitorPath(id), { live: true });
export const useMonitorStats = (id: string) => useProjectQuery<MonitorStats>(["monitor", id, "stats"], `${monitorPath(id)}/stats`);
export const useMonitorResults = (id: string) => useProjectQuery<{ data: MonitorResult[] }>(["monitor", id, "results"], `${monitorPath(id)}/results?page=1&limit=10`, { live: true });
export const useMonitorHistory = (id: string, range: HistoryRange) =>
  useProjectQuery<MonitorHistory>(["monitor", id, "history", range], `${monitorPath(id)}/history?range=${range}&tz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`);

export type RunFilter = "all" | "failed" | "error" | "running" | "passed";

export function useRuns(filter: RunFilter) {
  const { projectId } = useProject();
  return useInfiniteQuery({
    queryKey: ["project", projectId, "runs", filter],
    queryFn: ({ pageParam, signal }) => api<Page<RunRow>>(`/api/runs?page=${pageParam}&limit=30${filter === "all" ? "" : `&status=${filter}`}`, { projectId, signal }),
    initialPageParam: 1,
    getNextPageParam: (last) => (last.pagination.hasNextPage ? last.pagination.page + 1 : undefined),
    enabled: Boolean(projectId),
    placeholderData: (data, previous) => previous?.queryKey[1] === projectId ? data : undefined,
    refetchInterval: LIVE,
  });
}

export const isRunning = (status: RunStatus | undefined) => status === "queued" || status === "running";
export const useRun = (id: string) =>
  useProjectQuery<Run>(["run", id], `/api/mobile/runs/${encodeURIComponent(id)}`, { live: (run) => (isRunning(run?.status) ? 5_000 : false) });

export const useAlerts = () => useQuery({ queryKey: ["alerts"], queryFn: ({ signal }) => api<{ alerts: Alert[] }>("/api/mobile/alerts", { signal }) });

export type PageComponent = { id: string; name: string; status: string };
export const usePageComponents = (statusPageId: string | undefined) => {
  const { projectId } = useProject();
  return useQuery({
    queryKey: ["project", projectId, "status-page", statusPageId, "components"],
    queryFn: ({ signal }) => api<{ components: PageComponent[] }>(`/api/status-pages/${statusPageId}/components`, { projectId, signal }),
    enabled: Boolean(projectId && statusPageId),
  });
};

export const usePicture = (path: string) =>
  useQuery({ queryKey: ["picture", path], queryFn: ({ signal }) => fetchPicture(path, signal), staleTime: Infinity, gcTime: 5 * 60_000 });

/** A change in the current project. Everything on screen is read again afterwards, also after a failure: a colleague may have been faster. */
function useProjectMutation<Input, Result = unknown>(send: (input: Input, projectId: string) => Promise<Result>) {
  const { projectId } = useProject();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: Input) => {
      if (!projectId) throw new Error("No project");
      return send(input, projectId);
    },
    onSettled: () => client.invalidateQueries({ queryKey: ["project", projectId] }),
  });
}

const incidentPath = (id: string, action: string) => `/api/sre/incidents/${encodeURIComponent(id)}/${action}`;

export const useAcknowledge = (id: string) => useProjectMutation((_: void, projectId) => api(incidentPath(id, "acknowledge"), { method: "POST", projectId }));
export const useAssign = (id: string) => useProjectMutation((assigneeUserId: string, projectId) => api(incidentPath(id, "assign"), { method: "POST", projectId, body: { assigneeUserId } }));
export const useAddNote = (id: string) => useProjectMutation((text: string, projectId) => api(incidentPath(id, "notes"), { method: "POST", projectId, body: { text } }));
/** Sent when the person writes nothing: the server wants a summary. Customers read it too when it goes to the status page. */
export const RESOLVED_TEXT = "This incident is resolved.";
export const useResolve = (id: string) =>
  useProjectMutation(({ summary, publish }: { summary: string; publish: boolean }, projectId) =>
    api<{ warning?: string; alreadyResolved?: boolean }>(incidentPath(id, "resolve"), { method: "POST", projectId, body: { resolutionSummary: summary.trim() || RESOLVED_TEXT, ...(publish ? { publishToStatusPages: true } : {}) } }),
  );

export const useCheckNow = (id: string) => useProjectMutation((_: void, projectId) => api(`${monitorPath(id)}/check`, { method: "POST", projectId }));
export const useSetPaused = (id: string) => useProjectMutation((paused: boolean, projectId) => api(`${monitorPath(id)}/status`, { method: "PATCH", projectId, body: { status: paused ? "paused" : "pending" } }));

export const useRunJob = () =>
  useProjectMutation((job: { id: string; testIds: string[] }, projectId) =>
    api<{ runId?: string }>("/api/jobs/run", { method: "POST", projectId, body: { jobId: job.id, tests: job.testIds.map((id) => ({ id })), trigger: "manual" } }),
  );
export const useCancelRun = (id: string) => useProjectMutation((_: void, projectId) => api(`/api/runs/${encodeURIComponent(id)}/cancel`, { method: "POST", projectId }));

export type StatusPost = { statusPageId: string; status: PageStatus; message: string; notifySubscribers: boolean } & (
  | { updateOf: string }
  | { updateOf?: undefined; name: string; severity: Severity | null; componentIds: string[]; sreIncidentId: string | null }
);
const IMPACT: Record<Severity, string> = { sev1: "critical", sev2: "major", sev3: "minor", sev4: "minor" };

/** Posts an update to the public incident customers already see, or opens one. */
export const usePostStatus = () =>
  useProjectMutation((post: StatusPost, projectId) => {
    const { statusPageId, status, message, notifySubscribers } = post;
    const path = `/api/status-pages/${encodeURIComponent(statusPageId)}/incidents`;
    if (post.updateOf) {
      const body = { status, message, notifySubscribers, ...(status === "resolved" ? { restoreComponentStatus: true } : {}) };
      return api(`${path}/${encodeURIComponent(post.updateOf)}/updates`, { method: "POST", projectId, body });
    }
    const { name, severity, componentIds, sreIncidentId } = post as Extract<StatusPost, { updateOf?: undefined }>;
    return api(path, {
      method: "POST",
      projectId,
      body: {
        name, status, message, notifySubscribers,
        impact: severity ? IMPACT[severity] : "minor",
        // The server derives each component's status from the impact.
        componentIds,
        ...(sreIncidentId ? { sreIncidentId } : {}),
      },
    });
  });

type DeviceChange = Partial<Pick<DeviceSettings, "breakThrough" | "jobFailures" | "hideDetails" | "quietHours" | "quietStart" | "quietEnd" | "projectLevels">>;

/** Saves an alert setting. The switch moves at once and moves back when the server refuses. */
export function useDeviceSettings() {
  const client = useQueryClient();
  const put = (device: Partial<DeviceSettings>) => client.setQueryData<Me>(["me"], (me) => me && { ...me, device: { ...me.device, ...device } });
  return useMutation({
    mutationFn: (change: DeviceChange) => api<{ device: DeviceSettings }>("/api/mobile/device", { method: "PATCH", body: change }),
    // One at a time, so a slow answer never overwrites a newer choice.
    scope: { id: "device-settings" },
    onMutate: async (change) => {
      await client.cancelQueries({ queryKey: ["me"] });
      const before = client.getQueryData<Me>(["me"])?.device;
      put(change);
      return { before };
    },
    onError: (_error, _change, context) => context?.before && put(context.before),
    onSuccess: ({ device }) => put(device),
  });
}
