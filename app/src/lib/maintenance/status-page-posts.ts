import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";

import {
  incidents,
  incidentUpdates,
  maintenanceReminders,
  maintenanceWindows,
  maintenanceWindowStatusPages,
  statusPageComponents,
  statusPageNotificationEvents,
  statusPages,
} from "@/db/schema";
import { createLogger } from "@/lib/logger/index";
import { createIncidentSchema, insertStatusPageIncident } from "@/lib/status-page-incident-core";
import { MAINTENANCE_REMINDER_HOURS, maintenanceReminderFields } from "@/lib/status-page-incident-update";
import { formatSystemMessage, getSystemMessages } from "@/lib/status-page-system-messages";
import { getLocaleForLanguage } from "@/lib/status-page-translations";
import { db } from "@/utils/db";
import { nextVersion } from "./predicate";

const logger = createLogger({ module: "maintenance-status-page-posts" }) as { error: (data: unknown, message?: string) => void };

const MINUTE = 60_000;
const BATCH = 500;
/** Longest lead time honoured, so a stored value cannot widen the tick's query without bound. */
const MAX_LEAD_HOURS = 168;

type WindowRow = typeof maintenanceWindows.$inferSelect;
type ConfigRow = typeof maintenanceWindowStatusPages.$inferSelect;

/**
 * Tick: posts the stored upcoming occurrence of each live recurring window to its status pages, once per
 * occurrence. The window row lock serialises replicas, and each page keeps the start of the occurrence last posted to
 * it, so running this again, after a restart, or after someone deleted or edited the post, never posts an occurrence
 * twice. Only a future occurrence is posted:
 * one that has begun is never announced late.
 */
export async function publishMaintenanceOccurrences(now = new Date()): Promise<number> {
  const rows = await db.select({ config: maintenanceWindowStatusPages, window: maintenanceWindows })
    .from(maintenanceWindowStatusPages)
    .innerJoin(maintenanceWindows, eq(maintenanceWindows.id, maintenanceWindowStatusPages.windowId))
    .where(and(
      isNull(maintenanceWindows.cancelledAt),
      isNull(maintenanceWindows.completedAt),
      ne(maintenanceWindows.recurrence, "once"),
      gt(maintenanceWindows.occurrenceStartsAt, now),
      // Only occurrences still to post, so posted ones neither fill the batch nor take the window lock every tick.
      sql`${maintenanceWindowStatusPages.postedOccurrenceStartsAt} IS DISTINCT FROM ${maintenanceWindows.occurrenceStartsAt}`,
    ))
    .orderBy(asc(maintenanceWindows.occurrenceStartsAt))
    .limit(BATCH);
  let published = 0;
  for (const { config, window } of rows) {
    // One failing page (say, a deleted component) must not hold back the others.
    try {
      if (await publishOccurrence(config, window)) published += 1;
    } catch (error) {
      logger.error({ error, windowId: window.id }, "Posting a maintenance occurrence to a status page failed");
    }
  }
  return published;
}

/** Posts the stored occurrence of a series to its status pages now. False when a page is still without its post. */
export async function publishSeries(windowId: string): Promise<boolean> {
  const configs = await db.select().from(maintenanceWindowStatusPages).where(eq(maintenanceWindowStatusPages.windowId, windowId));
  for (const config of configs) {
    try {
      // Read for each page: a post is a change to the window.
      const [window] = await db.select().from(maintenanceWindows).where(eq(maintenanceWindows.id, windowId));
      if (window?.occurrenceStartsAt) await publishOccurrence(config, window);
    } catch (error) {
      logger.error({ error, windowId }, "Posting a maintenance window to a status page failed");
    }
  }
  const [missing] = await db.select({ id: maintenanceWindowStatusPages.id }).from(maintenanceWindowStatusPages)
    .where(and(eq(maintenanceWindowStatusPages.windowId, windowId), isNull(maintenanceWindowStatusPages.postedOccurrenceStartsAt))).limit(1);
  return !missing;
}

