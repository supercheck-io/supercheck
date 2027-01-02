import type { OpenIncident, Part, TopLine } from "./top-line";

export type HealthState = "failing" | "degraded" | "watching" | "unchecked" | "planned" | "healthy";
/** Worst first. */
export const HEALTH_ORDER: HealthState[] = ["failing", "degraded", "watching", "unchecked", "planned", "healthy"];
/** Of a service. `unlinked`: it has no monitor and no job, so there is nothing to check. */
export type ServiceHealthState = HealthState | "unlinked";
export type MonitorState = "down" | "unchecked" | "planned" | "pending" | "paused" | "up";

export type WatchedMonitor = { id: string; name: string; type: string; state: MonitorState; lastCheckAt: string | null };
export type WatchedService = { id: string; name: string; monitors: number; state: ServiceHealthState };

export type OnCallTurn = { scheduleId: string; schedule: string; now: { id: string; name: string } | null; until: string | null; next: { id: string; name: string } | null };
/** none: nothing is set up. off: this organization cannot set it up, so the channels that get the alerts are named. direct: a policy pages people without a schedule, which can also be so next to schedules. */
export type OnCallNow =
  | { kind: "turns"; turns: OnCallTurn[]; direct: string[] }
  | { kind: "direct"; names: string[] }
  | { kind: "none"; canSetUp: boolean }
  | { kind: "off"; channels: string[] };

/** GET /api/command-center. A part is null when this person may not open its page, and "failed" when it could not be read. */
export interface CommandCenter {
  at: string;
  userId: string;
  project: { id: string; name: string };
  line: TopLine;
  /** One for each of `line.pager`: whose picture it is, null for a channel or a group. */
  pagerPictures?: Array<{ userId: string | null; image: string | null }>;
  /** Something is open or down, so setup steps make room. */
  broken: boolean;
  /** Incidents in other projects that wait for this person. `sent` is false while the page is still on its way. */
  elsewhere: Part<Array<{ id: string; title: string; sent: boolean; project: { id: string; name: string } }>>;
  alsoOpen: {
    incidents: OpenIncident[];
    monitors: Array<{ id: string; name: string; since: string | null }>;
    jobs: Array<{ jobId: string; jobName: string; runId: string; at: string }>;
    /** More incidents are open than are listed. */
    more: boolean;
    moreJobs: boolean; moreMonitors: boolean;
    jobsFailed: boolean;
    /** False: whether an incident is open for a monitor that is down may not be said. */
    incidentsKnown: boolean;
  };
  monitors: Part<{ counts: { up: number; down: number; planned: number; paused: number; pending: number }; lastCheckAt: string | null; stopped: boolean; list: WatchedMonitor[] }>;
  services: Part<{ total: number; list: WatchedService[] }>;
  onCall: Part<OnCallNow>;
  statusPages: Part<Array<{ id: string; name: string; problem: "no_update" | "still_open"; canPost: boolean }>>;
  fixed: Part<Array<{ id: string; title: string; resolvedAt: string; openedAt: string }>>;
}

/** GET /api/command-center/uptime: cycles per UTC day, counted like the monitor pages. */
export type Uptime = { percent: number | null; days: Array<{ date: string; percent: number | null }> };
