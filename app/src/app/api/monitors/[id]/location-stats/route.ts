import { liveMonitor } from "@/lib/deletion/visibility";
import { isUuid } from "@/lib/uuid";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/utils/db";
import {
  monitors,
  monitorResults,
} from "@/db/schema";
import { eq, and, gte, sql, desc } from "drizzle-orm";
import { hasPermissionForUser, forbiddenOrNotFound } from "@/lib/rbac/middleware";
import { isAuthError, requireAuthContext, authErrorStatus } from "@/lib/auth-context";
import { createLogger } from "@/lib/logger/index";
import type {
  MonitorResultStatus,
  MonitoringLocation,
} from "@/db/schema";
import { excludeSupersededSyntheticResults, uptimeResults } from "@/lib/monitor-result-filters";

const logger = createLogger({ module: "monitor-location-stats-api" }) as {
  debug: (data: unknown, msg?: string) => void;
  info: (data: unknown, msg?: string) => void;
  warn: (data: unknown, msg?: string) => void;
  error: (data: unknown, msg?: string) => void;
};

type LocationSummary = {
  location: MonitoringLocation;
  totalChecks: number;
  upChecks: number;
  uptimePercentage: number;
  avgResponseTime: number | null;
  minResponseTime: number | null;
  maxResponseTime: number | null;
};

type LatestMonitorResult = {
  location: MonitoringLocation;
  checkedAt: Date | null;
  status: MonitorResultStatus;
  isUp: boolean;
  responseTimeMs: number | null;
};

/**
 * GET /api/monitors/[id]/location-stats
 * Returns aggregated statistics per location for a monitor.
 * Query params:
 *  - days: number of days to look back (default: 7); meta.startDate is later when older checks were purged
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const params = await context.params;
  const { id } = params;

  if (!id) {
    return NextResponse.json(
      { error: "Monitor ID is required" },
      { status: 400 }
    );
  }

  const { searchParams } = new URL(request.url);
  const days = parseInt(searchParams.get("days") || "7", 10);

  // Validate days parameter
  if (!Number.isInteger(days) || days < 1 || days > 90) {
    return NextResponse.json(
      { error: "Days must be between 1 and 90" },
      { status: 400 }
    );
  }

  try {
    const { userId, project: activeProject } = await requireAuthContext();

    // First, find the monitor to check permissions
    if (!isUuid((await context.params).id)) return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    const monitor = await db.query.monitors.findFirst({
      where: and(eq(monitors.id, id), liveMonitor()),
    });

    if (!monitor) {
      return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    }

    // A session sees only its active project's monitors, like the monitor's results and stats.
    if (monitor.projectId !== activeProject.id) {
      return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    }

    // Check if user has permission to view this monitor
    const canView = await hasPermissionForUser(userId, "monitor", "view", {
      organizationId: monitor.organizationId || undefined,
      projectId: monitor.projectId || undefined,
    });

    if (!canView) {
      return await forbiddenOrNotFound(userId, monitor.organizationId, "Insufficient permissions to view this monitor", "Monitor not found");
    }

    // Calculate date range
    let startDate = new Date();
    startDate.setDate(startDate.getDate() - days);
    // Like /stats: retention keeps only some rows before this instant, which would skew totals and uptime.
    if (monitor.rawPurgedBefore && monitor.rawPurgedBefore > startDate) startDate = monitor.rawPurgedBefore;

    // Run both queries in parallel for better performance
    const [locationStats, latestResults] = await Promise.all([
      // Get location-specific statistics
      db
        .select({
          location: monitorResults.location,
          totalChecks: sql<number>`count(*)`,
          upChecks: sql<number>`sum(case when ${monitorResults.isUp} then 1 else 0 end)`,
          // Up checks only, like /stats: failed checks' timings (timeouts, error pages) are not latency.
          avgResponseTime: sql<number>`avg(${monitorResults.responseTimeMs}) filter (where ${monitorResults.isUp} and ${monitorResults.responseTimeMs} > 0)`,
          minResponseTime: sql<number>`min(${monitorResults.responseTimeMs}) filter (where ${monitorResults.isUp} and ${monitorResults.responseTimeMs} > 0)`,
          maxResponseTime: sql<number>`max(${monitorResults.responseTimeMs}) filter (where ${monitorResults.isUp} and ${monitorResults.responseTimeMs} > 0)`,
        })
        .from(monitorResults)
        .where(
          and(
            eq(monitorResults.monitorId, id),
            gte(monitorResults.checkedAt, startDate),
            uptimeResults
          )
        )
        .groupBy(monitorResults.location),

      // Get latest result per location
      // DISTINCT ON keeps one row per location however long a region has been silent.
      db
        .selectDistinctOn([monitorResults.location], {
          location: monitorResults.location,
          checkedAt: monitorResults.checkedAt,
          status: monitorResults.status,
          isUp: monitorResults.isUp,
          responseTimeMs: monitorResults.responseTimeMs,
        })
        .from(monitorResults)
        .where(and(eq(monitorResults.monitorId, id), gte(monitorResults.checkedAt, startDate), excludeSupersededSyntheticResults))
        .orderBy(desc(monitorResults.location), desc(monitorResults.checkedAt)),
    ]);

    // Calculate uptime percentage for each location
    const stats: LocationSummary[] = locationStats.map((stat) => ({
      location: stat.location as MonitoringLocation,
      totalChecks: Number(stat.totalChecks),
      upChecks: Number(stat.upChecks),
      uptimePercentage:
        Number(stat.totalChecks) > 0
          ? (Number(stat.upChecks) / Number(stat.totalChecks)) * 100
          : 0,
      avgResponseTime: stat.avgResponseTime ? Number(stat.avgResponseTime) : null,
      minResponseTime: stat.minResponseTime ? Number(stat.minResponseTime) : null,
      maxResponseTime: stat.maxResponseTime ? Number(stat.maxResponseTime) : null,
    }));

    // Group by location to get the latest for each
    const latestByLocation = new Map<MonitoringLocation, LatestMonitorResult>();
    for (const result of latestResults) {
      const location = result.location as MonitoringLocation;
      if (!latestByLocation.has(location)) {
        latestByLocation.set(location, {
          location,
          checkedAt: result.checkedAt,
          status: result.status as MonitorResultStatus,
          isUp: result.isUp,
          responseTimeMs: result.responseTimeMs,
        });
      }
    }

    // Merge stats with latest results
    const enrichedStats = stats.map((stat) => {
      const latest = latestByLocation.get(stat.location);
      return {
        ...stat,
        latest: latest
          ? {
              ...latest,
              checkedAt: latest.checkedAt
                ? latest.checkedAt.toISOString()
                : null,
            }
          : null,
      };
    });

    return NextResponse.json({
      success: true,
      data: enrichedStats,
      meta: {
        monitorId: id,
        daysAnalyzed: days,
        startDate: startDate.toISOString(),
      },
    });
  } catch (error) {
    if (isAuthError(error)) {
      const status = authErrorStatus(error);
      return NextResponse.json({ error: error instanceof Error ? error.message : "Authentication required" }, { status });
    }
    logger.error({ err: error, monitorId: id }, "Error fetching location stats");
    return NextResponse.json(
      { error: "Failed to fetch location statistics" },
      { status: 500 }
    );
  }
}
