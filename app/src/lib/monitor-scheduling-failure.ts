import { liveMonitor } from "@/lib/deletion/visibility";
import type { LocationConfig, MonitorConfig, MonitoringLocation } from "@/db/schema";
import { monitors, monitorResults } from "@/db/schema";
import { db } from "@/utils/db";
import { and, desc, eq } from "drizzle-orm";
import { queueLogger as logger } from "@/lib/queue";
import { getFirstVisibleProjectRestrictionCode } from "@/lib/location-registry";
import { isMonitorLocationResolutionError, resolveDefaultMonitorLocations, resolveMonitorLocations } from "@/lib/monitor-location-routing";
import { checkedStatuses } from "@/lib/unchecked-monitors";

/**
 * Mark a monitor as DOWN when its location setup leaves nowhere to run it: an operator switched a location off or
 * limited what it runs. Nothing was checked, so the row is marked `notChecked`: it tells the customer why, and
 * uptime leaves it out (monitor-result-filters.ts). It is `superseded` too, so the next real check does not continue
 * its counters, and `statusBefore` keeps the status that check goes on from (worker/src/monitor/status-before-unchecked.ts)
 * and status pages show meanwhile (unchecked-monitors.ts).
 * Any other failure to enqueue (Redis, database) is ours: the target was not checked, so nothing is recorded.
 *
 * In addition to updating the monitor status, we insert a monitor_results row
 * for the monitor's first configured location. No alert counter advances: nobody
 * is alerted about a check that never ran.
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
    const [monitor] = await db.select({
      config: monitors.config, projectId: monitors.projectId, type: monitors.type,
    }).from(monitors).where(and(eq(monitors.id, monitorId), liveMonitor()));
    if (!monitor) return;

    const monitorConfig = monitor?.config as MonitorConfig | null;
    const locationConfig = monitorConfig?.locationConfig as LocationConfig | null;
    const configuredLocations = locationConfig?.locations;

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

    if (!location) {
      const lastResult = await db.query.monitorResults.findFirst({
        where: eq(monitorResults.monitorId, monitorId),
        orderBy: [desc(monitorResults.checkedAt)],
        columns: { location: true },
      });
      location = (lastResult?.location ?? undefined) as MonitoringLocation | undefined;
    }

    // Together, so a status page never reads the new status without the row that says nothing was checked.
    const recorded = await db.transaction(async (transaction) => {
      const [current] = await transaction.select({ status: monitors.status })
        .from(monitors).where(and(eq(monitors.id, monitorId), liveMonitor())).for("update");
      if (!current) return false;
      // Under the lock, and the same in both: it says which row set the status (unchecked-monitors.ts).
      const now = new Date();
      const wasDown = current.status === "down";
      const unchecked = wasDown ? (await checkedStatuses([monitorId], transaction)).get(monitorId) : undefined;
      await transaction.update(monitors).set({
        // Not updatedAt: that is the time of the last edit, and an open edit form is refused when it moved.
        status: 'down', lastCheckAt: now,
        lastStatusChangeAt: wasDown ? undefined : now,
      }).where(eq(monitors.id, monitorId));
      if (location) await transaction.insert(monitorResults).values({
        monitorId,
        checkedAt: now,
        location,
        status: 'error',
        isUp: false,
        isStatusChange: !wasDown,
        details: {
          errorMessage: `Scheduling failure: ${errorMessage}`,
          notChecked: true,
          superseded: true,
          statusBefore: unchecked ?? current.status,
        },
      });
      return true;
    });
    if (!recorded) return;

    logger.warn(
      { monitorId, errorMessage },
      location
        ? `Scheduling failure — monitor marked as down with result row (location=${location})`
        : "Scheduling failure — monitor marked as down without a result row because no valid location could be resolved"
    );
  } catch (err) {
    logger.error(
      { monitorId, err },
      'Failed to record scheduling failure'
    );
  }
}
