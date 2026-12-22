import { and, eq, inArray, or, sql } from "drizzle-orm";

import { incidentComponents, incidents, incidentUpdates, statusPageComponents, statusPageNotificationEvents } from "@/db/schema";
import { incidentScheduleFields } from "@/lib/incident-schedule";
import { lockStatusPageComponents, repointSreStatusPageSlot, restoreResolvedIncidentComponents } from "@/lib/status-page-reconciliation";
import type { UpdateIncidentStatusData } from "@/lib/validations/incident-status";
import type { db } from "@/utils/db";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The subscriber choice of a scheduled maintenance, set at creation from one value: the automatic start and end
 * notices read the two auto-transition flags, an early end or cancel of its maintenance window reads deliverNotifications.
 */
export const maintenanceNotificationFields = (notify: boolean) => ({
  deliverNotifications: notify,
  autoTransitionDeliverNotificationsAtStart: notify,
  autoTransitionDeliverNotificationsAtEnd: notify,
});

/** Hours before the start at which a maintenance window's post reminds subscribers; set on every window post. */
export const MAINTENANCE_REMINDER_HOURS = [24, 1];
export const maintenanceReminderFields = {
  scheduledRemindPrior: true,
  reminderIntervals: JSON.stringify(MAINTENANCE_REMINDER_HOURS),
};

/** Maintenance whose start or end notice is still to come: scheduled, or started (monitoring) with its window kept. */
export const hasPendingMaintenanceNotices = (incident: Pick<typeof incidents.$inferSelect, "status" | "scheduledUntil">) =>
  incident.status === "scheduled" || (incident.status === "monitoring" && incident.scheduledUntil != null);

export type LockedIncident = Pick<
  typeof incidents.$inferSelect,
  "status" | "deliverNotifications" | "autoTransitionDeliverNotificationsAtStart" | "autoTransitionDeliverNotificationsAtEnd"
>;

/**
 * Writes one public status change and its update inside `tx`: the step every status change shares (manual update,
 * SRE resolve fan-out, component delete). Returns null when `expectedStatus` is set and no longer matches.
 * `beforeWrite` sees the incident as locked, before anything is written; it throws to refuse.
 */
export async function writeStatusPageIncidentUpdate(
  tx: Tx,
  existing: Pick<typeof incidents.$inferSelect, "id" | "statusPageId" | "status" | "sourceComponentId">,
  data: UpdateIncidentStatusData,
  userId: string | null,
  expectedStatus?: string,
  beforeWrite?: (current: LockedIncident) => Promise<void>,
) {
  const mayResolveSource = data.status === "resolved" && existing.sourceComponentId;
  // Lock every component this resolve may write before the incident, matching reconciliation order (components, then
  // incidents: automatic incidents and maintenance windows), so the two cannot deadlock.
  if (data.status === "resolved" && (mayResolveSource || data.restoreComponentStatus)) {
    await lockStatusPageComponents(
      tx,
      or(
          existing.sourceComponentId ? eq(statusPageComponents.id, existing.sourceComponentId) : undefined,
          data.restoreComponentStatus
            ? inArray(statusPageComponents.id, tx.select({ id: incidentComponents.componentId }).from(incidentComponents).where(eq(incidentComponents.incidentId, existing.id)))
            : undefined,
      ),
    );
  }
  // Only the move into resolved suppresses: a follow-up note on a resolved incident must not reclaim a status set by
  // hand since. Read under the incident lock, so a concurrent reopen still counts as a move into resolved.
  // The status before this write, read under the incident lock (after the components, keeping the lock order), so a
  // concurrent update cannot make "suppresses" or "reopened" describe the wrong transition.
  const [locked] = await tx
    .select({
      status: incidents.status,
      deliverNotifications: incidents.deliverNotifications,
      autoTransitionDeliverNotificationsAtStart: incidents.autoTransitionDeliverNotificationsAtStart,
      autoTransitionDeliverNotificationsAtEnd: incidents.autoTransitionDeliverNotificationsAtEnd,
    })
    .from(incidents).where(eq(incidents.id, existing.id)).for("update");
  const previousStatus = locked?.status ?? existing.status;
  const suppresses = Boolean(mayResolveSource) && previousStatus !== "resolved";
  if (expectedStatus && locked?.status !== expectedStatus) return null;
  if (locked && beforeWrite) await beforeWrite(locked);
  // A manual resolve of an automatically detected incident must not be
  // undone by the next reconciliation tick while the monitor is still down.
  if (suppresses) {
    await tx
      .update(statusPageComponents)
      .set({ autoIncidentSuppressed: true, updatedAt: new Date() })
      .where(eq(statusPageComponents.id, existing.sourceComponentId!));
  }

  const [incident] = await tx
    .update(incidents)
    .set({
      status: data.status,
      updatedAt: new Date(),
      // A follow-up note on an already resolved incident keeps when it ended.
      resolvedAt: data.status === "resolved" ? sql`coalesce(${incidents.resolvedAt}, now())` : null,
      ...(data.status === "monitoring" ? { monitoringAt: new Date() } : {}),
      ...incidentScheduleFields(data.status, data.scheduledFor, data.scheduledUntil, previousStatus),
      ...(data.maintenanceNotifications !== undefined ? maintenanceNotificationFields(data.maintenanceNotifications) : {}),
    })
    .where(and(eq(incidents.id, existing.id), eq(incidents.statusPageId, existing.statusPageId)))
    .returning();

  const [update] = await tx
    .insert(incidentUpdates)
    .values({
      incidentId: existing.id,
      createdByUserId: userId,
      body: data.body,
      status: data.status,
      deliverNotifications: data.deliverNotifications,
      displayAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .returning();

  if (data.deliverNotifications) {
    await tx.insert(statusPageNotificationEvents).values({ incidentId: incident.id, updateId: update.id });
  }

  // Restore follows the reconciliation rules (see restoreResolvedIncidentComponents).
  if (data.status === "resolved" && data.restoreComponentStatus) {
    await restoreResolvedIncidentComponents(tx, existing.id, existing.statusPageId);
  }

  if (data.status === "resolved") await repointSreStatusPageSlot(tx, incident.id);

  return { incident, update, reopened: previousStatus === "resolved" && data.status !== "resolved" };
}
