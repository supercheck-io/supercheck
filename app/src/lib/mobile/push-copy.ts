import type { MobileAlertKind, MobileDevice } from "@/db/schema";
import { safeText } from "@/lib/mcp/redact";
import type { PushMessage } from "@/lib/mobile/push-client";

const TITLE_MAX = 200;
const BODY_MAX = 240;

/** One alert as the app lists it. `ring` false means it is only listed, never sent to a phone. */
export type AlertContent = {
  kind: MobileAlertKind;
  event: string;
  projectId: string;
  targetId: string;
  title: string;
  body: string;
  severity: string | null;
};

export type AlertDevice = Pick<
  MobileDevice,
  "id" | "pushToken" | "platform" | "breakThrough" | "criticalAllowed" | "jobFailures" | "hideDetails" | "quietHours" | "quietStart" | "quietEnd" | "timezone" | "projectLevels"
>;

/** One line of text that is safe to leave the server: secrets masked, control characters and line breaks removed. */
export function alertLine(value: string | null | undefined, max: number): string {
  const text = (safeText((value ?? "").replaceAll("\u0000", ""), max * 2) ?? "").replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

export const isUrgent = (severity: string | null) => severity === "sev1" || severity === "sev2";

function minuteOfDay(now: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const part = (type: string) => Number(parts.find((item) => item.type === type)?.value ?? 0);
  return part("hour") * 60 + part("minute");
}

/** Whether it is quiet time on this phone. The range may cross midnight; an equal start and end means all day. */
export function inQuietHours(device: Pick<AlertDevice, "quietHours" | "quietStart" | "quietEnd" | "timezone">, now: Date): boolean {
  if (!device.quietHours) return false;
  const minute = minuteOfDay(now, device.timezone);
  const { quietStart: start, quietEnd: end } = device;
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

/** Whether this phone wants to be told about this alert at all. */
export function deviceWants(device: AlertDevice, alert: Pick<AlertContent, "kind" | "projectId" | "severity">): boolean {
  if (!device.pushToken) return false;
  const level = device.projectLevels[alert.projectId] ?? "all";
  if (level === "off") return false;
  if (alert.kind === "job") return device.jobFailures;
  return level === "all" || isUrgent(alert.severity);
}

const HIDDEN: Record<MobileAlertKind, string> = {
  incident: "An incident needs a look",
  monitor: "A monitor needs a look",
  job: "A job needs a look",
};

/** The notification for one phone, following its own settings. */
export function buildPushMessage(device: AlertDevice & { pushToken: string }, alert: AlertContent, now: Date): PushMessage {
  const urgent = isUrgent(alert.severity);
  const quiet = !urgent && inQuietHours(device, now);
  const breaksThrough = urgent && device.breakThrough;
  // The long alarm is for the one person asked to take it. Everyone else hears an urgent alert.
  const page = breaksThrough && alert.event === "escalated";
  const id = `${alert.kind}-${alert.targetId}`;
  return {
    to: device.pushToken,
    title: device.hideDetails ? HIDDEN[alert.kind] : alertLine(alert.title, TITLE_MAX),
    body: device.hideDetails ? "Open Supercheck to see what happened." : alertLine(alert.body, BODY_MAX),
    data: { kind: alert.kind, targetId: alert.targetId, projectId: alert.projectId },
    ttl: urgent ? 3600 : 4 * 3600,
    priority: quiet ? "normal" : "high",
    ...(quiet ? {} : { sound: page ? ("page_alarm.wav" as const) : ("default" as const) }),
    interruptionLevel: quiet ? "passive" : breaksThrough ? (device.criticalAllowed ? "critical" : "time-sensitive") : "active",
    channelId: quiet ? "quiet" : page ? "page" : breaksThrough ? "urgent" : "alerts",
    ...(alert.kind === "incident" ? { categoryId: "incident" as const } : {}),
    collapseId: id,
    tag: id,
    threadId: alert.projectId,
  };
}
