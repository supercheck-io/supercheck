import { and, desc, eq, inArray, ne, or } from "drizzle-orm";
import { union } from "drizzle-orm/pg-core";

import { monitors, sreAlertEvents, sreIncidentAlerts, sreIncidentResources, sreIncidents, sreServiceResources, sreServices, user } from "@/db/schema";
import { liveMonitor } from "@/lib/deletion/visibility";
import { db } from "@/utils/db";

type Executor = Pick<typeof db, "select" | "insert" | "delete">;

export type IncidentResourceRef = { type: "service" | "monitor"; id: string; name: string };

/** Affected services and monitors per incident, at most 50 in all. */
export const MAX_INCIDENT_RESOURCES = 50;

/**
 * Resolves ids to services and monitors of this org and project, with their names.
 * Null when any id is unknown, merged away, being deleted, or belongs elsewhere: the caller answers "not found".
 */
export async function resolveIncidentResources(
  executor: Pick<typeof db, "select">,
  scope: { organizationId: string; projectId: string },
  ids: { serviceIds: string[]; monitorIds: string[] },
): Promise<IncidentResourceRef[] | null> {
  const serviceIds = [...new Set(ids.serviceIds.map((id) => id.toLowerCase()))];
  const monitorIds = [...new Set(ids.monitorIds.map((id) => id.toLowerCase()))];
  const [services, found] = await Promise.all([
    serviceIds.length
      ? executor
          .select({ id: sreServices.id, name: sreServices.name })
          .from(sreServices)
          .where(and(inArray(sreServices.id, serviceIds), eq(sreServices.organizationId, scope.organizationId), eq(sreServices.projectId, scope.projectId), ne(sreServices.status, "merged")))
      : [],
    monitorIds.length
      ? executor
          .select({ id: monitors.id, name: monitors.name })
          .from(monitors)
          .where(and(inArray(monitors.id, monitorIds), eq(monitors.organizationId, scope.organizationId), eq(monitors.projectId, scope.projectId), liveMonitor()))
      : [],
  ]);
  if (services.length !== serviceIds.length || found.length !== monitorIds.length) return null;
  return [
    ...services.map((row) => ({ type: "service" as const, id: row.id, name: row.name })),
    ...found.map((row) => ({ type: "monitor" as const, id: row.id, name: row.name })),
  ];
}

/** Adds rows the incident does not have yet; returns the ones actually added. */
export async function addIncidentResources(executor: Executor, incidentId: string, resources: IncidentResourceRef[]) {
  if (resources.length === 0) return [];
  const inserted = await executor
    .insert(sreIncidentResources)
    .values(resources.map((resource) => ({ incidentId, resourceType: resource.type, resourceId: resource.id })))
    .onConflictDoNothing()
    .returning({ type: sreIncidentResources.resourceType, id: sreIncidentResources.resourceId });
  const added = new Set(inserted.map((row) => `${row.type}:${row.id}`));
  return resources.filter((resource) => added.has(`${resource.type}:${resource.id}`));
}

/**
 * The newest open incident in this project that lists the monitor, or a service the monitor is mapped to,
 * as affected. Triage attaches the monitor's next alert to it instead of opening a duplicate (spec I4).
 * sre_incident_resources has no tenant columns, so the org and project filter is on sre_incidents.
 */
export async function findOpenIncidentListingMonitor(
  executor: Pick<typeof db, "select">,
  input: { organizationId: string; projectId: string; monitorId: string },
) {
  const [row] = await executor
    .select({ id: sreIncidents.id, triageInvestigationRunId: sreIncidents.triageInvestigationRunId })
    .from(sreIncidentResources)
    .innerJoin(sreIncidents, eq(sreIncidents.id, sreIncidentResources.incidentId))
    .where(
      and(
        eq(sreIncidents.organizationId, input.organizationId),
        eq(sreIncidents.projectId, input.projectId),
        ne(sreIncidents.status, "resolved"),
        or(
          and(eq(sreIncidentResources.resourceType, "monitor"), eq(sreIncidentResources.resourceId, input.monitorId)),
          and(
            eq(sreIncidentResources.resourceType, "service"),
            inArray(
              sreIncidentResources.resourceId,
              // A merged service is no longer listed on the incident, so it never pulls the monitor's alert in.
              executor
                .select({ id: sreServiceResources.serviceId })
                .from(sreServiceResources)
                .innerJoin(sreServices, eq(sreServices.id, sreServiceResources.serviceId))
                .where(and(
                  eq(sreServiceResources.resourceType, "monitor"),
                  eq(sreServiceResources.resourceId, input.monitorId),
                  ne(sreServices.status, "merged"),
                )),
            ),
          ),
        ),
      ),
    )
    .orderBy(desc(sreIncidents.createdAt))
    .limit(1);
  return row ?? null;
}

