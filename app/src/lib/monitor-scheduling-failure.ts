import { liveMonitor } from "@/lib/deletion/visibility";
import type { LocationConfig, MonitorConfig, MonitoringLocation } from "@/db/schema";
import { monitors, monitorResults } from "@/db/schema";
import { db } from "@/utils/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { queueLogger as logger } from "@/lib/queue";
import { getFirstVisibleProjectRestrictionCode } from "@/lib/location-registry";
import { isMonitorLocationResolutionError, resolveDefaultMonitorLocations, resolveMonitorLocations } from "@/lib/monitor-location-routing";

/**
 * Mark a monitor as DOWN when its location setup leaves nowhere to run it: an operator switched a location off or
 * limited what it runs. Nothing was checked, so the row is marked `notChecked`: it tells the customer why, and
 * uptime leaves it out (monitor-result-filters.ts).
 * Any other failure to enqueue (Redis, database) is ours: the target was not checked, so nothing is recorded.
 *
 * In addition to updating the monitor status, we insert a monitor_results row
 * for the monitor's first configured location. Per-location failure history
 * remains available when workers recover. Multi-location alert counters advance
 * only when workers complete an evaluable cycle, not on failed publication.
 *
 * We use the monitor's actual configured location (not a synthetic
 * 'scheduler' location) to avoid polluting location-scoped queries.
 */
export async function recordSchedulingFailure(
  monitorId: string,
  errorMessage: string
): Promise<void> {
  if (!isMonitorLocationResolutionError(errorMessage)) {
    logger.error({ monitorId, errorMessage }, "Monitor check could not be queued; status left unchanged");
    return;
  }
  try {
    const now = new Date();

    const monitor = await db.transaction(async (transaction) => {
      const [current] = await transaction.select({
        config: monitors.config, projectId: monitors.projectId, status: monitors.status, type: monitors.type,
      }).from(monitors).where(and(eq(monitors.id, monitorId), liveMonitor())).for("update");
      if (!current) return;
      await transaction.update(monitors).set({
        // Not updatedAt: that is the time of the last edit, and an open edit form is refused when it moved.
        status: 'down', lastCheckAt: now,
        lastStatusChangeAt: current.status === "down" ? undefined : now,
      }).where(eq(monitors.id, monitorId));
      return current;
    });
    if (!monitor) return;

    const monitorConfig = monitor?.config as MonitorConfig | null;
    const locationConfig = monitorConfig?.locationConfig as LocationConfig | null;
    const configuredLocations = locationConfig?.locations;

    // Read the latest result to maintain consecutive failure counting
    const lastResult = await db.query.monitorResults.findFirst({
      where: and(eq(monitorResults.monitorId, monitorId), sql`${monitorResults.details} -> 'superseded' is distinct from 'true'::jsonb`),
      orderBy: [desc(monitorResults.checkedAt)],
      columns: {
        location: true,
        isUp: true,
        consecutiveFailureCount: true,
        alertsSentForFailure: true,
      },
    });

    let location: MonitoringLocation | undefined;

    try {
      const resolvedLocations = await resolveMonitorLocations(
        locationConfig,
        monitor?.projectId ?? undefined,
        { monitorType: monitor?.type }
      );
      location = resolvedLocations[0] as MonitoringLocation | undefined;
    } catch {
      // Fall through to the configured/default/last-known fallback chain below.
    }

    if (!location && configuredLocations && configuredLocations.length > 0) {
      location = configuredLocations[0] as MonitoringLocation;
    }

    if (!location && monitor?.projectId) {
      location = (await getFirstVisibleProjectRestrictionCode(
        monitor.projectId
      )) as MonitoringLocation | undefined;
    }

    if (!location) {
      try {
        const defaultLocations = await resolveDefaultMonitorLocations(
          monitor?.projectId ?? undefined,
          { monitorType: monitor?.type }
        );
        location = defaultLocations[0] as MonitoringLocation | undefined;
      } catch {
        // Keep falling back.
      }
    }

    if (!location && lastResult?.location) {
      location = lastResult.location as MonitoringLocation;
    }

    if (!location) {
      logger.warn(
        { monitorId, errorMessage },
        "Scheduling failure — monitor marked as down without a result row because no valid location could be resolved"
      );
      return;
    }

    const consecutiveFailureCount = lastResult && !lastResult.isUp
      ? (lastResult.consecutiveFailureCount ?? 0) + 1
      : 1;
    const alertsSentForFailure = lastResult && !lastResult.isUp
      ? (lastResult.alertsSentForFailure ?? 0)
      : 0;
    const isStatusChange = lastResult ? lastResult.isUp : true;

    await db.insert(monitorResults).values({
      monitorId,
      checkedAt: now,
      location,
      status: 'error',
      isUp: false,
      isStatusChange,
      consecutiveFailureCount,
      consecutiveSuccessCount: 0,
      alertsSentForFailure,
      alertsSentForRecovery: 0,
      details: {
        errorMessage: `Scheduling failure: ${errorMessage}`,
        notChecked: true,
      },
    });

    logger.warn(
      { monitorId, errorMessage, consecutiveFailureCount },
      `Scheduling failure — monitor marked as down with result row (location=${location})`
    );
  } catch (err) {
    logger.error(
      { monitorId, err },
      'Failed to record scheduling failure'
    );
  }
}
