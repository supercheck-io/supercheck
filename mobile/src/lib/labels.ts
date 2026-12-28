import type { ColorName } from "@/lib/theme";
import type { AlertLevel, IncidentStatus, MonitorStatus, MonitorType, PageStatus, RunStatus, Severity } from "@/lib/types";

export type Tone = "failure" | "warning" | "success" | "blue" | "purple" | "cyan" | "neutral";
type Label = { label: string; tone: Tone };

/** The same words and colours as the web app (app/src/lib/sre/incident-status-display.ts). */
export const INCIDENT_STATUS: Record<IncidentStatus, Label> = {
  triggered: { label: "Triggered", tone: "failure" },
  acknowledged: { label: "Acknowledged", tone: "warning" },
  investigating: { label: "Investigating", tone: "blue" },
  fixing: { label: "Fixing", tone: "purple" },
  monitoring: { label: "Monitoring", tone: "cyan" },
  resolved: { label: "Resolved", tone: "success" },
};
export const SEVERITY_TONE: Record<Severity, Tone> = { sev1: "failure", sev2: "warning", sev3: "blue", sev4: "neutral" };

export type MonitorState = "up" | "down" | "planned" | "paused" | "pending";
export const MONITOR_STATE: Record<MonitorState, Label> = {
  up: { label: "Up", tone: "success" },
  down: { label: "Down", tone: "failure" },
  planned: { label: "Maintenance", tone: "purple" },
  paused: { label: "Paused", tone: "neutral" },
  pending: { label: "Waiting", tone: "blue" },
};

/** One state per monitor, by the same rule as the numbers on Home (app/src/lib/mobile/home.ts). */
export function monitorState(monitor: { status: MonitorStatus; enabled?: boolean; inMaintenance?: boolean }): MonitorState {
  if (monitor.status === "paused" || monitor.enabled === false) return "paused";
  if (monitor.inMaintenance || monitor.status === "maintenance") return "planned";
  if (monitor.status === "down" || monitor.status === "error") return "down";
  return monitor.status === "up" ? "up" : "pending";
}

export const MONITOR_TYPE: Record<MonitorType, { label: string; color: ColorName }> = {
  synthetic_test: { label: "Synthetic", color: "purple" },
  website: { label: "Website", color: "typeCyan" },
  http_request: { label: "HTTP", color: "typeAqua" },
  heartbeat: { label: "Heartbeat", color: "typeRose" },
  port_check: { label: "Port", color: "typeTeal" },
  ping_host: { label: "Ping", color: "typeSky" },
  mcp_server: { label: "MCP server", color: "typeFuchsia" },
};

export const RUN_STATUS: Record<RunStatus, Label> = {
  queued: { label: "Queued", tone: "blue" },
  running: { label: "Running", tone: "blue" },
  passed: { label: "Passed", tone: "success" },
  failed: { label: "Failed", tone: "failure" },
  error: { label: "Error", tone: "failure" },
  blocked: { label: "Blocked", tone: "warning" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};
export const TRIGGER = { manual: "Started by hand", remote: "Started through the API", schedule: "Started on schedule" } as const;
export const PAGE_STATUS: Record<PageStatus, string> = { investigating: "Investigating", identified: "Identified", monitoring: "Monitoring", resolved: "Resolved" };
export const ALERT_LEVEL: Record<AlertLevel, string> = { all: "All incidents", high: "Severity 1 and 2", off: "Off" };
