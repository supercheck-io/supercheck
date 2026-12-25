import { and, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";

import { member, mobileAlerts, mobileDevices, projects, session, sreIncidents, user } from "@/db/schema";
import { isIncidentPagingSuppressed } from "@/lib/maintenance/predicate";
import { alertLine, buildPushMessage, deviceWants, isUrgent, type AlertContent, type AlertDevice } from "@/lib/mobile/push-copy";
import { getPushReceipts, pushTokenHash, sendPushMessages, UNREACHABLE } from "@/lib/mobile/push-client";
import { checkPermissionWithContext, resolveProjectPermissionContext } from "@/lib/rbac/middleware";
import { db } from "@/utils/db";

/** An incident event as it waits in the queue: ids only, no text and no push tokens. */
export type IncidentPush = {
  /** Unique per event, so a retried job finds the alerts of its first attempt. */
  eventId: string;
  incidentId: string;
  organizationId: string;
  projectId: string;
  event: string;
  actorUserId?: string | null;
  assigneeUserId?: string | null;
  commanderUserId?: string | null;
  escalatedToUserIds?: string[];
};

/** Which phone a ticket went to, for the receipt check later. */
export type SentTicket = { ticketId: string; deviceId: string; tokenHash: string };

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
      recipients.push({ userId, devices: own });
    }
  }
  return recipients;
}

/**
 * Lists the alert for each person and sends it to their phones. Safe to run again after a failure: a person whose
 * alert was already handed over is skipped, and a phone that gets it twice shows it once.
 */
export async function deliverAlert(alert: AlertContent, dedupeKey: string, recipients: Recipient[], ring: boolean, now = new Date()): Promise<SentTicket[]> {
  if (!recipients.length) return [];
  const listed = { ...alert, title: alertLine(alert.title, 200), body: alertLine(alert.body, 500) };
  await db
    .insert(mobileAlerts)
    .values(recipients.map(({ userId }) => ({ ...listed, userId, dedupeKey })))
    .onConflictDoNothing({ target: [mobileAlerts.userId, mobileAlerts.dedupeKey] });
  if (!ring) return [];
  const waiting = await db
    .select({ id: mobileAlerts.id, userId: mobileAlerts.userId })
    .from(mobileAlerts)
    .where(and(eq(mobileAlerts.dedupeKey, dedupeKey), inArray(mobileAlerts.userId, recipients.map((row) => row.userId)), isNull(mobileAlerts.pushedAt)));
  const alertByUser = new Map(waiting.map((row) => [row.userId, row.id]));
  const targets = recipients.flatMap(({ userId, devices }) => {
    const alertId = alertByUser.get(userId);
    if (!alertId) return [];
    return devices.flatMap((device) => {
      const { pushToken } = device;
      if (!pushToken || !deviceWants(device, alert)) return [];
      return [{ alertId, deviceId: device.id, pushToken, message: buildPushMessage({ ...device, pushToken }, listed, now) }];
    });
  });
  if (!targets.length) return [];

  const tickets = await sendPushMessages(targets.map((target) => target.message));
  const sent: SentTicket[] = [];
  const reached = new Set<string>();
  const gone: SentTicket[] = [];
  const failures = new Set<string>();
  targets.forEach((target, i) => {
    const ticket = tickets[i];
    const phone = { deviceId: target.deviceId, tokenHash: pushTokenHash(target.pushToken) };
    if (ticket.ok) {
      sent.push({ ticketId: ticket.id, ...phone });
      reached.add(target.alertId);
    } else if (ticket.gone) gone.push({ ticketId: "", ...phone });
    else failures.add(ticket.code);
  });
  if (reached.size) {
    await db.update(mobileAlerts).set({ pushedAt: now }).where(inArray(mobileAlerts.id, [...reached]));
    await db.update(mobileDevices).set({ lastPushAt: now }).where(inArray(mobileDevices.id, sent.map((row) => row.deviceId)));
  }
  await forgetTokens(gone);
  if (failures.size) console.warn("Some mobile alerts were refused by the push service:", [...failures].join(", "));
  // The queue tries again, and skips the people already recorded above.
  if (failures.has(UNREACHABLE)) throw new Error("Some phones were not reached");
  return sent;
}

