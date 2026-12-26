/** On-call messages to one person's phones. Unlike other alerts they ignore quiet hours, muted projects and severity: someone asked for exactly this person. */
import { and, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";

import { mobileAlerts, mobileDeliveries, mobileDevices, session } from "@/db/schema";
import { isMobileAppEnabled } from "@/lib/mobile/enabled";
import { pushTokenHash, sendPushMessages, type PushMessage } from "@/lib/mobile/push-client";
import { alertLine, type AlertContent, type AlertDevice } from "@/lib/mobile/push-copy";
import { findRecipients, forgetTokens, type SentTicket } from "@/lib/mobile/push-deliver";
import { db } from "@/utils/db";

export type Phone = AlertDevice & { pushToken: string };

/** Those of `userIds` with a signed-in phone that gets alerts. `wakes`: only phones that let a page through silent mode and Do Not Disturb. */
export async function usersWithPhone(userIds: string[], { wakes = false, executor = db as Pick<typeof db, "select"> } = {}): Promise<Set<string>> {
  if (!isMobileAppEnabled() || !userIds.length) return new Set();
  const rows = await executor
    .select({ userId: mobileDevices.userId })
    .from(mobileDevices)
    .innerJoin(session, and(eq(session.id, mobileDevices.sessionId), gt(session.expiresAt, sql`now()`)))
    .where(and(inArray(mobileDevices.userId, userIds), isNotNull(mobileDevices.pushToken), wakes ? eq(mobileDevices.criticalAllowed, true) : undefined));
  return new Set(rows.map((row) => row.userId));
}

export async function phonesOf(scope: { organizationId: string; projectId: string }, userId: string): Promise<Phone[]> {
  if (!isMobileAppEnabled()) return [];
  const [person] = await findRecipients(scope, "sre_incident", [userId]);
  return (person?.devices ?? []).flatMap((device) => (device.pushToken ? [{ ...device, pushToken: device.pushToken }] : []));
}

/** One row under Alerts per page, however often it rings. */
export async function listPages(userId: string, pages: { key: string; alert: AlertContent }[]): Promise<string[]> {
  await db.insert(mobileAlerts).values(pages.map(({ key, alert }) => ({ ...alert, title: alertLine(alert.title, 200), body: alertLine(alert.body, 500), userId, dedupeKey: key })))
    .onConflictDoNothing({ target: [mobileAlerts.userId, mobileAlerts.dedupeKey] });
  const rows = await db.select({ id: mobileAlerts.id }).from(mobileAlerts).where(and(eq(mobileAlerts.userId, userId), inArray(mobileAlerts.dedupeKey, pages.map(({ key }) => key))));
  return rows.map((row) => row.id);
}

/** True when a phone took it, false when none is left that can. Throws when trying again may help. */
export async function sendToPhones(phones: Phone[], build: (phone: Phone) => PushMessage, about: { alertIds?: string[]; onCallId?: string } = {}): Promise<boolean> {
  if (!phones.length) return false;
  const tickets = await sendPushMessages(phones.map(build));
  const accepted: SentTicket[] = [];
  const gone: SentTicket[] = [];
  let refused: string | undefined;
  phones.forEach((phone, i) => {
    const ticket = tickets[i]!;
    const row = { deviceId: phone.id, tokenHash: pushTokenHash(phone.pushToken) };
    if (ticket.ok) accepted.push({ ticketId: ticket.id, ...row });
    else if (ticket.gone) gone.push({ ticketId: "", ...row });
    else refused = ticket.code;
  });
  await forgetTokens(gone);
  if (!accepted.length) {
    if (refused) throw new Error(`The push service refused it: ${refused}`);
    return false;
  }
  const now = new Date();
  await db.update(mobileDevices).set({ lastPushAt: now }).where(inArray(mobileDevices.id, accepted.map((row) => row.deviceId)));
  const { alertIds, onCallId } = about;
  if (onCallId) {
    const { scheduleReceiptCheck } = await import("@/lib/mobile/push-queue");
    await scheduleReceiptCheck(accepted.map((row) => ({ ...row, onCallId })));
  }
  if (alertIds?.length) {
    // The newest ticket of each phone: its receipt says whether the phone is still there.
    await db.insert(mobileDeliveries).values(alertIds.flatMap((alertId) => accepted.map((row) => ({ alertId, ...row, sentAt: now }))))
      .onConflictDoUpdate({ target: [mobileDeliveries.alertId, mobileDeliveries.deviceId], set: { sentAt: now, ticketId: sql`excluded.ticket_id`, tokenHash: sql`excluded.token_hash` } });
    await db.update(mobileAlerts).set({ pushedAt: now }).where(inArray(mobileAlerts.id, alertIds));
  }
  return true;
}
