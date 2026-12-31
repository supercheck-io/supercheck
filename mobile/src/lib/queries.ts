import { useInfiniteQuery, useMutation, useMutationState, useQuery, useQueryClient, type MutationKey, type QueryKey, type UseQueryResult } from "@tanstack/react-query";

import { api, ApiError, fetchPicture, unclear } from "@/lib/api";
import { getPreferences, setPreferences, useSession } from "@/lib/session";
import type {
  Alert, Calendar, DeviceSettings, HistoryRange, Home, IncidentDetail, IncidentRow, IncidentStatus, Me, Monitor, MonitorCheck, MonitorDay, MonitorHistory, MonitorResult, MonitorStats, NotPaged, OnCall, OnCallSchedule, Page, PageStatus, Paging,
  Permissions, Person, Policy, Project, RecentPage, Run, RunRow, RunStatus, ScheduleDetail, Severity, ShiftView, WhoIsPaged,
} from "@/lib/types";

const LIVE = 30_000;
const RETRY = 15_000;
const NO_PERMISSIONS: Permissions = { updateIncidents: false, investigate: false, updateMonitors: false, runJobs: false, cancelRuns: false, postStatus: false };

/** Everything of a project waits for this, so after a failure it asks again by itself. */
export const useMe = () =>
  useQuery({ queryKey: ["me"], queryFn: ({ signal }) => api<Me>("/api/mobile/me", { signal }), staleTime: 60_000, refetchInterval: ({ state }) => (state.status === "error" ? RETRY : false) });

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

function useProjectQuery<T>(key: QueryKey, path: string, options: { live?: boolean | ((data: T | undefined) => number | false) } = {}) {
  const { projectId } = useProject();
  const { live } = options;
  return useQuery({
    queryKey: ["project", projectId, ...key],
    queryFn: ({ signal }) => api<T>(path, { projectId, signal }),
    enabled: Boolean(projectId),
    refetchInterval: typeof live === "function" ? (query) => live(query.state.data as T | undefined) : live ? LIVE : false,
  });
}

export const useHome = () => useProjectQuery<Home>(["home"], "/api/mobile/home", { live: true });
export const useIncident = (id: string) => useProjectQuery<IncidentDetail>(["incident", id], `/api/mobile/incidents/${encodeURIComponent(id)}`, { live: (data) => (data?.investigation?.status === "running" ? 5_000 : LIVE) });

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

export const useMonitorCheck = (id: string, checkId: string) =>
  useProjectQuery<MonitorCheck>(["monitor", id, "check", checkId], `/api/mobile/monitors/${encodeURIComponent(id)}/checks/${encodeURIComponent(checkId)}`);

/** The most monitors the server answers for at once. */
export const DAY_LIMIT = 100;

/** The 24-hour bars of these monitors (ids with commas between) by id. The list shows without them while they load, or when they cannot. */
export function useMonitorDays(ids: string) {
  const { projectId } = useProject();
  // Sorted, so another order of the same list is the same question.
  const wanted = ids.split(",").sort().join(",");
  return useQuery({
    queryKey: ["project", projectId, "monitor-days", wanted],
    queryFn: async ({ signal }) => new Map((await api<{ monitors: MonitorDay[] }>(`/api/mobile/monitors/day?ids=${wanted}`, { projectId, signal })).monitors.map((day) => [day.id, day])),
    enabled: Boolean(projectId && wanted),
    // With more monitors than one question holds, a search asks again. The rows keep their bars meanwhile.
    placeholderData: (data, previous) => (previous?.queryKey[1] === projectId ? data : undefined),
    refetchInterval: (query) => (query.state.data ? 60_000 : false),
  });
}

export type RunFilter = "all" | "failed" | "error" | "running" | "passed";

