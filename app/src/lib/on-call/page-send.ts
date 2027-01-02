import { and, eq, gt, inArray, sql } from "drizzle-orm";

import { emailAppUrl, type DetailField } from "@/emails/base-layout";
import { incidentUpdateFields, incidentUpdateHeadline, INCIDENT_EVENT_MESSAGE } from "@/emails/incident-update";
import { onCallDeliveries, onCallOverrides, onCallRuns, onCallSchedules, projects, sreIncidents, sreServices, user } from "@/db/schema";
import { renderIncidentUpdateEmail, renderOnCallNoticeEmail, type RenderedEmail } from "@/lib/email-renderer";
import { EmailService } from "@/lib/email-service";
import { safeText } from "@/lib/mcp/redact";
import { buildHandledMessage, buildOnCallNotice, buildPushMessage, type AlertContent } from "@/lib/mobile/push-copy";
import { listPages, phonesOf, sendToPhones, type Phone } from "@/lib/mobile/push-page";
import { decryptNotificationProviderConfig } from "@/lib/notification-providers/crypto";
import { buildIncidentUrl, sendToProvider } from "@/lib/sre/incident-notifier";
import { listIncidentRunbooks, listRunbooks } from "@/lib/sre/incident-runbooks";
import { getDisplayStatus } from "@/lib/sre/incident-status-display";
import { isPagingWebhook, listPolicyProviders } from "@/lib/sre/notification-policy";
import { db } from "@/utils/db";

import type { Delivery } from "./engine";
import { isUpdate } from "./flapping";
import { loadRotation } from "./load-rotation";
import { pagingHeld } from "./held";
import { groupOf, mayJoin, openAdminMessages, openPages, ownClaim, type Batch, type OpenPage } from "./page-group";
import { canSeeSchedules, pageablePerson } from "./people";
import { onCallAt, shiftsBetween, type Rotation, type Shift } from "./rotation";
import { projectsUsing } from "./schedule-use";
import { isQuestion, questionOpen, runStillNeeded } from "./still-needed";
import { pageNotes } from "./still-working";

/** Its own mail connections, so a burst of other mail never makes a page wait. */
const mail = new EmailService();
/** Below the engine's claim, so nobody else takes a message that is still going out. */
const SEND_TIMEOUT_MS = 90_000;
/** A page a phone could not get in this time is dropped: the next ring is on its way, and an old one must not wake anyone. */
const RING_TTL_SECONDS = 60;
/** Incidents one email names. The rest are counted. */
const MAX_LISTED = 50;
/** Cover arranged this short before the notice is news to the person who got it. */
const HANDED_OVER_MS = 10 * 60_000;

/** "failed" when it never can go out (no such person, address or channel), "cancelled" when nobody needs it any more. Throws when a retry may help. */
export type SendOutcome = "sent" | "failed" | "cancelled";

/** Sends one message. For pages that go out together `batch.pages` holds, afterwards, only those the message was about. */
export const sendDelivery = (delivery: Delivery, batch: Batch = { pages: [delivery] }): Promise<SendOutcome> => inTime(send(delivery, batch));

