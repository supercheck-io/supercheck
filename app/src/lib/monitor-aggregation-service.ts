/**
 * Monitor Aggregation Service
 *
 * Production-grade service for computing and managing monitor metrics aggregations.
 *
 * Industry Best Practice (Checkly/Better Stack model):
 * - Raw check data: plan-based retention (7-30 days)
 * - Aggregated metrics: Long retention (30 days - 12+ months)
 *
 * Uptime definition: one CHECK (cycle) counts once. Rows that share an execution_group_id are one
 * cycle, judged up or down by the monitor's own region rule (strategy/threshold), the same decision as the
 * monitor status. Single-region monitors and rows without a group count once per row. The combined
 * (location = null) aggregate row holds these cycle counts; per-location rows count regional checks.
 * Response times are up checks only (> 0 ms) everywhere.
 *
 * Features:
 * - Hourly aggregations: P95, avg, uptime computed hourly for 30-day visibility
 * - Daily aggregations: Same metrics for 12+ month historical trends
 * - Multi-location support: Aggregates per-location and combined
 * - Idempotent operations: Safe to re-run without data corruption
 * - Batch processing: Efficient handling of high-volume data
 * - Transaction support: Atomic updates with rollback on failure
 *
 * @module monitor-aggregation-service
 */

import { liveMonitor } from "@/lib/deletion/visibility";
import { db } from "@/utils/db";
import catalog from "@/lib/billing/plan-catalog.json";
import {
  monitorResults,
  monitors,
  monitorCycles,
  monitorAggregates,
  type MonitorAggregateInsert,
  type AggregationPeriod,
} from "@/db/schema";
import { sql, and, eq, gte, lt, lte, or, inArray, isNull, desc, type SQL } from "drizzle-orm";
import type { MonitoringLocation } from "@/db/schema/types";
import { excludeMaintenanceResults, excludeSupersededSyntheticResults, excludeUncheckedResults, uptimeResults } from "@/lib/monitor-result-filters";
import { monitorCyclePolicy } from "@/lib/monitor-cycles";

// ============================================================================
// CONFIGURATION
// ============================================================================

/** What an aggregate row says; all but its key and timestamps. Matches the upsert's `set`. */
const AGGREGATE_VALUE_COLUMNS = [
  "total_checks",
  "successful_checks",
  "failed_checks",
  "uptime_percentage",
  "avg_response_ms",
  "min_response_ms",
  "max_response_ms",
  "p50_response_ms",
  "p95_response_ms",
  "p99_response_ms",
  "total_response_ms",
  "response_sample_count",
  "response_histogram",
  "status_change_count",
];

/**
 * Aggregation configuration
 */
export const AGGREGATION_CONFIG = {
  // Normal hours back for hourly aggregation. After an outage a monitor extends back to its newest existing
  // hourly row, capped at the daily lookback (see hourlyLookbackStart).
  HOURLY_LOOKBACK_HOURS: 24,

  // How many days back to look for daily aggregation (catch up on missed runs)
  DAILY_LOOKBACK_DAYS: 7,

  // Batch size for processing monitors
  MONITOR_BATCH_SIZE: 50,

  // Minimum checks required to compute meaningful P95
  MIN_CHECKS_FOR_P95: 5,

  // Daily aggregates are kept at least this long on every plan: the status page uptime bar shows 90 days.
  MIN_DAILY_RETENTION_DAYS: catalog.minDailyAggregateRetentionDays,
} as const;

// ============================================================================
// TYPE DEFINITIONS
// ============================================================================

/**
 * Raw metrics from monitor_results for aggregation
 */
interface RawMetrics {
  totalChecks: number;
  successfulChecks: number;
  failedChecks: number;
  /** Response times of up checks only. */
  responseTimes: number[];
  statusChangeCount: number;
}

/**
 * Computed aggregate metrics
 */
interface ComputedMetrics {
  totalChecks: number;
  successfulChecks: number;
  failedChecks: number;
  uptimePercentage: string;
  avgResponseMs: number | null;
  minResponseMs: number | null;
  maxResponseMs: number | null;
  p50ResponseMs: number | null;
  p95ResponseMs: number | null;
  p99ResponseMs: number | null;
  totalResponseMs: number;
  responseSampleCount: number;
  statusChangeCount: number;
}

/**
 * Aggregation job result
 */
export interface AggregationResult {
  success: boolean;
  periodType: AggregationPeriod;
  monitorsProcessed: number;
  aggregatesCreated: number;
  aggregatesUpdated: number;
  duration: number;
  errors: string[];
}

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

/**
 * Truncate a date to the start of its hour (UTC)
 */
function truncateToHour(date: Date): Date {
  const truncated = new Date(date);
  truncated.setUTCMinutes(0, 0, 0);
  return truncated;
}

/**
 * Truncate a date to the start of its day (UTC)
 */
function truncateToDay(date: Date): Date {
  const truncated = new Date(date);
  truncated.setUTCHours(0, 0, 0, 0);
  return truncated;
}

/**
 * Calculate percentile from sorted array
 * @param sortedArr - Pre-sorted array of numbers (ascending)
 * @param percentile - Percentile to calculate (0-100)
 */
export function calculatePercentile(
  sortedArr: number[],
  percentile: number,
): number | null {
  if (sortedArr.length === 0) return null;
  if (sortedArr.length === 1) return sortedArr[0];

  const index = Math.ceil((percentile / 100) * sortedArr.length) - 1;
  return sortedArr[Math.max(0, Math.min(index, sortedArr.length - 1))];
}

/**
 * Compute aggregate metrics from raw response times
 */
function computeMetrics(raw: RawMetrics): ComputedMetrics {
  const {
    totalChecks,
    successfulChecks,
    failedChecks,
    responseTimes,
    statusChangeCount,
  } = raw;

  // Calculate uptime percentage
  const uptimePercentage =
    totalChecks > 0
      ? ((successfulChecks / totalChecks) * 100).toFixed(2)
      : "0.00";

  // Sort response times for percentile calculations
  const sortedTimes = [...responseTimes].sort((a, b) => a - b);
  const validTimes = sortedTimes.filter((t) => t > 0);

  // Calculate response time metrics
  let avgResponseMs: number | null = null;
  let minResponseMs: number | null = null;
  let maxResponseMs: number | null = null;
  let p50ResponseMs: number | null = null;
  let p95ResponseMs: number | null = null;
  let p99ResponseMs: number | null = null;
  let totalResponseMs = 0;
  const responseSampleCount = validTimes.length;

  if (validTimes.length > 0) {
    totalResponseMs = validTimes.reduce((sum, t) => sum + t, 0);
    avgResponseMs = Math.round(totalResponseMs / validTimes.length);
    minResponseMs = validTimes[0];
    maxResponseMs = validTimes[validTimes.length - 1];
    p50ResponseMs = calculatePercentile(validTimes, 50);

    // Only calculate P95/P99 if we have enough data points
    if (validTimes.length >= AGGREGATION_CONFIG.MIN_CHECKS_FOR_P95) {
      p95ResponseMs = calculatePercentile(validTimes, 95);
      p99ResponseMs = calculatePercentile(validTimes, 99);
    }
  }

  return {
    totalChecks,
    successfulChecks,
    failedChecks,
    uptimePercentage,
    avgResponseMs,
    minResponseMs,
    maxResponseMs,
    p50ResponseMs,
    p95ResponseMs,
    p99ResponseMs,
    totalResponseMs,
    responseSampleCount,
    statusChangeCount,
  };
}

// ============================================================================
// CHECK (CYCLE) HELPERS
// ============================================================================

const HOUR_MS = 3_600_000;
const PERIOD_MS: Record<AggregationPeriod, number> = {
  hourly: HOUR_MS,
  daily: 86_400_000,
};
/** Regions of one cycle report within the cycle deadline (<= 30 min), so an hour of context finds them all. */
const CYCLE_MARGIN_MS = HOUR_MS;
/**
 * A cycle with a persisted deadline settles at that deadline. Without a snapshot (cycle closure off) the
 * longest deadline is 1800 s plus two check timeouts (synthetic checks run a whole test), so wait 60 min.
 */
const CYCLE_SETTLE_MS = 60 * 60_000;

/** A raw check as the aggregates and the stats tail read it. */
export interface CheckRow {
  checkedAt: Date;
  location: string;
  isUp: boolean;
  responseTimeMs: number | null;
  isStatusChange: boolean;
  executionGroupId: string | null;
  /** Regions the worker enqueued for this cycle (details.expectedLocations); absent on older rows. */
  expectedLocations?: string[] | null;
  /** Checked during maintenance: left out of uptime counts, kept for response times. */
  inMaintenance?: boolean;
}

/** Region rule of one cycle: the persisted cycle snapshot, or the monitor's current config. */
export interface CyclePolicy {
  strategy: "all" | "any" | "majority";
  threshold: number;
  expected: string[];
  /** Persisted cycle deadline (ms); the cycle is in flight until then. */
  deadlineAt?: number;
}

/** `hint` = union of the regions the worker enqueued for the group, when its rows say so. */
type PolicyResolver = (
  executionGroupId: string,
  observed: string[],
  hint: string[] | null,
) => CyclePolicy | null;

/**
 * Same decision as the worker's decideMonitorCycle once a cycle is over (deadline elapsed):
 * a region that never reported counts as down. `null` policy = one region, up when it is up.
 */
export function isCycleUp(
  policy: CyclePolicy | null,
  results: Record<string, boolean>,
): boolean {
  if (!policy) return Object.values(results).some(Boolean);
  const expected = [...new Set(policy.expected)];
  const seen = expected.filter((location) => location in results);
  const up = seen.filter((location) => results[location]).length;
  return cycleUpFromCounts({ ...policy, expected: expected.length }, seen.length, up);
}

/**
 * The same rule from counts alone (regions expected / reported / up), for the SQL-summarised tail.
 * `null` policy = one region: up when it is up.
 */
export function cycleUpFromCounts(
  policy: { strategy: CyclePolicy["strategy"]; threshold: number; expected: number } | null,
  observed: number,
  up: number,
): boolean {
  if (!policy) return up > 0;
  const required =
    policy.strategy === "all"
      ? policy.expected
      : policy.strategy === "any"
        ? 1
        : Math.ceil((policy.expected * policy.threshold) / 100);
  return observed > 0 && up >= required;
}

/**
 * Collapse raw rows into checks. A cycle is attributed to the time of its earliest row, so it is
 * counted once even when its regions straddle an hour or day boundary. Rows without an
 * execution group are one check each. A cycle still waiting for a region (not every expected region
 * reported and its deadline, or CYCLE_SETTLE_MS after it began, has not passed) is left out until it settles, so a check in
 * flight is not shown as down.
 */
