import { and, eq } from "drizzle-orm";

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
import { pageablePerson } from "./people";

/** Its own mail connections, so a burst of other mail never makes a page wait. */
const mail = new EmailService();
/** Below the engine's claim, so nobody else takes a message that is still going out. */
const SEND_TIMEOUT_MS = 90_000;

/** True when the message went out, false when it never can (no such person, address or channel). Throws when a retry may help. */
export async function sendDelivery(delivery: Delivery): Promise<boolean> {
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

async function send(delivery: Delivery): Promise<boolean> {
  const { organizationId, projectId, userId, channelId, runId } = delivery;
  const person = userId ? await pageablePerson(organizationId, projectId, userId) : null;
  if (userId && !person) return false;
  if (!runId) return person ? email(person.email, await notice(delivery)) : false;

  const [incident] = await db
    .select({
      id: sreIncidents.id, number: sreIncidents.incidentNumber, title: sreIncidents.title, severity: sreIncidents.severity, status: sreIncidents.status,
      acknowledgedAt: sreIncidents.acknowledgedAt, createdAt: sreIncidents.createdAt, reopenedAt: sreIncidents.reopenedAt, serviceName: sreServices.name, assigneeName: user.name,
    })
    .from(onCallRuns)
    .innerJoin(sreIncidents, eq(sreIncidents.id, onCallRuns.incidentId))
    .leftJoin(sreServices, eq(sreServices.id, sreIncidents.primaryServiceId))
    .leftJoin(user, eq(user.id, sreIncidents.assigneeUserId))
    .where(and(eq(onCallRuns.id, runId), eq(sreIncidents.organizationId, organizationId), eq(sreIncidents.projectId, projectId)))
    .limit(1);
  if (!incident) return false;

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
  if (!channel) return false;
  const config = decryptNotificationProviderConfig(channel.config, channel.projectId ?? undefined);
  if (isPagingWebhook(channel.type, config as Record<string, unknown>)) return false;
  return sendToProvider({ type: channel.type, config }, {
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
}

async function email(to: string, message: RenderedEmail): Promise<boolean> {
  const result = await mail.sendEmail({ to, ...message });
  if (!result.success) throw new Error(result.error ?? "email failed");
  return !result.skipped;
}

async function notice(delivery: Delivery): Promise<RenderedEmail> {
  const url = `${emailAppUrl()}/on-call`;
  if (delivery.kind === "test") {
    return renderOnCallNoticeEmail({ title: "Test page", message: "This is a test. Supercheck will page you at this address when an incident needs you. There is nothing to do.", url });
  }
  const [schedule] = delivery.scheduleId
    ? await db.select({ name: onCallSchedules.name, timezone: onCallSchedules.timezone }).from(onCallSchedules).where(eq(onCallSchedules.id, delivery.scheduleId)).limit(1)
    : [];
  const until = delivery.shiftEndsAt && schedule
    ? ` until ${new Intl.DateTimeFormat("en-GB", { timeZone: schedule.timezone, weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", timeZoneName: "short" }).format(delivery.shiftEndsAt)}`
    : "";
  const name = safeText(schedule?.name, 100);
  return renderOnCallNoticeEmail({ title: "You are on call now", message: `You are on call${name ? ` for ${name}` : ""}${until}. Supercheck pages you when an incident needs someone.`, url });
}