/** Keys ("type:id") of the given rows whose monitor or service still exists in the project (not deleted or merged). */
export async function liveResourceKeys(
  executor: Pick<typeof db, "select">,
  scope: { organizationId: string; projectId: string },
  rows: Array<{ type: "service" | "monitor"; resourceId: string }>,
): Promise<Set<string>> {
  const serviceIds = rows.filter((row) => row.type === "service").map((row) => row.resourceId);
  const monitorIds = rows.filter((row) => row.type === "monitor").map((row) => row.resourceId);
  const [services, found] = await Promise.all([
    serviceIds.length
      ? executor.select({ id: sreServices.id }).from(sreServices)
          .where(and(inArray(sreServices.id, serviceIds), eq(sreServices.organizationId, scope.organizationId), eq(sreServices.projectId, scope.projectId), ne(sreServices.status, "merged")))
      : [],
    monitorIds.length
      ? executor.select({ id: monitors.id }).from(monitors)
          .where(and(inArray(monitors.id, monitorIds), eq(monitors.organizationId, scope.organizationId), eq(monitors.projectId, scope.projectId), liveMonitor()))
      : [],
  ]);
  return new Set([...services.map((row) => `service:${row.id}`), ...found.map((row) => `monitor:${row.id}`)]);
}

export type IncidentResourceView = { type: "service" | "monitor"; id: string; name: string };

/** The incident's affected services and monitors that still exist, with names; scoped to its org and project. */
export async function listIncidentResources(
  scope: { organizationId: string; projectId: string },
  incidentId: string,
): Promise<IncidentResourceView[]> {
  const rows = await db
    .select({ type: sreIncidentResources.resourceType, resourceId: sreIncidentResources.resourceId })
    .from(sreIncidentResources)
    .innerJoin(sreIncidents, eq(sreIncidents.id, sreIncidentResources.incidentId))
    .where(and(eq(sreIncidentResources.incidentId, incidentId), eq(sreIncidents.organizationId, scope.organizationId), eq(sreIncidents.projectId, scope.projectId)));
  if (rows.length === 0) return [];
  const serviceIds = rows.filter((row) => row.type === "service").map((row) => row.resourceId);
  const monitorIds = rows.filter((row) => row.type === "monitor").map((row) => row.resourceId);
  const [services, found] = await Promise.all([
    serviceIds.length
      ? db.select({ id: sreServices.id, name: sreServices.name }).from(sreServices)
          .where(and(inArray(sreServices.id, serviceIds), eq(sreServices.organizationId, scope.organizationId), eq(sreServices.projectId, scope.projectId), ne(sreServices.status, "merged")))
      : [],
    monitorIds.length
      ? db.select({ id: monitors.id, name: monitors.name }).from(monitors)
          .where(and(inArray(monitors.id, monitorIds), eq(monitors.organizationId, scope.organizationId), eq(monitors.projectId, scope.projectId), liveMonitor()))
      : [],
  ]);
  return [
    ...services.map((row) => ({ type: "service" as const, id: row.id, name: row.name })),
    ...found.map((row) => ({ type: "monitor" as const, id: row.id, name: row.name })),
  ];
}

export type OpenMonitorIncident = {
  id: string;
  title: string;
  severity: typeof sreIncidents.$inferSelect.severity;
  assignee: { id: string; name: string; image: string | null } | null;
};

const openIncidentColumns = {
  id: sreIncidents.id,
  title: sreIncidents.title,
  severity: sreIncidents.severity,
  assigneeId: user.id,
  assigneeName: user.name,
  assigneeImage: user.image,
};

const toOpenIncident = (
  { assigneeId, assigneeName, assigneeImage, ...incident }: Omit<OpenMonitorIncident, "assignee"> & { assigneeId: string | null; assigneeName: string | null; assigneeImage: string | null },
): OpenMonitorIncident => ({ ...incident, assignee: assigneeId ? { id: assigneeId, name: assigneeName!, image: assigneeImage } : null });