export function groupChecks(
  rows: CheckRow[],
  resolve: PolicyResolver,
  nowMs: number = Date.now(),
): { start: number; isUp: boolean }[] {
  const checks: { start: number; isUp: boolean }[] = [];
  const groups = new Map<string, CheckRow[]>();
  for (const row of rows) {
    if (!row.executionGroupId) {
      checks.push({ start: row.checkedAt.getTime(), isUp: row.isUp });
      continue;
    }
    const group = groups.get(row.executionGroupId);
    if (group) group.push(row);
    else groups.set(row.executionGroupId, [row]);
  }
  for (const [groupId, group] of groups) {
    group.sort((a, b) => a.checkedAt.getTime() - b.checkedAt.getTime());
    const results: Record<string, boolean> = {};
    // Latest row per region wins (a retried region replaces its earlier attempt).
    for (const row of group) results[row.location] = row.isUp;
    const hint = [...new Set(group.flatMap((row) => row.expectedLocations ?? []))];
    const policy = resolve(groupId, Object.keys(results), hint.length > 0 ? hint : null);
    const start = group[0].checkedAt.getTime();
    // A cycle that ended without a verdict, and no expected region reported: neither up nor down.
    if (policy?.expected.length === 0) continue;
    const waiting = policy?.expected.some((location) => !(location in results));
    if (waiting && nowMs < (policy?.deadlineAt ?? start + CYCLE_SETTLE_MS)) continue;
    checks.push({ start, isUp: isCycleUp(policy, results) });
  }
  return checks;
}

/** Uptime leaves out maintenance rows, and a whole cycle when any of its regions ran inside a window. */
function uptimeRowFilter(rows: CheckRow[]): (list: CheckRow[]) => CheckRow[] {
  const mutedGroups = new Set(rows.filter((row) => row.inMaintenance && row.executionGroupId).map((row) => row.executionGroupId));
  return (list) => list.filter((row) => !row.inMaintenance && !(row.executionGroupId && mutedGroups.has(row.executionGroupId)));
}

/**
 * Uptime counts of raw rows per key, by the aggregator's rules: checks (cycles) judged by the region rule, or with a
 * `location` that region's rows; maintenance left out. `keyOf` maps a check's start to its period, or null to skip it.
 * Pass every region's rows even with a location, so a cycle muted by another region's maintenance stays muted.
 */
export function countChecksBy(
  rows: CheckRow[],
  resolve: PolicyResolver,
  keyOf: (startMs: number) => number | null,
  nowMs: number = Date.now(),
  location?: string | null,
): Map<number, { total: number; up: number }> {
  const counted = uptimeRowFilter(rows)(rows);
  const checks = location
    ? counted.filter((row) => row.location === location).map((row) => ({ start: row.checkedAt.getTime(), isUp: row.isUp }))
    : groupChecks(counted, resolve, nowMs);
  const out = new Map<number, { total: number; up: number }>();
  for (const check of checks) {
    const key = keyOf(check.start);
    if (key === null) continue;
    const counts = out.get(key) ?? { total: 0, up: 0 };
    counts.total++;
    if (check.isUp) counts.up++;
    out.set(key, counts);
  }
  return out;
}

/** The monitor's current multi-region rule, or null for a single-region monitor. */
async function loadConfiguredPolicy(
  monitorId: string,
): Promise<{ strategy: CyclePolicy["strategy"]; threshold: number; expected: number } | null> {
  const [monitor] = await db
    .select({ config: monitors.config })
    .from(monitors)
    .where(eq(monitors.id, monitorId))
    .limit(1);
  const locationConfig = monitor?.config?.locationConfig;
  if (!locationConfig?.enabled || !locationConfig.locations?.length) return null;
  const { strategy, threshold } = monitorCyclePolicy(locationConfig);
  return { strategy, threshold, expected: new Set(locationConfig.locations).size };
}

/** One row per distinct cycle shape of a monitor. */
type CycleShape = {
  monitor_id: string;
  observed: number;
  up: number;
  recent: boolean;
  /** UTC day of the cycle's earliest row, or its hour with `byHour`. */
  day: string;
  strategy: CyclePolicy["strategy"] | null;
  threshold: number | null;
  expected: number | null;
  cycles: number;
};

/**
 * Summarise cycles in the database: per monitor and shape, how many regions reported / were up (restricted to
 * the cycle's expected set, latest attempt per region), the expected-set size, and the persisted rule if any.
 * `base` selects the monitor rows, `margin` the raw time ranges read, `firstAtFilter` (a HAVING on
 * min(first_at) per group) which cycles, by their earliest row, are counted.
 */
async function cycleShapes(input: {
  monitorIds: string[];
  base: SQL;
  /** One time range set for every monitor (single-monitor callers). */
  margin?: [number, number][];
  /** Or a range set per monitor: only each monitor's own uncovered ranges are read (index on monitor_id, checked_at). */
  monitorRanges?: { m: string; f: string; t: string }[];
  firstAtFilter: SQL;
  nowIso: string;
  /** Split by the UTC hour of a cycle's earliest row instead of its day. */
  byHour?: boolean;
}): Promise<CycleShape[]> {
  if (input.monitorRanges?.length === 0) return [];
  const ranges = sql.join(
    (input.margin ?? []).map(
      ([a, b]) =>
        sql`(${monitorResults.checkedAt} >= ${new Date(a).toISOString()}::timestamptz AND ${monitorResults.checkedAt} < ${new Date(b).toISOString()}::timestamptz)`,
    ),
    sql` OR `,
  );
  const query = sql`
    WITH b AS (
      SELECT ${monitorResults.id} AS id, ${monitorResults.monitorId} AS mid, ${monitorResults.executionGroupId} AS gid,
        ${monitorResults.location} AS location, ${monitorResults.isUp} AS is_up,
        ${monitorResults.checkedAt} AS checked_at,
        CASE WHEN jsonb_typeof(${monitorResults.details}->'expectedLocations') = 'array'
          THEN ${monitorResults.details}->'expectedLocations' END AS e
      ${input.monitorRanges
        ? sql`FROM jsonb_to_recordset(${JSON.stringify(input.monitorRanges)}::jsonb) AS g(m uuid, f timestamptz, t timestamptz)
      -- OFFSET 0 keeps each range on the (monitor_id, checked_at) index; a plain join also read every grouped row of the monitor.
      CROSS JOIN LATERAL (SELECT * FROM ${monitorResults} ranged WHERE ranged.monitor_id = g.m AND ranged.checked_at >= g.f AND ranged.checked_at < g.t OFFSET 0) ${monitorResults}`
        : sql`FROM ${monitorResults}`}
      WHERE ${input.base} AND ${monitorResults.executionGroupId} IS NOT NULL${input.margin ? sql` AND (${ranges})` : sql``}
    ),
    ex AS (
      SELECT b.mid, b.gid, array_agg(DISTINCT x) AS arr
      FROM b, LATERAL jsonb_array_elements_text(b.e) AS x
      WHERE b.e IS NOT NULL
      GROUP BY b.mid, b.gid
    ),
    r AS (
      SELECT b.mid, b.gid, b.location, b.is_up,
        min(b.checked_at) OVER (PARTITION BY b.mid, b.gid) AS first_at,
        -- the latest attempt of a region decides, as in groupChecks
        row_number() OVER (PARTITION BY b.mid, b.gid, b.location ORDER BY b.checked_at DESC, b.id DESC) AS rn,
        c.strategy, c.threshold, c.deadline_at, c.status = 'aborted' AS aborted,
        -- expected regions: the persisted snapshot, else what the worker enqueued, else unknown
        CASE WHEN c.id IS NOT NULL THEN ARRAY(SELECT jsonb_array_elements_text(c.expected_locations))
             ELSE ex.arr END AS exp
      FROM b
      LEFT JOIN ex ON ex.mid = b.mid AND ex.gid = b.gid
      LEFT JOIN ${monitorCycles} c ON c.id = b.gid AND c.monitor_id = b.mid
    ),
    g AS (
      SELECT mid, gid, min(first_at) AS first_at, max(deadline_at) AS deadline_at,
        (count(*) FILTER (WHERE exp IS NULL OR location = ANY(exp)))::int AS observed,
        (count(*) FILTER (WHERE is_up AND (exp IS NULL OR location = ANY(exp))))::int AS up,
        max(strategy) AS strategy, max(threshold) AS threshold,
        -- a cycle that ended without a verdict is judged by the expected regions that reported, and left out without any
        CASE WHEN bool_or(aborted) THEN (count(*) FILTER (WHERE location = ANY(exp)))::int ELSE max(cardinality(exp)) END AS expected
      FROM r WHERE rn = 1
      GROUP BY mid, gid
      HAVING (${input.firstAtFilter}) AND (bool_or(aborted) IS NOT TRUE OR bool_or(location = ANY(exp)))
    )
    SELECT mid AS monitor_id, observed, up,
      (${input.nowIso}::timestamptz < COALESCE(deadline_at, first_at + interval '60 minutes')) AS recent,
      strategy, threshold, expected, to_char(first_at at time zone 'UTC', ${input.byHour ? sql`'YYYY-MM-DD"T"HH24:00:00"Z"'` : sql`'YYYY-MM-DD'`}) AS day, count(*)::int AS cycles
    FROM g
    GROUP BY 1, 2, 3, 4, 5, 6, 7, 8`;
  return executeWithoutJit<CycleShape>(query);
}

/**
 * For a query that joins a JSON list. PostgreSQL cannot estimate such a list and assumes millions of rows, so it would
 * spend up to a second compiling a query that runs in milliseconds. SET LOCAL ends with the transaction, so it is safe
 * with a pooler.
 */