async function inTime<T>(work: Promise<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("timed out")), SEND_TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function send(delivery: Delivery, batch: Batch): Promise<SendOutcome> {
  const { organizationId, projectId, userId, channelId } = delivery;
  let { runId } = delivery;
  const person = userId ? await (lostAccess(delivery) ? notBanned(userId) : pageablePerson(organizationId, projectId, userId)) : null;
  if (userId && !person) return "failed";
  if (person && isQuestion(delivery)) return ask(delivery, person, batch);
  if (person && delivery.kind === "page" && !isUpdate(delivery)) {
    // Claimed a moment ago, but someone may have acknowledged or passed one on, or its step ended, meanwhile.
    const open = await notHeld(await openPages(delivery, delivery.method === "push" ? groupOf(batch) : undefined, batch.pages), batch.pages);
    batch.pages = batch.pages.filter((page) => open.some((row) => row.id === page.id));
    // What this message says is what sounds, also when it changed since the claim.
    for (const page of batch.pages) page.severity = open.find((row) => row.id === page.id)!.severity;
    const [first] = batch.pages;
    if (!first) return "cancelled";
    if (delivery.method === "push") {
      const phones = await phonesOf(delivery, person.id);
      const joins = mayJoin(batch, open);
      // What it joined was answered or held since the claim, or this one got worse: it sounds. It starts its own group when no other page of this one rings.
      if (batch.joined && !joins) {
        batch.joined = false;
        if (!open.some((row) => row.rings && !batch.pages.some((page) => page.id === row.id))) Object.assign(batch, { root: undefined, first: undefined });
      }
      batch.quiet = joins && !open.some((row) => row.alarm);
      return (await pagePhones(delivery, phones, open, { tag: groupOf(batch), quiet: batch.quiet })) ? "sent" : "failed";
    }
    if (batch.pages.length > 1) return email(person.email, await renderOnCallNoticeEmail(await waitingEmail(delivery, open, { more: batch.joined })));
    runId = first.runId;
  }
  if (person && delivery.kind === "fallback") {
    const push = delivery.method === "push";
    const open = await notHeld(await openAdminMessages(delivery, push ? batch.first : undefined, batch.pages), batch.pages);
    batch.pages = batch.pages.filter((page) => open.some((row) => row.id === page.id));
    for (const page of batch.pages) page.severity = open.find((row) => row.id === page.id)!.severity;
    const [first] = batch.pages;
    if (!first) return "cancelled";
    // What it joined was answered since the claim: it sounds.
    batch.joined = mayJoin(batch, open);
    if (push) return (await pagePhones(delivery, await phonesOf(delivery, person.id), open, { tag: groupOf(batch), quiet: batch.joined, ask: "Nobody has acknowledged this" })) ? "sent" : "failed";
    if (batch.pages.length > 1) return email(person.email, await renderOnCallNoticeEmail(await waitingEmail(delivery, open, { message: "Nobody acknowledged these incidents in time. Open each one to acknowledge it, so the team knows someone is on it." })));
    runId = first.runId;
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
      acknowledgedAt: sreIncidents.acknowledgedAt, createdAt: sreIncidents.createdAt, reopenedAt: sreIncidents.reopenedAt, serviceName: sreServices.name, assigneeName: user.name, projectName: projects.name, position: onCallRuns.position,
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
  const update = isUpdate(delivery);
  // Meanwhile it had to ring: this would cut the alarm off.
  if (update && incident.position > 0) return "cancelled";
  if (person && delivery.method === "push") {
    return (await pagePhones(delivery, await phonesOf(delivery, person.id), [{ ...incident, id: delivery.id, runId, incidentId: incident.id }], { tag: delivery.id, quiet: true, ask: "Failing again" })) ? "sent" : "failed";
  }

  const event = delivery.kind === "fallback" ? ("escalated" as const) : ("paged" as const);
  // User text sent to email and chat: credentials are masked and the length is bounded.
  const title = safeText(incident.title, 300) ?? "";
  const url = buildIncidentUrl(incident.id);
  const unstable = (await pageNotes([incident.id])).get(incident.id);
  if (person && update) {
    return email(person.email, await renderOnCallNoticeEmail({
      title: `Incident #${incident.number} is failing again`, url: `${emailAppUrl()}/incidents`, incidents: [{ url, text: `#${incident.number} [${incident.severity.toUpperCase()}] ${title}` }],
      message: `${unstable ? `${unstable} ` : ""}You acknowledged it a moment ago, so this is only an update. If nobody acknowledges it now, you are paged again within a few minutes.`,
    }));
  }
  const shared = {
    severity: incident.severity,
    statusLabel: getDisplayStatus(incident.status, incident.acknowledgedAt).label,
    serviceName: incident.serviceName ?? undefined,
    assigneeName: incident.assigneeName ?? undefined,
    occurredAt: incident.reopenedAt ?? incident.createdAt,
  };
  const detail = unstable && `${unstable} ${INCIDENT_EVENT_MESSAGE[event]}`;
  const runbooks = await listIncidentRunbooks({ organizationId, projectId }, incident.id);
  if (person) {
    return email(person.email, await renderIncidentUpdateEmail({ event, detail, incidentNumber: incident.number, title, incidentUrl: url, runbooks, ...shared }));
  }
  const channel = channelId ? await pageableChannel(organizationId, projectId, channelId) : null;
  if (!channel) return "failed";
  const { config } = channel;
  const sent = await sendToProvider({ type: channel.type, config }, {
    title: `Incident #${incident.number} needs someone now`,
    text: `[${incident.severity.toUpperCase()}] Incident #${incident.number} needs someone now: ${title}`,
    url,
    event,
    incident: { id: incident.id, number: incident.number, severity: incident.severity, status: incident.status },
    headline: incidentUpdateHeadline(event),
    body: detail ?? INCIDENT_EVENT_MESSAGE[event],
    fields: incidentUpdateFields({ incidentNumber: incident.number, ...shared }),
    occurredAt: shared.occurredAt,
    runbooks,
    email: { title, statusLabel: shared.statusLabel, serviceName: shared.serviceName, assigneeName: shared.assigneeName },
  });
  return sent ? "sent" : "failed";
}

/** The channel, when a page can go to it: on, in this project and not a paging service. Else null. */
export async function pageableChannel(organizationId: string, projectId: string, channelId: string) {
  const [channel] = await listPolicyProviders(organizationId, projectId, [channelId]);
  if (!channel) return null;
  const config = decryptNotificationProviderConfig(channel.config, channel.projectId ?? undefined);
  return isPagingWebhook(channel.type, config as Record<string, unknown>) ? null : { type: channel.type, config };
}

/** Lost with their access, so without an end: the one notice for someone who cannot be paged any more. */
const lostAccess = (delivery: Delivery) => delivery.kind === "removed" && !delivery.shiftEndsAt;

async function notBanned(userId: string) {
  const [person] = await db.select({ id: user.id, email: user.email }).from(user).where(and(eq(user.id, userId), sql`(${user.banned} IS NOT TRUE OR ${user.banExpires} <= now())`)).limit(1);
  return person ?? null;
}

/** "Still working on this?", for every incident of the batch that still has no answer. Its links only open the incident: mail scanners follow links. */
async function ask(delivery: Delivery, person: { id: string; email: string }, batch: Batch): Promise<SendOutcome> {
  const rows = await db.select({
    id: onCallDeliveries.id, runId: onCallRuns.id, incidentId: sreIncidents.id, number: sreIncidents.incidentNumber, title: sreIncidents.title, severity: sreIncidents.severity, projectName: projects.name, steps: onCallRuns.steps,
  }).from(onCallDeliveries).innerJoin(onCallRuns, eq(onCallRuns.id, onCallDeliveries.runId)).innerJoin(sreIncidents, eq(sreIncidents.id, onCallRuns.incidentId)).innerJoin(projects, eq(projects.id, sreIncidents.projectId))
    .where(and(inArray(onCallDeliveries.id, batch.pages.map((page) => page.id)), eq(sreIncidents.projectId, delivery.projectId), questionOpen(sql`${onCallDeliveries.runId}`)))
    .orderBy(sreIncidents.severity, sreIncidents.incidentNumber);
  batch.pages = rows.map((row) => batch.pages.find((page) => page.id === row.id)!);
  const [first] = rows;
  if (!first) return "cancelled";
  const wait = Math.min(...rows.map((row) => row.steps[0]!.waitMinutes));
  const within = `within ${wait} ${wait === 1 ? "minute" : "minutes"}`;
  if (delivery.method === "push") {
    return (await pagePhones(delivery, await phonesOf(delivery, person.id), rows, { tag: batch.pages[0]!.id, question: { within, ttl: wait * 60 } })) ? "sent" : "failed";
  }
  const one = rows.length === 1;
  return email(person.email, await renderOnCallNoticeEmail({
    title: one ? `Still working on incident #${first.number}?` : `Still working on these ${rows.length} incidents?`,
    message: `You acknowledged ${one ? "this incident and it is" : "these incidents and they are"} still open. Open ${one ? "it" : "each one"} and choose "Still on it" ${within}. Without an answer Supercheck starts paging again.`,
    url: one ? buildIncidentUrl(first.incidentId) : `${emailAppUrl()}/incidents`, action: one ? "Open incident" : "Open incidents",
    incidents: rows.slice(0, MAX_LISTED).map((row) => ({ url: buildIncidentUrl(row.incidentId), text: `#${row.number} [${row.severity.toUpperCase()}] ${safeText(row.title, 300) ?? ""}` })),
    more: Math.max(rows.length - MAX_LISTED, 0),
  }));
}

type Shown = Omit<OpenPage, "rings" | "soundedAs" | "alarm">;

/** One notification for these pages, about the most severe one. False when no phone can get it. */
async function pagePhones(to: Delivery, phones: Phone[], pages: Shown[], { tag, quiet = false, ask, question }: { tag: string; quiet?: boolean; /** Replaces "Needs you now" in a message that is sent once. */ ask?: string; /** "Still working on this?". Seconds a phone may get it late. */ question?: { within: string; ttl: number } }): Promise<boolean> {
  if (!phones.length) return false;
  // The first one is what the notification is about.
  const unstable = question ? new Map<string, string>() : await pageNotes([pages[0]!.incidentId]);
  const about = (page: Shown): AlertContent => ({
    kind: "incident", event: "paged", projectId: to.projectId, targetId: page.incidentId, title: page.title,
    body: question ? `Still working on this? Answer ${question.within}, or paging starts again. #${page.number} in ${page.projectName}` : `${ask ?? "Needs you now"} in ${page.projectName}. ${page.severity.toUpperCase()}, #${page.number}${unstable.has(page.incidentId) ? `. ${unstable.get(page.incidentId)}` : ""}`,
    severity: page.severity,
  });
  const alertIds = await listPages(to.userId!, pages.map((page) => ({ key: `on-call:${page.id}`, alert: about(page) })));
  // It may have had to ring meanwhile, and nothing quiet follows an alarm.
  if (isUpdate(to) && !(await db.select({ id: onCallDeliveries.id }).from(onCallDeliveries).where(ownClaim(to))).length) return false;
  const now = new Date();
  const group = { runId: pages[0]!.runId, count: new Set(pages.map((page) => page.incidentId)).size, tag, quiet, question: Boolean(question) };
  // The admins' phones ring once, so theirs may arrive later. A quiet one wakes nobody.
  return sendToPhones(phones, (phone) => ({ ...buildPushMessage(phone, about(pages[0]!), now, group), ...(question ? { ttl: question.ttl } : ask || quiet ? {} : { ttl: RING_TTL_SECONDS }) }), { alertIds });
}

/** Several incidents in one email: those that came while the first was new, or that opened together. */
async function waitingEmail(scope: Pick<Delivery, "organizationId" | "projectId">, open: OpenPage[], { more, message = "Open each one to acknowledge it. Until then Supercheck keeps paging." }: { more?: boolean; message?: string }) {
  const rows = [...new Map(open.map((row) => [row.incidentId, row])).values()];
  const listed = rows.slice(0, MAX_LISTED);
  const unstable = await pageNotes(listed.map((row) => row.incidentId));
  const runbooks = await listRunbooks(scope, listed.map((row) => row.incidentId));
  const title = `${rows.length} ${more ? "more incidents need" : "incidents need"} someone now`;
  return {
    title, message, url: `${emailAppUrl()}/incidents`,
    incidents: listed.map((row) => ({ url: buildIncidentUrl(row.incidentId), runbooks: runbooks.get(row.incidentId), text: `#${row.number} [${row.severity.toUpperCase()}] ${safeText(row.title, 300) ?? ""}${unstable.has(row.incidentId) ? `. ${unstable.get(row.incidentId)}` : ""}` })),
    more: Math.max(rows.length - MAX_LISTED, 0),
  };
}

/** The same page once more, for every incident of its group. Maintenance that began meanwhile, or checks switched off, keep an incident out of it. */
export const ringAgain = (page: Delivery, root: string): Promise<void> => inTime(ring(page, root));

/** Without the incidents that maintenance holds now. The pages being sent themselves were checked before. */
async function notHeld(pages: OpenPage[], sending: Delivery[] = []): Promise<OpenPage[]> {
  const now = new Date();
  const open: OpenPage[] = [];
  for (const row of pages) if (sending.some((page) => page.id === row.id) || !(await pagingHeld(row.incidentId, now))) open.push(row);
  return open;
}

async function ring(page: Delivery, root: string): Promise<void> {
  const person = page.userId && (await pageablePerson(page.organizationId, page.projectId, page.userId));
  if (!person) return;
  const open = await notHeld(await openPages(page, root));
  if (!open.some((row) => row.rings)) return;
  await pagePhones(page, await phonesOf(page, person.id), open, { tag: root });
}

/** Tells the phones of someone who was paged who has the incident now, without a sound. While others of its group wait, the notification shows those instead. */
export async function sendHandled(page: Delivery, root: string): Promise<void> {
  if (!page.userId) return;
  const left = page.kind === "page" ? await openPages(page, root) : [];
  if (left.length) return void (await pagePhones(page, await phonesOf(page, page.userId), left, { tag: root, quiet: true }));
  const [incident] = await db
    .select({ id: sreIncidents.id, projectId: sreIncidents.projectId, title: sreIncidents.title, status: sreIncidents.status, acknowledgedAt: sreIncidents.acknowledgedAt, byId: sreIncidents.acknowledgedByUserId, by: user.name, current: sql<boolean>`coalesce(${sreIncidents.reopenedAt}, ${sreIncidents.createdAt}) = ${onCallRuns.openedAt}` })
    .from(onCallRuns)
    .innerJoin(sreIncidents, eq(sreIncidents.id, onCallRuns.incidentId))
    .leftJoin(user, eq(user.id, sreIncidents.acknowledgedByUserId))
    .where(eq(onCallRuns.id, page.runId!))
    .limit(1);
  if (!incident) return;
  const outcome = !incident.current ? { text: "This one is over. It opened again since", hidden: "This one is over" }
    : incident.status === "resolved" ? { text: "Resolved", hidden: "It is resolved" }
    : !incident.acknowledgedAt && isQuestion(page) ? { text: "Paging starts again", hidden: "Paging starts again" }
    : !incident.acknowledgedAt ? { text: "You are no longer needed for this", hidden: "You are no longer needed" }
    : incident.byId === page.userId ? { text: "You have it", hidden: "You have it" }
    : { text: `${incident.by ?? "Someone"} has it`, hidden: "Someone has it" };
  await sendToPhones(await phonesOf(page, page.userId), (phone) => buildHandledMessage(phone, incident, outcome, root));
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
    return {
      title: "Test page: on-call works", message: "This is a test. Nothing is broken, and there is nothing to acknowledge. A real page says what broke. Open it and select Acknowledge to say you have it, and the paging stops.",
      phoneText: "Nothing is broken. A real page keeps ringing until you acknowledge it or the next person is paged.", url, sound: "page",
    };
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
  // Per project, as pages are: who follows can be someone one of the projects cannot page, and then this person goes on there.
  const paged = usedBy.length > 1
    ? await Promise.all(usedBy.map(async (project) => ({ name: project.name, rotation: await loadRotation({ organizationId: delivery.organizationId, projectId: project.id }, delivery.scheduleId!, now) })))
    : [{ name: usedBy[0]!.name, rotation }];
  const offEverywhere = (shift: Shift) => {
    const from = shift.startsAt > now ? shift.startsAt : now;
    // Off for one project, they can be back on for another: go on until none of them pages this person.
    for (let end = from; end.getTime() < from.getTime() + 30 * 86_400_000; ) {
      const ends = [rotation, ...paged.map((one) => one.rotation)].flatMap((one) => {
        const own = one && onCallAt(one, end);
        return own && own.userId === shift.userId ? [offAt(one, own)] : [];
      });
      if (!ends.length) return end;
      if (ends.includes(null)) return null;
      end = new Date(Math.max(...ends.map(Number)));
    }
    return null;
  };
  const until = (shift: Shift) => { const end = offEverywhere(shift); return end ? ` until ${at(end)}` : ""; };
  const current = onCallAt(rotation, now);
  const fields = (shift: Shift) => {
    const end = offEverywhere(shift);
    return [
      ...(name ? [{ title: "Schedule", value: name }] : []),
      { title: "Starts", value: at(shift.startsAt) },
      ...(end ? [{ title: "Ends", value: at(end) }] : []),
    ];
  };
  if (lostAccess(delivery)) {
    // They have access again, so the timer tells them what is theirs.
    if (!rotation.unavailable?.has(userId)) return null;
    const known = await canSeeSchedules(delivery.organizationId, userId);
    return { title: "You are no longer on call", message: `Your access changed, so you are no longer on call for ${(known && name) || "one of your schedules"}. Supercheck does not page you for it any more.`, url, fields: known && name ? [{ title: "Schedule", value: name }] : [], sound: "normal" };
  }
  if (delivery.kind === "removed") {
    const { shiftStartsAt: from, shiftEndsAt } = delivery;
    if (!from || !shiftEndsAt || shiftEndsAt <= now) return null;
    // Their own turn or other cover may follow within that time: it ends there. Given back meanwhile: nothing to tell.
    const start = from > now ? from : now;
    // Someone who covers only some of the projects leaves them on call for the others.
    const back = [rotation, ...paged.map((one) => one.rotation)].flatMap((one) => (one && shiftsBetween(one, start, shiftEndsAt).find((s) => s.userId === userId)?.startsAt) ?? []);
    const to = new Date(Math.min(shiftEndsAt.getTime(), ...back.map(Number)));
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
  // A shift for some of the projects only, after someone else lost access to them.
  if (delivery.kind === "shift" && delivery.shiftStartsAt) {
    // Their time can end at another moment in each project.
    const ends = new Map<string, string[]>();
    for (const project of paged) {
      const shift = project.rotation && onCallAt(project.rotation, now);
      if (!project.rotation || shift?.userId !== userId) continue;
      const end = offAt(project.rotation, shift);
      const until = end ? ` until ${at(end)}` : "";
      ends.set(until, [...(ends.get(until) ?? []), safeText(project.name, 100) ?? ""]);
    }
    if (!ends.size) return null;
    const places = [...ends].map(([until, names]) => names.join(", ") + until).join("; ");
    return {
      title: "You are on call now", message: `You are on call${forSchedule} in ${places}, because the person whose turn it is cannot be paged there. Supercheck pages you when an incident needs someone.`, url,
      fields: [...(name ? [{ title: "Schedule", value: name }] : []), { title: "Projects", value: places }], sound: "normal",
    };
  }
  if (current?.userId !== userId) return null;
  const [handedOver] = current.coverId
    ? await db.select({ id: onCallOverrides.id }).from(onCallOverrides)
        .where(and(eq(onCallOverrides.id, current.coverId), sql`${onCallOverrides.createdByUserId} IS DISTINCT FROM ${userId}::uuid`, gt(onCallOverrides.createdAt, new Date(delivery.createdAt.getTime() - HANDED_OVER_MS)))).limit(1)
    : [];
  return { title: "You are on call now", message: `You are on call${forSchedule}${until(current)}. Supercheck pages you when an incident needs someone.`, url, fields: fields(current), sound: handedOver ? "loud" : "normal" };
}
