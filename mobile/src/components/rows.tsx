import { useRouter } from "expo-router";

import { Activity, AppWindow, ArrowLeftRight, Bot, CircleAlert, CircleCheck, CircleX, EthernetPort, Globe, HeartPulse, LoaderCircle, Square } from "@/components/icons";
import { DayBars, dayText } from "@/components/day-bars";
import { Badge, Row, type Icon } from "@/components/ui";
import { duration, moment, severity, since } from "@/lib/format";
import { INCIDENT_STATUS, MONITOR_STATE, MONITOR_TYPE, RUN_STATUS, type MonitorState } from "@/lib/labels";
import { useColors, type ColorName } from "@/lib/theme";
import type { IncidentRow as Incident, MonitorDay, MonitorType, RunStatus } from "@/lib/types";

const TYPE_ICON: Record<MonitorType, Icon> = {
  synthetic_test: AppWindow, website: Globe, http_request: ArrowLeftRight, heartbeat: HeartPulse, port_check: EthernetPort, ping_host: Activity, mcp_server: Bot,
};

export function MonitorRow({ id, name, type, state, changedAt, day, first }: { id: string; name: string; type: MonitorType; state: MonitorState; changedAt: string | null; /** The last 24 hours; null while they load. */ day?: MonitorDay | null; first?: boolean }) {
  const router = useRouter();
  const colors = useColors();
  // A type this build does not know yet still shows.
  const TypeIcon = TYPE_ICON[type] ?? Globe;
  const kind = MONITOR_TYPE[type] ?? { label: "Monitor", color: "mutedText" as const };
  const detail = state === "down" && changedAt ? `${kind.label}, for ${since(changedAt)}` : kind.label;
  return (
    <Row
      first={first}
      title={name}
      detail={detail}
      label={[name, kind.label, MONITOR_STATE[state].label, state === "down" && changedAt ? `for ${since(changedAt)}` : "", day ? dayText(day) : ""].filter(Boolean).join(", ")}
      below={day === undefined ? undefined : <DayBars day={day} />}
      left={<TypeIcon size={20} color={colors[kind.color]} />}
      right={state === "up" ? <CircleCheck size={18} color={colors.success} /> : undefined}
      badge={state === "up" ? undefined : <Badge {...MONITOR_STATE[state]} />}
      onPress={() => router.push({ pathname: "/monitor/[id]", params: { id } })}
    />
  );
}

export function IncidentRow({ incident, first }: { incident: Incident; first?: boolean }) {
  const router = useRouter();
  const status = INCIDENT_STATUS[incident.displayStatus] ?? { label: "Open", tone: "neutral" as const };
  const resolved = incident.displayStatus === "resolved";
  const detail = resolved
    ? `#${incident.number}, ${moment(incident.resolvedAt)}${incident.resolvedAt ? `, took ${duration(Date.parse(incident.resolvedAt) - Date.parse(incident.createdAt))}` : ""}`
    : `#${incident.number}, ${severity(incident.severity)}, ${since(incident.createdAt)}`;
  return (
    <Row
      first={first}
      title={incident.title}
      detail={detail}
      label={`${incident.title}, ${status.label}, ${detail}`}
      badge={resolved ? undefined : <Badge {...status} />}
      onPress={() => router.push({ pathname: "/incident/[id]", params: { id: incident.id } })}
    />
  );
}

const RUN_ICON: Record<RunStatus, [Icon, ColorName]> = {
  queued: [LoaderCircle, "blue"], running: [LoaderCircle, "blue"], passed: [CircleCheck, "success"], failed: [CircleX, "failure"], error: [CircleX, "failure"],
  blocked: [CircleAlert, "warning"], cancelled: [Square, "mutedText"],
};

export function RunRow({ id, name, status, at, durationMs, first }: { id: string; name: string | null; status: RunStatus; at: string | null; durationMs?: number | null; first?: boolean }) {
  const router = useRouter();
  const colors = useColors();
  const [StatusIcon, color] = RUN_ICON[status] ?? RUN_ICON.blocked;
  const { label } = RUN_STATUS[status] ?? { label: status };
  const parts = status === "running" ? [`Running for ${since(at)}`] : [label, moment(at), durationMs ? `took ${duration(durationMs)}` : ""];
  return (
    <Row
      first={first}
      title={name ?? "Deleted job"}
      detail={parts.filter(Boolean).join(", ")}
      left={<StatusIcon size={20} color={colors[color]} />}
      onPress={() => router.push({ pathname: "/run/[id]", params: { id } })}
    />
  );
}