export function useRuns(filter: RunFilter) {
  const { projectId } = useProject();
  return useInfiniteQuery({
    queryKey: ["project", projectId, "runs", filter],
    queryFn: ({ pageParam, signal }) => api<Page<RunRow>>(`/api/runs?page=${pageParam}&limit=30${filter === "all" ? "" : `&status=${filter}`}`, { projectId, signal }),
    initialPageParam: 1,
    getNextPageParam: (last) => (last.pagination.hasNextPage ? last.pagination.page + 1 : undefined),
    enabled: Boolean(projectId),
    refetchInterval: LIVE,
  });
}

export const isRunning = (status: RunStatus | undefined) => status === "queued" || status === "running";
export const useRun = (id: string) =>
  useProjectQuery<Run>(["run", id], `/api/mobile/runs/${encodeURIComponent(id)}`, { live: (run) => (isRunning(run?.status) ? 5_000 : false) });

export const useAlerts = () => useQuery({ queryKey: ["alerts"], queryFn: ({ signal }) => api<{ alerts: Alert[] }>("/api/mobile/alerts", { signal }) });

/** Over all projects: a page can be about one that is not on screen. */
export function useOnCall() {
  const client = useQueryClient();
  return useQuery({
    queryKey: ["on-call"],
    // A server that does not know the address has no on-call. After an answer, a 404 is a fault: someone may be waiting.
    queryFn: async ({ signal }) => {
      const answer = await api<OnCall>("/api/mobile/on-call", { signal }).catch((error: unknown): OnCall => {
        const before = client.getQueryData<OnCall>(["on-call"]);
        if (error instanceof ApiError && error.status === 404 && (!before || before.off)) return { off: true, waiting: [], schedules: [] };
        throw error;
      });
      // The next start draws the right tabs before the server answers.
      if (getPreferences().noOnCall !== Boolean(answer.off)) setPreferences({ noOnCall: Boolean(answer.off) });
      return answer;
    },
    refetchInterval: LIVE,
  });
}

/** Every schedule of the project's organization, also those this person is not on. */
export const useSchedules = (projectId: string | undefined, enabled: boolean, onScreen: boolean) =>
  useQuery({
    queryKey: ["on-call", "schedules", projectId],
    queryFn: ({ signal }) => api<{ schedules: (Pick<OnCallSchedule, "id" | "name" | "onCallNow" | "members" | "covers"> & { usedBy: { id: string; skipped: Person[] }[]; /** By a project this person cannot see. Missing on an older server. */ usedByOthers?: boolean; /** Those that start in the next 15 days. */ shifts?: ShiftView[] })[] }>("/api/on-call/schedules", { projectId, signal }),
    enabled: Boolean(projectId) && enabled,
    // No polling behind another tab; coming back reads it again.
    subscribed: onScreen,
    refetchInterval: LIVE,
  });

/** The current project's part of the On-call tab. Null when an older server does not know the address: then its section is left out. */
const useProjectPart = <T>(part: string, path: string, projectId: string | undefined, enabled: boolean, onScreen: boolean) =>
  useQuery({
    queryKey: ["on-call", part, projectId],
    queryFn: ({ signal }) => api<T>(path, { projectId, signal }).catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }),
    enabled: Boolean(projectId) && enabled,
    subscribed: onScreen,
    refetchInterval: LIVE,
  });
export const useRecentPages = (projectId: string | undefined, enabled: boolean, onScreen: boolean) => useProjectPart<{ pages: RecentPage[] }>("pages", "/api/mobile/on-call/pages", projectId, enabled, onScreen);
export const usePolicies = (projectId: string | undefined, enabled: boolean, onScreen: boolean) => useProjectPart<{ policies: Policy[] }>("policies", "/api/on-call/policies", projectId, enabled, onScreen);

const schedulePath = (id: string) => `/api/on-call/schedules/${encodeURIComponent(id)}`;
export const useSchedule = (projectId: string, id: string) =>
  useQuery({ queryKey: ["on-call", "schedule", id, projectId], queryFn: ({ signal }) => api<{ schedule: ScheduleDetail }>(schedulePath(id), { projectId, signal }), refetchInterval: LIVE });
