import type { MobileAlertKind, MobileDevice } from "@/db/schema";
import { cutText } from "@/lib/cut-text";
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
  /** On-call wakes the one person it is about, so this one stays a normal alert for everyone else, whatever the severity. */
  calm?: boolean;
  /** When this opening of the incident began: an answer from the notification is for this one only. */
  opening?: string;
};

export type AlertDevice = Pick<
  MobileDevice,
  "id" | "pushToken" | "platform" | "breakThrough" | "criticalAllowed" | "jobFailures" | "hideDetails" | "quietHours" | "quietStart" | "quietEnd" | "timezone" | "projectLevels"
> & { /** False when its owner may not update the project's incidents: no button that would be refused. */ canAcknowledge?: boolean };

/** One line of text that is safe to leave the server: secrets masked, control characters and line breaks removed. */
export function alertLine(value: string | null | undefined, max: number): string {
  const text = (safeText((value ?? "").replaceAll("\u0000", ""), max * 2) ?? "").replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
  return text.length > max ? `${cutText(text, max - 1).trimEnd()}…` : text;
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
export function buildPushMessage(device: AlertDevice & { pushToken: string }, alert: AlertContent, now: Date, group?: { /** An answer from the notification is for this open period only. */ runId?: string; count: number; tag: string; quiet: boolean; question?: boolean }): PushMessage {
  // Someone on call agreed to be woken: no setting of the phone holds their page back.
  const onCall = alert.event === "paged";
  const urgent = onCall || (isUrgent(alert.severity) && !alert.calm);
  const quiet = group?.quiet || (!urgent && inQuietHours(device, now));
  const more = group && group.count > 1 ? `, and ${group.count - 1} more` : "";
  const breaksThrough = urgent && (onCall || device.breakThrough);
  // The long alarm is for the one person asked to take it. Everyone else hears an urgent alert.
  const page = onCall || (breaksThrough && alert.event === "escalated");
  const id = `${alert.kind}-${group?.tag ?? alert.targetId}`;
  const critical = breaksThrough && device.criticalAllowed;
  const name = page ? "page_alarm.wav" : "default";
  return {
    to: device.pushToken,
    title: device.hideDetails ? (more ? `${group!.count} incidents need a look` : HIDDEN[alert.kind]) : alertLine(alert.title, TITLE_MAX - more.length) + more,
    body: device.hideDetails ? "Open Supercheck to see what happened." : alertLine(alert.body, BODY_MAX),
    data: more ? { kind: "on_call" } : { kind: alert.kind, targetId: alert.targetId, projectId: alert.projectId, ...(group?.runId ? { runId: group.runId } : alert.opening ? { opening: alert.opening } : {}) },
    ttl: urgent ? 3600 : 4 * 3600,
    priority: quiet && !group?.quiet ? "normal" : "high",
    // An iPhone mutes a critical alert like any other unless its sound is marked critical too.
    ...(quiet ? {} : { sound: critical && device.platform === "ios" ? { critical, name, volume: 1 } : name }),
    interruptionLevel: quiet ? "passive" : breaksThrough ? (critical ? "critical" : "time-sensitive") : "active",
    channelId: quiet ? "quiet" : page ? "page" : breaksThrough ? "urgent" : "alerts",
    ...(!more && alert.kind === "incident" && device.canAcknowledge !== false ? { categoryId: group?.question ? ("still_working" as const) : ("incident" as const) } : {}),
    collapseId: id,
    tag: id,
    threadId: alert.projectId,
  };
}

/** Replaces the page on a phone, without a sound: someone else has the incident, or it is over. */
export function buildHandledMessage(device: AlertDevice & { pushToken: string }, incident: { id: string; projectId: string; title: string }, outcome: { text: string; hidden: string }, tag: string): PushMessage {
  const id = `incident-${tag}`;
  return {
    to: device.pushToken,
    title: device.hideDetails ? "Incident update" : alertLine(incident.title, TITLE_MAX),
    body: device.hideDetails ? outcome.hidden : alertLine(outcome.text, BODY_MAX),
    data: { kind: "incident", targetId: incident.id, projectId: incident.projectId },
    ttl: 3600,
    priority: "high",
    interruptionLevel: "passive",
    channelId: "quiet",
    collapseId: id,
    tag: id,
    threadId: incident.projectId,
  };
}

/** About a shift, or a test page: opens On-call in the app, with nothing to acknowledge. `page` sounds like a real one, `loud` gets through silent mode. */
export function buildOnCallNotice(device: AlertDevice & { pushToken: string }, notice: { id: string; projectId: string; title: string; body: string; sound: "page" | "loud" | "normal" }, now: Date): PushMessage {
  const message = buildPushMessage(
    { ...device, hideDetails: false, breakThrough: true },
    { kind: "incident", event: notice.sound === "page" ? "paged" : "shift", projectId: notice.projectId, targetId: "", title: notice.title, body: device.hideDetails && notice.sound !== "page" ? "Open Supercheck to see when." : notice.body, severity: notice.sound === "loud" ? "sev1" : null },
    now,
  );
  const id = `on-call-${notice.id}`;
  return { ...message, categoryId: undefined, data: { kind: "on_call" }, collapseId: id, tag: id, threadId: "on-call" };
}
