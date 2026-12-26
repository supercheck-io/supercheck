import { and, eq, sql } from "drizzle-orm";

import { emailAppUrl } from "@/emails/base-layout";
import { incidentUpdateFields, incidentUpdateHeadline, INCIDENT_EVENT_MESSAGE } from "@/emails/incident-update";
import { onCallRuns, onCallSchedules, sreIncidents, sreServices, user } from "@/db/schema";
import { renderIncidentUpdateEmail, renderOnCallNoticeEmail, type RenderedEmail } from "@/lib/email-renderer";
import { EmailService } from "@/lib/email-service";
import { safeText } from "@/lib/mcp/redact";
import { decryptNotificationProviderConfig } from "@/lib/notification-providers/crypto";
import { buildIncidentUrl, sendToProvider } from "@/lib/sre/incident-notifier";
import { getDisplayStatus } from "@/lib/sre/incident-status-display";
import { isPagingWebhook, listPolicyProviders } from "@/lib/sre/notification-policy";
import { db } from "@/utils/db";

import type { Delivery } from "./engine";
import { loadRotation } from "./load-rotation";
import { pageablePerson } from "./people";
import { onCallAt, shiftsBetween, type Rotation, type Shift } from "./rotation";
import { projectsUsing } from "./schedule-use";
import { runStillNeeded } from "./still-needed";

/** Its own mail connections, so a burst of other mail never makes a page wait. */
const mail = new EmailService();
/** Below the engine's claim, so nobody else takes a message that is still going out. */
const SEND_TIMEOUT_MS = 90_000;

/** "failed" when it never can go out (no such person, address or channel), "cancelled" when nobody needs it any more. Throws when a retry may help. */
export type SendOutcome = "sent" | "failed" | "cancelled";

export async function sendDelivery(delivery: Delivery): Promise<SendOutcome> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      send(delivery),
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("timed out")), SEND_TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function send(delivery: Delivery): Promise<SendOutcome> {
  const { organizationId, projectId, userId, channelId, runId } = delivery;
  const person = userId ? await pageablePerson(organizationId, projectId, userId) : null;
  if (userId && !person) return "failed";
  if (!runId) {
    if (!person) return "failed";
    const message = await notice(delivery, person.id);
    return message ? email(person.email, message) : "cancelled";
  }

  const [incident] = await db
    .select({
      id: sreIncidents.id, number: sreIncidents.incidentNumber, title: sreIncidents.title, severity: sreIncidents.severity, status: sreIncidents.status,
      acknowledgedAt: sreIncidents.acknowledgedAt, createdAt: sreIncidents.createdAt, reopenedAt: sreIncidents.reopenedAt, serviceName: sreServices.name, assigneeName: user.name,
    })
    .from(onCallRuns)
    .innerJoin(sreIncidents, eq(sreIncidents.id, onCallRuns.incidentId))
    .leftJoin(sreServices, eq(sreServices.id, sreIncidents.primaryServiceId))
    .leftJoin(user, eq(user.id, sreIncidents.assigneeUserId))
    .where(and(eq(onCallRuns.id, runId), eq(sreIncidents.organizationId, organizationId), eq(sreIncidents.projectId, projectId), runStillNeeded(sql`${runId}::uuid`)))
    .limit(1);
  // Acknowledged, resolved or reopened since this message was claimed.
  if (!incident) return "cancelled";

  const event = delivery.kind === "fallback" ? ("escalated" as const) : ("paged" as const);
  // User text sent to email and chat: credentials are masked and the length is bounded.
  const title = safeText(incident.title, 300) ?? "";
  const url = buildIncidentUrl(incident.id);
  const shared = {
    severity: incident.severity,
    statusLabel: getDisplayStatus(incident.status, incident.acknowledgedAt).label,
    serviceName: incident.serviceName ?? undefined,
    assigneeName: incident.assigneeName ?? undefined,
    occurredAt: incident.reopenedAt ?? incident.createdAt,
  };
  if (person) {
    return email(person.email, await renderIncidentUpdateEmail({ event, incidentNumber: incident.number, title, incidentUrl: url, ...shared }));
  }
  const [channel] = channelId ? await listPolicyProviders(organizationId, projectId, [channelId]) : [];
  if (!channel) return "failed";
  const config = decryptNotificationProviderConfig(channel.config, channel.projectId ?? undefined);
  if (isPagingWebhook(channel.type, config as Record<string, unknown>)) return "failed";
  const sent = await sendToProvider({ type: channel.type, config }, {
    title: `Incident #${incident.number} needs someone now`,
    text: `[${incident.severity.toUpperCase()}] Incident #${incident.number} needs someone now: ${title}`,
    url,
    event,
    incident: { id: incident.id, number: incident.number, severity: incident.severity, status: incident.status },
    headline: incidentUpdateHeadline(event),
    body: INCIDENT_EVENT_MESSAGE[event],
    fields: incidentUpdateFields({ incidentNumber: incident.number, ...shared }),
    occurredAt: shared.occurredAt,
    email: { title, statusLabel: shared.statusLabel, serviceName: shared.serviceName, assigneeName: shared.assigneeName },
  });
  return sent ? "sent" : "failed";
}