/** Drops push tokens that no longer reach a phone, unless the phone has registered a new one since. */
async function forgetTokens(phones: SentTicket[]) {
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
export async function checkReceipts(tickets: SentTicket[]): Promise<void> {
  const receipts = await getPushReceipts(tickets.map((ticket) => ticket.ticketId));
  const failures = new Set<string>();
  const gone = tickets.filter((ticket) => {
    const receipt = receipts.get(ticket.ticketId);
    if (!receipt || receipt.ok) return false;
    if (!receipt.gone) failures.add(receipt.code);
    return receipt.gone;
  });
  await forgetTokens(gone);
  if (failures.size) console.warn("Some mobile alerts were not delivered:", [...failures].join(", "));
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
/** Pointless once someone has the incident in hand. */
const NEEDS_OPEN = new Set(["created", "reopened", "unacknowledged", "escalated", "severity_changed"]);

/** Sends one incident event to the people it concerns, by the incident's state now, not when it was queued. */
export async function deliverIncidentPush(push: IncidentPush, now = new Date()): Promise<SentTicket[]> {
  if (!(push.event in EVENT_BODY)) return [];
  const [incident] = await db
    .select({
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
  if (!incident) return [];
  if (push.event === "severity_changed" && !isUrgent(incident.severity)) return [];

  const only = push.event === "assigned" ? [push.assigneeUserId]
    : push.event === "commander_set" ? [push.commanderUserId]
    : push.event === "escalated" ? (push.escalatedToUserIds ?? [])
    : undefined;
  let recipients = (await findRecipients(push, "sre_incident", only?.filter((id): id is string => Boolean(id)), now)).filter(
    (recipient) => recipient.userId !== push.actorUserId,
  );
  // Raised to SEV1 or SEV2: news to everyone not yet told at that level. A milder alert may have arrived without a sound.
  // A reminder: it would replace the alarm on a phone that has just been paged, and cut it off.
  const alreadyTold = push.event === "severity_changed" ? and(isNotNull(mobileAlerts.pushedAt), inArray(mobileAlerts.severity, ["sev1", "sev2"]))
    : push.event === "unacknowledged" ? and(eq(mobileAlerts.event, "escalated"), gt(mobileAlerts.createdAt, new Date(now.getTime() - 60_000)))
    : undefined;
  if (alreadyTold && recipients.length) {
    const told = await db
      .select({ userId: mobileAlerts.userId })
      .from(mobileAlerts)
      .where(and(
        eq(mobileAlerts.projectId, push.projectId),
        eq(mobileAlerts.targetId, push.incidentId),
        alreadyTold,
        inArray(mobileAlerts.userId, recipients.map((row) => row.userId)),
      ));
    const already = new Set(told.map((row) => row.userId));
    recipients = recipients.filter((row) => !already.has(row.userId));
  }
  if (!recipients.length) return [];

  const handled = incident.status === "resolved" || incident.acknowledgedAt !== null;
  const ring =
    !LISTED_ONLY.has(push.event) &&
    !(NEEDS_OPEN.has(push.event) && handled) &&
    !(await isIncidentPagingSuppressed(push.incidentId, now));
  // Opening is announced once, however often it is reported. Other events can happen again.
  const dedupeKey = push.event === "created" ? `incident:${push.incidentId}:created` : `incident:${push.incidentId}:${push.event}:${push.eventId}`;
  return deliverAlert(
    {
      kind: "incident",
      event: push.event,
      projectId: push.projectId,
      targetId: push.incidentId,
      title: incident.title,
      body: `${EVENT_BODY[push.event]} in ${incident.projectName}. Severity ${incident.severity.slice(3)}, #${incident.number}`,
      severity: incident.severity,
    },
    dedupeKey,
    recipients,
    ring,
    now,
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

/** A test alert to one phone, sent as an urgent one so the person hears what an outage sounds like. */
export async function sendTestPush(device: AlertDevice & { pushToken: string }, now = new Date()): Promise<SentTicket | "gone" | "failed"> {
  const message = buildPushMessage(
    { ...device, hideDetails: false },
    { kind: "incident", event: "test", projectId: "", targetId: "", title: "Test alert", body: "This is how Supercheck reaches you when something breaks.", severity: "sev1" },
    now,
  );
  const [ticket] = await sendPushMessages([{ ...message, ...NO_TARGET, data: { kind: "test" }, collapseId: "test", tag: "test", threadId: "test" }]);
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