async function publishOccurrence(config: ConfigRow, window: WindowRow): Promise<boolean> {
  const startsAt = window.occurrenceStartsAt!;
  const endsAt = window.occurrenceEndsAt!;
  return db.transaction(async (tx) => {
    // Still live and still this occurrence: an edit, end or cancel since the read makes this match nothing.
    const [live] = await tx.select({ id: maintenanceWindows.id }).from(maintenanceWindows).where(and(
      eq(maintenanceWindows.id, window.id),
      isNull(maintenanceWindows.cancelledAt),
      isNull(maintenanceWindows.completedAt),
      eq(maintenanceWindows.occurrenceStartsAt, startsAt),
      eq(maintenanceWindows.occurrenceEndsAt, endsAt),
      // Over by now: nothing to announce.
      gt(maintenanceWindows.occurrenceEndsAt, sql`now()`),
      // Unchanged since the read: an edit (title, notify choice) in between bumps the version.
      sql`date_trunc('milliseconds', ${maintenanceWindows.updatedAt}) = ${window.updatedAt.toISOString()}::timestamptz`,
    )).for("update");
    if (!live) return false;
    // Read again under the window lock: another replica may have posted it, or someone changed whether to notify, since the list above.
    const [page] = await tx.select().from(maintenanceWindowStatusPages)
      .where(eq(maintenanceWindowStatusPages.id, config.id));
    if (!page || page.postedOccurrenceStartsAt?.getTime() === startsAt.getTime()) return false;
    const markPosted = () => tx.update(maintenanceWindowStatusPages).set({ postedOccurrenceStartsAt: startsAt }).where(eq(maintenanceWindowStatusPages.id, config.id));
    // A post made by an app version that does not record it yet: record it now instead of posting again.
    const [posted] = await tx.select({ id: incidents.id }).from(incidents).where(and(
      eq(incidents.maintenanceWindowId, window.id),
      eq(incidents.statusPageId, config.statusPageId),
      eq(incidents.scheduledFor, startsAt),
    )).limit(1);
    if (posted) {
      await markPosted();
      return false;
    }
    // Components deleted since the window was saved are dropped; with none left there is nothing to post.
    const components = await tx.select({ id: statusPageComponents.id }).from(statusPageComponents).where(and(
      eq(statusPageComponents.statusPageId, config.statusPageId),
      inArray(statusPageComponents.id, page.componentIds),
    ));
    if (components.length === 0) return false;
    const [statusPage] = await tx.select({ language: statusPages.language }).from(statusPages).where(and(
      eq(statusPages.id, config.statusPageId),
      eq(statusPages.organizationId, window.organizationId),
      eq(statusPages.projectId, window.projectId),
    ));
    if (!statusPage) return false;
    await insertStatusPageIncident(
      tx,
      { userId: window.createdByUserId, organizationId: window.organizationId, projectId: window.projectId },
      statusPage,
      createIncidentSchema.parse({
        statusPageId: config.statusPageId,
        name: window.title.slice(0, 255),
        status: "scheduled",
        scheduledFor: startsAt,
        scheduledUntil: endsAt,
        impact: "minor",
        body: window.description || undefined,
        affectedComponentIds: components.map((component) => component.id),
        componentStatus: "under_maintenance",
        deliverNotifications: page.notifySubscribers,
      }),
      { maintenanceWindowId: window.id, autoTransitionDeliverNotificationsAtStart: page.notifySubscribers, autoTransitionDeliverNotificationsAtEnd: page.notifySubscribers, ...maintenanceReminderFields },
    );
    await markPosted();
    // Posting is a change to the window, so a write that read it earlier fails its version guard.
    await tx.update(maintenanceWindows).set({ updatedAt: nextVersion }).where(eq(maintenanceWindows.id, window.id));
    return true;
  });
}

