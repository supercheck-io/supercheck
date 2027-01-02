import type { TopLine } from "@/lib/top-line";

/** What the server sends. The mobile routes are in app/src/app/api/mobile, the others are the public API. */
export type Severity = "sev1" | "sev2" | "sev3" | "sev4";
export type IncidentStatus = "triggered" | "acknowledged" | "investigating" | "fixing" | "monitoring" | "resolved";
export type MonitorType = "http_request" | "website" | "ping_host" | "port_check" | "synthetic_test" | "heartbeat" | "mcp_server";
export type MonitorStatus = "up" | "down" | "paused" | "pending" | "maintenance" | "error";
export type RunStatus = "queued" | "running" | "passed" | "failed" | "error" | "blocked" | "cancelled";
export type AlertLevel = "all" | "high" | "off";
export type PageStatus = "investigating" | "identified" | "monitoring" | "resolved";

export type DeviceSettings = {
  id: string;
  name: string;
  pushEnabled: boolean;
  breakThrough: boolean;
  jobFailures: boolean;
  hideDetails: boolean;
  quietHours: boolean;
  quietStart: number;
  quietEnd: number;
  timezone: string;
  projectLevels: Record<string, AlertLevel>;
  lastPushAt: string | null;
};
export type Permissions = { /** Missing from an older server. */ createIncidents?: boolean; updateIncidents: boolean; /** Missing from an older server. */ investigate?: boolean; updateMonitors: boolean; runJobs: boolean; cancelRuns: boolean; postStatus: boolean };
export type Project = { id: string; name: string; organizationName: string; isDefault: boolean; can: Permissions };
export type Me = { user: { id: string; name: string; email: string }; device: DeviceSettings; projects: Project[] };

export type IncidentRow = {
  id: string;
  number: number;
  title: string;
  severity: Severity;
  displayStatus: IncidentStatus;
  acknowledgedAt: string | null;
  assigneeUserId: string | null;
  assigneeName: string | null;
  createdAt: string;
  resolvedAt: string | null;
  /** When this opening began. Missing from the list and from an older server. */
  openingAt?: string;
};
export type StatusPage = { id: string; name: string; incident: { id: string; name: string; status: PageStatus } | null };
export type Home = {
  at: string;
  /** Missing from an older server. */
  line?: TopLine;
  works?: boolean;
  monitors: {
    counts: { down: number; up: number; planned: number; paused: number; pending: number };
    down: { id: string; name: string; type: MonitorType; since: string | null }[];
  } | null;
  incidents: { open: IncidentRow[]; resolved: IncidentRow[] } | null;
  failedJobs: { runId: string; jobId: string; jobName: string; status: RunStatus; at: string }[] | null;
  statusPages: StatusPage[] | null;
};

export type Run = {
  id: string;
  status: RunStatus;
  trigger: "manual" | "remote" | "schedule";
  triggeredByName: string | null;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
  job: { id: string; name: string; testIds: string[] } | null;
  latestRunId: string | null;
  reason: string | null;
  tests: { total: number; passed: number | null; failed: number | null } | null;
  performance: { requests: number | null; failedRequests: number | null; p95Ms: number | null; thresholdsPassed: boolean | null } | null;
  failures: { title: string; message: string | null; screenshotUrl: string | null }[];
  /** Every test of the run's report. Missing from an older server, null without a report that can be read. */
  report?: { counts: Record<TestStatus, number>; tests: RunTest[] } | null;
  /** Page of the web app with the full report. Missing from an older server. */
  reportPath?: string | null;
};
export type TestStatus = "failed" | "flaky" | "passed" | "skipped";
export type RunTest = { title: string; group: string | null; status: TestStatus; durationMs: number | null; message: string | null; screenshotUrl: string | null };
export type RunRow = {
  id: string;
  jobId: string | null;
  jobName: string | null;
  status: RunStatus;
  trigger: Run["trigger"];
  durationMs: number | null;
  startedAt: string | null;
  completedAt: string | null;
  cancelled: boolean;
};

export type IncidentDetail = {
  incident: IncidentRow & {
    serviceName: string | null;
    /** Who stopped the reminders, not always the assignee. Missing from an older server. */
    acknowledgedByUserId?: string | null;
    acknowledgedByName?: string | null;
    resolutionSummary: string | null;
    rootCause: string | null;
    confidence: number | null;
    suggestedFix: string | null;
    /** The outage shown. Missing from an older server, null before anyone is paged. */
    runId?: string | null;
  };
  /** The newest AI investigation. Null before the first one; missing from an older server. */
  investigation?: { id: string; status: "running" | "completed" | "failed" | "aborted" | "timed_out"; partial: boolean; errorCode: string | null } | null;
  trigger: {
    monitor: { id: string; name: string; type: MonitorType; status: MonitorStatus; since: string | null; lastCheckAt: string | null } | null;
    failure: { at: string; location: string; message: string | null; testTitle: string | null; screenshotUrl: string | null } | null;
    run: Run | null;
  };
  resources: { type: "service" | "monitor"; id: string; name: string }[];
  /** Absent from an older server. */
  runbooks?: { name: string; url: string }[];
  timeline: TimelineEvent[];
  statusPageIncidents: { id: string; statusPageId: string; statusPageName: string; status: PageStatus; deliverNotifications: boolean }[];
  people: { id: string; name: string }[];
};

