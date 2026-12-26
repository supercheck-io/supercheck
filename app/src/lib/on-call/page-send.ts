import { and, eq, gt, inArray, sql } from "drizzle-orm";

import { emailAppUrl, type DetailField } from "@/emails/base-layout";
import { incidentUpdateFields, incidentUpdateHeadline, INCIDENT_EVENT_MESSAGE } from "@/emails/incident-update";
import { onCallOverrides, onCallRuns, onCallSchedules, projects, sreIncidents, sreServices, user } from "@/db/schema";
import { renderIncidentUpdateEmail, renderOnCallNoticeEmail, type RenderedEmail } from "@/lib/email-renderer";
import { EmailService } from "@/lib/email-service";
import { safeText } from "@/lib/mcp/redact";
import { buildHandledMessage, buildOnCallNotice, buildPushMessage, type AlertContent } from "@/lib/mobile/push-copy";
import { listPage, phonesOf, sendToPhones, type Phone } from "@/lib/mobile/push-page";
import { decryptNotificationProviderConfig } from "@/lib/notification-providers/crypto";
import { buildIncidentUrl, sendToProvider } from "@/lib/sre/incident-notifier";
import { getDisplayStatus } from "@/lib/sre/incident-status-display";
import { isPagingWebhook, listPolicyProviders } from "@/lib/sre/notification-policy";
import { db } from "@/utils/db";

import type { Delivery } from "./engine";
import { loadRotation } from "./load-rotation";
import { pagingHeld } from "./held";
import { phoneGroup, type Batch } from "./page-group";
import { pageablePerson } from "./people";
import { onCallAt, shiftsBetween, type Rotation, type Shift } from "./rotation";
import { projectsUsing } from "./schedule-use";
import { runStillNeeded, stepStillRuns } from "./still-needed";

/** Its own mail connections, so a burst of other mail never makes a page wait. */
const mail = new EmailService();
/** Below the engine's claim, so nobody else takes a message that is still going out. */
const SEND_TIMEOUT_MS = 90_000;
/** A page a phone could not get in this time is dropped: the next ring is on its way, and an old one must not wake anyone. */
const RING_TTL_SECONDS = 60;
/** Cover arranged this short before the notice is news to the person who got it. */
const HANDED_OVER_MS = 10 * 60_000;

/** "failed" when it never can go out (no such person, address or channel), "cancelled" when nobody needs it any more. Throws when a retry may help. */
export type SendOutcome = "sent" | "failed" | "cancelled";