export const useCalendar = (projectId: string, id: string, from: Date, to: Date) => {
  const range = `from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`;
  return useQuery({ queryKey: ["on-call", "calendar", id, projectId, range], queryFn: ({ signal }) => api<Calendar>(`${schedulePath(id)}/calendar?${range}`, { projectId, signal }), refetchInterval: LIVE });
};
/** Who can take a shift or a page in a project. Owners and admins also get people who only work on other projects. */
export const useOnCallPeople = (projectId: string | undefined) =>
  useQuery({
    queryKey: ["on-call", "people", projectId],
    queryFn: ({ signal }) => api<{ people: (Person & { inProject: boolean; emailOnly?: boolean })[] }>("/api/on-call/people", { projectId, signal }),
    select: ({ people }) => ({ people: people.filter((person) => person.inProject) }),
    enabled: Boolean(projectId),
  });

/** For pulling down: reads everything about on-call again, or only one part of it. */
export function useRefreshOnCall(...part: string[]) {
  const client = useQueryClient();
  return () => client.invalidateQueries({ queryKey: ["on-call", ...part] });
}

/** Adds or removes cover on a schedule of any project. Everything about on-call is read again afterwards, also after a failure. */
export function useCover(projectId: string, scheduleId: string) {
  const client = useQueryClient();
  return useMutation({
    /** `shown`: the shift as the person saw it, so that one a colleague changed meanwhile is not replaced. In the address, since an older server refuses a body with more in it. */
    mutationFn: (change: { userId: string; startsAt: string; endsAt: string; shown: { person: Person | null; startsAt: string; endsAt: string; coverId?: string | null } } | { remove: string }) => {
      if ("remove" in change) return api(`${schedulePath(scheduleId)}/covers/${encodeURIComponent(change.remove)}`, { method: "DELETE", projectId });
      const { shown, ...body } = change;
      const query = Object.entries({ shownUserId: shown.person?.id ?? "", shownFrom: shown.startsAt, shownTo: shown.endsAt, ...(shown.coverId === undefined ? {} : { shownCoverId: shown.coverId ?? "" }) });
      return api(`${schedulePath(scheduleId)}/covers?${query.map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("&")}`, { method: "POST", projectId, body });
    },
    onSettled: (_, error) => unlessLost(error, client.invalidateQueries({ queryKey: ["on-call"] })),
  });
}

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

/**
 * What to wait for before a change counts as done. Without an answer nothing is waited for: on a network that hangs, reading again
 * takes over a minute, in which it looks as if the change went through. When the server said no, what is on screen is old: that is read first.
 */
const unlessLost = (error: unknown, read: Promise<unknown>) => (unclear(error) ? undefined : read);

/** A change in the current project. Everything on screen is read again afterwards, also after a failure: a colleague may have been faster. `readFirst`: also wait for that when no answer came. */
function useProjectMutation<Input, Result = unknown>(send: (input: Input, projectId: string) => Promise<Result>, { readFirst = false, mutationKey }: { readFirst?: boolean; mutationKey?: MutationKey } = {}) {
  const { projectId } = useProject();
  const client = useQueryClient();
  return useMutation({
    mutationKey,
    // Its last try is looked up later, also long after its screen was closed.
    gcTime: mutationKey && Infinity,
    mutationFn: (input: Input) => {
      if (!projectId) throw new Error("No project");
      return send(input, projectId);
    },
    // Acknowledging or passing on an incident also changes what waits for this person.
    onSettled: (_, error) => unlessLost(readFirst ? null : error, Promise.all([client.invalidateQueries({ queryKey: ["project", projectId] }), client.invalidateQueries({ queryKey: ["on-call"] })])),
  });
}

/**
 * The last try of an action that must not happen twice, while it has no clear answer. Also after its screen was closed and opened again.
 * A refusal after it says nothing about it. `checking`: `query`, which shows what it changed, is being read again. `unread`: that failed or
 * cannot start. `read`: it is newer than the try. A server that was slow to answer may still make the change after that.
 */
