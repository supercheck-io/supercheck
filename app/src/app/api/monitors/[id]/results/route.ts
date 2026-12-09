import { liveMonitor } from "@/lib/deletion/visibility";
import { isUuid } from "@/lib/uuid";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/utils/db";
import { monitors, monitorResults } from "@/db/schema";
import { monitorResultForRead } from "@/lib/monitor-read-config";
import { eq, desc, and, gte, lt, sql } from "drizzle-orm";
import { requireAuthContext, isAuthError, authErrorStatus } from '@/lib/auth-context';
import { createLogger } from "@/lib/logger/index";

const logger = createLogger({ module: "monitor-results-api" }) as {
  debug: (data: unknown, msg?: string) => void;
  info: (data: unknown, msg?: string) => void;
  warn: (data: unknown, msg?: string) => void;
  error: (data: unknown, msg?: string) => void;
};
import { checkPermissionWithContext } from '@/lib/rbac/middleware';
import { monitorAggregationService } from "@/lib/monitor-aggregation-service";
import { excludeSupersededSyntheticResults } from "@/lib/monitor-result-filters";
import type { MonitoringLocation } from "@/lib/location-service";
import { buildMonitorResultsDateRange } from "./date-range";

const MAX_TIMEZONE_OFFSET_MINUTES = 14 * 60;
/** Deepest row a page may reach: OFFSET scans every skipped row, so page * limit is bounded. */
const MAX_RESULT_WINDOW = 10_000;

// "failed" is every check that was not up (down, error, timeout): the same `is_up` flag the table icon and uptime read.
const statusFilterSchema = z.enum(["failed"]).optional();

function parsePositiveInteger(value: string | null, fallback: number): number {
  if (value === null) {
    return fallback;
  }

  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : Number.NaN;
}

function parseTimezoneOffset(value: string | null): number | null {
  if (value === null) {
    return null;
  }

  const parsed = Number(value);
  if (
    !Number.isInteger(parsed) ||
    parsed < -MAX_TIMEZONE_OFFSET_MINUTES ||
    parsed > MAX_TIMEZONE_OFFSET_MINUTES
  ) {
    return Number.NaN;
  }

  return parsed;
}

export async function GET(
  request: NextRequest,
  routeContext: { params: Promise<{ id: string }> }
) {
  const params = await routeContext.params;
  const { id } = params;
  
  if (!id) {
    return NextResponse.json({ error: "Monitor ID is required" }, { status: 400 });
  }

  const { searchParams } = new URL(request.url);
  const page = parsePositiveInteger(searchParams.get('page'), 1);
  const limit = parsePositiveInteger(searchParams.get('limit'), 10);
  const dateFilter = searchParams.get('date'); // YYYY-MM-DD format
  const timezoneOffset = parseTimezoneOffset(searchParams.get("timezoneOffset"));
  // Offset at the end of the local day (differs on DST days); older clients omit it.
  const timezoneOffsetEnd = parseTimezoneOffset(searchParams.get("timezoneOffsetEnd"));
  const locationParam = searchParams.get("location"); // Optional location filter
  // "" and "all" mean no filter (older API clients send them).
  const locationFilter = (locationParam === "" || locationParam === "all" ? null : locationParam) as MonitoringLocation | null;

  const statusFilter = statusFilterSchema.safeParse(searchParams.get("status") ?? undefined);
  if (!statusFilter.success) {
    return NextResponse.json({ error: "Invalid status parameter. Must be \"failed\"" }, { status: 400 });
  }

  // Validate pagination parameters
  if (!Number.isInteger(page) || !Number.isInteger(limit) || page < 1 || limit < 1 || limit > 100) {
    return NextResponse.json({
      error: "Invalid pagination parameters. Page must be >= 1, limit must be 1-100"
    }, { status: 400 });
  }

  if (page * limit > MAX_RESULT_WINDOW) {
    return NextResponse.json({
      error: `Page is too deep: page * limit must be at most ${MAX_RESULT_WINDOW}. Narrow the results with a date or location filter`
    }, { status: 400 });
  }

  for (const [name, value] of [["timezoneOffset", timezoneOffset], ["timezoneOffsetEnd", timezoneOffsetEnd]] as const) {
    if (Number.isNaN(value)) {
      return NextResponse.json({
        error: `Invalid ${name} parameter. Must be an integer between -840 and 840 minutes`
      }, { status: 400 });
    }
  }

  const dateRange = dateFilter
    ? buildMonitorResultsDateRange(dateFilter, timezoneOffset, timezoneOffsetEnd ?? timezoneOffset)
    : null;

  if (dateFilter && !dateRange) {
    return NextResponse.json({
      error: "Invalid date parameter. Expected YYYY-MM-DD"
    }, { status: 400 });
  }

  try {
    const authContext = await requireAuthContext();
    const canView = checkPermissionWithContext("monitor", "view", authContext);
    if (!canView) {
      return NextResponse.json(
        { error: "Insufficient permissions to view this monitor" },
        { status: 403 }
      );
    }
    
    // Find the monitor and verify its organization and project.
    if (!isUuid((await routeContext.params).id)) return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    const monitor = await db.query.monitors.findFirst({
      where: and(eq(monitors.id, id), liveMonitor()),
    });

    if (!monitor) {
      return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    }

    if (monitor.organizationId !== authContext.organizationId || monitor.projectId !== authContext.project.id) {
      return NextResponse.json({ error: "Monitor not found" }, { status: 404 });
    }


    if (locationFilter !== null) {
      const configured = monitor.config?.locationConfig?.locations;
      if (!(await monitorAggregationService.monitorHasLocation(id, configured, locationFilter))) {
        return NextResponse.json({ error: "Unknown location" }, { status: 400 });
      }
    }

    // Calculate offset for pagination
    const offset = (page - 1) * limit;

    // Build where condition with optional date and location filters
    // A late real result replaces its synthetic "missing region" row: list the check once.
    const conditions = [eq(monitorResults.monitorId, id), excludeSupersededSyntheticResults];

    if (dateRange) {
      conditions.push(
        gte(monitorResults.checkedAt, dateRange.start),
        lt(monitorResults.checkedAt, dateRange.end)
      );
    }

    if (locationFilter) {
      conditions.push(eq(monitorResults.location, locationFilter));
    }

    if (statusFilter.data === "failed") {
      conditions.push(eq(monitorResults.isUp, false));
    }

    const whereCondition = conditions.length > 1 ? and(...conditions) : conditions[0];

    // Run count and results queries in parallel for better performance
    const [countResult, results] = await Promise.all([
      // Get total count for pagination metadata
      db
        .select({ count: sql<number>`count(*)` })
        .from(monitorResults)
        .where(whereCondition),

      // Get the specific page of results
      db
        .select()
        .from(monitorResults)
        .where(whereCondition)
        .orderBy(desc(monitorResults.checkedAt), desc(monitorResults.id))
        .limit(limit)
        .offset(offset),
    ]);

    const total = Number(countResult[0]?.count || 0);

    // Calculate pagination metadata
    // Pages beyond the result window answer 400, so they are not offered.
    const totalPages = Math.min(Math.ceil(total / limit), Math.floor(MAX_RESULT_WINDOW / limit));
    const hasNextPage = page < totalPages;
    const hasPrevPage = page > 1;

    return NextResponse.json({
      data: results.map(monitorResultForRead),
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNextPage,
        hasPrevPage,
      },
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    logger.error({ err: error, monitorId: id }, "Error fetching paginated monitor results");
    return NextResponse.json({ error: "Failed to fetch monitor results" }, { status: 500 });
  }
}