async function email(to: string, message: RenderedEmail): Promise<SendOutcome> {
  const result = await mail.sendEmail({ to, ...message });
  if (!result.success) throw new Error(result.error ?? "email failed");
  return result.skipped ? "failed" : "sent";
}

/** When this person is off again. Their next shift can follow at once, for example when they also take the turn of someone who left. Null when no end is in sight. */
function offAt(rotation: Rotation, shift: Shift): Date | null {
  const horizon = shift.endsAt.getTime() + 30 * 86_400_000;
  let end = shift.endsAt;
  for (const next of shiftsBetween(rotation, end, new Date(horizon))) {
    if (next.userId !== shift.userId || next.startsAt > end) break;
    end = next.endsAt;
  }
  return end.getTime() < horizon ? end : null;
}

/** Null when the shift is not theirs any more, for example after cover was added while the mail server was down. */
async function notice(delivery: Delivery, userId: string): Promise<RenderedEmail | null> {
  const url = `${emailAppUrl()}/on-call`;
  if (delivery.kind === "test") {
    return renderOnCallNoticeEmail({ title: "Test page", message: "This is a test. Supercheck will page you at this address when an incident needs you. There is nothing to do.", url });
  }
  const now = new Date();
  const [schedule] = delivery.scheduleId
    ? await db.select({ name: onCallSchedules.name }).from(onCallSchedules).where(eq(onCallSchedules.id, delivery.scheduleId)).limit(1)
    : [];
  const usedBy = delivery.scheduleId ? await projectsUsing(delivery.organizationId, [delivery.scheduleId]) : [];
  const rotation = delivery.scheduleId && (await loadRotation({ organizationId: delivery.organizationId, projectId: usedBy.map((project) => project.id) }, delivery.scheduleId, now));
  if (!schedule || !rotation || !usedBy.length) return null;
  const at = (date: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: rotation.timezone, weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", timeZoneName: "short" }).format(date);
  const name = safeText(schedule.name, 100);
  const forSchedule = name ? ` for ${name}` : "";
  const until = (shift: Shift) => { const end = offAt(rotation, shift); return end ? ` until ${at(end)}` : ""; };
  const current = onCallAt(rotation, now);
  const fields = (shift: Shift) => {
    const end = offAt(rotation, shift);
    return [
      ...(name ? [{ title: "Schedule", value: name }] : []),
      { title: "Starts", value: at(shift.startsAt) },
      ...(end ? [{ title: "Ends", value: at(end) }] : []),
    ];
  };
  if (delivery.kind === "removed") {
    const { shiftStartsAt: from, shiftEndsAt } = delivery;
    if (!from || !shiftEndsAt || shiftEndsAt <= now) return null;
    // Their own turn or other cover may follow within that time: it ends there. Given back meanwhile: nothing to tell.
    const start = from > now ? from : now;
    const back = shiftsBetween(rotation, start, shiftEndsAt).find((s) => s.userId === userId);
    const to = back?.startsAt ?? shiftEndsAt;
    if (to <= start) return null;
    return renderOnCallNoticeEmail({
      title: "Your on-call shift changed", message: `You are no longer on call${forSchedule} ${from > now ? `from ${at(from)} ` : ""}until ${at(to)}. Supercheck does not page you for it in that time.`, url,
      fields: [...(name ? [{ title: "Schedule", value: name }] : []), { title: "From", value: at(from) }, { title: "Until", value: at(to) }],
    });
  }
  if (delivery.kind === "upcoming") {
    const planned = delivery.shiftStartsAt;
    const added = planned && planned > now ? onCallAt(rotation, planned) : null;
    const shift = planned
      ? added?.userId === userId && { ...added, startsAt: planned }
      : shiftsBetween(rotation, current?.endsAt ?? now, new Date(now.getTime() + 86_400_000)).find((s) => s.userId === userId);
    if (!shift || (!planned && current?.userId === userId)) return null;
    return renderOnCallNoticeEmail({ title: planned ? "You have a new on-call shift" : "You are on call soon", message: `You are on call${forSchedule} from ${at(shift.startsAt)}${until(shift)}. If you cannot be, ask someone to cover for you.`, url, fields: fields(shift) });
  }
  if (current?.userId !== userId) return null;
  return renderOnCallNoticeEmail({ title: "You are on call now", message: `You are on call${forSchedule}${until(current)}. Supercheck pages you when an incident needs someone.`, url, fields: fields(current) });
}