export function useUnclearTry<Input>(mutationKey: MutationKey, query: Pick<UseQueryResult, "dataUpdatedAt" | "errorUpdatedAt" | "failureCount" | "isFetching">) {
  const last = useMutationState({ filters: { mutationKey, exact: true }, select: ({ state }) => ({ status: state.status, error: state.error, sent: state.variables as Input }) })
    .filter(({ error }) => !error || unclear(error)).at(-1);
  if (last?.status === "pending") return { sent: last.sent, at: Infinity, state: "sending" } as const;
  const error = last?.error;
  if (!last || !unclear(error)) return null;
  // One failed read is enough to let the person go on: on a network that hangs, the next ones take over a minute.
  const failed = query.failureCount > 0 || query.errorUpdatedAt >= error.at;
  const state = query.dataUpdatedAt >= error.at ? "read" : query.isFetching && !failed ? "checking" : "unread";
  return { sent: last.sent, at: error.at, state } as const;
}

const withRun = (runId: string | null | undefined) => (runId ? `?runId=${runId}` : "");
const incidentPath = (id: string, action: string) => `/api/sre/incidents/${encodeURIComponent(id)}/${action}`;

/** Acknowledges the incidents on screen one by one, never "everything open". Resolves to the ones someone else already had, those refused and those without a clear answer, and the error when an answer was lost. */
export function useAcknowledgeAll() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (waiting: OnCall["waiting"]) => {
      const taken: string[] = [];
      const refused: string[] = [];
      const unconfirmed: string[] = [];
      let lost: unknown;
      // Every organization counts its own incidents.
      const label = (item: (typeof waiting)[number]) => `#${item.number}${waiting.some((other) => other !== item && other.number === item.number) ? ` in ${item.project.name}` : ""}`;
      for (const item of waiting) {
        try {
          const { acknowledgedBy } = await api<{ acknowledgedBy?: string }>(`${incidentPath(item.id, "acknowledge")}${withRun(item.runId)}`, { method: "POST", projectId: item.project.id });
          if (acknowledgedBy) taken.push(`${label(item)} by ${acknowledgedBy}`);
        } catch (error) {
          (unclear(error) ? unconfirmed : refused).push(label(item));
          if (unclear(error)) lost = error;
        }
      }
      return { taken, refused, unconfirmed, lost };
    },
    onSettled: (result) => unlessLost(result?.lost, client.invalidateQueries()),
  });
}

/** For the report form, which can be about another project than the one on screen. Without a connection it fails instead of waiting. */
export const useServices = (projectId: string | undefined) =>
  useQuery({
    queryKey: ["project", projectId, "services"],
    queryFn: ({ signal }) => api<{ services: { id: string; name: string }[] }>("/api/sre/services", { projectId, signal }),
    select: ({ services }) => services,
    enabled: Boolean(projectId),
    networkMode: "always",
  });
export const useWhoIsPaged = (projectId: string | undefined, severity: Severity, serviceId: string | undefined) =>
  useQuery({
    queryKey: ["on-call", "who-is-paged", projectId, severity, serviceId],
    queryFn: ({ signal }) => api<{ who: WhoIsPaged }>(`/api/on-call/who-is-paged?severity=${severity}${serviceId ? `&serviceId=${serviceId}` : ""}`, { projectId, signal }),
    enabled: Boolean(projectId),
    networkMode: "always",
    refetchInterval: LIVE,
  });
export type Report = { projectId: string; requestId: string; title: string; severity: Severity; primaryServiceId: string | null; summary: string | null };
export function useReportIncident() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ projectId, ...body }: Report) => api<{ incident: { id: string; incidentNumber: number }; existing?: boolean }>("/api/sre/incidents", { method: "POST", projectId, body }),
    // Not awaited: on a weak signal the incident must open before the lists are read again.
    onSettled: () => void client.invalidateQueries(),
  });
}

