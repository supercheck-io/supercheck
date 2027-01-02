import { notFoundIfDeleting } from "@/lib/deletion/visibility";
import { checkedStatuses } from "@/lib/unchecked-monitors";
import { and, desc, eq, inArray, isNotNull, isNull, lte, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/utils/db";
import { isMonitorInMaintenance } from "@/lib/maintenance/predicate";
import { liveMonitor } from "@/lib/deletion/visibility";
import {
  statusPageComponents,
  statusPageComponentMonitors,
  statusPages,
  incidents,
  incidentUpdates,
  incidentComponents,
  statusPageNotificationEvents,
  sreIncidents,
  sreIncidentAlerts,
  sreAlertEvents,
  monitors,
} from "@/db/schema";
import {
  statusAggregationService,
  type ComponentStatus,
  type AggregationMethod,
} from "./status-aggregation.service";
import {
  formatSystemMessage,
  getSystemMessages,
} from "./status-page-system-messages";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Locks status page components in the one order every path uses: by id, which never changes (a column the tick itself
 * rewrites would let two transactions sort the same rows differently and deadlock). Components come before any incident.
 */
export function lockStatusPageComponents(tx: Tx, where: SQL | undefined) {
  return tx.select({ id: statusPageComponents.id }).from(statusPageComponents).where(where)
    .orderBy(statusPageComponents.id).for("update");
}

/**
 * Link an automatic status-page incident to the open SRE incident that was
 * triggered by one of the component's monitors.
 */
export async function linkOpenSreIncident(
  tx: Tx,
  args: {
    statusPageIncidentId: string;
    organizationId: string;
    projectId: string | null;
    monitorIds: string[];
  },
) {
  // No project means no safe scope for the match; skip linking.
  if (!args.monitorIds.length || !args.projectId) return null;
  const [match] = await tx
    .select({ id: sreIncidents.id })
    .from(sreIncidents)
    .innerJoin(sreIncidentAlerts, eq(sreIncidentAlerts.incidentId, sreIncidents.id))
    .innerJoin(sreAlertEvents, eq(sreAlertEvents.id, sreIncidentAlerts.alertEventId))
    .where(
      and(
        eq(sreIncidents.organizationId, args.organizationId),
        eq(sreIncidents.projectId, args.projectId),
        ne(sreIncidents.status, "resolved"),
        eq(sreIncidentAlerts.role, "trigger"),
        eq(sreAlertEvents.sourceType, "monitor"),
        inArray(sreAlertEvents.sourceId, args.monitorIds),
      ),
    )
    .orderBy(desc(sreIncidents.createdAt))
    .limit(1);
  if (!match) return null;
  await tx
    .update(incidents)
    .set({ sreIncidentId: match.id })
    .where(eq(incidents.id, args.statusPageIncidentId));
  // sre_incidents.status_page_incident_id is a single slot: the first status-page
  // incident linked wins; later ones keep only their own sreIncidentId.
  await tx
    .update(sreIncidents)
    .set({ statusPageIncidentId: args.statusPageIncidentId })
    .where(
      and(eq(sreIncidents.id, match.id), isNull(sreIncidents.statusPageIncidentId)),
    );
  return match.id;
}

/**
 * Inverse of linkOpenSreIncident: when a new SRE incident opens for a monitor, link the
 * open automatic status-page incidents of components that include that monitor.
 */
export async function linkStatusPageIncidentsToSreIncident(
  tx: Tx | typeof db,
  args: {
    sreIncidentId: string;
    organizationId: string;
    projectId: string | null;
    monitorId: string;
  },
) {
  // No project means no safe scope match; skip linking.
  if (!args.projectId) return [];
  const matches = await tx
    .select({ id: incidents.id })
    .from(incidents)
    .innerJoin(statusPages, eq(statusPages.id, incidents.statusPageId))
    .innerJoin(
      statusPageComponentMonitors,
      eq(statusPageComponentMonitors.componentId, incidents.sourceComponentId),
    )
    .where(
      and(
        eq(statusPages.organizationId, args.organizationId),
        eq(statusPages.projectId, args.projectId),
        eq(statusPageComponentMonitors.monitorId, args.monitorId),
        ne(incidents.status, "resolved"),
        isNull(incidents.sreIncidentId),
      ),
    )
    .orderBy(desc(incidents.createdAt));
  const ids = [...new Set(matches.map((match) => match.id))];
  if (ids.length === 0) return [];
  await tx.update(incidents).set({ sreIncidentId: args.sreIncidentId }).where(inArray(incidents.id, ids));
  // Single slot on the SRE incident: the first (newest) status-page incident wins.
  await tx
    .update(sreIncidents)
    .set({ statusPageIncidentId: ids[0] })
    .where(and(eq(sreIncidents.id, args.sreIncidentId), isNull(sreIncidents.statusPageIncidentId)));
  return ids;
}

/**
 * When a public incident resolves, the SRE incident's single status_page_incident_id slot must not keep
 * pointing at it while another still-open public incident is linked to the same SRE incident.
 */
export async function repointSreStatusPageSlot(tx: Tx, resolvedIncidentId: string) {
  // Serialise on the linked SRE incident: two posts resolving at once would each read the other as open and could
  // leave the pointer on a resolved one. After the lock, each read sees the other's committed change.
  const [link] = await tx.select({ sreIncidentId: incidents.sreIncidentId }).from(incidents).where(eq(incidents.id, resolvedIncidentId)).limit(1);
  if (link?.sreIncidentId) await tx.select({ id: sreIncidents.id }).from(sreIncidents).where(eq(sreIncidents.id, link.sreIncidentId)).for("update");
  const [owner] = await tx
    .select({ id: sreIncidents.id })
    .from(sreIncidents)
    .where(eq(sreIncidents.statusPageIncidentId, resolvedIncidentId))
    .limit(1);
  if (!owner) return;
  const [next] = await tx
    .select({ id: incidents.id })
    .from(incidents)
    .where(
      and(
        eq(incidents.sreIncidentId, owner.id),
        ne(incidents.id, resolvedIncidentId),
        ne(incidents.status, "resolved"),
        ne(incidents.status, "scheduled"),
      ),
    )
    .orderBy(desc(incidents.createdAt))
    .limit(1);
  // No successor: clear the slot so the next linked public incident can claim it.
  await tx
    .update(sreIncidents)
    .set({ statusPageIncidentId: next?.id ?? null })
    .where(eq(sreIncidents.id, owner.id));
}

/** Links of maintenance that is running now: it holds its components, and saved the status to return them to. */
const runningMaintenanceLinks = (tx: Tx) =>
  tx.select({ id: incidentComponents.id }).from(incidentComponents)
    .innerJoin(incidents, eq(incidents.id, incidentComponents.incidentId))
    .where(and(isNotNull(incidents.scheduledFor), notInArray(incidents.status, ["resolved", "scheduled"])));

type EndedOutage = { status: string | null; startedAt: Date | null };

/**
 * An outage that ends while maintenance runs: the maintenance saved the outage's status when it began, and would bring
 * it back at its end. Without monitors nothing would clear it again, so the saved status becomes operational here.
 * Only a status the outage explains: the same one, set before the maintenance began. Any other was set by hand and is kept.
 */
async function forgetOutageSavedByMaintenance(tx: Tx, componentId: string, outages: EndedOutage[]) {
  // The maintenance began with its first update after it was last scheduled.
  const began = sql`(select min(u.display_at) from ${incidentUpdates} u where u.incident_id = ${incidentComponents.incidentId} and u.status <> 'scheduled'
    and u.display_at > coalesce((select max(s.display_at) from ${incidentUpdates} s where s.incident_id = u.incident_id and s.status = 'scheduled'), '-infinity'))`;
  for (const { status, startedAt } of outages) {
    if (!status) continue;
    await tx.update(incidentComponents).set({ oldStatus: "operational" }).where(and(
      eq(incidentComponents.componentId, componentId),
      eq(incidentComponents.oldStatus, status),
      inArray(incidentComponents.id, runningMaintenanceLinks(tx)),
      startedAt ? sql`coalesce(${startedAt.toISOString()}::timestamptz <= ${began}, true)` : undefined,
    ));
  }
}

/**
 * The status maintenance saves for a component, to return it to at its end. While other maintenance runs on the component,
 * under_maintenance only says that, so the status that one saved is taken over. Otherwise it was set by hand and is kept.
 */
export async function statusToSaveForMaintenance(tx: Tx, componentId: string, status: string): Promise<string> {
  if (status !== "under_maintenance") return status;
  const [running] = await tx.select({ oldStatus: incidentComponents.oldStatus }).from(incidentComponents)
    .where(and(eq(incidentComponents.componentId, componentId), inArray(incidentComponents.id, runningMaintenanceLinks(tx)))).limit(1);
  return running ? (running.oldStatus ?? "operational") : status;
}

/** The status a component returns to when maintenance ends. */
const statusAfterMaintenance = (saved: string | null) => (saved ?? "operational") as ComponentStatus;

/**
 * "Restore components" on a manually resolved public incident, with the rules reconciliation applies. The incident must
 * already be resolved in `tx`, so it no longer counts as active. A component is left alone when
 * - its status was not set by an incident (this one, or another that already started and is now resolved): someone changed it by hand since;
 * - another open incident still affects it (reconciliation derives its status from that one). For maintenance, the
 *   component's own automatic incident does not count: with no monitor reporting, nothing else would end the maintenance status;
 * - a linked monitor is reporting (not paused or pending): reconciliation recomputes it from their current health, and
 *   this incident's update triggers that, so writing "operational" here would only flicker while a monitor is failing.
 *   With only paused or pending monitors it would keep the incident's status for good (calculateFromMonitors falls
 *   back to the previous one), so those are restored here.
 * The rest return to operational, or for a maintenance link to the status saved when it began, as in the
 * maintenance end above. While maintenance runs on a component, it is handed to that maintenance and the status
 * it saved is corrected, so its end does not bring this incident's status back. Writes are keyed on (status page, component) and grouped, so N components cost two writes.
 */
export async function restoreResolvedIncidentComponents(tx: Tx, incidentId: string, statusPageId: string) {
  const links = await tx
    .select({
      componentId: incidentComponents.componentId,
      oldStatus: incidentComponents.oldStatus,
      newStatus: incidentComponents.newStatus,
      status: statusPageComponents.status,
      startedAt: incidents.createdAt,
      scheduledFor: incidents.scheduledFor,
    })
    .from(incidentComponents)
    .innerJoin(statusPageComponents, eq(statusPageComponents.id, incidentComponents.componentId))
    .innerJoin(incidents, eq(incidents.id, incidentComponents.incidentId))
    .where(and(eq(incidentComponents.incidentId, incidentId), eq(statusPageComponents.statusPageId, statusPageId)));
  if (links.length === 0) return;
  const ids = links.map((link) => link.componentId);
  const monitored = await tx
    .select({ componentId: statusPageComponentMonitors.componentId })
    .from(statusPageComponentMonitors)
    .innerJoin(monitors, eq(monitors.id, statusPageComponentMonitors.monitorId))
    .where(and(inArray(statusPageComponentMonitors.componentId, ids), liveMonitor(), notInArray(monitors.status, ["pending", "paused"])));
  const others = await tx
    .select({ componentId: incidentComponents.componentId, newStatus: incidentComponents.newStatus, incidentStatus: incidents.status, startedAt: incidents.createdAt, resolvedAt: incidents.resolvedAt, scheduledFor: incidents.scheduledFor, sourceComponentId: incidents.sourceComponentId })
    .from(incidentComponents)
    .innerJoin(incidents, eq(incidents.id, incidentComponents.incidentId))
    .where(and(inArray(incidentComponents.componentId, ids), ne(incidents.id, incidentId)));
  // Open means reconciliation still derives the status from it (scheduled maintenance has not started, so it does not).
  const open = (status: string) => status !== "resolved" && status !== "scheduled";
  const reporting = new Set(monitored.map((row) => row.componentId));
  const groups = new Map<string, { from: ComponentStatus; to: ComponentStatus; ids: string[] }>();
  for (const link of links) {
    // The status came from an incident when it matches this one's, or that of another post that was open at the same time
    // (resolving B first, then A, leaves B's status for A to clear). An older, already resolved post says nothing about who
    // set it now, so a status matching only that one was set by hand since.
    const overlapped = (o: (typeof others)[number]) => o.incidentStatus !== "scheduled" && (!o.resolvedAt || !link.startedAt || o.resolvedAt >= link.startedAt);
    const mine = others.filter((o) => o.componentId === link.componentId);
    const explained = [link.newStatus, ...mine.filter(overlapped).map((o) => o.newStatus)].filter((status) => status !== null);
    // Posts that still hold the component; its own automatic incident follows the monitors instead.
    const holding = mine.filter((o) => open(o.incidentStatus) && o.sourceComponentId !== link.componentId);
    if (holding.some((o) => o.scheduledFor)) {
      // Maintenance that ends says nothing about an outage: one resolved without restoring its components stays saved.
      if (!link.scheduledFor)
        await forgetOutageSavedByMaintenance(tx, link.componentId, [
          { status: link.newStatus, startedAt: link.startedAt },
          ...mine.filter((o) => !o.scheduledFor && overlapped(o)).map((o) => ({ status: o.newStatus, startedAt: o.startedAt })),
        ]);
      // What the next tick would derive, written now: maintenance that ends in that tick only clears its own status.
      const held = COMPONENT_SEVERITY.find((status) => holding.some((o) => (o.scheduledFor ? "under_maintenance" : o.newStatus) === status));
      if (held && held !== link.status && explained.includes(link.status))
        await tx.update(statusPageComponents).set({ status: held, updatedAt: new Date() }).where(and(eq(statusPageComponents.id, link.componentId), eq(statusPageComponents.statusPageId, statusPageId)));
    }
    if (reporting.has(link.componentId) || (link.scheduledFor ? holding : mine.filter((o) => open(o.incidentStatus))).length > 0) continue;
    if (!explained.includes(link.status)) continue;
    const from = link.status as ComponentStatus;
    const to = link.newStatus === "under_maintenance" ? statusAfterMaintenance(link.oldStatus) : "operational";
    if (from === to) continue;
    const group = groups.get(`${from}>${to}`) ?? { from, to, ids: [] };
    group.ids.push(link.componentId);
    groups.set(`${from}>${to}`, group);
  }
  for (const group of groups.values()) {
    await tx
      .update(statusPageComponents)
      .set({ status: group.to, updatedAt: new Date() })
      .where(and(inArray(statusPageComponents.id, group.ids), eq(statusPageComponents.statusPageId, statusPageId), eq(statusPageComponents.status, group.from)));
  }
}

/**
 * Before an open public incident is deleted: components it affects that another open, manually posted incident still
 * affects take the worst status of those (what reconciliation derives), so the status the deleted one set does not
 * outlive the link that explains it. The rest are restored as on a resolve.
 */
export async function restoreComponentsOfDeletedIncident(tx: Tx, incidentId: string, statusPageId: string) {
  await restoreResolvedIncidentComponents(tx, incidentId, statusPageId);
  const remaining = await tx
    .select({ componentId: incidentComponents.componentId, newStatus: incidentComponents.newStatus, scheduledFor: incidents.scheduledFor, sourceComponentId: incidents.sourceComponentId })
    .from(incidentComponents)
    .innerJoin(incidents, eq(incidents.id, incidentComponents.incidentId))
    .where(
      and(
        inArray(incidentComponents.componentId, tx.select({ id: incidentComponents.componentId }).from(incidentComponents).where(eq(incidentComponents.incidentId, incidentId))),
        ne(incidents.id, incidentId),
        eq(incidents.statusPageId, statusPageId),
        notInArray(incidents.status, ["resolved", "scheduled"]),
      ),
    );
  const byComponent = new Map<string, ComponentStatus[]>();
  for (const row of remaining) {
    // Automatic incidents follow their monitors, as in reconciliation. Manual ones override monitor health there too
    // (manualStatus ?? calculated), so monitored components get the same value the next tick would write.
    if (row.sourceComponentId === row.componentId) continue;
    const statuses = byComponent.get(row.componentId) ?? [];
    statuses.push(row.scheduledFor ? "under_maintenance" : (row.newStatus as ComponentStatus));
    byComponent.set(row.componentId, statuses);
  }
  for (const [componentId, statuses] of byComponent) {
    const status = COMPONENT_SEVERITY.find((candidate) => statuses.includes(candidate));
    if (!status) continue;
    await tx
      .update(statusPageComponents)
      .set({ status, updatedAt: new Date() })
      .where(and(eq(statusPageComponents.id, componentId), eq(statusPageComponents.statusPageId, statusPageId)));
  }
}

const COMPONENT_SEVERITY: ComponentStatus[] = ["major_outage", "partial_outage", "degraded_performance", "under_maintenance", "operational"];

/** Components looked at per transaction, least recently checked first. An outage writes several rows for each while they are locked. */
const RECONCILE_BATCH_SIZE = 1000;
const MAX_RECONCILE_BATCHES = 5;
/** No new batch starts after this long, so a slow tick does not hold up the notifications sent after it. */
const RECONCILE_BUDGET_MS = 10_000;

/** Returns false when another replica holds the reconcile lock (the tick did nothing). */
export async function reconcileStatusPages(): Promise<boolean> {
  const startedAt = Date.now();
  for (let batch = 0; batch < MAX_RECONCILE_BATCHES; batch++) {
    const reconciled = await reconcileBatch();
    if (reconciled === null) return batch > 0;
    if (reconciled < RECONCILE_BATCH_SIZE || Date.now() - startedAt > RECONCILE_BUDGET_MS) break;
  }
  return true;
}

/** Returns how many components were due, up to the batch size, or null when another replica holds the reconcile lock. */
async function reconcileBatch(): Promise<number | null> {
  // A transaction lock makes the singleton tick safe across app replicas and retries.
  return db.transaction(async (tx) => {
    const lock = await tx.execute(
      sql`select pg_try_advisory_xact_lock(73194722) as acquired`,
    );
    if (!lock[0]?.acquired) return null;
    // Only rows that are due to start or end; the checks below stay authoritative.
    const dueAt = new Date();
    const scheduled = await tx.query.incidents.findMany({
      where: and(
        inArray(incidents.status, ["scheduled", "monitoring"]),
        or(
          and(eq(incidents.status, "scheduled"), lte(incidents.scheduledFor, dueAt)),
          lte(incidents.scheduledUntil, dueAt),
        ),
      ),
    });
    // The batch is chosen here, before any post is locked, so everything the tick will touch is locked in one call
    // (components by id, then posts): manual updates, creates and deletes lock in that order too.
    // The loop below only writes components linked to the due posts, and the batch is read again after it, so the locked
    // set is the due posts' links plus this selection; anything newly due after it waits for the next tick.
    const readLinks = async () => scheduled.length === 0 ? [] : tx.select().from(incidentComponents)
      .where(inArray(incidentComponents.incidentId, scheduled.map((incident) => incident.id)));
    let links = await readLinks();
    const selectBatch = () => tx.query.statusPageComponents.findMany({
      // A union, not `or exists`: the planner cannot turn OR'd subqueries into joins, so each component re-read its links.
      where: sql`${statusPageComponents.id} in (
        select component.id from status_page_components component
        where component.last_reconciled_at is null or component.updated_at >= component.last_reconciled_at
        union
        select component.id from status_page_components component
        join status_page_component_monitors association on association.component_id = component.id
        join monitors monitor on monitor.id = association.monitor_id
        where monitor.last_check_at >= component.last_reconciled_at or monitor.updated_at >= component.last_reconciled_at
        union
        select component.id from status_page_components component
        join incident_components association on association.component_id = component.id
        join incidents incident on incident.id = association.incident_id
        where incident.updated_at >= component.last_reconciled_at
      )`,
      orderBy: sql`${statusPageComponents.lastReconciledAt} asc nulls first, ${statusPageComponents.id}`,
      limit: RECONCILE_BATCH_SIZE,
    });
    const lockedIds = new Set([...links.map((link) => link.componentId), ...(await selectBatch()).map((component) => component.id)]);
    if (lockedIds.size > 0) {
      // Page, components, SRE incident everywhere: the automatic incident inserted below takes its page's key share
      // lock, which a post create holding the page waits on while it waits for these components. Taking the same lock
      // first (by id) leaves no cycle; page reads and most edits still run beside it.
      await tx.select({ id: statusPages.id }).from(statusPages)
        .where(inArray(statusPages.id, tx.select({ id: statusPageComponents.statusPageId }).from(statusPageComponents).where(inArray(statusPageComponents.id, [...lockedIds]))))
        .orderBy(statusPages.id).for("key share");
      await lockStatusPageComponents(tx, inArray(statusPageComponents.id, [...lockedIds]));
      // Again under the lock: an outage resolved meanwhile changed the status its maintenance saved.
      links = (await readLinks()).filter((link) => lockedIds.has(link.componentId));
    }
    for (const incident of scheduled) {
      const now = new Date();
      const starting =
        incident.status === "scheduled" &&
        incident.scheduledAutoInProgress &&
        incident.scheduledFor &&
        incident.scheduledFor <= now;
      const ending =
        (incident.status === "monitoring" || incident.status === "scheduled") &&
        incident.scheduledAutoCompleted &&
        incident.scheduledUntil &&
        incident.scheduledUntil <= now;
      if (!starting && !ending) continue;
      const affected = links.filter((link) => link.incidentId === incident.id);
      // Re-check the post under its lock: a cancel or window delete may have resolved it since the list above.
      const [locked] = await tx.select({ id: incidents.id }).from(incidents)
        .where(and(eq(incidents.id, incident.id), eq(incidents.status, incident.status))).for("update");
      if (!locked) continue;
      for (const link of affected) {
        if (starting && !ending && incident.autoTransitionToMaintenanceState) {
          const component = await tx.query.statusPageComponents.findFirst({ where: eq(statusPageComponents.id, link.componentId) });
          // The status now, not the one from when this was posted.
          const saved = await statusToSaveForMaintenance(tx, link.componentId, component?.status ?? "operational");
          await tx.update(incidentComponents).set({ oldStatus: saved }).where(eq(incidentComponents.id, link.id));
          await tx.update(statusPageComponents).set({ status: "under_maintenance", updatedAt: now }).where(eq(statusPageComponents.id, link.componentId));
        }
        if (ending && incident.status === "monitoring" && incident.autoTransitionToOperationalState) await tx.update(statusPageComponents).set({ status: statusAfterMaintenance(link.oldStatus), updatedAt: now }).where(and(eq(statusPageComponents.id, link.componentId), eq(statusPageComponents.status, "under_maintenance")));
      }
      const status = ending ? ("resolved" as const) : ("monitoring" as const);
      // Flags from the locked row, not the tick's snapshot: a notice choice changed meanwhile must win.
      const [current] = await tx
        .update(incidents)
        .set({ status, updatedAt: now, resolvedAt: ending ? now : null })
        .where(eq(incidents.id, incident.id))
        .returning({ atStart: incidents.autoTransitionDeliverNotificationsAtStart, atEnd: incidents.autoTransitionDeliverNotificationsAtEnd });
      const maintenancePage = await tx.query.statusPages.findFirst({
        where: eq(statusPages.id, incident.statusPageId),
      });
      const messages = getSystemMessages(maintenancePage?.language ?? "en");
      const [update] = await tx
        .insert(incidentUpdates)
        .values({
          incidentId: incident.id,
          status,
          body: ending
            ? messages.maintenanceEndBody
            : messages.maintenanceStartBody,
          deliverNotifications: ending ? current?.atEnd : current?.atStart,
          displayAt: now,
        })
        .returning();
      if (update.deliverNotifications)
        await tx
          .insert(statusPageNotificationEvents)
          .values({ incidentId: incident.id, updateId: update.id });
    }
    const reconciledAt = new Date();
    const due = await selectBatch();
    const components = due.filter((component) => lockedIds.has(component.id));
    // One read of everything the batch needs, whatever its size: a query per component held these locks for seconds.
    // The components are locked above and each component only changes its own rows below, so nothing read here goes stale.
    const batchIds = components.map((component) => component.id);
    const read = batchIds.length > 0;
    // The manual resolve action updates these same rows; without the fresh read, the batch snapshot can still say
    // "not suppressed" and recreate the incident the action just resolved.
    const lockedComponents = new Map((read ? await tx
      .update(statusPageComponents)
      .set({ lastReconciledAt: reconciledAt })
      .where(inArray(statusPageComponents.id, batchIds))
      .returning() : []).map((row) => [row.id, row]));
    const pages = new Map((read ? await tx.query.statusPages.findMany({
      where: inArray(statusPages.id, [...new Set(components.map((component) => component.statusPageId))]),
    }) : []).map((row) => [row.id, row]));
    const activeByComponent = Map.groupBy(read ? await tx
      .select({ incident: incidents, link: incidentComponents })
      .from(incidentComponents)
      .innerJoin(incidents, eq(incidents.id, incidentComponents.incidentId))
      .where(
        and(
          inArray(incidentComponents.componentId, batchIds),
          ne(incidents.status, "resolved"),
          ne(incidents.status, "scheduled"),
        ),
      ) : [], (entry) => entry.link.componentId);
    // Read after the lock: an edit that removed monitors and cleared suppression has committed by now.
    const associations = read ? await tx.query.statusPageComponentMonitors.findMany({
      where: inArray(statusPageComponentMonitors.componentId, batchIds),
      with: { monitor: true },
    }) : [];
    // A monitor whose checks cannot run counts with the status it had before that: nobody saw an outage.
    const checked = await checkedStatuses([...new Set(associations.filter(({ monitor }) => monitor.status === "down").map(({ monitorId }) => monitorId))], tx);
    const monitorsByComponent = Map.groupBy(
      associations.map((association) => ({ ...association, monitor: { ...association.monitor, status: checked.get(association.monitorId) ?? association.monitor.status } })),
      (association) => association.componentId,
    );
    for (const listed of components) {
      // Components without linked checks retain their manual status.
      const lockedComponent = lockedComponents.get(listed.id);
      // Every setting as locked: an edit committed after the batch read (method, threshold, auto incidents) applies now.
      const component = lockedComponent ?? listed;
      // The status as locked, so a manual change committed after the batch read is not overwritten.
      const currentStatus = (lockedComponent?.status ?? component.status) as ComponentStatus;
      const page = pages.get(component.statusPageId);
      const messages = getSystemMessages(page?.language ?? "en");
      const active = activeByComponent.get(component.id) ?? [];
      const severity = COMPONENT_SEVERITY;
      const manualStatuses = active
        .filter((entry) => entry.incident.sourceComponentId !== component.id)
        .map((entry) =>
          entry.incident.scheduledFor
            ? "under_maintenance"
            : entry.link.newStatus,
        );
      const manualStatus = severity.find((status) =>
        manualStatuses.includes(status),
      );
      const manual = manualStatuses.length > 0;
      const links = monitorsByComponent.get(component.id) ?? [];
      // A monitor being deleted no longer counts toward the component.
      const liveLinks = links.filter((association) => notFoundIfDeleting(association.monitor));
      const ownOutage = active.find((entry) => entry.incident.sourceComponentId === component.id);
      // Only while the component still shows the status its outage set; a status set by hand since then stays.
      const ownOutageOpen = ownOutage?.link.newStatus === currentStatus;
      // Paused, or resumed and waiting for its first check: nothing says that the component's outage is over. Maintenance or
      // another post may have changed its status since; only "operational", set by hand, ends the outage here.
      const outageUnchecked = ownOutage?.link.newStatus && (currentStatus !== "operational" || manual) && liveLinks.length > 0
        && liveLinks.every((association) => ["pending", "paused"].includes(association.monitor.status));
      const calculated = outageUnchecked ? (["operational", "under_maintenance"].includes(currentStatus) ? ownOutage.link.newStatus as ComponentStatus : currentStatus) : statusAggregationService.calculateFromMonitors(
        liveLinks.map((association) => ({
          status: association.monitor.status,
          weight: association.weight,
        })),
        component.aggregationMethod as AggregationMethod,
        component.failureThreshold,
        currentStatus,
      );
      // A manual resolve suppresses automatic incidents until the component
      // has actually recovered, so the next failing tick does not recreate it.
      const wasSuppressed =
        lockedComponent?.autoIncidentSuppressed ??
        component.autoIncidentSuppressed;
      // A component whose last monitor went away keeps a manual status, unless that status came from its
      // own automatic outage incident: then it recovers with the incident instead of staying down forever.
      // A resolve by hand keeps the outage status while a monitor still reports. With the last monitor gone
      // nothing recovers it, so the stale status and suppression end here rather than staying down forever.
      const staleSuppressedOutage =
        !liveLinks.length && !ownOutageOpen && wasSuppressed && currentStatus !== "operational";
      const status =
        manualStatus ??
        (liveLinks.length || ownOutageOpen || staleSuppressedOutage ? calculated : currentStatus);
      if (status !== currentStatus)
        await tx
          .update(statusPageComponents)
          .set({ status, updatedAt: new Date() })
          .where(eq(statusPageComponents.id, component.id));
      const suppressed = wasSuppressed && status !== "operational";
      if (wasSuppressed && !suppressed)
        await tx
          .update(statusPageComponents)
          .set({ autoIncidentSuppressed: false, updatedAt: new Date() })
          .where(eq(statusPageComponents.id, component.id));
      const automatic = active.find(
        (entry) => entry.incident.sourceComponentId === component.id,
      )?.incident;
      const failing = liveLinks.some((association) => ["down", "error", "timeout"].includes(association.monitor.status)) && [
        "major_outage",
        "partial_outage",
        "degraded_performance",
      ].includes(calculated);
      if (
        failing &&
        !automatic &&
        !manual &&
        !suppressed &&
        component.autoCreateIncidents &&
        component.showcase &&
        page?.status === "published" &&
        // Read again: the batch can run for seconds, and an incident on a page unpublished meanwhile would show once it is back.
        (await tx.select({ status: statusPages.status }).from(statusPages).where(eq(statusPages.id, component.statusPageId)))[0]?.status === "published" &&
        // A failure inside a maintenance window opens no public incident.
        (await anyOutsideMaintenance(tx, liveLinks.filter((association) => ["down", "error", "timeout"].includes(association.monitor.status)).map((association) => association.monitor.id)))
      ) {
        const [incident] = await tx
          .insert(incidents)
          .values({
            statusPageId: component.statusPageId,
            sourceComponentId: component.id,
            // incidents.name is varchar(255); a long component name must not fail the whole tick.
            name: [...formatSystemMessage(messages.autoOutageTitle, {
              component: component.name,
            })].slice(0, 255).join(""),
            status: "investigating",
            impact: (["minor", "major", "critical"] as const).find((impact) => impact === component.autoIncidentImpact) ?? "major",
            body: messages.autoOutageBody,
            deliverNotifications: component.autoIncidentNotify,
          })
          // Reopened by a person since the batch was read: that one is open already, and must not fail the batch.
          .onConflictDoNothing()
          .returning();
        if (!incident) continue;
        if (page) {
          await linkOpenSreIncident(tx, {
            statusPageIncidentId: incident.id,
            organizationId: page.organizationId,
            projectId: page.projectId,
            monitorIds: liveLinks.map((association) => association.monitorId),
          });
        }
        await tx
          .insert(incidentComponents)
          .values({
            incidentId: incident.id,
            componentId: component.id,
            oldStatus: component.status,
            newStatus: calculated,
          });
        const [update] = await tx
          .insert(incidentUpdates)
          .values({
            incidentId: incident.id,
            status: "investigating",
            body: incident.body!,
            deliverNotifications: component.autoIncidentNotify,
            displayAt: new Date(),
          })
          .returning();
        if (component.autoIncidentNotify)
          await tx
            .insert(statusPageNotificationEvents)
            .values({
              incidentId: incident.id,
              updateId: update.id,
              isCreation: true,
            });
      } else if (!failing && automatic && calculated === "operational") {
        await tx
          .update(incidents)
          .set({
            status: "resolved",
            resolvedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(incidents.id, automatic.id));
        await repointSreStatusPageSlot(tx, automatic.id);
        if (ownOutage?.link.newStatus) await forgetOutageSavedByMaintenance(tx, component.id, [{ status: ownOutage.link.newStatus, startedAt: ownOutage.incident.createdAt }]);
        const [update] = await tx
          .insert(incidentUpdates)
          .values({
            incidentId: automatic.id,
            status: "resolved",
            body: messages.recoveryBody,
            // Recovery follows what the outage notice did: subscribers told of an outage hear it ended.
            deliverNotifications: automatic.deliverNotifications ?? true,
            displayAt: new Date(),
          })
          .returning();
        if (update.deliverNotifications)
          await tx
            .insert(statusPageNotificationEvents)
            .values({ incidentId: automatic.id, updateId: update.id });
      }
    }
    return due.length;
  });
}

async function anyOutsideMaintenance(executor: Parameters<typeof isMonitorInMaintenance>[2], monitorIds: string[]) {
  const now = new Date();
  for (const id of monitorIds) if (!(await isMonitorInMaintenance(id, now, executor))) return true;
  return false;
}