export async function sendDelivery(delivery: Delivery, batch?: Batch): Promise<SendOutcome> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      send(delivery, batch),
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("timed out")), SEND_TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function send(delivery: Delivery, batch?: Batch): Promise<SendOutcome> {
  const { organizationId, projectId, userId, channelId, runId } = delivery;
  const person = userId ? await pageablePerson(organizationId, projectId, userId) : null;
  if (userId && !person) return "failed";
  // Claimed a moment ago, but someone may have passed it on, or the step ended, meanwhile.
  if (delivery.method === "push" && delivery.kind === "page") {
    const [rings] = await db.execute(sql`SELECT 1 FROM on_call_deliveries d JOIN on_call_runs r ON r.id = d.run_id
      WHERE d.id = ${delivery.id}::uuid AND d.status <> 'cancelled' AND (d.ring_at IS NULL OR d.ring_at < 'infinity') AND ${stepStillRuns}`);
    if (!rings) return "cancelled";
  }
  if (!runId) {
    if (!person) return "failed";
    const message = await notice(delivery, person.id);
    if (!message) return "cancelled";
    const { sound, phoneText, ...content } = message;
    if (delivery.method !== "push") return email(person.email, await renderOnCallNoticeEmail(content));
    const now = new Date();
    const about = { id: delivery.shiftStartsAt ? delivery.id : delivery.scheduleId ?? "test", projectId, title: content.title, body: phoneText ?? content.message, sound };
    return (await sendToPhones(await phonesOf(delivery, person.id), (phone) => buildOnCallNotice(phone, about, now), { onCallId: delivery.id })) ? "sent" : "failed";
  }

  const [incident] = await db
    .select({
      id: sreIncidents.id, number: sreIncidents.incidentNumber, title: sreIncidents.title, severity: sreIncidents.severity, status: sreIncidents.status,
      acknowledgedAt: sreIncidents.acknowledgedAt, createdAt: sreIncidents.createdAt, reopenedAt: sreIncidents.reopenedAt, serviceName: sreServices.name, assigneeName: user.name, projectName: projects.name,
    })
    .from(onCallRuns)
    .innerJoin(sreIncidents, eq(sreIncidents.id, onCallRuns.incidentId))
    .innerJoin(projects, eq(projects.id, sreIncidents.projectId))
    .leftJoin(sreServices, eq(sreServices.id, sreIncidents.primaryServiceId))
    .leftJoin(user, eq(user.id, sreIncidents.assigneeUserId))
    .where(and(eq(onCallRuns.id, runId), eq(sreIncidents.organizationId, organizationId), eq(sreIncidents.projectId, projectId), runStillNeeded(sql`${runId}::uuid`)))
    .limit(1);
  // Acknowledged, resolved or reopened since this message was claimed.
  if (!incident) return "cancelled";
  if (person && delivery.method === "push") {
    const phones = await phonesOf(delivery, person.id);
    if (batch && (batch.root || batch.pages.length > 1)) {
      const group = await phoneGroup(delivery, batch.root ?? delivery.id, batch.pages.map((page) => page.id));
      if (!group.length) return "cancelled";
      return pagePhones(delivery, phones, group[0]!, group.length, group[0]!.tag ?? incident.id, batch.quiet);
    }
    return pagePhones(delivery, phones, incident);
  }
  if (person && batch && (batch.pages.length > 1 || delivery.joinedId)) {
    const items = await db.select({ id: sreIncidents.id, number: sreIncidents.incidentNumber, title: sreIncidents.title, severity: sreIncidents.severity })
      .from(onCallRuns).innerJoin(sreIncidents, eq(sreIncidents.id, onCallRuns.incidentId))
      .where(and(inArray(onCallRuns.id, batch.pages.map((page) => page.runId!)), eq(sreIncidents.projectId, projectId),
        eq(sreIncidents.organizationId, organizationId), runStillNeeded(sql`${onCallRuns.id}`)))
      .orderBy(sreIncidents.severity, sreIncidents.incidentNumber);
    if (!items.length) return "cancelled";
    return email(person.email, await renderOnCallNoticeEmail({
      title: "Incidents waiting for you", message: "Open an incident to acknowledge it.", url: `${emailAppUrl()}/on-call`,
      incidents: items.map((item) => ({ url: buildIncidentUrl(item.id), text: `#${item.number} [${item.severity.toUpperCase()}] ${safeText(item.title, 300) ?? ""}` })),
    }));
  }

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

async function pagePhones(delivery: Delivery, phones: Phone[], incident: { id: string; number: number; title: string; severity: string; projectName: string }, count = 1, tag = incident.id, quiet = false): Promise<SendOutcome> {
  if (!phones.length) return "failed";
  const admins = delivery.kind === "fallback";
  const alert: AlertContent = {
    kind: "incident", event: "paged", projectId: delivery.projectId, targetId: incident.id, title: incident.title,
    body: `${admins ? "Nobody has acknowledged this" : "Needs you now"} in ${incident.projectName}. Severity ${incident.severity.slice(3)}, #${incident.number}`,
    severity: incident.severity,
  };
  const listed = await listPage(delivery.userId!, `on-call:${delivery.id}`, alert);
  const now = new Date();
  // The admins' phones ring once, so theirs may arrive later.
  const sent = await sendToPhones(phones, (phone) => ({ ...buildPushMessage(phone, alert, now, { count, tag, quiet }), ...(admins ? {} : { ttl: RING_TTL_SECONDS }) }), { alertId: listed });
  return sent ? "sent" : "failed";
}

/** The same page once more. Maintenance that began meanwhile, or checks switched off, keep the phone quiet. */
export async function ringAgain(delivery: Delivery, root?: string): Promise<void> {
  const [run] = await db.select({ incidentId: onCallRuns.incidentId }).from(onCallRuns).where(eq(onCallRuns.id, delivery.runId!)).limit(1);
  if (run && !(await pagingHeld(run.incidentId, new Date()))) await sendDelivery(delivery, { pages: [delivery], root });
}

/** Tells the phones of someone who was paged who has the incident now, without a sound. */
export async function sendHandled(page: Delivery, root?: string): Promise<void> {
  const remaining = root ? await phoneGroup(page, root, []) : [];
  if (remaining.length && page.userId) {
    await pagePhones(page, await phonesOf(page, page.userId), remaining[0]!, remaining.length, remaining[0]!.tag, true);
    return;
  }
  const [incident] = await db
    .select({ id: sreIncidents.id, projectId: sreIncidents.projectId, title: sreIncidents.title, status: sreIncidents.status, acknowledgedAt: sreIncidents.acknowledgedAt, byId: sreIncidents.acknowledgedByUserId, by: user.name })
    .from(onCallRuns)
    // Opened again since: that has its own alert, which this one would replace.
    .innerJoin(sreIncidents, and(eq(sreIncidents.id, onCallRuns.incidentId), sql`coalesce(${sreIncidents.reopenedAt}, ${sreIncidents.createdAt}) = ${onCallRuns.openedAt}`))
    .leftJoin(user, eq(user.id, sreIncidents.acknowledgedByUserId))
    .where(eq(onCallRuns.id, page.runId!))
    .limit(1);
  if (!incident || !page.userId) return;
  const outcome = incident.status === "resolved" ? { text: "Resolved", hidden: "It is resolved" }
    : !incident.acknowledgedAt ? { text: "You are no longer needed for this", hidden: "You are no longer needed" }
    : incident.byId === page.userId ? { text: "You have it", hidden: "You have it" }
    : { text: `${incident.by ?? "Someone"} has it`, hidden: "Someone has it" };
  const [original] = root ? await db.execute<{ id: string }>(sql`SELECT r.incident_id AS id FROM on_call_deliveries d
    JOIN on_call_runs r ON r.id = d.run_id WHERE d.id = ${root}::uuid AND d.project_id = ${page.projectId}::uuid`) : [];
  await sendToPhones(await phonesOf(page, page.userId), (phone) => buildHandledMessage(phone, incident, outcome, original?.id));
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

type Notice = { title: string; message: string; url: string; fields?: DetailField[]; sound: "page" | "loud" | "normal"; phoneText?: string };

/** Null when the shift is not theirs any more, for example after cover was added while the mail server was down. */
async function notice(delivery: Delivery, userId: string): Promise<Notice | null> {
  const url = `${emailAppUrl()}/on-call`;
  if (delivery.kind === "test") {
    return { title: "Test page", message: "This is a test. Supercheck will page you at this address when an incident needs you. There is nothing to do.", phoneText: "This is a test. This phone sounds like this when an incident needs you.", url, sound: "page" };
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
    return {
      title: "Your on-call shift changed", message: `You are no longer on call${forSchedule} ${from > now ? `from ${at(from)} ` : ""}until ${at(to)}. Supercheck does not page you for it in that time.`, url,
      fields: [...(name ? [{ title: "Schedule", value: name }] : []), { title: "From", value: at(from) }, { title: "Until", value: at(to) }],
      sound: "normal",
    };
  }
  if (delivery.kind === "upcoming") {
    const planned = delivery.shiftStartsAt;
    const added = planned && planned > now ? onCallAt(rotation, planned) : null;
    const shift = planned
      ? added?.userId === userId && { ...added, startsAt: planned }
      : shiftsBetween(rotation, current?.endsAt ?? now, new Date(now.getTime() + 86_400_000)).find((s) => s.userId === userId);
    if (!shift || (!planned && current?.userId === userId)) return null;
    return { title: planned ? "You have a new on-call shift" : "You are on call soon", message: `You are on call${forSchedule} from ${at(shift.startsAt)}${until(shift)}. If you cannot be, ask someone to cover for you.`, url, fields: fields(shift), sound: "normal" };
  }
  if (current?.userId !== userId) return null;
  const [handedOver] = current.coverId
    ? await db.select({ id: onCallOverrides.id }).from(onCallOverrides)
        .where(and(eq(onCallOverrides.id, current.coverId), sql`${onCallOverrides.createdByUserId} IS DISTINCT FROM ${userId}::uuid`, gt(onCallOverrides.createdAt, new Date(delivery.createdAt.getTime() - HANDED_OVER_MS)))).limit(1)
    : [];
  return { title: "You are on call now", message: `You are on call${forSchedule}${until(current)}. Supercheck pages you when an incident needs someone.`, url, fields: fields(current), sound: handedOver ? "loud" : "normal" };
}