/** `opening`: when the opening on screen began. It or the run it is answered with keeps an old screen from taking a newer alarm. */
export const useAcknowledge = (id: string, opening?: string) =>
  useProjectMutation((runId: string | null | undefined, projectId) => api<{ acknowledgedBy?: string }>(`${incidentPath(id, "acknowledge")}${opening ? `?opening=${encodeURIComponent(opening)}` : withRun(runId)}`, { method: "POST", projectId }));
/** `acknowledgedBy`: someone else has it already, so nothing changed. */
export const acknowledgedText = ({ acknowledgedBy }: { acknowledgedBy?: string }) => (acknowledgedBy ? `Already acknowledged by ${acknowledgedBy}.` : "Acknowledged. Reminders stop.");
export const useAssign = (id: string) => useProjectMutation((assigneeUserId: string, projectId) => api(incidentPath(id, "assign"), { method: "POST", projectId, body: { assigneeUserId } }));
/** `requestId`: the same one again never adds a second note. */
export const useAddNote = (id: string) => useProjectMutation((note: { requestId: string; text: string }, projectId) => api(incidentPath(id, "notes"), { method: "POST", projectId, body: note }));
/** The web's own address, so its permissions, allowance and one-at-a-time rule hold here too. Resolves after the incident was read again. */
export const useInvestigate = (id: string) => useProjectMutation((_: void, projectId) => api("/api/sre/investigate", { method: "POST", projectId, body: { incidentId: id } }), { readFirst: true });
/** Sent when the person writes nothing: the server wants a summary. Customers read it too when it goes to the status page. */
export const RESOLVED_TEXT = "This incident is resolved.";
/** `opening`: as for useAcknowledge, so an old form never closes a newer outage. */
export const useResolve = (id: string, opening?: string) =>
  useProjectMutation(({ summary, publish }: { summary: string; publish: boolean }, projectId) =>
    api<{ warning?: string; alreadyResolved?: boolean }>(`${incidentPath(id, "resolve")}${opening ? `?opening=${encodeURIComponent(opening)}` : ""}`, { method: "POST", projectId, body: { resolutionSummary: summary.trim() || RESOLVED_TEXT, ...(publish ? { publishToStatusPages: true } : {}) } }),
  );

/** `live`: it needs someone. While it is `open` whoever took it may be asked if they are still on it. */
export const usePaging = (id: string, { live, open }: { live: boolean; open: boolean }) => {
  const { projectId } = useProject();
  return useQuery({
    queryKey: ["project", projectId, "incident", id, "paging", live],
    // Without on-call in this organization the server does not know the address.
    queryFn: ({ signal }) => api<{ paging: Paging | null; notPaged?: NotPaged | null }>(incidentPath(id, "paging"), { projectId, signal }).catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 404) return { paging: null, notPaged: null };
      throw error;
    }),
    enabled: Boolean(projectId),
    refetchInterval: open ? 15_000 : false,
  });
};
/** Asks the next person now, or someone in particular. `shown`: the step on screen, so nothing happens to a newer one. An older server sends no `runId` and refuses these fields. */
export const usePassPage = (id: string) =>
  useProjectMutation(({ shown, ...to }: ({ action: "escalate"; position: number } | { action: "pass"; userId: string }) & { shown: Pick<Paging, "runId" | "position"> }, projectId) =>
    api(incidentPath(id, "paging"), { method: "POST", projectId, body: shown.runId ? { ...to, runId: shown.runId, position: shown.position } : to }));

export const useCheckNow = (id: string) => useProjectMutation((_: void, projectId) => api(`${monitorPath(id)}/check`, { method: "POST", projectId }));
export const useSetPaused = (id: string) => useProjectMutation((paused: boolean, projectId) => api(`${monitorPath(id)}/status`, { method: "PATCH", projectId, body: { status: paused ? "paused" : "pending" } }));

export const runJobKey = (jobId: string | undefined) => ["run-job", jobId];
export const useRunJob = (jobId: string | undefined) =>
  useProjectMutation((job: { id: string; testIds: string[] }, projectId) =>
    api<{ runId?: string }>("/api/jobs/run", { method: "POST", projectId, body: { jobId: job.id, tests: job.testIds.map((id) => ({ id })), trigger: "manual" } }),
    { mutationKey: runJobKey(jobId) },
  );
