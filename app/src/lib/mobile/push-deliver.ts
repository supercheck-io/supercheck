import { randomUUID } from "node:crypto";
import { and, eq, gt, gte, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";

import { member, mobileAlerts, mobileDeliveries, mobileDevices, onCallDeliveries, projects, session, sreIncidents, user } from "@/db/schema";
import { isIncidentPagingSuppressed } from "@/lib/maintenance/predicate";
import { incidentsToPage, stepStillRuns } from "@/lib/on-call/still-needed";
import { alertLine, buildOnCallNotice, buildPushMessage, deviceWants, isUrgent, type AlertContent, type AlertDevice } from "@/lib/mobile/push-copy";
import { getPushReceipts, MESSAGES_PER_REQUEST, pushTokenHash, sendPushMessages, UNREACHABLE } from "@/lib/mobile/push-client";
import { checkPermissionWithContext, resolveProjectPermissionContext } from "@/lib/rbac/middleware";
import { reportProblem } from "@/lib/sentry-lazy";
import { db } from "@/utils/db";

/** An incident event as it waits in the queue: ids only, no text and no push tokens. */
export type IncidentPush = {
  /** Unique per event, so a retried job finds the alerts of its first attempt. */
  eventId: string;
  incidentId: string;
  organizationId: string;
  projectId: string;
  event: string;
  reopenedAt?: string | null;
  actorUserId?: string | null;
  assigneeUserId?: string | null;
  commanderUserId?: string | null;
  escalatedToUserIds?: string[];
};

/** Which phone a ticket went to, for the receipt check later. */
export type SentTicket = { ticketId: string; deviceId: string; tokenHash: string; /** Set for an on-call test or shift notice, which has no row in the Alerts list. */ onCallId?: string };

/** A notice about the phone itself: nothing to acknowledge or open. */
const NO_TARGET = { categoryId: undefined };

type Recipient = { userId: string; devices: AlertDevice[] };

/** People with a signed-in phone who may see this kind of thing in the project. */
export async function findRecipients(
  scope: { organizationId: string; projectId: string },
  resource: "sre_incident" | "monitor" | "job",
  onlyUserIds?: string[],
  now = new Date(),
): Promise<Recipient[]> {
  if (onlyUserIds && onlyUserIds.length === 0) return [];
  const rows = await db
    .select({ device: mobileDevices })
    .from(mobileDevices)
    .innerJoin(session, and(eq(session.id, mobileDevices.sessionId), gt(session.expiresAt, now)))
    .innerJoin(user, eq(user.id, mobileDevices.userId))
    .innerJoin(member, and(eq(member.userId, mobileDevices.userId), eq(member.organizationId, scope.organizationId)))
    .where(and(onlyUserIds ? inArray(mobileDevices.userId, onlyUserIds) : undefined, sql`coalesce(${user.banned}, false) = false`));
  const devices = new Map<string, AlertDevice[]>();
  for (const { device } of rows) devices.set(device.userId, [...(devices.get(device.userId) ?? []), device]);
  const recipients: Recipient[] = [];
  for (const [userId, own] of devices) {
    // Real membership only: a super admin is not told about every customer's incidents.
    const context = await resolveProjectPermissionContext(userId, scope.projectId, { requireMembership: true });
    if (context && !context.orgPendingDeletion && context.organizationId === scope.organizationId && checkPermissionWithContext(resource, "view", context)) {
      const canAcknowledge = checkPermissionWithContext("sre_incident", "update", context);
      recipients.push({ userId, devices: own.map((device) => ({ ...device, canAcknowledge })) });
    }
  }
  return recipients;
}

/** List once per person, claim independently per phone and Expo request. */
export async function deliverAlert(alert: AlertContent, dedupeKey: string, recipients: Recipient[], ring: boolean, now = new Date(), prepareOnly = false, stillCurrent?: () => Promise<boolean>): Promise<SentTicket[]> {
  if (!recipients.length) return [];
  const listed = { ...alert, title: alertLine(alert.title, 200), body: alertLine(alert.body, 500) };
  const targets = await db.transaction(async tx => {
    await tx
      .insert(mobileAlerts)
      .values(recipients.map(({ userId }) => ({ ...listed, userId, dedupeKey })))
      .onConflictDoNothing({ target: [mobileAlerts.userId, mobileAlerts.dedupeKey] });
    if (!ring) return [];
    const waiting = await tx
      .select({ id: mobileAlerts.id, userId: mobileAlerts.userId })
      .from(mobileAlerts)
      .where(and(eq(mobileAlerts.dedupeKey, dedupeKey), inArray(mobileAlerts.userId, recipients.map((row) => row.userId))));
    const alertByUser = new Map(waiting.map((row) => [row.userId, row.id]));
    const phones = recipients.flatMap(({ userId, devices }) => {
      const alertId = alertByUser.get(userId);
      if (!alertId) return [];
      return devices.flatMap((device) => {
        const { pushToken } = device;
        if (!pushToken || !deviceWants(device, alert)) return [];
        return [{ alertId, deviceId: device.id, pushToken, message: buildPushMessage({ ...device, pushToken }, listed, now) }];
      });
    });
    if (!phones.length) return [];

    // Register every batch before sending the first, including phones a crash would otherwise strand.
    await tx.insert(mobileDeliveries).values(phones.map(({ alertId, deviceId }) => ({ alertId, deviceId }))).onConflictDoNothing();
    return phones;
  });
  if (prepareOnly) return [];
  const sent: SentTicket[] = [];
  for (let at = 0; at < targets.length; at += MESSAGES_PER_REQUEST) {
    const batch = targets.slice(at, at + MESSAGES_PER_REQUEST);
    const claim = randomUUID();
    const claimed = await db.update(mobileDeliveries)
      .set({ claim, leaseUntil: sql`now() + interval '1 minute'` })
      .where(and(
        inArray(mobileDeliveries.alertId, batch.map(row => row.alertId)),
        inArray(mobileDeliveries.deviceId, batch.map(row => row.deviceId)),
        isNull(mobileDeliveries.sentAt),
        or(isNull(mobileDeliveries.leaseUntil), sql`${mobileDeliveries.leaseUntil} <= now()`),
      )).returning({ deviceId: mobileDeliveries.deviceId });
    const owned = batch.filter(row => claimed.some(phone => phone.deviceId === row.deviceId));
    if (!owned.length) continue;
    const mine = and(eq(mobileDeliveries.claim, claim), inArray(mobileDeliveries.deviceId, owned.map(row => row.deviceId)));
    try {
      if (stillCurrent && !(await stillCurrent())) {
        await db.delete(mobileDeliveries).where(mine);
        break;
      }
      const tickets = await sendPushMessages(owned.map(target => target.message));
      const gone: SentTicket[] = [];
      const reached: string[] = [];
      const failures = new Set<string>();
      const accepted: SentTicket[] = [];
      owned.forEach((target, i) => {
        const ticket = tickets[i];
        const phone = { deviceId: target.deviceId, tokenHash: pushTokenHash(target.pushToken) };
        if (!ticket.ok) {
          if (ticket.gone) gone.push({ ticketId: "", ...phone });
          else failures.add(ticket.code);
          return;
        }
        reached.push(target.alertId);
        accepted.push({ ticketId: ticket.id, ...phone });
      });
      if (accepted.length) {
        // Save the entire Expo response in one statement, fenced by this batch's lease.
        const values = accepted.map(row => sql`(${row.deviceId}::uuid, ${row.ticketId}::text, ${row.tokenHash}::text)`);
        await db.execute(sql`update ${mobileDeliveries} as d
          set sent_at = ${now.toISOString()}::timestamptz, ticket_id = t.ticket, token_hash = t.hash, claim = null, lease_until = null
          from (values ${sql.join(values, sql`, `)}) as t(device, ticket, hash)
          where d.device_id = t.device and d.claim = ${claim}::uuid`);
        sent.push(...accepted);
        await db.update(mobileAlerts).set({ pushedAt: now }).where(inArray(mobileAlerts.id, reached));
        await db.update(mobileDevices).set({ lastPushAt: now }).where(inArray(mobileDevices.id, accepted.map(row => row.deviceId)));
      }
      await forgetTokens(gone);
      if (failures.size) console.warn("Some mobile alerts were refused by the push service:", [...failures].join(", "));
      if (failures.has(UNREACHABLE)) throw new Error("Some phones were not reached");
    } finally {
      // Failed requests can retry immediately. A dead worker leaves only a short lease.
      await db.update(mobileDeliveries).set({ claim: null, leaseUntil: null }).where(mine);
    }
  }
  return sent;
}

/** Drops push tokens that no longer reach a phone, unless the phone has registered a new one since. */
export async function forgetTokens(phones: SentTicket[]) {
  if (!phones.length) return;
  const rows = await db
    .select({ id: mobileDevices.id, pushToken: mobileDevices.pushToken })
    .from(mobileDevices)
    .where(and(inArray(mobileDevices.id, phones.map((phone) => phone.deviceId)), isNotNull(mobileDevices.pushToken)));
  for (const { id, pushToken } of rows) {
    if (pushToken && phones.some((phone) => phone.deviceId === id && phone.tokenHash === pushTokenHash(pushToken))) {
      await db.update(mobileDevices).set({ pushToken: null }).where(and(eq(mobileDevices.id, id), eq(mobileDevices.pushToken, pushToken)));
    }
  }
}

/** Apple and Google answer later than Expo: a phone they no longer know stops getting alerts. */
export async function checkReceipts(tickets: SentTicket[]) {
  const receipts = await getPushReceipts(tickets.map((ticket) => ticket.ticketId));
  const failures = new Set<string>();
  const gone = tickets.filter((ticket) => {
    const receipt = receipts.get(ticket.ticketId);
    if (!receipt || receipt.ok) return false;
    if (!receipt.gone) failures.add(receipt.code);
    return receipt.gone;
  });
  await forgetTokens(gone);
  if (failures.size) {
    console.warn("Some mobile alerts were not delivered:", [...failures].join(", "));
    // A wrong push certificate looks like this: every page looks sent and no phone rings.
    reportProblem("Mobile alerts were not delivered", ["mobile-push-undelivered", ...[...failures].sort()], { codes: [...failures].sort().join(", ") });
  }
  await markUndelivered(tickets, new Set([...receipts].flatMap(([id, receipt]) => (receipt.ok ? [] : [id]))));
  return [...receipts.keys()];
}

/** The page log must not say "sent" for a page or notice that reached none of the person's phones. */
async function markUndelivered(tickets: SentTicket[], failed: Set<string>) {
  if (!failed.size) return;
  const notices = Map.groupBy(tickets.filter((ticket) => ticket.onCallId), (ticket) => ticket.onCallId!);
  const lost = [...notices].flatMap(([id, sent]) => (sent.every((ticket) => failed.has(ticket.ticketId)) ? [id] : []));
  // shortcut: phones checked in different rounds are not added up, then the page stays "sent"; only the last ring is judged, so a page whose earlier rings arrived can still show as "failed"; keep each receipt's result when that matters.
  const pages = await db.select({ key: mobileAlerts.dedupeKey }).from(mobileDeliveries)
    .innerJoin(mobileAlerts, eq(mobileAlerts.id, mobileDeliveries.alertId))
    .where(sql`${mobileAlerts.dedupeKey} LIKE 'on-call:%' AND ${mobileDeliveries.alertId} IN (SELECT f.alert_id FROM mobile_deliveries f WHERE ${inArray(sql`f.ticket_id`, [...failed])})`)
    .groupBy(mobileAlerts.id, mobileAlerts.dedupeKey)
    .having(sql`bool_and(coalesce(${inArray(mobileDeliveries.ticketId, [...failed])}, false))`);
  lost.push(...pages.map((row) => row.key.slice("on-call:".length)));
  if (lost.length) await db.update(onCallDeliveries).set({ status: "failed" }).where(and(inArray(onCallDeliveries.id, lost), eq(onCallDeliveries.method, "push"), eq(onCallDeliveries.status, "sent")));
}

const EVENT_BODY: Record<string, string> = {
  created: "New incident",
  reopened: "Failing again",
  unacknowledged: "Still waiting for someone to acknowledge it",
  escalated: "Escalated to you: nobody has acknowledged it",
  assigned: "Assigned to you",
  commander_set: "You are leading this incident",
  severity_changed: "Severity raised",
  acknowledged: "Acknowledged",
  resolved: "Resolved",
  recovered: "Checks are passing again",
  ai_finding: "Copilot has a finding",
};
/** Shown in the Alerts list only: good news and progress never ring. */
const LISTED_ONLY = new Set(["acknowledged", "resolved", "recovered", "ai_finding"]);

/**
 * On-call pages someone for this incident, or will within seconds: everyone else gets a normal alert. `people` have
 * a phone that rings now or is about to, or were told without an alarm; another alert for the same incident would cut that alarm off.
 */
async function onCallPaging(incidentId: string): Promise<{ active: boolean; people: Set<string> }> {
  const [row] = await db.execute<{ active: boolean; people: string[] | null }>(sql`
    SELECT EXISTS (SELECT 1 FROM on_call_runs r WHERE r.incident_id = i0.id AND r.opened_at = coalesce(i0.reopened_at, i0.created_at) AND r.status = 'paging' AND r.next_step_at > now() - interval '5 minutes')
        OR EXISTS (SELECT 1 ${incidentsToPage()} AND i.id = i0.id) AS active,
      (SELECT array_agg(DISTINCT d.user_id::text) FROM on_call_runs r JOIN on_call_deliveries d ON d.run_id = r.id
        WHERE r.incident_id = i0.id AND r.opened_at = coalesce(i0.reopened_at, i0.created_at) AND d.method = 'push'
          AND ((d.status = 'pending' AND d.kind = 'fallback') OR (d.kind = 'page' AND d.position IS NULL AND d.status IN ('pending', 'sent')) OR (${stepStillRuns} AND (d.status = 'pending' OR d.ring_at < 'infinity')))) AS people
    FROM sre_incidents i0 WHERE i0.id = ${incidentId}::uuid`);
  return { active: Boolean(row?.active), people: new Set(row?.people ?? []) };
}

/** Sends one incident event to the people it concerns, by the incident's state now, not when it was queued. */
export async function deliverIncidentPush(push: IncidentPush, now = new Date(), prepareOnly = false, retryUserId?: string): Promise<SentTicket[]> {
  if (!(push.event in EVENT_BODY)) return [];
  const readIncident = () => db
    .select({
      createdAt: sreIncidents.createdAt,
      reopenedAt: sreIncidents.reopenedAt,
      stoppedAt: sreIncidents.renotifyStoppedAt,
      assignee: sreIncidents.assigneeUserId,
      commander: sreIncidents.commanderUserId,
      number: sreIncidents.incidentNumber,
      title: sreIncidents.title,
      severity: sreIncidents.severity,
      status: sreIncidents.status,
      acknowledgedAt: sreIncidents.acknowledgedAt,
      projectName: projects.name,
    })
    .from(sreIncidents)
    .innerJoin(projects, eq(projects.id, sreIncidents.projectId))
    .where(and(eq(sreIncidents.id, push.incidentId), eq(sreIncidents.organizationId, push.organizationId), eq(sreIncidents.projectId, push.projectId)))
    .limit(1);
  const [incident] = await readIncident();
  if (!incident) return [];
  const period = incident.reopenedAt?.toISOString() ?? null;
  const page = /^(opened|\d{4}-.+):\d+$/.exec(push.eventId);
  if (page && (page[1] === "opened" ? period !== null : Date.parse(page[1]) !== incident.reopenedAt?.getTime())) return [];
  if (push.reopenedAt !== undefined && push.reopenedAt !== period) return [];
  if (push.event === "created" && period) return [];
  const relevant = (row: typeof incident) =>
    (row.reopenedAt?.toISOString() ?? null) === period &&
    (push.event !== "assigned" || row.assignee === push.assigneeUserId) &&
    (push.event !== "commander_set" || row.commander === push.commanderUserId);
  if (!relevant(incident)) return [];
  const active = (row: typeof incident) => relevant(row) && row.status !== "resolved" && !row.acknowledgedAt && !row.stoppedAt;
  if (push.event === "severity_changed" && !isUrgent(incident.severity)) return [];

  const only = push.event === "assigned" ? [push.assigneeUserId]
    : push.event === "commander_set" ? [push.commanderUserId]
    : push.event === "escalated" ? (push.escalatedToUserIds ?? [])
    : undefined;
  let recipients = (await findRecipients(push, "sre_incident", retryUserId ? [retryUserId] : only?.filter((id): id is string => Boolean(id)), now)).filter(
    (recipient) => recipient.userId !== push.actorUserId,
  );
  // Raised to SEV1 or SEV2: news to everyone not yet told at that level. A milder alert may have arrived without a sound.
  // A reminder: it would replace the alarm on a phone that has just been paged, and cut it off.
  const dedupeKey = push.event === "created" ? `incident:${push.incidentId}:created`
    : `incident:${push.incidentId}:${push.event}:${push.event === "reopened" ? period : push.eventId}`;
  const alreadyTold = push.event === "severity_changed"
      // Since the last reopening only: what was said about an earlier outage is not news about this one.
      ? and(isNotNull(mobileAlerts.pushedAt), inArray(mobileAlerts.severity, ["sev1", "sev2"]), incident.reopenedAt ? gte(mobileAlerts.createdAt, incident.reopenedAt) : undefined)
    : push.event === "unacknowledged" ? and(eq(mobileAlerts.event, "escalated"), gt(mobileAlerts.createdAt, new Date(now.getTime() - 60_000)))
    : undefined;
  if (alreadyTold && recipients.length) {
    const told = await db
      .select({ userId: mobileAlerts.userId })
      .from(mobileAlerts)
      .where(and(
        eq(mobileAlerts.projectId, push.projectId),
        eq(mobileAlerts.targetId, push.incidentId),
        sql`${mobileAlerts.dedupeKey} <> ${dedupeKey}`,
        alreadyTold,
        inArray(mobileAlerts.userId, recipients.map((row) => row.userId)),
      ));
    const already = new Set(told.map((row) => row.userId));
    recipients = recipients.filter((row) => !already.has(row.userId));
  }
  if (!recipients.length) return [];

  const ring = !LISTED_ONLY.has(push.event) && active(incident) && !(await isIncidentPagingSuppressed(push.incidentId, now));
  const onCall = ring ? await onCallPaging(push.incidentId) : { active: false, people: new Set<string>() };
  const alert: AlertContent = {
    kind: "incident",
    event: push.event,
    projectId: push.projectId,
    targetId: push.incidentId,
    title: incident.title,
    body: `${EVENT_BODY[push.event]} in ${incident.projectName}. ${incident.severity.toUpperCase()}, #${incident.number}`,
    severity: incident.severity,
    // Not for something meant for this one person, such as an incident assigned to them.
    calm: onCall.active && !only,
    opening: (incident.reopenedAt ?? incident.createdAt).toISOString(),
  };
  await deliverAlert(alert, dedupeKey, recipients.filter((row) => onCall.people.has(row.userId)), false, now);
  return deliverAlert(
    alert,
    dedupeKey,
    recipients.filter((row) => !onCall.people.has(row.userId)),
    ring,
    now,
    prepareOnly,
    async () => {
      const [current] = await readIncident();
      return Boolean(current && active(current));
    },
  );
}

/** Tells phones that their sign-in is about to end: afterwards no alert reaches them, and nobody would notice. */
export async function sendSignOutWarnings(phones: { device: AlertDevice & { pushToken: string }; expiresAt: Date }[], now = new Date()): Promise<SentTicket[]> {
  if (!phones.length) return [];
  const tickets = await sendPushMessages(phones.map(({ device, expiresAt }) => {
    const days = Math.max(1, Math.round((expiresAt.getTime() - now.getTime()) / 86_400_000));
    const message = buildPushMessage(
      { ...device, hideDetails: false },
      { kind: "incident", event: "sign_out", projectId: "", targetId: "", title: "Open Supercheck to keep getting alerts", body: `This phone is signed out in ${days} ${days === 1 ? "day" : "days"} unless you open the app.`, severity: null },
      now,
    );
    return { ...message, ...NO_TARGET, data: { kind: "notice" }, collapseId: "sign-out", tag: "sign-out", threadId: "sign-out" };
  }));
  const sent: SentTicket[] = [];
  const gone: SentTicket[] = [];
  phones.forEach(({ device }, i) => {
    const ticket = tickets[i];
    const phone = { deviceId: device.id, tokenHash: pushTokenHash(device.pushToken) };
    if (ticket.ok) sent.push({ ticketId: ticket.id, ...phone });
    else if (ticket.gone) gone.push({ ticketId: "", ...phone });
    else console.warn("A mobile sign-out warning was refused by the push service:", ticket.code);
  });
  if (sent.length) await db.update(mobileDevices).set({ signOutWarnedAt: now }).where(inArray(mobileDevices.id, sent.map((row) => row.deviceId)));
  await forgetTokens(gone);
  return sent;
}

/** A test alert to one phone, sent as an urgent one so the person hears what an outage sounds like. `alarm`: as an on-call page, with its long sound. */
export async function sendTestPush(device: AlertDevice & { pushToken: string }, now = new Date(), alarm = false): Promise<SentTicket | "gone" | "failed"> {
  const message = buildPushMessage(
    { ...device, hideDetails: false },
    { kind: "incident", event: "test", projectId: "", targetId: "", title: "Test alert", body: "This is how Supercheck reaches you when something breaks.", severity: "sev1" },
    now,
  );
  const [ticket] = await sendPushMessages([alarm
    ? buildOnCallNotice(device, { id: "test", projectId: "", title: "Test of the on-call alarm", body: "This is how a page sounds while you are on call. There is nothing to do.", sound: "page" }, now)
    : { ...message, ...NO_TARGET, data: { kind: "test" }, collapseId: "test", tag: "test", threadId: "test" }]);
  const phone = { deviceId: device.id, tokenHash: pushTokenHash(device.pushToken) };
  if (ticket.ok) {
    await db.update(mobileDevices).set({ lastPushAt: now }).where(eq(mobileDevices.id, device.id));
    return { ticketId: ticket.id, ...phone };
  }
  if (ticket.gone) {
    await forgetTokens([{ ticketId: "", ...phone }]);
    return "gone";
  }
  console.warn("A mobile test alert was refused by the push service:", ticket.code);
  return "failed";
}