/** Open incidents with an alert from the job, most severe first, then oldest. The caller checks that the person may view incidents. */
export async function findOpenIncidentsByJob(scope: { organizationId: string; projectId: string }, jobId: string): Promise<OpenMonitorIncident[]> {
  const rows = await db
    .select(openIncidentColumns)
    .from(sreIncidents)
    .leftJoin(user, eq(user.id, sreIncidents.assigneeUserId))
    .where(and(
      eq(sreIncidents.organizationId, scope.organizationId),
      eq(sreIncidents.projectId, scope.projectId),
      ne(sreIncidents.status, "resolved"),
      // A subquery, so an incident with several alerts of the job counts once.
      inArray(
        sreIncidents.id,
        db
          .select({ id: sreIncidentAlerts.incidentId })
          .from(sreIncidentAlerts)
          .innerJoin(sreAlertEvents, eq(sreAlertEvents.id, sreIncidentAlerts.alertEventId))
          .where(and(
            eq(sreAlertEvents.organizationId, scope.organizationId),
            eq(sreAlertEvents.projectId, scope.projectId),
            eq(sreAlertEvents.sourceType, "job"),
            eq(sreAlertEvents.sourceId, jobId),
            ne(sreIncidentAlerts.role, "red_herring"),
          )),
      ),
    ))
    .orderBy(sreIncidents.severity, sreIncidents.createdAt);
  return rows.map(toOpenIncident);
}

/**
 * Open incidents per monitor, most severe first, then oldest. An incident belongs to a monitor when one of its
 * alerts came from it, or when it lists the monitor or one of its services as affected (a declared incident has no
 * alert; triage attaches the monitor's next alert to it). A monitor without an open incident has no entry. The caller checks that the person may view incidents.
 */
export async function findOpenIncidentsByMonitor(
  scope: { organizationId: string; projectId: string },
  monitorIds: string[],
): Promise<Map<string, OpenMonitorIncident[]>> {
  const byMonitor = new Map<string, OpenMonitorIncident[]>();
  if (monitorIds.length === 0) return byMonitor;
  // A union, so an incident with several alerts of one monitor counts once.
  const links = union(
    db
      .select({ monitorId: sreAlertEvents.sourceId, incidentId: sreIncidentAlerts.incidentId })
      .from(sreIncidentAlerts)
      .innerJoin(sreAlertEvents, eq(sreAlertEvents.id, sreIncidentAlerts.alertEventId))
      .where(and(
        eq(sreAlertEvents.organizationId, scope.organizationId),
        eq(sreAlertEvents.projectId, scope.projectId),
        eq(sreAlertEvents.sourceType, "monitor"),
        inArray(sreAlertEvents.sourceId, monitorIds),
        ne(sreIncidentAlerts.role, "red_herring"),
      )),
    db
      .select({ monitorId: sreIncidentResources.resourceId, incidentId: sreIncidentResources.incidentId })
      .from(sreIncidentResources)
      .where(and(eq(sreIncidentResources.resourceType, "monitor"), inArray(sreIncidentResources.resourceId, monitorIds))),
    db
      .select({ monitorId: sreServiceResources.resourceId, incidentId: sreIncidentResources.incidentId })
      .from(sreIncidentResources)
      .innerJoin(sreServices, eq(sreServices.id, sreIncidentResources.resourceId))
      .innerJoin(sreServiceResources, eq(sreServiceResources.serviceId, sreServices.id))
      .where(and(
        eq(sreIncidentResources.resourceType, "service"),
        ne(sreServices.status, "merged"),
        eq(sreServiceResources.resourceType, "monitor"),
        inArray(sreServiceResources.resourceId, monitorIds),
      )),
  ).as("links");
  const rows = await db
    .select({ monitorId: links.monitorId, ...openIncidentColumns })
    .from(links)
    .innerJoin(sreIncidents, eq(sreIncidents.id, links.incidentId))
    .leftJoin(user, eq(user.id, sreIncidents.assigneeUserId))
    .where(and(
      eq(sreIncidents.organizationId, scope.organizationId),
      eq(sreIncidents.projectId, scope.projectId),
      ne(sreIncidents.status, "resolved"),
    ))
    .orderBy(sreIncidents.severity, sreIncidents.createdAt);
  for (const { monitorId, ...incident } of rows) {
    const list = byMonitor.get(monitorId!) ?? [];
    list.push(toOpenIncident(incident));
    byMonitor.set(monitorId!, list);
  }
  return byMonitor;
}