function executeWithoutJit<T extends Record<string, unknown>>(query: SQL) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL jit = off`);
    return tx.execute<T>(query);
  });
}

/**
 * Policy lookup for a monitor's rows: the persisted monitor_cycles snapshot where one exists, otherwise the
 * monitor's current region config (history keeps today's rule; legacy grouped rows have no snapshot).
 */
async function loadPolicyResolver(
  monitorId: string,
  rows: CheckRow[],
): Promise<PolicyResolver> {
  if (!rows.some((row) => row.executionGroupId)) return () => null;
  const [monitor] = await db
    .select({ config: monitors.config })
    .from(monitors)
    .where(eq(monitors.id, monitorId))
    .limit(1);
  const current = monitorCyclePolicy(monitor?.config?.locationConfig);
  const configured =
    monitor?.config?.locationConfig?.enabled &&
    monitor.config.locationConfig.locations?.length
      ? monitor.config.locationConfig.locations
      : null;

  let oldest = Infinity;
  let newest = -Infinity;
  for (const row of rows) {
    const t = row.checkedAt.getTime();
    if (t < oldest) oldest = t;
    if (t > newest) newest = t;
  }
  const cycles = await db
    .select({
      id: monitorCycles.id,
      strategy: monitorCycles.strategy,
      threshold: monitorCycles.threshold,
      expectedLocations: monitorCycles.expectedLocations,
      deadlineAt: monitorCycles.deadlineAt,
      status: monitorCycles.status,
    })
    .from(monitorCycles)
    .where(
      and(
        eq(monitorCycles.monitorId, monitorId),
        gte(monitorCycles.scheduledFor, new Date(oldest - CYCLE_MARGIN_MS)),
        lte(monitorCycles.scheduledFor, new Date(newest)),
      ),
    );
  const snapshots = new Map(cycles.map((cycle) => [cycle.id, cycle]));

  return (groupId, observed, hint) => {
    const snapshot = snapshots.get(groupId);
    if (snapshot) {
      return {
        strategy: snapshot.strategy,
        threshold: snapshot.threshold,
        // A silent region is down only in a cycle that got a verdict.
        expected: snapshot.status === "aborted"
          ? snapshot.expectedLocations.filter((location) => observed.includes(location))
          : snapshot.expectedLocations,
        deadlineAt: snapshot.deadlineAt.getTime(),
      };
    }
    if (!configured) return null;
    // Without a snapshot, judge over the regions the worker enqueued (skipped regions never count as down);
    // only rows without that detail fall back to the current configuration. The fallback set is as large as
    // getWindowMetrics' max(configured, observed), with the regions that reported first, so cards and bars agree.
    const size = Math.max(new Set(configured).size, observed.length);
    return {
      ...current,
      expected: hint ?? [...new Set([...observed, ...configured])].slice(0, size),
    };
  };
}

// ============================================================================
// RESPONSE-TIME HISTOGRAM
// ============================================================================

/**
 * Daily rows keep a log-bucketed histogram of up-check response times (bucket width 5%, so a percentile read
 * from merged buckets is within ~2.5% of the true value). Sparse JSON, typically 20-40 entries (< 1 KB).
 * It makes a real 30-day p95 possible without scanning 30 days of raw rows or averaging per-day p95s.
 */
export type ResponseHistogram = Record<string, number>;
const HISTOGRAM_GAMMA = 1.05;
const HISTOGRAM_LN = Math.log(HISTOGRAM_GAMMA);

export function addToHistogram(histogram: ResponseHistogram, ms: number, count = 1): void {
  if (!(ms > 0)) return;
  const bucket = String(Math.floor(Math.log(ms) / HISTOGRAM_LN));
  histogram[bucket] = (histogram[bucket] ?? 0) + count;
}

export function histogramPercentile(
  histogram: ResponseHistogram,
  percentile: number,
): number | null {
  const buckets = Object.entries(histogram)
    .map(([bucket, count]) => [Number(bucket), count] as const)
    .sort((a, b) => a[0] - b[0]);
  const total = buckets.reduce((sum, [, count]) => sum + count, 0);
  if (total === 0) return null;
  const rank = Math.max(1, Math.ceil((percentile / 100) * total));
  let cumulative = 0;
  for (const [bucket, count] of buckets) {
    cumulative += count;
    if (cumulative >= rank) return Math.round(HISTOGRAM_GAMMA ** (bucket + 0.5));
  }
  return null;
}

type AggregateRow = typeof monitorAggregates.$inferSelect;

/**
 * Rows written before histograms existed only carry p50/p95/p99/max: spread the row's samples over
 * those points (50% / 45% / 4% / 1%) so its tail still weighs into a merged percentile.
 */
function histogramOfRow(row: AggregateRow): { histogram: ResponseHistogram; samples: number } {
  const samples = sampleCountOfRow(row);
  if (row.responseHistogram) return { histogram: row.responseHistogram, samples };
  const histogram: ResponseHistogram = {};
  const points: [number | null, number][] = [
    [row.p50ResponseMs, 0.5],
    [row.p95ResponseMs, 0.45],
    [row.p99ResponseMs, 0.04],
    [row.maxResponseMs, 0.01],
  ];
  const known = points.filter(([value]) => value !== null && value > 0);
  if (known.length === 0 || samples === 0) return { histogram, samples };
  const weight = known.reduce((sum, [, w]) => sum + w, 0);
  for (const [value, w] of known) {
    addToHistogram(histogram, value!, Math.max(1, Math.round((samples * w) / weight)));
  }
  return { histogram, samples };
}

/** Exact count where persisted; older rows derive it from sum / rounded average (the previous behaviour). */
function sampleCountOfRow(row: Pick<AggregateRow, "responseSampleCount" | "totalResponseMs" | "avgResponseMs" | "successfulChecks">): number {
  if (row.responseSampleCount !== null && row.responseSampleCount !== undefined) {
    return row.responseSampleCount;
  }
  if (!row.totalResponseMs) return 0;
  if (row.avgResponseMs && row.avgResponseMs > 0) {
    return Math.round(row.totalResponseMs / row.avgResponseMs);
  }
  return row.successfulChecks;
}

// ============================================================================
// MAIN AGGREGATION SERVICE
// ============================================================================

/** Totals of a window, from aggregates plus the raw rows aggregates do not cover. */
export interface WindowMetrics {
  totalChecks: number;
  successfulChecks: number;
  /** Null when the window holds no checks. */
  uptimePercentage: number | null;
  avgResponseMs: number | null;
  /** Real percentile over up-check response times (histogram-merged, within ~2.5%). Null below 5 samples. */
  p95ResponseMs: number | null;
}

/** Chart ranges of the monitor detail page. */
export const HISTORY_RANGES = { "24h": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000 } as const;
export type HistoryRange = keyof typeof HISTORY_RANGES;

/** One chart bucket: uptime counts and the mean up-check response time (null when there is none). */
export interface HistoryBucket {
  /** Bucket start (ms). */
  t: number;
  total: number;
  up: number;
  avgMs: number | null;
  /** AI endpoint monitors, 24h only: mean time to first token. */
  firstTokenMs?: number | null;
}

const MIN = 60_000;
const BUCKET_LADDER = [15, 30, 60, 120, 180, 360, 720, 1440].map((m) => m * MIN);
const RANGE_MIN_BUCKET: Record<HistoryRange, number> = { "24h": 15 * MIN, "7d": 120 * MIN, "30d": 360 * MIN };

/**
 * Bucket width of a range: about 100 bars, and strictly wider than the check interval, so a bucket expects at least
 * two checks and check jitter never leaves a bucket empty (a 30 minute monitor gets hourly bars). Widths from an hour
 * up divide a day, so hourly aggregates roll up whole. Past the top rung (a daily monitor) the widest bar is used.
 */
export function pickBucketMs(range: HistoryRange, intervalMinutes?: number | null): number {
  const interval = (intervalMinutes ?? 0) * MIN;
  return BUCKET_LADDER.find((width) => width >= RANGE_MIN_BUCKET[range] && width > interval) ?? BUCKET_LADDER[BUCKET_LADDER.length - 1];
}

/**
 * How far back the 7d and 30d charts (and their cards) read raw rows for hours without an hourly aggregate: enough
 * for normal aggregation lag. Older uncovered hours show no data, so an aggregator outage cannot make one request load
 * the whole raw retention.
 */
export const RAW_GAP_LOOKBACK_MS = 48 * HOUR_MS;

/** Gaps cut to start at `since`, and the ms dropped. */
export function clipGaps(gaps: [number, number][], since: number): { gaps: [number, number][]; skippedMs: number } {
  let skippedMs = 0;
  const kept: [number, number][] = [];
  for (const [a, b] of gaps) {
    skippedMs += Math.max(0, Math.min(b, since) - a);
    if (b > since) kept.push([Math.max(a, since), b]);
  }
  return { gaps: kept, skippedMs };
}

let knownZones: Set<string> | undefined;
/**
 * The canonical name of an IANA zone the runtime lists, else UTC. The zone comes from the browser: canonical names
 * keep the formatter cache to the ~420 listed zones, and offsets like "+05:07" (not whole quarter hours) are refused.
 */
export function validTimeZone(zone: string | null | undefined): string {
  if (!zone || zone.length > 64) return "UTC";
  try {
    const name = new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
    knownZones ??= new Set(Intl.supportedValuesOf("timeZone"));
    // The fixed-offset zones are valid browser zones that the list leaves out.
    return knownZones.has(name) || /^Etc\/GMT[+-]\d{1,2}$/.test(name) ? name : "UTC";
  } catch {
    return "UTC";
  }
}

const zoneFormats = new Map<string, Intl.DateTimeFormat>();
/** Offset of `zone` from UTC at instant `ms`, in ms. */
function zoneOffsetMs(ms: number, zone: string): number {
  let fmt = zoneFormats.get(zone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
    });
    zoneFormats.set(zone, fmt);
  }
  const p = Object.fromEntries(fmt.formatToParts(ms).map((part) => [part.type, Number(part.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - (ms - (((ms % 1000) + 1000) % 1000));
}

/**
 * Bucket starts covering [from, end) on the viewer's wall clock: widths divide a day, so edges fall on local
 * midnight and its multiples (06:00, 08:00 in +05:30, not 05:30, 07:30). Across a DST change a bucket is an hour
 * shorter or longer, as the wall clock is; a wall time the change skips maps to the next real instant.
 */
export function localBucketStarts(from: number, end: number, bucketMs: number, zone: string): number[] {
  const toUtc = (y: number, m: number, d: number, minutes: number) => {
    const wall = Date.UTC(y, m, d, 0, minutes);
    const guess = wall - zoneOffsetMs(wall, zone);
    const t = wall - zoneOffsetMs(guess, zone);
    // A skipped wall time gives two candidates; the later one is the instant after the gap.
    return Math.max(t, wall - zoneOffsetMs(t, zone));
  };
  const local = new Date(from - 86_400_000 + zoneOffsetMs(from - 86_400_000, zone));
  const edges = new Set<number>();
  for (let day = 0; ; day++) {
    const [y, m, d] = [local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + day];
    if (toUtc(y, m, d, 0) >= end) break;
    for (let minutes = 0; minutes < 1440; minutes += bucketMs / 60_000) edges.add(toUtc(y, m, d, minutes));
  }
  const sorted = [...edges].sort((a, b) => a - b);
  // Sub-hour buckets: the hour a fall-back repeats gets its own buckets too, so a 15-minute bar never spans 75 minutes.
  if (bucketMs < 3_600_000) {
    for (let i = sorted.length - 2; i >= 0; i--) {
      const extra: number[] = [];
      for (let t = sorted[i] + bucketMs; t < sorted[i + 1]; t += bucketMs) extra.push(t);
      sorted.splice(i + 1, 0, ...extra);
    }
  }
  const first = sorted.findLastIndex((t) => t <= from);
  return sorted.slice(Math.max(first, 0)).filter((t) => t < end);
}

const MIN_P95_SAMPLES = AGGREGATION_CONFIG.MIN_CHECKS_FOR_P95;
// shortcut: the hourly cursor reads combined rows only, which assumes one run's combined upsert fits in one chunk (7 days back to UTC midnight plus today, at most 192 hours); keep INSERT_CHUNK above that.
const INSERT_CHUNK = 200;

/**
 * Split rows into statements of about `size` rows without ever splitting one (monitor, period): all
 * locations of a period land in a single INSERT, which is atomic, so readers that sum the located rows
 * never see a half-written period. A period larger than `size` gets a statement of its own.
 */
export function chunkWholePeriods<T extends { monitorId: string; periodType: string; periodStart: Date }>(
  rows: T[],
  size: number = INSERT_CHUNK,
): T[][] {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = `${row.monitorId}|${row.periodType}|${row.periodStart.getTime()}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  const chunks: T[][] = [];
  let current: T[] = [];
  for (const group of groups.values()) {
    if (current.length > 0 && current.length + group.length > size) {
      chunks.push(current);
      current = [];
    }
    current.push(...group);
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

const isUpSample = (row: CheckRow) =>
  row.isUp && row.responseTimeMs !== null && row.responseTimeMs > 0;

/** Read the raw checks of the given [from, to) ranges (excluding superseded synthetic rows and checks that could not run). */
async function fetchCheckRows(
  monitorId: string,
  ranges: [number, number][],
  location?: string | null,
): Promise<CheckRow[]> {
  if (ranges.length === 0) return [];
  return db
    .select({
      checkedAt: monitorResults.checkedAt,
      location: monitorResults.location,
      isUp: monitorResults.isUp,
      responseTimeMs: monitorResults.responseTimeMs,
      isStatusChange: monitorResults.isStatusChange,
      executionGroupId: monitorResults.executionGroupId,
      inMaintenance: monitorResults.inMaintenance,
      expectedLocations: sql<string[] | null>`CASE WHEN jsonb_typeof(${monitorResults.details}->'expectedLocations') = 'array' THEN ${monitorResults.details}->'expectedLocations' END`,
    })
    .from(monitorResults)
    .where(
      and(
        eq(monitorResults.monitorId, monitorId),
        or(
          ...ranges.map(([from, to]) =>
            and(
              gte(monitorResults.checkedAt, new Date(from)),
              lt(monitorResults.checkedAt, new Date(to)),
            ),
          ),
        ),
        excludeSupersededSyntheticResults,
        excludeUncheckedResults,
        location ? eq(monitorResults.location, location as MonitoringLocation) : undefined,
      ),
    );
}

/**
 * Where hourly aggregation starts for one monitor: 24h back normally, further back (to its newest existing
 * hourly row) after an outage, never before the UTC midnight 7 days back (where the daily lookback starts, so
 * both tables cover the same whole days). No hourly rows at all means that floor.
 */
export function hourlyLookbackStart(currentHour: Date, newestHourly: Date | null): Date {
  const floor = truncateToDay(currentHour);
  floor.setUTCDate(floor.getUTCDate() - AGGREGATION_CONFIG.DAILY_LOOKBACK_DAYS);
  const normal = currentHour.getTime() - AGGREGATION_CONFIG.HOURLY_LOOKBACK_HOURS * 3_600_000;
  return new Date(Math.max(floor.getTime(), newestHourly ? Math.min(normal, newestHourly.getTime()) : floor.getTime()));
}

/**
 * Monitor Aggregation Service
 *
 * Handles computation and storage of hourly and daily monitor metrics.
 */
export class MonitorAggregationService {
  /**
   * Run hourly aggregation for all monitors
   * Computes metrics for the previous complete hour(s)
   */
  async runHourlyAggregation(): Promise<AggregationResult> {
    const currentHour = truncateToHour(new Date());
    // The widest window; each monitor then narrows it from its own newest hourly row (see runAggregation).
    return this.runAggregation("hourly", hourlyLookbackStart(currentHour, null), currentHour);
  }

  /**
   * Run daily aggregation for all monitors
   * Computes metrics for the previous complete day(s).
   * `lookbackDays` lets an operator rebuild further back once (bounded by raw retention).
   */
  async runDailyAggregation(
    lookbackDays: number = AGGREGATION_CONFIG.DAILY_LOOKBACK_DAYS,
  ): Promise<AggregationResult> {
    const currentDay = truncateToDay(new Date());
    const lookbackStart = new Date(currentDay);
    lookbackStart.setUTCDate(lookbackStart.getUTCDate() - lookbackDays);
    return this.runAggregation("daily", lookbackStart, currentDay);
  }

  /**
   * Aggregate every monitor that is enabled or has raw rows in the lookback. A monitor paused (or an
   * aggregator outage) mid-period would otherwise lose its last partial hour/day for good.
   */
  private async runAggregation(
    periodType: AggregationPeriod,
    lookbackStart: Date,
    end: Date,
  ): Promise<AggregationResult> {
    const startTime = Date.now();
    const label = periodType === "hourly" ? "Hourly" : "Daily";
    const result: AggregationResult = {
      success: true,
      periodType,
      monitorsProcessed: 0,
      aggregatesCreated: 0,
      aggregatesUpdated: 0,
      duration: 0,
      errors: [],
    };

    try {
      const hasRecentRows = sql`exists (
        select 1 from monitor_results r
        where r.monitor_id = ${monitors.id}
          and r.checked_at >= ${lookbackStart.toISOString()}::timestamptz
      )`;
      let offset = 0;
      let hasMore = true;

      while (hasMore) {
        const monitorBatch = await db
          .select({ id: monitors.id })
          .from(monitors)
          .where(and(liveMonitor(), or(eq(monitors.enabled, true), hasRecentRows)))
          // Stable order, or offset paging can skip or repeat monitors between batches.
          .orderBy(monitors.id)
          .limit(AGGREGATION_CONFIG.MONITOR_BATCH_SIZE)
          .offset(offset);

        // Hourly: each monitor catches up from its own newest hourly row, so one monitor's progress never
        // hides another's gap. One grouped lookup per batch (monitor_aggregates_monitor_time_idx).
        const newestHourly = new Map<string, Date>();
        if (periodType === "hourly" && monitorBatch.length > 0) {
          const newest = await db
            .select({
              monitorId: monitorAggregates.monitorId,
              periodStart: sql<Date>`max(${monitorAggregates.periodStart})`.mapWith(monitorAggregates.periodStart),
            })
            .from(monitorAggregates)
            .where(and(
              eq(monitorAggregates.periodType, "hourly"),
              // Combined rows only: they are written after the per-location rows, so a run that failed in
              // between must not advance the cursor past hours that still lack their combined row.
              isNull(monitorAggregates.location),
              inArray(monitorAggregates.monitorId, monitorBatch.map((m) => m.id)),
            ))
            .groupBy(monitorAggregates.monitorId);
          for (const row of newest) newestHourly.set(row.monitorId, row.periodStart);
        }

        for (const monitor of monitorBatch) {
          try {
            const { created, updated } = await this.aggregateMonitor(
              monitor.id,
              periodType,
              periodType === "hourly"
                ? hourlyLookbackStart(end, newestHourly.get(monitor.id) ?? null)
                : lookbackStart,
              end,
            );
            result.aggregatesCreated += created;
            result.aggregatesUpdated += updated;
            result.monitorsProcessed++;
          } catch (error) {
            const errorMsg =
              error instanceof Error ? error.message : String(error);
            result.errors.push(
              `Monitor ${monitor.id.substring(0, 8)}: ${errorMsg}`,
            );
          }
        }

        offset += AGGREGATION_CONFIG.MONITOR_BATCH_SIZE;
        hasMore = monitorBatch.length === AGGREGATION_CONFIG.MONITOR_BATCH_SIZE;
      }

      result.duration = Date.now() - startTime;

      if (result.errors.length > 0) {
        console.warn(
          `[AGGREGATION] ${label} completed with ${result.errors.length} errors`,
        );
      } else {
        console.log(
          `[AGGREGATION] ${label} completed: ${result.monitorsProcessed} monitors, ` +
            `${result.aggregatesCreated} created, ${result.aggregatesUpdated} updated`,
        );
      }
    } catch (error) {
      result.success = false;
      result.errors.push(
        error instanceof Error ? error.message : String(error),
      );
      result.duration = Date.now() - startTime;
      console.error(`[AGGREGATION] ${label} aggregation failed:`, error);
    }

    return result;
  }

  /**
   * Recompute every period of [start, end) for one monitor from a single scan of its raw rows
   * (plus a margin so cycles that straddle a boundary are seen whole). Idempotent: upserts the
   * periods that have rows and deletes stale rows of periods that no longer do.
   */
  private async aggregateMonitor(
    monitorId: string,
    periodType: AggregationPeriod,
    start: Date,
    end: Date,
  ): Promise<{ created: number; updated: number }> {
    const unit = PERIOD_MS[periodType];
    const from = start.getTime();
    const to = end.getTime();
    const rows = await fetchCheckRows(monitorId, [
      [from - CYCLE_MARGIN_MS, to + CYCLE_MARGIN_MS],
    ]);
    const resolve = await loadPolicyResolver(monitorId, rows);
    const periodOf = (ms: number) => Math.floor(ms / unit) * unit;

    const inRange = rows.filter((row) => {
      const t = row.checkedAt.getTime();
      return t >= from && t < to;
    });
    const byPeriod = new Map<number, CheckRow[]>();
    for (const row of inRange) {
      const key = periodOf(row.checkedAt.getTime());
      const list = byPeriod.get(key);
      if (list) list.push(row);
      else byPeriod.set(key, [row]);
    }
    const uptimeRows = uptimeRowFilter(rows);
    const checksByPeriod = countChecksBy(rows, resolve, (t) => (t >= from && t < to ? periodOf(t) : null));

    const now = new Date();
    const build = (
      periodStart: number,
      location: MonitoringLocation | null,
      periodRows: CheckRow[],
      counts: { total: number; up: number },
    ): MonitorAggregateInsert => {
      const samples = periodRows.filter(isUpSample).map((row) => row.responseTimeMs!);
      const metrics = computeMetrics({
        totalChecks: counts.total,
        successfulChecks: counts.up,
        failedChecks: counts.total - counts.up,
        responseTimes: samples,
        statusChangeCount: periodRows.filter((row) => row.isStatusChange).length,
      });
      let responseHistogram: ResponseHistogram | null = null;
      if (periodType === "daily" && samples.length > 0) {
        responseHistogram = {};
        for (const ms of samples) addToHistogram(responseHistogram, ms);
      }
      return {
        monitorId,
        periodType,
        periodStart: new Date(periodStart),
        location,
        totalChecks: metrics.totalChecks,
        successfulChecks: metrics.successfulChecks,
        failedChecks: metrics.failedChecks,
        uptimePercentage: metrics.uptimePercentage,
        avgResponseMs: metrics.avgResponseMs,
        minResponseMs: metrics.minResponseMs,
        maxResponseMs: metrics.maxResponseMs,
        p50ResponseMs: metrics.p50ResponseMs,
        p95ResponseMs: metrics.p95ResponseMs,
        p99ResponseMs: metrics.p99ResponseMs,
        totalResponseMs: metrics.totalResponseMs,
        responseSampleCount: metrics.responseSampleCount,
        responseHistogram,
        statusChangeCount: metrics.statusChangeCount,
        updatedAt: now,
      };
    };

    const located: MonitorAggregateInsert[] = [];
    const combined: MonitorAggregateInsert[] = [];
    for (const [periodStart, periodRows] of byPeriod) {
      const byLocation = new Map<string, CheckRow[]>();
      for (const row of periodRows) {
        const list = byLocation.get(row.location);
        if (list) list.push(row);
        else byLocation.set(row.location, [row]);
      }
      for (const [location, locationRows] of byLocation) {
        const counted = uptimeRows(locationRows);
        located.push(
          build(periodStart, location as MonitoringLocation, locationRows, {
            total: counted.length,
            up: counted.filter((row) => row.isUp).length,
          }),
        );
      }
      // Always write the combined row: a period whose cycles all started in the previous period has rows but
      // no checks of its own, and without a combined row readers would fall back to summing regional rows.
      const counts = checksByPeriod.get(periodStart) ?? { total: 0, up: 0 };
      combined.push(build(periodStart, null, periodRows, counts));
    }

    // How far raw history really reaches, read after the raw rows (never before: cleanup advances the watermark before
    // it deletes, so a row missing from the scan above is always covered by the watermark read here).
    // - The oldest ordinary row: retention purges raw rows but keeps status-change rows.
    // - raw_purged_before, the instant before which cleanup has deleted rows: rows it keeps there (status changes,
    //   reports storage refused) are not the whole period, and can be ordinary rows, so the oldest row alone misses it.
    const [bounds] = await db
      .select({
        rawPurgedBefore: monitors.rawPurgedBefore,
        // Aliased and parameterised: drizzle renders columns of a select unqualified, which would bind inside here.
        oldestRaw: sql<Date | null>`(
          SELECT r.checked_at FROM monitor_results r
          WHERE r.monitor_id = ${monitorId} AND NOT r.is_status_change
          ORDER BY r.monitor_id, r.checked_at LIMIT 1
        )`.mapWith(monitorResults.checkedAt),
      })
      .from(monitors)
      .where(eq(monitors.id, monitorId));
    const rawFloor = bounds?.oldestRaw ? bounds.oldestRaw.getTime() : Infinity;
    // An existing aggregate of a period before either bound is never rewritten or deleted (the period holding the
    // oldest row is still recomputed, under the never-shrink guard below).
    const freezeBefore = Math.max(periodOf(rawFloor), bounds?.rawPurgedBefore?.getTime() ?? -Infinity);
    const existing = await db
      .select({
        id: monitorAggregates.id,
        periodStart: monitorAggregates.periodStart,
        location: monitorAggregates.location,
        totalChecks: monitorAggregates.totalChecks,
      })
      .from(monitorAggregates)
      .where(
        and(
          eq(monitorAggregates.monitorId, monitorId),
          eq(monitorAggregates.periodType, periodType),
          gte(monitorAggregates.periodStart, start),
          lt(monitorAggregates.periodStart, end),
        ),
      );
    const frozen = new Set(
      existing.map((row) => row.periodStart.getTime()).filter((t) => t < freezeBefore),
    );

    let created = 0;
    let updated = 0;
    const target = [
      monitorAggregates.monitorId,
      monitorAggregates.periodType,
      monitorAggregates.periodStart,
    ];
    const upsert = async (batch: MonitorAggregateInsert[], withLocation: boolean) => {
      for (const chunk of chunkWholePeriods(batch)) {
        const written = await db
          .insert(monitorAggregates)
          .values(chunk)
          .onConflictDoUpdate({
            target: withLocation ? [...target, monitorAggregates.location] : target,
            // PostgreSQL's ordinary unique index treats NULL locations as distinct.
            ...(withLocation
              ? {}
              : { targetWhere: sql`${monitorAggregates.location} IS NULL` }),
            set: {
              totalChecks: sql`excluded.total_checks`,
              successfulChecks: sql`excluded.successful_checks`,
              failedChecks: sql`excluded.failed_checks`,
              uptimePercentage: sql`excluded.uptime_percentage`,
              avgResponseMs: sql`excluded.avg_response_ms`,
              minResponseMs: sql`excluded.min_response_ms`,
              maxResponseMs: sql`excluded.max_response_ms`,
              p50ResponseMs: sql`excluded.p50_response_ms`,
              p95ResponseMs: sql`excluded.p95_response_ms`,
              p99ResponseMs: sql`excluded.p99_response_ms`,
              totalResponseMs: sql`excluded.total_response_ms`,
              responseSampleCount: sql`excluded.response_sample_count`,
              responseHistogram: sql`excluded.response_histogram`,
              statusChangeCount: sql`excluded.status_change_count`,
              updatedAt: sql`excluded.updated_at`,
            },
            // Every run recomputes the whole lookback, and almost all of it is unchanged: leave those rows alone.
            // They are not returned either, so `updated` counts rows that really changed.
            setWhere: sql`(${sql.join(AGGREGATE_VALUE_COLUMNS.map((c) => sql.raw(`monitor_aggregates.${c}`)), sql`, `)})
              IS DISTINCT FROM (${sql.join(AGGREGATE_VALUE_COLUMNS.map((c) => sql.raw(`excluded.${c}`)), sql`, `)})`,
          })
          .returning({ inserted: sql<boolean>`xmax = 0` });
        for (const { inserted } of written) {
          if (inserted) created++;
          else updated++;
        }
      }
    };
    // The period holding the oldest raw row may be partly purged: never shrink its existing aggregate.
    const existingChecks = new Map(
      existing.map((row) => [`${row.periodStart.getTime()}|${row.location ?? ""}`, row.totalChecks]),
    );
    const boundary = periodOf(rawFloor);
    const purgedBefore = bounds?.rawPurgedBefore?.getTime();
    const writable = (row: MonitorAggregateInsert) => {
      const t = row.periodStart.getTime();
      if (frozen.has(t)) return false;
      // A period cleanup already purged is never created either: its surviving rows are not the whole period.
      if (purgedBefore !== undefined && t < purgedBefore) return false;
      if (t !== boundary) return true;
      const previous = existingChecks.get(`${t}|${row.location ?? ""}`);
      return previous === undefined || (row.totalChecks ?? 0) >= previous;
    };
    await upsert(located.filter(writable), true);
    await upsert(combined.filter(writable), false);

    // Delete rows of this range that the data no longer supports (e.g. the last raw rows of a period were
    // removed, or a superseded synthetic row was replaced), instead of keeping a stale aggregate forever.
    const keep = new Set(
      [...located, ...combined].map(
        (row) => `${row.periodStart.getTime()}|${row.location ?? ""}`,
      ),
    );
    const rawReachesBack = periodOf(rawFloor);
    const stale = existing
      .filter(
        (row) =>
          row.periodStart.getTime() > rawReachesBack &&
          !frozen.has(row.periodStart.getTime()) &&
          !keep.has(`${row.periodStart.getTime()}|${row.location ?? ""}`),
      )
      .map((row) => row.id);
    if (stale.length > 0) {
      await db.delete(monitorAggregates).where(inArray(monitorAggregates.id, stale));
    }

    return { created, updated };
  }

  /**
   * Aggregated rows of a window, one logical row per period: the combined row, or the location rollups when
   * an older period has no combined row. A location filter reads that location's rows.
   */
  private async loadAggregateRows(
    monitorId: string,
    periodType: AggregationPeriod,
    startTime: Date,
    endTime: Date,
    location?: MonitoringLocation | null,
  ): Promise<AggregateRow[]> {
    const conditions = [
      eq(monitorAggregates.monitorId, monitorId),
      eq(monitorAggregates.periodType, periodType),
      gte(monitorAggregates.periodStart, startTime),
      lt(monitorAggregates.periodStart, endTime),
    ];

    if (location) {
      conditions.push(eq(monitorAggregates.location, location));
    }

    const rows = await db
      .select()
      .from(monitorAggregates)
      .where(and(...conditions))
      .orderBy(desc(monitorAggregates.periodStart));

    // Prefer a combined row per period; older periods may only have location rollups.
    const combinedPeriods = new Set(
      rows
        .filter((row) => row.location === null)
        .map((row) => row.periodStart.getTime()),
    );
    return location
      ? rows
      : rows.filter(
          (row) =>
            row.location === null ||
            !combinedPeriods.has(row.periodStart.getTime()),
        );
  }

  /**
   * Get aggregated metrics for a monitor within a time range
   * Used by the UI to display 30d/90d/1yr metrics
   */
  async getAggregatedMetrics(
    monitorId: string,
    periodType: AggregationPeriod,
    startTime: Date,
    endTime: Date,
    location?: MonitoringLocation | null,
  ): Promise<{
    uptimePercentage: number;
    avgResponseMs: number | null;
    p95ResponseMs: number | null;
    totalChecks: number;
    /** Exact count of up checks (no rebuilding from the rounded percentage). */
    successfulChecks: number;
    /** Sum and count of the up-check response times behind avgResponseMs. */
    totalResponseMs: number;
    responseSampleCount: number;
    /** Merged response-time histogram of the window (see ResponseHistogram). */
    histogram: ResponseHistogram;
    /** Start times (ms) of the periods that have aggregate rows. */
    periodStarts: number[];
    /** End of the newest aggregated period; raw results from there on are not yet aggregated. Null when there are none. */
    coveredTo: Date | null;
  }> {
    const aggregates = await this.loadAggregateRows(
      monitorId,
      periodType,
      startTime,
      endTime,
      location,
    );

    if (aggregates.length === 0) {
      return {
        uptimePercentage: 0,
        avgResponseMs: null,
        p95ResponseMs: null,
        totalChecks: 0,
        successfulChecks: 0,
        totalResponseMs: 0,
        responseSampleCount: 0,
        histogram: {},
        periodStarts: [],
        coveredTo: null,
      };
    }

    let totalChecks = 0;
    let successfulChecks = 0;
    let totalResponseMs = 0;
    let responseSampleCount = 0;
    const histogram: ResponseHistogram = {};

    for (const agg of aggregates) {
      totalChecks += agg.totalChecks;
      successfulChecks += agg.successfulChecks;
      const part = histogramOfRow(agg);
      totalResponseMs += agg.totalResponseMs ?? 0;
      responseSampleCount += part.samples;
      for (const [bucket, count] of Object.entries(part.histogram)) {
        histogram[bucket] = (histogram[bucket] ?? 0) + count;
      }
    }

    return {
      uptimePercentage: Number(
        (totalChecks > 0 ? (successfulChecks / totalChecks) * 100 : 0).toFixed(2),
      ),
      avgResponseMs:
        responseSampleCount > 0
          ? Math.round(totalResponseMs / responseSampleCount)
          : null,
      p95ResponseMs:
        responseSampleCount >= MIN_P95_SAMPLES
          ? histogramPercentile(histogram, 95)
          : null,
      totalChecks,
      successfulChecks,
      totalResponseMs,
      responseSampleCount,
      histogram,
      periodStarts: aggregates.map((agg) => agg.periodStart.getTime()),
      coveredTo: new Date(
        Math.max(...aggregates.map((agg) => agg.periodStart.getTime())) +
          PERIOD_MS[periodType],
      ),
    };
  }

  /**
   * Metrics of [windowStart, now]: the aggregate rows plus the raw checks of every part of the window the
   * aggregates do not cover. The gaps are found from the periods that actually have rows (the oldest partial
   * period, the in-progress one, and any period the aggregator missed or skipped), so a pause or an aggregator
   * outage does not hide checks. Without a location filter uptime counts checks (cycles), with one it counts
   * that region's rows.
   *
   * The gaps are summarised in the database (one row per distinct cycle shape, one per response bucket), never
   * loaded as rows, so a window with no aggregates at all costs the same memory as a full one.
   */
  async getWindowMetrics(
    monitorId: string,
    periodType: AggregationPeriod,
    windowStart: Date,
    now: Date,
    location?: MonitoringLocation | null,
    /** Read raw rows only for gaps after this instant (see RAW_GAP_LOOKBACK_MS); older gaps count nothing. */
    rawSince?: number,
  ): Promise<WindowMetrics> {
    const unit = PERIOD_MS[periodType];
    const first = Math.ceil(windowStart.getTime() / unit) * unit;
    const last = Math.floor(now.getTime() / unit) * unit;
    // The in-progress period is always read raw, so never also from an aggregate row.
    const agg = await this.getAggregatedMetrics(
      monitorId,
      periodType,
      windowStart,
      new Date(last),
      location,
    );
    const covered = new Set(agg.periodStarts);

    const gaps: [number, number][] = [];
    const addGap = (gapFrom: number, gapTo: number) => {
      if (gapTo <= gapFrom) return;
      const previous = gaps[gaps.length - 1];
      if (previous && previous[1] === gapFrom) previous[1] = gapTo;
      else gaps.push([gapFrom, gapTo]);
    };
    addGap(windowStart.getTime(), Math.min(first, now.getTime() + 1));
    for (let p = first; p < last; p += unit) {
      if (!covered.has(p)) addGap(p, p + unit);
    }
    addGap(Math.max(last, first), now.getTime() + 1);
    if (rawSince !== undefined) gaps.splice(0, gaps.length, ...clipGaps(gaps, rawSince).gaps);

    let totalChecks = agg.totalChecks;
    let successfulChecks = agg.successfulChecks;
    let totalResponseMs = agg.totalResponseMs;
    let responseSampleCount = agg.responseSampleCount;
    const histogram: ResponseHistogram = { ...agg.histogram };

    if (gaps.length > 0) {
      const inRanges = (column: SQL | typeof monitorResults.checkedAt, ranges: [number, number][]) =>
        sql.join(
          ranges.map(
            ([a, b]) =>
              sql`(${column} >= ${new Date(a).toISOString()}::timestamptz AND ${column} < ${new Date(b).toISOString()}::timestamptz)`,
          ),
          sql` OR `,
        );
      // Response-time samples keep maintenance checks; the uptime counts below leave them out.
      const base = and(
        eq(monitorResults.monitorId, monitorId),
        excludeSupersededSyntheticResults,
        location ? eq(monitorResults.location, location) : undefined,
      );
      const counted = and(base, excludeUncheckedResults, excludeMaintenanceResults);

      if (location) {
        const [counts] = await db
          .select({
            total: sql<number>`count(*)::int`,
            up: sql<number>`(count(*) filter (where ${monitorResults.isUp}))::int`,
          })
          .from(monitorResults)
          .where(and(counted, sql`(${inRanges(monitorResults.checkedAt, gaps)})`));
        totalChecks += counts?.total ?? 0;
        successfulChecks += counts?.up ?? 0;
      } else {
        const configured = await loadConfiguredPolicy(monitorId);
        const margin = gaps.map(([a, b]): [number, number] => [a - CYCLE_MARGIN_MS, b + CYCLE_MARGIN_MS]);
        const shapes = await cycleShapes({
          monitorIds: [monitorId],
          base: counted!,
          margin,
          firstAtFilter: inRanges(sql`min(first_at)`, gaps),
          nowIso: now.toISOString(),
        });
        for (const shape of shapes) {
          const policy = shape.strategy
            ? { strategy: shape.strategy, threshold: shape.threshold ?? 50, expected: shape.expected ?? 0 }
            : configured && { ...configured, expected: shape.expected ?? Math.max(configured.expected, shape.observed) };
          if (policy && shape.recent && shape.observed < policy.expected) continue; // still in flight
          totalChecks += shape.cycles;
          if (cycleUpFromCounts(policy || null, shape.observed, shape.up)) successfulChecks += shape.cycles;
        }
        const [solo] = await db
          .select({
            total: sql<number>`count(*)::int`,
            up: sql<number>`(count(*) filter (where ${monitorResults.isUp}))::int`,
          })
          .from(monitorResults)
          .where(and(counted, sql`${monitorResults.executionGroupId} IS NULL`, sql`(${inRanges(monitorResults.checkedAt, gaps)})`));
        totalChecks += solo?.total ?? 0;
        successfulChecks += solo?.up ?? 0;
      }

      const bucket = sql<number>`floor(ln(${monitorResults.responseTimeMs}) / ${HISTOGRAM_LN})::int`;
      const samples = await db
        .select({
          bucket,
          n: sql<number>`count(*)::int`,
          sum: sql<number>`sum(${monitorResults.responseTimeMs})::bigint`,
        })
        .from(monitorResults)
        .where(
          and(
            base,
            eq(monitorResults.isUp, true),
            sql`${monitorResults.responseTimeMs} > 0`,
            sql`(${inRanges(monitorResults.checkedAt, gaps)})`,
          ),
        )
        .groupBy(sql`1`);
      for (const sample of samples) {
        responseSampleCount += Number(sample.n);
        totalResponseMs += Number(sample.sum);
        const key = String(sample.bucket);
        histogram[key] = (histogram[key] ?? 0) + Number(sample.n);
      }
    }

    return {
      totalChecks,
      successfulChecks,
      uptimePercentage: totalChecks > 0 ? (successfulChecks / totalChecks) * 100 : null,
      avgResponseMs:
        responseSampleCount > 0 ? Math.round(totalResponseMs / responseSampleCount) : null,
      p95ResponseMs:
        responseSampleCount >= MIN_P95_SAMPLES ? histogramPercentile(histogram, 95) : null,
    };
  }

  /**
   * Chart buckets of [now - range, now]. 24h reads raw rows. 7d and 30d read the hourly aggregates, and raw rows only
   * for the hours no aggregate covers (the partial first hour, the in-progress hour, hours the aggregator missed or a
   * pause left empty): the same split as getWindowMetrics, so the buckets add up to the window's totals. Raw rows are
   * counted with the aggregator's rules (countChecksBy). A bucket without checks has total 0: no data, never down.
   */
  async getHistory(
    monitorId: string,
    range: HistoryRange,
    now: Date,
    options: { intervalMinutes?: number | null; location?: MonitoringLocation | null; firstToken?: boolean; timeZone?: string } = {},
  ): Promise<{ bucketMs: number; from: number; buckets: HistoryBucket[] }> {
    const { location } = options;
    const bucketMs = pickBucketMs(range, options.intervalMinutes);
    const nowMs = now.getTime();
    const from = nowMs - HISTORY_RANGES[range];
    const end = nowMs + 1;
    // Hourly aggregates (7d, 30d) cannot be split, so in a part-hour zone (India +5:30, Nepal +5:45) each local edge
    // moves back to the UTC hour it falls in: every bucket then holds exactly the hours it is labelled with.
    // Floor before trimming at end: a local edge up to an hour past now still floors to an hour that holds the newest checks.
    const hourly = range !== "24h";
    const starts = localBucketStarts(from, hourly ? end + HOUR_MS : end, bucketMs, options.timeZone ?? "UTC")
      .map((t) => (hourly ? Math.floor(t / HOUR_MS) * HOUR_MS : t))
      .filter((t) => t < end);
    // Start of the bucket holding t (the last start <= t).
    const bucketOf = (t: number) => {
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= t) lo = mid;
        else hi = mid - 1;
      }
      return starts[lo];
    };
    const sums = new Map<number, { total: number; up: number; rtSum: number; rtN: number }>();
    const entry = (t: number) => {
      const key = bucketOf(t);
      const found = sums.get(key);
      if (found) return found;
      const created = { total: 0, up: 0, rtSum: 0, rtN: 0 };
      sums.set(key, created);
      return created;
    };

    let gaps: [number, number][] = [[from, end]];
    if (range !== "24h") {
      const first = Math.ceil(from / HOUR_MS) * HOUR_MS;
      const last = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
      const aggregates = first < last
        ? await this.loadAggregateRows(monitorId, "hourly", new Date(first), new Date(last), location)
        : [];
      const covered = new Set<number>();
      for (const row of aggregates) {
        covered.add(row.periodStart.getTime());
        const e = entry(row.periodStart.getTime());
        e.total += row.totalChecks;
        e.up += row.successfulChecks;
        e.rtSum += row.totalResponseMs ?? 0;
        e.rtN += sampleCountOfRow(row);
      }
      gaps = [];
      const addGap = (a: number, b: number) => {
        if (b <= a) return;
        const previous = gaps[gaps.length - 1];
        if (previous && previous[1] === a) previous[1] = b;
        else gaps.push([a, b]);
      };
      addGap(from, Math.min(first, end));
      for (let p = first; p < last; p += HOUR_MS) {
        if (!covered.has(p)) addGap(p, p + HOUR_MS);
      }
      addGap(Math.max(last, first), end);
      const clipped = clipGaps(gaps, nowMs - RAW_GAP_LOOKBACK_MS);
      gaps = clipped.gaps;
      const skippedHours = Math.floor(clipped.skippedMs / HOUR_MS);
      if (skippedHours > 0) {
        console.warn(`[HISTORY] Monitor ${monitorId.substring(0, 8)}: ${skippedHours} hours without hourly aggregates older than 48h shown as no data`);
      }
    }

    if (gaps.length > 0) {
      // Rows an hour either side of each gap, so a cycle straddling its edge is judged whole.
      const margin: [number, number][] = [];
      for (const [a, b] of gaps) {
        const previous = margin[margin.length - 1];
        if (previous && a - CYCLE_MARGIN_MS <= previous[1]) previous[1] = b + CYCLE_MARGIN_MS;
        else margin.push([a - CYCLE_MARGIN_MS, b + CYCLE_MARGIN_MS]);
      }
      const inGap = (t: number) => gaps.some(([a, b]) => t >= a && t < b);
      // shortcut: gap rows are loaded, not summarised in SQL. On 24h that is the whole day (~1,560 rows per region at a
      // 1-minute interval); on 7d and 30d at most the last 48 hours (RAW_GAP_LOOKBACK_MS), normally the in-progress hour
      // or two. Summarise per bucket in SQL, like getWindowMetrics, if that bites.
      const rows = await fetchCheckRows(monitorId, margin);
      const resolve = await loadPolicyResolver(monitorId, rows);
      const counts = countChecksBy(rows, resolve, (t) => (inGap(t) ? bucketOf(t) : null), nowMs, location);
      for (const [t, c] of counts) {
        const e = entry(t);
        e.total += c.total;
        e.up += c.up;
      }
      for (const row of rows) {
        const t = row.checkedAt.getTime();
        if ((location && row.location !== location) || !isUpSample(row) || !inGap(t)) continue;
        const e = entry(t);
        e.rtSum += row.responseTimeMs!;
        e.rtN++;
      }
    }

    // Time to first token has no aggregate, so the AI endpoint's dashed line is drawn from raw rows on 24h only.
    const firstToken = new Map<number, { sum: number; n: number }>();
    if (options.firstToken && range === "24h") {
      const ms = sql<number>`((${monitorResults.details}->'ai'->>'firstTokenMs')::float)`;
      // Summed per UTC quarter hour, which every zone's local edges align with (offsets are whole quarter hours).
      const rows = await db
        .select({
          slot: sql<number>`floor(extract(epoch from ${monitorResults.checkedAt}) / 900)`,
          sum: sql<number>`sum(${ms})`,
          n: sql<number>`count(*)::int`,
        })
        .from(monitorResults)
        .where(
          and(
            eq(monitorResults.monitorId, monitorId),
            gte(monitorResults.checkedAt, new Date(from)),
            lt(monitorResults.checkedAt, new Date(end)),
            eq(monitorResults.isUp, true),
            sql`jsonb_typeof(${monitorResults.details}->'ai'->'firstTokenMs') = 'number'`,
            location ? eq(monitorResults.location, location) : undefined,
          ),
        )
        .groupBy(sql`1`);
      for (const row of rows) {
        const key = bucketOf(Number(row.slot) * 900_000);
        const acc = firstToken.get(key) ?? { sum: 0, n: 0 };
        acc.sum += Number(row.sum);
        acc.n += Number(row.n);
        firstToken.set(key, acc);
      }
    }

    const buckets: HistoryBucket[] = [];
    for (const t of starts) {
      const e = sums.get(t);
      const ft = firstToken.get(t);
      buckets.push({
        t,
        total: e?.total ?? 0,
        up: e?.up ?? 0,
        avgMs: e && e.rtN > 0 ? Math.round(e.rtSum / e.rtN) : null,
        ...(options.firstToken && range === "24h" ? { firstTokenMs: ft ? Math.round(ft.sum / ft.n) : null } : {}),
      });
    }
    return { bucketMs, from, buckets };
  }

  /**
   * Check counts of [from, now] for many monitors in a constant number of queries (aggregates, monitor config,
   * cycle summary, solo rows), for the public status page. Completed hours come from the hourly aggregates;
   * hours without an aggregate row and the in-progress hour are summarised from raw rows with the same cycle
   * rule as getWindowMetrics.
   */
  async getCheckCountsForMonitors(
    monitorIds: string[],
    from: Date,
    now: Date,
    /** Exclusive end of the counted period (a past day's midnight); defaults to now, inclusive. Cycles are read
     * and judged up to `end` plus one cycle margin, so one that started before `end` and finished after it counts in full. */
    end?: Date,
  ): Promise<Map<string, { totalChecks: number; successfulChecks: number }>> {
    const out = new Map<string, { totalChecks: number; successfulChecks: number }>();
    await this.readCheckCounts(monitorIds, from, now, end ? end.getTime() : now.getTime() + 1, false, (id, _hour, total, up) => {
      const current = out.get(id) ?? { totalChecks: 0, successfulChecks: 0 };
      current.totalChecks += total;
      current.successfulChecks += up;
      out.set(id, current);
    });
    return out;
  }

  /**
   * The same counts split by UTC hour, for the 24-hour bars of the monitor list, with the average response time of the
   * whole period (up checks, as in getWindowMetrics). One query more than getCheckCountsForMonitors, never one per monitor.
   */
  async getHourlyCheckCountsForMonitors(
    monitorIds: string[],
    from: Date,
    now: Date,
  ): Promise<Map<string, { hours: Map<number, { total: number; up: number }>; avgResponseMs: number | null }>> {
    const hours = new Map<string, Map<number, { total: number; up: number }>>();
    const responses = await this.readCheckCounts(monitorIds, from, now, now.getTime() + 1, true, (id, hour, total, up) => {
      const ofMonitor = hours.get(id) ?? new Map<number, { total: number; up: number }>();
      const current = ofMonitor.get(hour) ?? { total: 0, up: 0 };
      ofMonitor.set(hour, { total: current.total + total, up: current.up + up });
      hours.set(id, ofMonitor);
    });
    return new Map(monitorIds.map((id) => {
      const response = responses.get(id);
      return [id, { hours: hours.get(id) ?? new Map(), avgResponseMs: response?.n ? Math.round(response.sum / response.n) : null }];
    }));
  }

  /** Calls `add` with counts of each monitor, with the UTC hour (ms) when `byHour`. Response times are read only then. */
  private async readCheckCounts(
    monitorIds: string[],
    from: Date,
    now: Date,
    endMs: number,
    byHour: boolean,
    add: (monitorId: string, hour: number, total: number, up: number) => void,
  ): Promise<Map<string, { sum: number; n: number }>> {
    const responses = new Map<string, { sum: number; n: number }>();
    if (monitorIds.length === 0) return responses;
    const addResponse = (id: string, sum: number, n: number) => {
      const current = responses.get(id) ?? { sum: 0, n: 0 };
      responses.set(id, { sum: current.sum + sum, n: current.n + n });
    };
    const lastHour = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
    const aggregateRows = await db
      .select({
        monitorId: monitorAggregates.monitorId,
        periodStart: monitorAggregates.periodStart,
        location: monitorAggregates.location,
        totalChecks: monitorAggregates.totalChecks,
        successfulChecks: monitorAggregates.successfulChecks,
        totalResponseMs: monitorAggregates.totalResponseMs,
        avgResponseMs: monitorAggregates.avgResponseMs,
        responseSampleCount: monitorAggregates.responseSampleCount,
      })
      .from(monitorAggregates)
      .where(
        and(
          inArray(monitorAggregates.monitorId, monitorIds),
          eq(monitorAggregates.periodType, "hourly"),
          gte(monitorAggregates.periodStart, from),
          // A whole hour only: an hourly row that would extend past an unaligned `end` is read raw instead.
          lt(monitorAggregates.periodStart, new Date(Math.min(lastHour, Math.floor(endMs / HOUR_MS) * HOUR_MS))),
        ),
      );
    // One logical row per (monitor, hour): the combined row, else the location rollups.
    const combined = new Set(
      aggregateRows.filter((r) => r.location === null).map((r) => `${r.monitorId}|${r.periodStart.getTime()}`),
    );
    const covered: { ids: string[]; hours: string[] } = { ids: [], hours: [] };
    const seen = new Set<string>();
    for (const row of aggregateRows) {
      const key = `${row.monitorId}|${row.periodStart.getTime()}`;
      if (row.location !== null && combined.has(key)) continue;
      add(row.monitorId, row.periodStart.getTime(), row.totalChecks, row.successfulChecks);
      addResponse(row.monitorId, row.totalResponseMs ?? 0, sampleCountOfRow(row));
      if (!seen.has(key)) {
        seen.add(key);
        covered.ids.push(row.monitorId);
        covered.hours.push(row.periodStart.toISOString());
      }
    }

    const configs = await db
      .select({ id: monitors.id, config: monitors.config })
      .from(monitors)
      .where(inArray(monitors.id, monitorIds));
    const configured = new Map(
      configs.map((m) => {
        const lc = m.config?.locationConfig;
        if (!lc?.enabled || !lc.locations?.length) return [m.id, null] as const;
        const { strategy, threshold } = monitorCyclePolicy(lc);
        return [m.id, { strategy, threshold, expected: new Set(lc.locations).size }] as const;
      }),
    );

    // (monitor, hour) pairs already counted from aggregates, passed as JSON (array params do not bind reliably).
    const coveredJson = JSON.stringify(covered.ids.map((m, i) => ({ m, h: covered.hours[i] })));
    const notCovered = (mid: SQL, at: SQL) =>
      covered.ids.length === 0
        ? sql`true`
        : sql`NOT ((${mid}, to_timestamp(floor(extract(epoch from ${at}) / 3600) * 3600)) IN (
            SELECT c.m, c.h FROM jsonb_to_recordset(${coveredJson}::jsonb) AS c(m uuid, h timestamptz)))`;
    const fromIso = from.toISOString();
    const toIso = new Date(endMs).toISOString();

    // Raw rows are read only where no aggregate row counted them: the partial first hour, hours without an
    // aggregate, and the tail (in-progress hour), per monitor.
    const fromMs = from.getTime();
    const aggregatedEnd = Math.min(lastHour, endMs);
    const firstFull = Math.ceil(fromMs / HOUR_MS) * HOUR_MS;
    const coveredHours = new Map<string, Set<number>>();
    for (const key of seen) {
      const [id, t] = key.split("|");
      const set = coveredHours.get(id) ?? new Set<number>();
      set.add(Number(t));
      coveredHours.set(id, set);
    }
    const mergeRanges = (ranges: [number, number][]) => {
      const merged: [number, number][] = [];
      for (const [a, b] of ranges.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])) {
        const last = merged[merged.length - 1];
        if (last && a <= last[1]) last[1] = Math.max(last[1], b);
        else merged.push([a, b]);
      }
      return merged;
    };
    const rawRanges = new Map<string, [number, number][]>();
    for (const id of monitorIds) {
      const have = coveredHours.get(id);
      const ranges: [number, number][] = [[fromMs, Math.min(firstFull, endMs)], [Math.max(aggregatedEnd, fromMs), endMs]];
      for (let p = firstFull; p < aggregatedEnd; p += HOUR_MS) if (!have?.has(p)) ranges.push([p, p + HOUR_MS]);
      rawRanges.set(id, mergeRanges(ranges));
    }
    const toRecords = (widen: number) =>
      monitorIds.flatMap((id) =>
        mergeRanges(rawRanges.get(id)!.map(([a, b]): [number, number] => [a - widen, Math.min(b + widen, now.getTime() + 1)])).map(([a, b]) => ({
          m: id,
          f: new Date(a).toISOString(),
          t: new Date(b).toISOString(),
        })),
      );
    const shapes = await cycleShapes({
      monitorIds,
      base: and(inArray(monitorResults.monitorId, monitorIds), uptimeResults)!,
      // A cycle that started before `end` may finish after it: read a cycle margin past each range.
      monitorRanges: toRecords(CYCLE_MARGIN_MS),
      firstAtFilter: sql`min(first_at) >= ${fromIso}::timestamptz AND min(first_at) < ${toIso}::timestamptz AND ${notCovered(sql`mid`, sql`min(first_at)`)}`,
      nowIso: now.toISOString(),
      byHour,
    });
    for (const shape of shapes) {
      const base = configured.get(shape.monitor_id) ?? null;
      const policy = shape.strategy
        ? { strategy: shape.strategy, threshold: shape.threshold ?? 50, expected: shape.expected ?? 0 }
        : base && { ...base, expected: shape.expected ?? Math.max(base.expected, shape.observed) };
      if (policy && shape.recent && shape.observed < policy.expected) continue;
      add(shape.monitor_id, Date.parse(shape.day), shape.cycles, cycleUpFromCounts(policy || null, shape.observed, shape.up) ? shape.cycles : 0);
    }

    const soloRanges = toRecords(0);
    const solo = soloRanges.length === 0 ? [] : await executeWithoutJit<{ monitor_id: string; hour: number | null; total: number; up: number }>(sql`
      SELECT ${monitorResults.monitorId} AS monitor_id, ${byHour ? sql`floor(extract(epoch from ${monitorResults.checkedAt}) / 3600)::int` : sql`NULL::int`} AS hour, count(*)::int AS total,
             (count(*) filter (where ${monitorResults.isUp}))::int AS up
      FROM jsonb_to_recordset(${JSON.stringify(soloRanges)}::jsonb) AS g(m uuid, f timestamptz, t timestamptz)
      JOIN ${monitorResults} ON ${monitorResults.monitorId} = g.m AND ${monitorResults.checkedAt} >= g.f AND ${monitorResults.checkedAt} < g.t
      WHERE ${uptimeResults} AND ${monitorResults.executionGroupId} IS NULL
        AND ${monitorResults.checkedAt} >= ${fromIso}::timestamptz AND ${monitorResults.checkedAt} < ${toIso}::timestamptz
        AND ${notCovered(sql`${monitorResults.monitorId}`, sql`${monitorResults.checkedAt}`)}
      GROUP BY 1, 2`);
    for (const row of solo) add(row.monitor_id, Number(row.hour) * HOUR_MS, Number(row.total), Number(row.up));
    if (!byHour || soloRanges.length === 0) return responses;

    const samples = await executeWithoutJit<{ monitor_id: string; sum: number; n: number }>(sql`
      SELECT ${monitorResults.monitorId} AS monitor_id, sum(${monitorResults.responseTimeMs})::float AS sum, count(*)::int AS n
      FROM jsonb_to_recordset(${JSON.stringify(soloRanges)}::jsonb) AS g(m uuid, f timestamptz, t timestamptz)
      JOIN ${monitorResults} ON ${monitorResults.monitorId} = g.m AND ${monitorResults.checkedAt} >= g.f AND ${monitorResults.checkedAt} < g.t
      WHERE ${excludeSupersededSyntheticResults} AND ${monitorResults.isUp} AND ${monitorResults.responseTimeMs} > 0
      GROUP BY 1`);
    for (const row of samples) addResponse(row.monitor_id, Number(row.sum), Number(row.n));
    return responses;
  }

  /**
   * Raw cycle counts of the given (monitor, UTC day) pairs, for days that have no aggregate row. Reads only each
   * pair's own day (plus a cycle margin) through the monitor_id, checked_at index, with the same cycle rule and
   * maintenance handling as getWindowMetrics' raw gaps, so every surface fills a missing day the same way.
   */
  async getRawCycleCountsForDays(
    pairs: { monitorId: string; day: string }[],
    now: Date,
  ): Promise<{ monitorId: string; day: string; total: number; up: number }[]> {
    // Like every other surface, nothing older than RAW_GAP_LOOKBACK_MS is read raw: such a day without an aggregate is no data.
    const since = now.getTime() - RAW_GAP_LOOKBACK_MS;
    if (pairs.length === 0) return [];
    const DAY = 24 * HOUR_MS;
    const monitorIds = [...new Set(pairs.map((pair) => pair.monitorId))];
    const merge = (ranges: [number, number][]) => {
      const merged: [number, number][] = [];
      for (const [a, b] of ranges.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])) {
        const last = merged[merged.length - 1];
        if (last && a <= last[1]) last[1] = Math.max(last[1], b);
        else merged.push([a, b]);
      }
      return merged;
    };
    const byMonitor = new Map<string, [number, number][]>();
    for (const { monitorId, day } of pairs) {
      const start = Math.max(Date.parse(`${day}T00:00:00Z`), since);
      const end = Math.min(Date.parse(`${day}T00:00:00Z`) + DAY, now.getTime() + 1);
      if (end > start) byMonitor.set(monitorId, [...(byMonitor.get(monitorId) ?? []), [start, end]]);
    }
    const records = (widen: number) =>
      [...byMonitor].flatMap(([m, ranges]) =>
        merge(ranges.map(([a, b]): [number, number] => [a - widen, Math.min(b + widen, now.getTime() + 1)])).map(([a, b]) => ({
          m,
          f: new Date(a).toISOString(),
          t: new Date(b).toISOString(),
        })),
      );
    if (byMonitor.size === 0) return [];
    const dayRanges = JSON.stringify(records(0));
    const out = new Map<string, { monitorId: string; day: string; total: number; up: number }>();
    const add = (monitorId: string, day: string, total: number, up: number) => {
      const entry = out.get(`${monitorId}|${day}`) ?? { monitorId, day, total: 0, up: 0 };
      entry.total += total;
      entry.up += up;
      out.set(`${monitorId}|${day}`, entry);
    };

    const configs = await db.select({ id: monitors.id, config: monitors.config }).from(monitors).where(inArray(monitors.id, monitorIds));
    const configured = new Map(
      configs.map((m) => {
        const lc = m.config?.locationConfig;
        if (!lc?.enabled || !lc.locations?.length) return [m.id, null] as const;
        const { strategy, threshold } = monitorCyclePolicy(lc);
        return [m.id, { strategy, threshold, expected: new Set(lc.locations).size }] as const;
      }),
    );
    const shapes = await cycleShapes({
      monitorIds,
      base: and(inArray(monitorResults.monitorId, monitorIds), uptimeResults)!,
      monitorRanges: records(CYCLE_MARGIN_MS),
      // Cycles are counted on the day of their earliest row, and only for the requested (monitor, day) pairs.
      firstAtFilter: sql`EXISTS (SELECT 1 FROM jsonb_to_recordset(${dayRanges}::jsonb) AS p(m uuid, f timestamptz, t timestamptz)
        WHERE p.m = mid AND min(first_at) >= p.f AND min(first_at) < p.t)`,
      nowIso: now.toISOString(),
    });
    const wanted = new Set(pairs.map((pair) => `${pair.monitorId}|${pair.day}`));
    for (const shape of shapes) {
      if (!wanted.has(`${shape.monitor_id}|${shape.day}`)) continue; // a merged range can span a neighbouring day that has an aggregate
      const base = configured.get(shape.monitor_id) ?? null;
      const policy = shape.strategy
        ? { strategy: shape.strategy, threshold: shape.threshold ?? 50, expected: shape.expected ?? 0 }
        : base && { ...base, expected: shape.expected ?? Math.max(base.expected, shape.observed) };
      if (policy && shape.recent && shape.observed < policy.expected) continue;
      add(shape.monitor_id, shape.day, shape.cycles, cycleUpFromCounts(policy || null, shape.observed, shape.up) ? shape.cycles : 0);
    }
    const solo = await executeWithoutJit<{ monitor_id: string; day: string; total: number; up: number }>(sql`
      SELECT ${monitorResults.monitorId} AS monitor_id, to_char(${monitorResults.checkedAt} at time zone 'UTC', 'YYYY-MM-DD') AS day,
             count(*)::int AS total, (count(*) filter (where ${monitorResults.isUp}))::int AS up
      FROM jsonb_to_recordset(${dayRanges}::jsonb) AS g(m uuid, f timestamptz, t timestamptz)
      JOIN ${monitorResults} ON ${monitorResults.monitorId} = g.m AND ${monitorResults.checkedAt} >= g.f AND ${monitorResults.checkedAt} < g.t
      WHERE ${uptimeResults} AND ${monitorResults.executionGroupId} IS NULL
      GROUP BY 1, 2`);
    for (const row of solo) if (wanted.has(`${row.monitor_id}|${row.day}`)) add(row.monitor_id, row.day, Number(row.total), Number(row.up));
    return [...out.values()];
  }

  /**
   * Exact p95 of up-check response times since `since` from raw rows (percentile_cont). Used for the 24h
   * window where raw is a few thousand rows; null below the minimum sample count.
   */
  async getRawP95(
    monitorId: string,
    since: Date,
    location?: MonitoringLocation | null,
  ): Promise<number | null> {
    const [row] = await db
      .select({
        samples: sql<number>`count(*)`,
        p95: sql<number | null>`percentile_cont(0.95) within group (order by ${monitorResults.responseTimeMs})`,
      })
      .from(monitorResults)
      .where(
        and(
          eq(monitorResults.monitorId, monitorId),
          gte(monitorResults.checkedAt, since),
          eq(monitorResults.isUp, true),
          sql`${monitorResults.responseTimeMs} > 0`,
          location ? eq(monitorResults.location, location) : undefined,
        ),
      );
    if (!row || Number(row.samples) < MIN_P95_SAMPLES || row.p95 === null) return null;
    return Math.round(Number(row.p95));
  }

  /** True when the monitor is configured for the location or has ever recorded a result there. */
  async monitorHasLocation(
    monitorId: string,
    configuredLocations: readonly string[] | undefined,
    location: string,
  ): Promise<boolean> {
    // Location codes are varchar(50) text; anything else cannot match a row.
    if (location.length === 0 || location.length > 50) return false;
    if (configuredLocations?.includes(location)) return true;
    const [row] = await db
      .select({ id: monitorResults.id })
      .from(monitorResults)
      .where(
        and(
          eq(monitorResults.monitorId, monitorId),
          eq(monitorResults.location, location as MonitoringLocation),
        ),
      )
      .limit(1);
    return Boolean(row);
  }

  /**
   * Deletes one organization's aggregates past its windows, per monitor and period type in batches of
   * `batchSize` on (monitor_id, period_start). Stops at a batch boundary when `shouldStop` says so or after
   * `maxRows`; the next run carries on. Used by DataLifecycleService for multi-tenant cleanup.
   */
  async cleanupOldAggregatesForOrg(
    organizationId: string,
    hourlyRetentionDays: number,
    dailyRetentionDays: number,
    { batchSize = 5000, maxRows = Number.POSITIVE_INFINITY, pauseMs = 100, shouldStop = () => false }: {
      batchSize?: number;
      maxRows?: number;
      pauseMs?: number;
      shouldStop?: () => boolean;
    } = {},
  ): Promise<{ deleted: number; complete: boolean }> {
    for (const days of [hourlyRetentionDays, dailyRetentionDays]) {
      if (!Number.isInteger(days) || days < 1) throw new Error(`Invalid aggregate retention: ${days}`);
    }
    const now = Date.now();
    const cutoffs: Array<[AggregationPeriod, Date]> = [
      ["hourly", new Date(now - hourlyRetentionDays * 24 * 60 * 60 * 1000)],
      ["daily", new Date(now - dailyRetentionDays * 24 * 60 * 60 * 1000)],
    ];

    const orgMonitors = await db
      .select({ id: monitors.id })
      .from(monitors)
      .where(eq(monitors.organizationId, organizationId))
      .orderBy(monitors.id);

    let deleted = 0;
    for (const { id: monitorId } of orgMonitors) {
      for (const [periodType, cutoff] of cutoffs) {
        for (;;) {
          if (shouldStop() || deleted >= maxRows) return { deleted, complete: false };
          const size = Math.min(batchSize, maxRows - deleted);
          const removed = await db.execute<{ id: string }>(sql`
            WITH picked AS (
              SELECT id FROM monitor_aggregates
              WHERE monitor_id = ${monitorId} AND period_type = ${periodType}
                AND period_start < ${cutoff.toISOString()}::timestamptz
              ORDER BY monitor_id, period_start
              LIMIT ${size}
              FOR UPDATE SKIP LOCKED
            )
            DELETE FROM monitor_aggregates a USING picked WHERE a.id = picked.id
            RETURNING a.id`);
          deleted += removed.length;
          if (removed.length < size) break;
          if (pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
        }
      }
    }

    if (deleted > 0) {
      console.log(
        `[AGGREGATION] Cleanup for org ${organizationId.substring(0, 8)}: deleted ${deleted} aggregates`,
      );
    }
    return { deleted, complete: true };
  }
}

// Export singleton instance
export const monitorAggregationService = new MonitorAggregationService();
