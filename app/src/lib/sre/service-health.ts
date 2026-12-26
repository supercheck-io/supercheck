import { and, count, eq, inArray, isNotNull, ne, sql, type AnyColumn } from "drizzle-orm";

import { monitors, sreAlertEvents, sreIncidents, sreServiceResources } from "@/db/schema";
import { liveMonitor } from "@/lib/deletion/visibility";
import { monitorsInMaintenance } from "@/lib/maintenance/predicate";
import { db } from "@/utils/db";
import { describeServiceSignals } from "./service-health-explanation";

export type SreServiceHealth = {
  health: "healthy" | "degraded" | "failing" | "unknown";
  /** Share of checked monitors that are up, 0 to 1. Null while an incident or alert decides the health, or nothing is checked. */
  healthScore: number | null;
  explanation: string;
  activeIncidentCount: number;
  firingAlertCount: number;
};

type Scope = { organizationId: string; projectId: string };

/** What the services list needs on top of the health: the linked monitors, and whether every open incident is only being watched. */
export type ServiceState = SreServiceHealth & { monitorIds: string[]; watching: boolean };

const critical = (column: AnyColumn) => sql<number>`count(*) filter (where ${inArray(column, ["sev1", "sev2"])})`.mapWith(Number);

/**
 * Health of the project's services right now, by service id; a service without any signal or monitor has no entry.
 * Open incidents and firing alerts decide first; otherwise the current status of its linked monitors does. Paused,
 * pending and in-maintenance monitors say nothing about the service, so they are left out.
 */
export async function getServiceStates(scope: Scope, serviceId?: string): Promise<Map<string, ServiceState>> {
  const [incidents, alerts, linked] = await Promise.all([
    db
      .select({ serviceId: sreIncidents.primaryServiceId, total: count(), critical: critical(sreIncidents.severity), watched: sql<number>`count(*) filter (where ${sreIncidents.status} = 'verifying')`.mapWith(Number) })
      .from(sreIncidents)
      .where(
        and(
          eq(sreIncidents.organizationId, scope.organizationId),
          eq(sreIncidents.projectId, scope.projectId),
          serviceId ? eq(sreIncidents.primaryServiceId, serviceId) : isNotNull(sreIncidents.primaryServiceId),
          ne(sreIncidents.status, "resolved"),
        ),
      )
      .groupBy(sreIncidents.primaryServiceId),
    db
      .select({ serviceId: sreAlertEvents.serviceId, total: count(), critical: critical(sreAlertEvents.severity) })
      .from(sreAlertEvents)
      .where(
        and(
          eq(sreAlertEvents.organizationId, scope.organizationId),
          eq(sreAlertEvents.projectId, scope.projectId),
          serviceId ? eq(sreAlertEvents.serviceId, serviceId) : isNotNull(sreAlertEvents.serviceId),
          eq(sreAlertEvents.status, "firing"),
        ),
      )
      .groupBy(sreAlertEvents.serviceId),
    db
      .select({ serviceId: sreServiceResources.serviceId, id: monitors.id, status: monitors.status, enabled: monitors.enabled })
      .from(sreServiceResources)
      .innerJoin(monitors, eq(monitors.id, sreServiceResources.resourceId))
      .where(
        and(
          serviceId ? eq(sreServiceResources.serviceId, serviceId) : undefined,
          eq(sreServiceResources.resourceType, "monitor"),
          eq(monitors.organizationId, scope.organizationId),
          eq(monitors.projectId, scope.projectId),
          liveMonitor(),
        ),
      ),
  ]);
  const running = linked.filter((monitor) => monitor.enabled && ["up", "down", "error"].includes(monitor.status));
  const inMaintenance = await monitorsInMaintenance([...new Set(running.map((monitor) => monitor.id))], new Date());

  const incidentOf = new Map(incidents.map((row) => [row.serviceId!, row]));
  const alertOf = new Map(alerts.map((row) => [row.serviceId!, row]));
  const linkedTo = Map.groupBy(linked, (monitor) => monitor.serviceId);
  const checkedOf = Map.groupBy(running.filter((monitor) => !inMaintenance.has(monitor.id)), (monitor) => monitor.serviceId);
  const states = new Map<string, ServiceState>();
  for (const id of new Set([...incidentOf.keys(), ...alertOf.keys(), ...linkedTo.keys()])) {
    const incident = incidentOf.get(id);
    const alert = alertOf.get(id);
    const mine = linkedTo.get(id) ?? [];
    const checked = checkedOf.get(id) ?? [];
    states.set(id, {
      ...decideHealth({ total: incident?.total ?? 0, critical: incident?.critical ?? 0 }, { total: alert?.total ?? 0, critical: alert?.critical ?? 0 }, mine.length, checked),
      monitorIds: mine.map((monitor) => monitor.id),
      watching: Boolean(incident) && incident!.watched === incident!.total && !alert && checked.every((monitor) => monitor.status === "up"),
    });
  }
  return states;
}

export async function getServiceHealth(scope: Scope & { serviceId: string }): Promise<SreServiceHealth> {
  const state = (await getServiceStates(scope, scope.serviceId)).get(scope.serviceId);
  if (!state) return decideHealth({ total: 0, critical: 0 }, { total: 0, critical: 0 }, 0, []);
  const { monitorIds: _monitorIds, watching: _watching, ...health } = state;
  return health;
}

type Tally = { total: number; critical: number };

function decideHealth(incidents: Tally, alerts: Tally, linked: number, checked: { status: string }[]): SreServiceHealth {
  const signals = { activeIncidentCount: incidents.total, firingAlertCount: alerts.total };
  if (signals.activeIncidentCount > 0 || signals.firingAlertCount > 0) {
    const critical = incidents.critical > 0 || alerts.critical > 0;
    return {
      health: critical ? "failing" : "degraded",
      healthScore: null,
      explanation: describeServiceSignals({ activeIncidents: signals.activeIncidentCount, firingAlerts: signals.firingAlertCount, critical }),
      ...signals,
    };
  }
  if (checked.length === 0) {
    return {
      health: "unknown",
      healthScore: null,
      explanation: linked > 0 ? "No linked monitor is being checked right now." : "Link a monitor to see this service's health.",
      ...signals,
    };
  }

  const up = checked.filter((monitor) => monitor.status === "up").length;
  return {
    health: up === checked.length ? "healthy" : up === 0 ? "failing" : "degraded",
    healthScore: up / checked.length,
    explanation: `${up} of ${checked.length} linked ${checked.length === 1 ? "monitor is" : "monitors are"} up.`,
    ...signals,
  };
}