export const useCancelRun = (id: string) => useProjectMutation((_: void, projectId) => api(`/api/runs/${encodeURIComponent(id)}/cancel`, { method: "POST", projectId }));

export type StatusPost = { statusPageId: string; status: PageStatus; message: string; notifySubscribers: boolean } & (
  | { updateOf: string; /** The step of the post the person saw. */ expectedStatus: PageStatus }
  | { updateOf?: undefined; name: string; severity: Severity | null; componentIds: string[]; sreIncidentId: string | null }
);
const IMPACT: Record<Severity, string> = { sev1: "critical", sev2: "major", sev3: "minor", sev4: "minor" };

/** Posts an update to the public incident customers already see, or opens one. */
export const usePostStatus = (mutationKey: MutationKey) =>
  useProjectMutation((post: StatusPost, projectId) => {
    const { statusPageId, status, message, notifySubscribers } = post;
    const path = `/api/status-pages/${encodeURIComponent(statusPageId)}/incidents`;
    if (post.updateOf) {
      const body = { status, message, notifySubscribers, ...(status === "resolved" ? { restoreComponentStatus: true } : {}) };
      // In the address, since an older server refuses a body with more in it.
      return api(`${path}/${encodeURIComponent(post.updateOf)}/updates?expectedStatus=${encodeURIComponent(post.expectedStatus)}`, { method: "POST", projectId, body });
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
  }, { mutationKey });

type DeviceChange = Partial<Pick<DeviceSettings, "breakThrough" | "jobFailures" | "hideDetails" | "quietHours" | "quietStart" | "quietEnd" | "projectLevels">>;

const DEVICE_SETTINGS = ["device-settings"];
/** Saves an alert setting. The switch moves at once and moves back when that fails; what the server has is then read again. */
export function useDeviceSettings() {
  const client = useQueryClient();
  const put = (device: Partial<DeviceSettings>) => client.setQueryData<Me>(["me"], (me) => me && { ...me, device: { ...me.device, ...device } });
  /** Whether no newer change waits. The one that just ended still counts. */
  const isLast = () => client.isMutating({ mutationKey: DEVICE_SETTINGS }) === 1;
  const pending = () => client.getMutationCache().findAll({ mutationKey: DEVICE_SETTINGS, status: "pending" }).map(({ state }) => state.variables as DeviceChange);
  /** The levels of all projects, to change one: they are saved together, and a read of the account can still have those from before a change that waits. */
  const levels = (device: DeviceSettings) => pending().map((change) => change.projectLevels).findLast(Boolean) ?? device.projectLevels;
  const mutation = useMutation({
    mutationKey: DEVICE_SETTINGS,
    mutationFn: (change: DeviceChange) => api<{ device: DeviceSettings }>("/api/mobile/device", { method: "PATCH", body: change }),
    // One at a time, so a slow answer never overwrites a newer choice.
    scope: { id: "device-settings" },
    onMutate: async (change) => {
      await client.cancelQueries({ queryKey: ["me"] });
      const before = client.getQueryData<Me>(["me"])?.device;
      put(change);
      return { before };
    },
    // While another change waits, an answer from before it would undo it on screen: its own answer has them all.
    onError: (_error, change, context) => {
      const { before } = context ?? {};
      // Only what this change set moves back, and not where a newer choice waits.
      const waiting = pending().filter((other) => other !== change);
      if (before) put(Object.assign(Object.fromEntries(Object.keys(change).map((key) => [key, before[key as keyof DeviceChange]])), ...waiting));
      if (isLast()) void client.invalidateQueries({ queryKey: ["me"] });
    },
    onSuccess: async ({ device }) => {
      if (!isLast()) return;
      // A read of the account that began before the save would bring the old settings back.
      await client.cancelQueries({ queryKey: ["me"] });
      put(device);
    },
  });
  return { ...mutation, levels };
}