/** `icon`, `tone` and `group` are missing from an older server. */
export type TimelineEvent = { id: string; at: string; actor: string | null; title: string; body: string | null; icon?: string; tone?: string; group?: { id: string; title: string } | null };

export type Monitor = {
  id: string;
  name: string;
  target: string;
  type: MonitorType;
  status: MonitorStatus;
  enabled: boolean;
  inMaintenance?: boolean;
  frequencyMinutes: number;
  lastCheckAt: string | null;
  lastStatusChangeAt: string | null;
};
export type MonitorStats = { data: { period30d: { uptimePercentage: number | null } } };
export type HistoryRange = "24h" | "7d" | "30d";
export type MonitorHistory = {
  data: {
    bucketMs: number;
    from: number;
    to: number;
    buckets: { t: number; total: number; up: number; avgMs: number | null }[];
    maintenance: { start: number; end: number }[];
    summary: { avgResponseTimeMs: number | null };
  };
};
export type MonitorResult = { id: string; checkedAt: string; location: string; isUp: boolean; responseTimeMs: number | null; inMaintenance?: boolean; details: { errorMessage?: string | null; statusCode?: number | null } | null };

export type Alert = {
  id: string;
  kind: "incident" | "job" | "monitor";
  event: string;
  targetId: string;
  projectId: string;
  projectName: string;
  title: string;
  body: string;
  severity: Severity | null;
  createdAt: string;
};
export type Person = { id: string; name: string };
export type ShiftView = { person: Person; startsAt: string; endsAt: string; cover: boolean; /** Missing from an older server. */ coverId?: string | null };
/** One schedule this person is on. `endsAt` is null while no end is in sight. */
export type OnCallSchedule = {
  id: string;
  name: string;
  timezone: string;
  onCallNow: ShiftView | null;
  next: ShiftView | null;
  project: { id: string; name: string };
  canCover: boolean;
  mine: { startsAt: string; endsAt: string | null; then: Person | null }[];
  /** For their colours. Missing from an older server. */
  members?: Person[];
  covers?: { person: Person }[];
};
export type OnCall = {
  /** Set by the app, not the server: this server has no on-call. */
  off?: boolean;
  waiting: { id: string; /** Missing from an older server. */ runId?: string; /** They have it, and are asked whether they are still on it. */ asked?: boolean; number: number; title: string; severity: Severity; project: { id: string; name: string } }[];
  schedules: OnCallSchedule[];
};
export type ScheduleDetail = { canCover: boolean; id: string; name: string; timezone: string; members: Person[]; covers: { id: string; person: Person; startsAt: string; endsAt: string }[]; onCallNow: ShiftView | null; shifts?: ShiftView[] };
/** One person or channel paged at one step. No `methods`: it could not be sent. `acknowledged` is null for an earlier opening of the incident. */
export type RecentPage = { id: string; at: string; step: number | null; person: Person | null; channel: { id: string; name: string } | null; incident: { id: string; number: number; title: string }; methods: string[]; acknowledged: boolean | null };
export type Policy = {
  id: string; name: string; repeatCount: number; wholeProject: boolean; services: { id: string; name: string }[];
  /** `next`: whoever is next on the schedule, not the person on call. `targetName` is null once the target is gone. */
  steps: { targetType: "schedule" | "user" | "channel"; targetId: string; next?: boolean; waitMinutes: number; targetName: string | null }[];
  /** Only one person can be paged in turn: the steps run this many times at most. Missing from an older server. */
  onePersonRounds?: number;
};
export type CalendarShift = { person: Person | null; startsAt: string; endsAt: string; coverId: string | null; coveringFor: Person[] };
export type Calendar = { shifts: CalendarShift[]; handovers: string[] };
export type Paging = {
  status: string;
  /** Missing from an older server. */
  runId?: string;
  position: number;
  pagedNow: { person: Person | null; channel: { name: string } | null; /** Told without an alarm. */ quiet?: true } | null;
  /** Asked now whether they are still on it. Without an answer `next` is alerted. */
  question?: { person: Person };
  next: { at: string; type: "schedule" | "user" | "channel" | "admins"; name: string | null } | null;
};
/** Why nobody was paged. A newer server may send a reason this app does not know. */
export type NotPaged = { reason: string; reopened?: boolean; severity?: string; policy?: { name: string } | null };
/** Who a new incident pages first (app/src/lib/on-call/who-is-paged.ts). `person` is on call on the schedule `target`. */
export type WhoIsPaged =
  | { paged: true; target: string; person?: string }
  | { paged: false; reason: "not_in_plan" | "no_policy" }
  | { paged: false; reason: "severity_not_paged" | "nobody_reachable"; policy: { name: string } };
export type Page<T> = { data: T[]; pagination: { page: number; hasNextPage: boolean } };
/** One check with the evidence of a browser check. */
export type MonitorCheck = { id: string; failure: { message: string | null; testTitle: string | null; screenshotUrl: string | null } | null; reportPath: string | null; /** It had a report that is gone or could not be read. */ reportMissing: boolean };
export type DayBar = "up" | "down" | "maintenance" | "none";
/** The last 24 hours of a monitor, one bar per hour. */
export type MonitorDay = { id: string; uptime: number | null; checks: number; failed: number; avgResponseMs: number | null; bars: DayBar[] };
