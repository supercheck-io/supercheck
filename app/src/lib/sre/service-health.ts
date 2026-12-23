import { and, count, eq, inArray, ne, sql } from "drizzle-orm";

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

/**
 * Health of one service right now. Open incidents and firing alerts decide first; otherwise the current status of
 * its linked monitors does. Paused, pending and in-maintenance monitors say nothing about the service, so they are left out.
 */
export async function getServiceHealth(scope: { organizationId: string; projectId: string; serviceId: string }): Promise<SreServiceHealth> {
  const [[incidents], [alerts], linked] = await Promise.all([
    db
      .select({ total: count(), critical: sql<number>`count(*) filter (where ${inArray(sreIncidents.severity, ["sev1", "sev2"])})`.mapWith(Number) })
      .from(sreIncidents)
      .where(
        and(
          eq(sreIncidents.organizationId, scope.organizationId),
          eq(sreIncidents.projectId, scope.projectId),
          eq(sreIncidents.primaryServiceId, scope.serviceId),
          ne(sreIncidents.status, "resolved"),
        ),
      ),
    db
      .select({ total: count(), critical: sql<number>`count(*) filter (where ${inArray(sreAlertEvents.severity, ["sev1", "sev2"])})`.mapWith(Number) })
      .from(sreAlertEvents)
      .where(
        and(
          eq(sreAlertEvents.organizationId, scope.organizationId),
          eq(sreAlertEvents.projectId, scope.projectId),
          eq(sreAlertEvents.serviceId, scope.serviceId),
          eq(sreAlertEvents.status, "firing"),
        ),
      ),
    db
      .select({ id: monitors.id, status: monitors.status, enabled: monitors.enabled })
      .from(sreServiceResources)
      .innerJoin(monitors, eq(monitors.id, sreServiceResources.resourceId))
      .where(
        and(
          eq(sreServiceResources.serviceId, scope.serviceId),
          eq(sreServiceResources.resourceType, "monitor"),
          eq(monitors.organizationId, scope.organizationId),
          eq(monitors.projectId, scope.projectId),
          liveMonitor(),
        ),
      ),
  ]);
  const signals = { activeIncidentCount: incidents?.total ?? 0, firingAlertCount: alerts?.total ?? 0 };

  if (signals.activeIncidentCount > 0 || signals.firingAlertCount > 0) {
    const critical = (incidents?.critical ?? 0) > 0 || (alerts?.critical ?? 0) > 0;
    return {
      health: critical ? "failing" : "degraded",
      healthScore: null,
      explanation: describeServiceSignals({ activeIncidents: signals.activeIncidentCount, firingAlerts: signals.firingAlertCount, critical }),
      ...signals,
    };
  }

  const running = linked.filter((monitor) => monitor.enabled && ["up", "down", "error"].includes(monitor.status));
  const inMaintenance = await monitorsInMaintenance(running.map((monitor) => monitor.id), new Date());
  const checked = running.filter((monitor) => !inMaintenance.has(monitor.id));
  if (checked.length === 0) {
    return {
      health: "unknown",
      healthScore: null,
      explanation: linked.length > 0 ? "No linked monitor is being checked right now." : "Link a monitor to see this service's health.",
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
