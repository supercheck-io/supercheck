import { liveMonitor } from "@/lib/deletion/visibility";
import { isUuid } from "@/lib/uuid";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { db } from "@/utils/db";
import { monitors, MonitoringLocation } from "@/db/schema";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { HISTORY_RANGES, monitorAggregationService, RAW_GAP_LOOKBACK_MS, validTimeZone } from "@/lib/monitor-aggregation-service";
import { listMonitorMaintenanceSpans } from "@/lib/maintenance/monitor-spans";
import { getAggregateRetentionDays } from "@/lib/monitor-result-retention";
import { createLogger } from "@/lib/logger/index";

const logger = createLogger({ module: "monitor-history-api" }) as {
  error: (data: unknown, msg?: string) => void;
};

const rangeSchema = z.enum(["24h", "7d", "30d"]).default("24h");

const DAY_MS = 86_400_000;

/**
 * GET /api/monitors/[id]/history?range=24h|7d|30d&location=&tz=
 * `tz` is the viewer's IANA zone (UTC when missing or unknown): bucket edges follow its wall clock.
 * Chart buckets of the range plus the range's totals for the stat cards, counted like /stats:
 * - buckets: see MonitorAggregationService.getHistory (24h from raw rows, 7d and 30d from hourly aggregates).
 * - summary: getWindowMetrics over hourly aggregates, the bars' source; p95 is exact from raw rows on 24h and from
 *   the daily histograms on 7d and 30d.
 * - maintenance: [{ start, end }] ms spans of maintenance windows covering the monitor inside the range.
 * - retainedFrom: where kept history starts when retention cut the range (raw rows on 24h, the organization's
 *   aggregate window on 7d and 30d, read from its effective plan_limits row); null when the whole range is kept.
 */
export async function GET(
  request: NextRequest,
  routeContext: { params: Promise<{ id: string }> }
) {
  const { id } = await routeContext.params;
  const { searchParams } = new URL(request.url);
  const parsedRange = rangeSchema.safeParse(searchParams.get("range") ?? undefined);
  if (!parsedRange.success) {
    return NextResponse.json({ error: "range must be 24h, 7d or 30d" }, { status: 400 });
  }
  const range = parsedRange.data;
  const rawLocation = searchParams.get("location");
  const timeZone = validTimeZone(searchParams.get("tz"));
  const locationFilter = rawLocation === null || rawLocation === "" || rawLocation === "all" ? null : rawLocation;

  try {
    const authContext = await requireAuthContext();
    if (!checkPermissionWithContext("monitor", "view", authContext)) {
      return NextResponse.json({ error: "Insufficient permissions to view this monitor" }, { status: 403 });
    }

    if (!isUuid(id)) return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    const monitor = await db.query.monitors.findFirst({
      where: and(eq(monitors.id, id), liveMonitor()),
    });
    if (
      !monitor ||
      monitor.organizationId !== authContext.organizationId ||
      monitor.projectId !== authContext.project.id
    ) {
      return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    }

    if (locationFilter !== null) {
      const configured = monitor.config?.locationConfig?.locations;
      if (!(await monitorAggregationService.monitorHasLocation(id, configured, locationFilter))) {
        return NextResponse.json({ error: "Unknown location" }, { status: 400 });
      }
    }

    const now = new Date();
    const rangeStart = new Date(now.getTime() - HISTORY_RANGES[range]);
    // The 24h bars read raw rows, so when retention purged part of the day the cards start where the raw rows do:
    // hourly aggregates would still count checks no bar shows.
    const purgedBefore = range === "24h" ? monitor.rawPurgedBefore : null;
    const windowStart = purgedBefore && purgedBefore > rangeStart ? purgedBefore : rangeStart;
    const location = locationFilter as MonitoringLocation | null;
    const [history, window, p95, aggregateDays, maintenance] = await Promise.all([
      monitorAggregationService.getHistory(id, range, now, {
        intervalMinutes: monitor.frequencyMinutes,
        location,
        firstToken: Boolean(monitor.config?.aiEndpoint),
        timeZone,
      }),
      // Counts from hourly aggregates like the bars, so the cards add up to them (daily rows would read a whole
      // first partial day raw, which retention may already have purged).
      // Same raw-gap cap as the 7d and 30d bars, so cards and bars agree while the aggregator is behind.
      monitorAggregationService.getWindowMetrics(id, "hourly", windowStart, now, location, range === "24h" ? undefined : now.getTime() - RAW_GAP_LOOKBACK_MS),
      // p95: exact from raw rows on 24h; on 7d and 30d from the daily response-time histograms (within ~2.5%).
      range === "24h"
        ? monitorAggregationService.getRawP95(id, windowStart, location)
        : monitorAggregationService.getWindowMetrics(id, "daily", windowStart, now, location, now.getTime() - RAW_GAP_LOOKBACK_MS).then((w) => w.p95ResponseMs),
      range === "24h" ? undefined : getAggregateRetentionDays(monitor.organizationId),
      // Maintenance windows over the range, shaded on both charts.
      // Decorative: a failure here must not hide the history, so it logs and returns no spans.
      listMonitorMaintenanceSpans({ organizationId: monitor.organizationId, projectId: monitor.projectId, monitorId: id }, rangeStart.getTime(), now.getTime()).catch((error) => {
        logger.error({ err: error, monitorId: id }, "Error reading maintenance spans for monitor history");
        return [];
      }),
    ]);

    const keptFrom =
      range === "24h"
        ? monitor.rawPurgedBefore?.getTime()
        : aggregateDays !== undefined
          ? now.getTime() - aggregateDays * DAY_MS
          : undefined;
    return NextResponse.json({
      success: true,
      data: {
        range,
        bucketMs: history.bucketMs,
        from: history.from,
        to: now.getTime(),
        buckets: history.buckets,
        maintenance,
        summary: {
          totalChecks: window.totalChecks,
          upChecks: window.successfulChecks,
          uptimePercentage: window.uptimePercentage,
          avgResponseTimeMs: window.avgResponseMs,
          p95ResponseTimeMs: p95,
        },
        retainedFrom: keptFrom && keptFrom > history.from ? keptFrom : null,
      },
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    logger.error({ err: error, monitorId: id }, "Error fetching monitor history");
    return NextResponse.json({ error: "Failed to fetch monitor history" }, { status: 500 });
  }
}
