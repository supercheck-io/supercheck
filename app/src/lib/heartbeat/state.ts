import type { HeartbeatState, MonitorConfig } from "@/db/schema/types";

export const HEARTBEAT_MAX_INTERVAL_MINUTES = 44640; // 31 days
export const HEARTBEAT_MAX_GRACE_MINUTES = 1440;

export type HeartbeatSchedule = { cron: string; timezone: string };

/** The cron schedule of a heartbeat, or null when it uses a plain interval. The time zone defaults to UTC. */
export function heartbeatSchedule(config: MonitorConfig | null | undefined): HeartbeatSchedule | null {
  const { cron, timezone } = config?.heartbeat ?? {};
  // Rows written before validation may hold any JSON here.
  const expression = typeof cron === "string" ? cron.trim() : "";
  return expression ? { cron: expression, timezone: typeof timezone === "string" && timezone ? timezone : "UTC" } : null;
}

/** Stored with `nextDueAt`; a due time computed for a different schedule is ignored. */
export const heartbeatScheduleKey = (schedule: HeartbeatSchedule) => `${schedule.cron}|${schedule.timezone}`;

export type HeartbeatDisplayState = "pending" | "up" | "late" | "down" | "paused";

/** Default grace: 20% of the interval, at least 5 minutes, at most 1 day. */
export function defaultHeartbeatGraceMinutes(intervalMinutes: number): number {
  return Math.min(HEARTBEAT_MAX_GRACE_MINUTES, Math.max(5, Math.round(intervalMinutes * 0.2)));
}

export function heartbeatGraceMinutes(monitor: {
  frequencyMinutes: number;
  config?: MonitorConfig | null;
}): number {
  return monitor.config?.heartbeat?.graceMinutes ?? defaultHeartbeatGraceMinutes(monitor.frequencyMinutes);
}

type HeartbeatMonitorLike = {
  status: string;
  enabled?: boolean | null;
  frequencyMinutes: number;
  config?: MonitorConfig | null;
  heartbeatState?: HeartbeatState | null;
  createdAt?: Date | string | null;
};

function toMs(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** One timestamp shape for the API, CLI and MCP: `heartbeat_state` holds Postgres text (`+00:00`). */
function toIsoOrNull(value: Date | string | null | undefined): string | null {
  const ms = toMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}

/** `last` (spec 4.1): the newer of the last success/fail ping and `anchorAt` (create or resume). */
export function heartbeatLastAt(monitor: HeartbeatMonitorLike): number | null {
  const ping = toMs(monitor.heartbeatState?.lastPingAt);
  const anchor = toMs(monitor.heartbeatState?.anchorAt) ?? toMs(monitor.createdAt);
  if (ping === null) return anchor;
  return anchor === null ? ping : Math.max(ping, anchor);
}

/**
 * The stored cron due time while it belongs to the current schedule and is newer than the last anchor
 * (a resume or an edit moves the anchor past a stale one), else null: the interval applies.
 */
export function heartbeatCronDueMs(monitor: HeartbeatMonitorLike): number | null {
  const schedule = heartbeatSchedule(monitor.config);
  const state = monitor.heartbeatState;
  const due = toMs(state?.nextDueAt);
  const last = heartbeatLastAt(monitor);
  if (!schedule || due === null || state?.dueFor !== heartbeatScheduleKey(schedule)) return null;
  return last !== null && due > last ? due : null;
}

/** When the next ping is expected (cron due time, else `last + interval`), or null when nothing anchors it yet. */
export function heartbeatNextExpectedAt(monitor: HeartbeatMonitorLike): Date | null {
  const last = heartbeatLastAt(monitor);
  if (last === null) return null;
  const cronDue = heartbeatCronDueMs(monitor);
  if (cronDue !== null) return new Date(cronDue + deadlineShiftMs(monitor));
  return new Date(last + monitor.frequencyMinutes * 60_000 + deadlineShiftMs(monitor));
}

function deadlineShiftMs(monitor: HeartbeatMonitorLike): number {
  // The worker moves the deadline after an app outage (deadlineShiftMs); the badge follows it, never "Late" early.
  const shift = Number(monitor.heartbeatState?.deadlineShiftMs ?? 0);
  return Number.isFinite(shift) && shift > 0 ? shift : 0;
}

/**
 * Display state shared by the API and the UI. "Late" is derived, never stored (spec D17):
 * the monitor is still `up` but the next ping is overdue and inside the grace period.
 */
export function heartbeatDisplayState(monitor: HeartbeatMonitorLike, now: Date = new Date()): HeartbeatDisplayState {
  if (monitor.status === "paused" || monitor.enabled === false) return "paused";
  // The ping row is written at once, but the worker sweep moves the status a few seconds later: a ping
  // since create/resume already decides the state, so "Pending" never sits beside "Last ping: just now".
  const state = monitor.heartbeatState;
  const lastPing = toMs(state?.lastPingAt);
  // Down: a success ping the sweep has not judged yet (pingSeq ahead of evaluatedSeq) is what the sweep turns up.
  const unjudged = lastPing !== null && (state?.pingSeq ?? 0) > (state?.evaluatedSeq ?? 0);
  // The sweep turns an unjudged /fail into down at once, whatever the stored status (docs: "moves it to Down right away").
  if (unjudged && state?.lastPingKind === "fail" && monitor.status !== "pending") return "down";
  const recovered = monitor.status === "down" && unjudged;
  if (monitor.status === "down" && !recovered) return "down";
  const pinged =
    recovered || (monitor.status === "pending" && lastPing !== null && heartbeatLastAt(monitor) === lastPing);
  if (pinged && state?.lastPingKind === "fail") return "down";
  if (monitor.status !== "up" && !pinged) return "pending";
  const next = heartbeatNextExpectedAt(monitor);
  if (next && now.getTime() > next.getTime()) return "late";
  return "up";
}

/**
 * The `status` readers get. The stored one of a heartbeat follows a ping only at the worker's next sweep, so it would
 * contradict `heartbeat.state` until then. "Late" is still up; a pending or disabled monitor keeps its stored status.
 */
export function monitorStatusForRead<T extends HeartbeatMonitorLike & { type: string }>(monitor: T, now: Date = new Date()): T["status"] {
  if (monitor.type !== "heartbeat") return monitor.status;
  const state = heartbeatDisplayState(monitor, now);
  if (state === "down") return "down";
  return state === "up" || state === "late" ? "up" : monitor.status;
}

/** Read-only heartbeat summary returned by monitor GET routes and MCP. Never contains the token. */
export function heartbeatSummary(monitor: HeartbeatMonitorLike & { type: string }, now: Date = new Date()) {
  if (monitor.type !== "heartbeat") return undefined;
  const state = monitor.heartbeatState ?? {};
  const lastPingAt = toIsoOrNull(state.lastPingAt);
  return {
    state: heartbeatDisplayState(monitor, now),
    lastPingAt,
    lastPingKind: state.lastPingKind ?? null,
    lastStartAt: toIsoOrNull(state.lastStartAt),
    // Never pinged stays pending and never alerts, so there is no deadline to report (anchor + interval would be a false "overdue").
    nextExpectedAt: lastPingAt ? (heartbeatNextExpectedAt(monitor)?.toISOString() ?? null) : null,
    graceMinutes: heartbeatGraceMinutes(monitor),
    cron: heartbeatSchedule(monitor.config)?.cron ?? null,
    timezone: heartbeatSchedule(monitor.config)?.timezone ?? null,
    lastExitCode: typeof state.lastExitCode === "number" ? state.lastExitCode : null,
  };
}