/** Lead times in minutes, longest first, from the stored JSON array of hours; anything unusable is dropped. */
export function parseReminderLeads(raw: string | null): number[] {
  let hours: unknown;
  try {
    hours = JSON.parse(raw ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(hours)) return [];
  const minutes = hours
    .filter((hour): hour is number => typeof hour === "number" && hour > 0 && hour <= MAX_LEAD_HOURS)
    .map((hour) => Math.round(hour * 60));
  return [...new Set(minutes)].sort((a, b) => b - a);
}

/** The public text of a reminder in the page's language, from the time that really remains (a reminder after downtime is not "in 24 hours"). */
export function maintenanceReminderBody(remainingMs: number, language = "en"): string {
  const minutes = Math.max(1, Math.round(remainingMs / MINUTE));
  const relative = new Intl.RelativeTimeFormat(getLocaleForLanguage(language));
  const time = minutes >= 90 ? relative.format(Math.round(minutes / 60), "hour") : relative.format(minutes, "minute");
  return formatSystemMessage(getSystemMessages(language).maintenanceReminderBody, { time });
}

/**
 * Tick: a reminder to subscribers before the start of each scheduled maintenance window post that notifies them.
 * A reminder is one public update plus one subscriber event, claimed by a unique (post, start, lead) marker, so it
 * is sent once however many ticks, replicas or restarts see it. A lead time already past when the post was made
 * is skipped, and after downtime only the nearest due reminder is sent.
 */
export async function sendMaintenanceReminders(now = new Date()): Promise<number> {
  const posts = await db.select().from(incidents).where(and(
    isNotNull(incidents.maintenanceWindowId),
    eq(incidents.status, "scheduled"),
    eq(incidents.scheduledRemindPrior, true),
    eq(incidents.deliverNotifications, true),
    gt(incidents.scheduledFor, now),
    lte(incidents.scheduledFor, new Date(now.getTime() + Math.max(...MAINTENANCE_REMINDER_HOURS) * 60 * MINUTE)),
  )).orderBy(asc(incidents.scheduledFor)).limit(BATCH);
  if (posts.length === 0) return 0;
  // Markers already written, so a post whose nearest reminder went out costs no transaction on later ticks.
  const marked = await db.select().from(maintenanceReminders).where(inArray(maintenanceReminders.incidentId, posts.map((post) => post.id)));
  let sent = 0;
  for (const post of posts) {
    const startsAt = post.scheduledFor!;
    // Posted (or last changed) after a lead time's moment: that reminder is moot.
    const since = Math.max(post.createdAt?.getTime() ?? 0, post.updatedAt?.getTime() ?? 0);
    const due = parseReminderLeads(post.reminderIntervals)
      .filter((lead) => startsAt.getTime() - lead * MINUTE >= since && startsAt.getTime() - lead * MINUTE <= now.getTime());
    if (due.length === 0) continue;
    if (marked.some((row) => row.incidentId === post.id && row.scheduledFor.getTime() === startsAt.getTime() && row.leadMinutes === Math.min(...due))) continue;
    try {
      if (await claimAndSend(post.id, startsAt, due, now)) sent += 1;
    } catch (error) {
      logger.error({ error, incidentId: post.id }, "Sending a maintenance reminder failed");
    }
  }
  return sent;
}

async function claimAndSend(incidentId: string, startsAt: Date, due: number[], now: Date): Promise<boolean> {
  return db.transaction(async (tx) => {
    // Same post, still scheduled for this start: a reschedule, cancel or start since the read ends it here.
    const [post] = await tx.select({ id: incidents.id, statusPageId: incidents.statusPageId }).from(incidents).where(and(
      eq(incidents.id, incidentId),
      eq(incidents.status, "scheduled"),
      eq(incidents.scheduledFor, startsAt),
      // Notifications may have been turned off since the read.
      eq(incidents.deliverNotifications, true),
      eq(incidents.scheduledRemindPrior, true),
    )).for("update");
    if (!post) return false;
    const claimed = await tx.insert(maintenanceReminders)
      .values(due.map((leadMinutes) => ({ incidentId, scheduledFor: startsAt, leadMinutes })))
      .onConflictDoNothing()
      .returning({ leadMinutes: maintenanceReminders.leadMinutes });
    // The nearest lead is the one worth sending; longer ones that fell due with it are marked and dropped.
    if (!claimed.some((row) => row.leadMinutes === Math.min(...due))) return false;
    const [page] = await tx.select({ language: statusPages.language }).from(statusPages).where(eq(statusPages.id, post.statusPageId));
    const [update] = await tx.insert(incidentUpdates).values({
      incidentId,
      createdByUserId: null,
      body: maintenanceReminderBody(startsAt.getTime() - now.getTime(), page?.language ?? undefined),
      status: "scheduled",
      deliverNotifications: true,
      displayAt: now,
    }).returning({ id: incidentUpdates.id });
    await tx.insert(statusPageNotificationEvents).values({ incidentId, updateId: update!.id });
    return true;
  });
}
