/** @jest-environment node */
// Chart buckets against real PostgreSQL: they add up to the stat cards' window totals (same counting, same
// maintenance rule) on the raw path (24h) and the hourly-aggregate path (7d), a pause shows as empty buckets,
// and the reads use the (monitor_id, ...) indexes.
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";
let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
import { listMonitorMaintenanceSpans } from "./maintenance/monitor-spans";
import { monitorAggregationService, RAW_GAP_LOOKBACK_MS, type HistoryRange } from "./monitor-aggregation-service";
import type { MonitoringLocation } from "@/db/schema/types";

const execFileAsync = promisify(execFile);
const name = `monitor_history_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let monitorId: string;
const MIN = 60_000;
const HOUR = 60 * MIN;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../..");
  await execFileAsync(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

/**
 * Two regions every 10 minutes for 30 hours, judged "all": a cycle is down when either region is. Region b is down
 * for two hours (a long outage seen from one region); one cycle runs in maintenance in region a only; nothing is
 * recorded for a 4-hour pause.
 */
const now = Date.now();
const pauseFrom = now - 12 * HOUR;
const pauseTo = now - 8 * HOUR;
const outageFrom = now - 20 * HOUR;
const outageTo = now - 18 * HOUR;
const maintenanceAt = now - 5 * HOUR - 3 * MIN;

beforeAll(async () => {
  await client`TRUNCATE monitors, organization CASCADE`;
  const [organization] = await mockDatabase.insert(schema.organization).values({ name: "Test", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: organization.id, name: "Project" }).returning();
  const [monitor] = await mockDatabase
    .insert(schema.monitors)
    .values({
      organizationId: organization.id,
      projectId: project.id,
      name: "API",
      type: "http_request",
      target: "https://example.com",
      status: "up",
      frequencyMinutes: 10,
      config: { locationConfig: { enabled: true, locations: ["a", "b"], strategy: "all", threshold: 100 } },
    })
    .returning();
  monitorId = monitor.id;

  const rows: (typeof schema.monitorResults.$inferInsert)[] = [];
  // Cycles start on whole 10 minutes, at least 15 minutes in the past, so every cycle has settled.
  const last = Math.floor((now - 15 * MIN) / (10 * MIN)) * 10 * MIN;
  for (let t = last - 30 * HOUR; t <= last; t += 10 * MIN) {
    if (t >= pauseFrom && t < pauseTo) continue;
    const group = randomUUID();
    for (const [i, location] of ["a", "b"].entries()) {
      const isUp = !(location === "b" && t >= outageFrom && t < outageTo);
      rows.push({
        monitorId,
        checkedAt: new Date(t + i * 5_000),
        location: location as MonitoringLocation,
        status: isUp ? "up" : "down",
        isUp,
        responseTimeMs: isUp ? 100 + i * 100 : null,
        executionGroupId: group,
        // AI endpoint timing on region a, for the 24h first-token series.
        details: location === "a" && isUp ? { ai: { firstTokenMs: 50, totalMs: 100 } } : undefined,
        inMaintenance: location === "a" && Math.abs(t - maintenanceAt) < 5 * MIN,
      });
    }
  }
  await mockDatabase.insert(schema.monitorResults).values(rows);
  for (const run of [monitorAggregationService.runHourlyAggregation(), monitorAggregationService.runDailyAggregation()]) {
    expect((await run).errors).toEqual([]);
  }
}, 100000);

const sum = (buckets: { total: number; up: number }[]) =>
  buckets.reduce((acc, b) => ({ total: acc.total + b.total, up: acc.up + b.up }), { total: 0, up: 0 });

// Local edges in a half-hour zone and a DST zone must neither drop nor double-count checks at the range ends.
describe.each<[HistoryRange, string]>(
  (["24h", "7d", "30d"] as const).flatMap((range) => ["UTC", "Asia/Kolkata", "America/New_York"].map((zone): [HistoryRange, string] => [range, zone])),
)("%s buckets in %s", (range, timeZone) => {
  const period = "hourly";
  it("add up to the hourly window totals the stat cards show", async () => {
    const at = new Date();
    const history = await monitorAggregationService.getHistory(monitorId, range, at, { intervalMinutes: 10, timeZone });
    const window = await monitorAggregationService.getWindowMetrics(monitorId, period, new Date(history.from), at);
    expect(window.totalChecks).toBeGreaterThan(0);
    expect(sum(history.buckets)).toEqual({ total: window.totalChecks, up: window.successfulChecks });
    for (const location of ["a", "b"] as MonitoringLocation[]) {
      const regional = await monitorAggregationService.getHistory(monitorId, range, at, { intervalMinutes: 10, location, timeZone });
      const regionalWindow = await monitorAggregationService.getWindowMetrics(monitorId, period, new Date(history.from), at, location);
      expect(sum(regional.buckets)).toEqual({ total: regionalWindow.totalChecks, up: regionalWindow.successfulChecks });
    }
  });
});

it("covers the range with contiguous buckets, empty (not down) through the pause", async () => {
  const at = new Date();
  for (const range of ["24h", "7d", "30d"] as const) {
    const { buckets, bucketMs, from } = await monitorAggregationService.getHistory(monitorId, range, at, { intervalMinutes: 10 });
    expect(buckets[0].t).toBeLessThanOrEqual(from);
    expect(buckets[0].t + bucketMs).toBeGreaterThan(from);
    expect(buckets[buckets.length - 1].t + bucketMs).toBeGreaterThan(at.getTime());
    buckets.forEach((b, i) => i > 0 && expect(b.t - buckets[i - 1].t).toBe(bucketMs));
    // In +05:30 the 24h buckets start at local midnight multiples, half past a UTC hour; hourly aggregates (7d, 30d) cannot
    // be split, so their buckets move back to the UTC hour.
    const local = await monitorAggregationService.getHistory(monitorId, range, at, { intervalMinutes: 10, timeZone: "Asia/Kolkata" });
    if (range === "24h") expect(local.buckets.every((b) => ((b.t + 330 * MIN) % bucketMs) === 0)).toBe(true);
    else expect(local.buckets.every((b) => b.t % HOUR === 0)).toBe(true);
    for (const b of buckets) {
      expect(b.up).toBeLessThanOrEqual(b.total);
      // A bucket of maintenance-only checks counts none but keeps their response times, as the aggregates do.
      if (b.avgMs !== null) expect(Number.isFinite(b.avgMs)).toBe(true);
    }
  }
  const day = await monitorAggregationService.getHistory(monitorId, "24h", at, { intervalMinutes: 10 });
  const inPause = day.buckets.filter((b) => b.t >= pauseFrom + 15 * MIN && b.t + day.bucketMs <= pauseTo);
  expect(inPause.length).toBeGreaterThan(10);
  expect(inPause.every((b) => b.total === 0 && b.avgMs === null)).toBe(true);
});

it("counts the regional outage as down cycles, and leaves the maintenance cycle out", async () => {
  const at = new Date();
  const day = await monitorAggregationService.getHistory(monitorId, "24h", at, { intervalMinutes: 10 });
  const inOutage = (b: { t: number }) => b.t >= outageFrom && b.t + day.bucketMs <= outageTo;
  const outage = day.buckets.filter(inOutage);
  expect(outage.length).toBeGreaterThan(4);
  for (const b of outage) expect(b.total > 0 && b.up === 0).toBe(true);
  // Region a never failed: by itself it was up through the outage.
  const regionA = await monitorAggregationService.getHistory(monitorId, "24h", at, { intervalMinutes: 10, location: "a" as MonitoringLocation });
  expect(regionA.buckets.filter(inOutage).every((b) => b.total > 0 && b.up === b.total)).toBe(true);

  const muted = day.buckets.find((b) => b.t <= maintenanceAt && maintenanceAt < b.t + day.bucketMs)!;
  // A 15-minute bucket holds one or two cycles; the muted one is not among them.
  const cyclesInBucket = [0, 10].map((m) => muted.t + m * MIN).filter((t) => Math.floor(t / (10 * MIN)) * 10 * MIN >= muted.t);
  expect(muted.total).toBeLessThan(cyclesInBucket.length + 1);
  const maintenanceRows = await client`SELECT count(*)::int AS n FROM monitor_results WHERE monitor_id = ${monitorId} AND in_maintenance`;
  expect(maintenanceRows[0].n).toBe(1);
});

it("judges a legacy cycle (no snapshot, no expected regions) like the stat cards after the regions were reconfigured", async () => {
  const [source] = await mockDatabase.select().from(schema.monitors).where(eq(schema.monitors.id, monitorId));
  const [legacy] = await mockDatabase
    .insert(schema.monitors)
    .values({
      organizationId: source.organizationId,
      projectId: source.projectId,
      name: "Legacy",
      type: "http_request",
      target: "https://example.com",
      status: "up",
      frequencyMinutes: 10,
      // Reconfigured to c and d after the cycle ran in a and b.
      config: { locationConfig: { enabled: true, locations: ["c", "d"], strategy: "all", threshold: 100 } },
    })
    .returning();
  const at = new Date();
  const group = randomUUID();
  const checkedAt = new Date(at.getTime() - 2 * HOUR);
  await mockDatabase.insert(schema.monitorResults).values(
    ["a", "b"].map((location, i) => ({
      monitorId: legacy.id,
      checkedAt: new Date(checkedAt.getTime() + i * 5_000),
      location: location as MonitoringLocation,
      status: "up" as const,
      isUp: true,
      responseTimeMs: 100,
      executionGroupId: group,
    })),
  );
  const history = await monitorAggregationService.getHistory(legacy.id, "24h", at, { intervalMinutes: 10 });
  const window = await monitorAggregationService.getWindowMetrics(legacy.id, "hourly", new Date(history.from), at);
  expect(window).toMatchObject({ totalChecks: 1, successfulChecks: 1 });
  expect(sum(history.buckets)).toEqual({ total: 1, up: 1 });
});

it("reads raw rows and aggregates through the monitor indexes", async () => {
  const from = new Date(now - 24 * HOUR).toISOString();
  // Production holds many monitors: with only this one, monitor_id would not be selective and any plan would do.
  await client`
    WITH m AS (
      INSERT INTO monitors (id, organization_id, project_id, name, type, target, status)
      SELECT gen_random_uuid(), organization_id, project_id, 'other ' || i, 'http_request', 'https://example.com', 'up'
      FROM monitors, generate_series(1, 300) AS i WHERE id = ${monitorId}
      RETURNING id
    ), r AS (
      INSERT INTO monitor_results (id, monitor_id, checked_at, location, status, is_up)
      SELECT gen_random_uuid(), m.id, now() - (j * interval '10 minutes'), 'a', 'up', true FROM m, generate_series(1, 150) AS j
    )
    INSERT INTO monitor_aggregates (id, monitor_id, period_type, period_start, total_checks, successful_checks, failed_checks, uptime_percentage)
    SELECT gen_random_uuid(), m.id, 'hourly', date_trunc('hour', now()) - (j * interval '1 hour'), 6, 6, 0, '100.00' FROM m, generate_series(1, 24) AS j`;
  await client`ANALYZE monitor_results`;
  await client`ANALYZE monitor_aggregates`;
  const plans = await client.begin(async (tx) => {
    await tx`SET LOCAL enable_seqscan = off`;
    const raw = await tx`EXPLAIN SELECT checked_at, location, is_up FROM monitor_results
      WHERE monitor_id = ${monitorId} AND checked_at >= ${from}::timestamptz AND checked_at < now()`;
    const aggregates = await tx`EXPLAIN SELECT * FROM monitor_aggregates
      WHERE monitor_id = ${monitorId} AND period_type = 'hourly' AND period_start >= ${from}::timestamptz AND period_start < now()`;
    return [raw, aggregates].map((plan) => plan.map((line) => Object.values(line)[0]).join("\n"));
  });
  // Any index led by monitor_id bounds the read to this monitor (the planner picks among them on tiny tables).
  expect(plans[0]).toMatch(/monitor_results_(monitor_checked|monitor_checked_stats|monitor_location_checked|execution_group)_idx/);
  expect(plans[1]).toMatch(/monitor_aggregates_(unique|monitor_time|combined_unique)_idx/);
});

it("keys the 24h first-token averages to the same buckets", async () => {
  // Between two cycles: a range that starts inside one would hold only its second region, which has no first-token time.
  const at = new Date(Math.floor(Date.now() / (10 * MIN)) * 10 * MIN - 3 * MIN);
  const day = await monitorAggregationService.getHistory(monitorId, "24h", at, { intervalMinutes: 10, firstToken: true });
  const withChecks = day.buckets.filter((b) => b.avgMs !== null);
  expect(withChecks.length).toBeGreaterThan(20);
  expect(withChecks.every((b) => b.firstTokenMs === 50)).toBe(true);
  const local = await monitorAggregationService.getHistory(monitorId, "24h", at, { intervalMinutes: 10, firstToken: true, timeZone: "Asia/Kolkata" });
  expect(local.buckets.filter((b) => b.avgMs !== null).every((b) => b.firstTokenMs === 50)).toBe(true);
  expect(day.buckets.filter((b) => b.total === 0 && b.avgMs === null).every((b) => b.firstTokenMs === null)).toBe(true);
  const week = await monitorAggregationService.getHistory(monitorId, "7d", at, { intervalMinutes: 10, firstToken: true });
  expect(week.buckets.every((b) => b.firstTokenMs === undefined)).toBe(true);
});

it("keeps 7d and 30d bars and cards equal once raw rows of aggregated hours are purged", async () => {
  const before = await monitorAggregationService.getHistory(monitorId, "30d", new Date(), { intervalMinutes: 10 });
  // Retention purges raw rows of hours that were aggregated long ago; the hourly aggregates of those hours stay.
  const removed = await client`DELETE FROM monitor_results WHERE monitor_id = ${monitorId}
    AND checked_at < ${new Date(now - 3 * HOUR).toISOString()}::timestamptz
    AND date_trunc('hour', checked_at) IN (
      SELECT period_start FROM monitor_aggregates WHERE monitor_id = ${monitorId} AND period_type = 'hourly' AND location IS NULL)`;
  expect(removed.count).toBeGreaterThan(100);
  for (const range of ["7d", "30d"] as const) {
    const at = new Date();
    const history = await monitorAggregationService.getHistory(monitorId, range, at, { intervalMinutes: 10 });
    const window = await monitorAggregationService.getWindowMetrics(monitorId, "hourly", new Date(history.from), at);
    expect(sum(history.buckets)).toEqual({ total: window.totalChecks, up: window.successfulChecks });
  }
  expect(sum((await monitorAggregationService.getHistory(monitorId, "30d", new Date(), { intervalMinutes: 10 })).buckets)).toEqual(sum(before.buckets));
});

it("reads raw rows only for the last 48 hours of a 7d range when hourly aggregates are missing, and the cards agree", async () => {
  const [existing] = await mockDatabase.select().from(schema.monitors).where(eq(schema.monitors.id, monitorId));
  const [lagging] = await mockDatabase
    .insert(schema.monitors)
    .values({ organizationId: existing.organizationId, projectId: existing.projectId, name: "Lagging", type: "http_request", target: "https://example.com", status: "up", frequencyMinutes: 10 })
    .returning();
  const start = Math.floor((now - 7 * 24 * HOUR) / (10 * MIN)) * 10 * MIN;
  const rows: (typeof schema.monitorResults.$inferInsert)[] = [];
  for (let t = start; t <= now - 15 * MIN; t += 10 * MIN) {
    rows.push({ monitorId: lagging.id, checkedAt: new Date(t), location: "a" as MonitoringLocation, status: "up", isUp: true, responseTimeMs: 100, executionGroupId: randomUUID() });
  }
  await mockDatabase.insert(schema.monitorResults).values(rows);
  const aggregate = (monitorAggregationService as unknown as {
    aggregateMonitor: (id: string, period: "hourly", from: Date, to: Date) => Promise<unknown>;
  }).aggregateMonitor.bind(monitorAggregationService);
  // The aggregator stopped 5 days ago: hourly aggregates exist only before that.
  const stalled = Math.floor((now - 5 * 24 * HOUR) / HOUR) * HOUR;
  await aggregate(lagging.id, "hourly", new Date(Math.floor(start / HOUR) * HOUR), new Date(stalled));

  const at = new Date();
  const history = await monitorAggregationService.getHistory(lagging.id, "7d", at, { intervalMinutes: 10 });
  const window = await monitorAggregationService.getWindowMetrics(lagging.id, "hourly", new Date(history.from), at, null, at.getTime() - RAW_GAP_LOOKBACK_MS);
  expect(sum(history.buckets)).toEqual({ total: window.totalChecks, up: window.successfulChecks });
  const cut = at.getTime() - RAW_GAP_LOOKBACK_MS;
  // Uncovered hours older than 48h are not read: no data, never down. The last 48h are read raw.
  const unread = history.buckets.filter((b) => b.t >= stalled && b.t + history.bucketMs <= cut);
  expect(unread.length).toBeGreaterThan(30);
  expect(unread.every((b) => b.total === 0 && b.avgMs === null)).toBe(true);
  const recent = history.buckets.filter((b) => b.t >= cut + history.bucketMs && b.t + history.bucketMs <= at.getTime() - HOUR);
  expect(recent.length).toBeGreaterThan(15);
  expect(recent.every((b) => b.total === 12)).toBe(true);
  expect(history.buckets.filter((b) => b.t >= history.from + HOUR && b.t + history.bucketMs <= stalled - HOUR).every((b) => b.total > 0)).toBe(true);
});

async function addMonitor(name: string, frequencyMinutes: number) {
  const [existing] = await mockDatabase.select().from(schema.monitors).where(eq(schema.monitors.id, monitorId));
  const [created] = await mockDatabase
    .insert(schema.monitors)
    .values({ organizationId: existing.organizationId, projectId: existing.projectId, name, type: "http_request", target: "https://example.com", status: "up", frequencyMinutes })
    .returning();
  return created.id;
}

it("leaves no empty bucket for a 30 minute monitor whose checks jitter", async () => {
  const id = await addMonitor("Jittered", 30);
  const rows: (typeof schema.monitorResults.$inferInsert)[] = [];
  // Every 30 minutes, each check up to 4 minutes early or late.
  const first = Math.floor((now - 26 * HOUR) / (30 * MIN)) * 30 * MIN;
  for (let t = first, i = 0; t <= now - 15 * MIN; t += 30 * MIN, i++) {
    const jitter = ((i * 7) % 9 - 4) * MIN;
    rows.push({ monitorId: id, checkedAt: new Date(t + jitter), location: "a" as MonitoringLocation, status: "up", isUp: true, responseTimeMs: 100, executionGroupId: randomUUID() });
  }
  await mockDatabase.insert(schema.monitorResults).values(rows);
  const at = new Date();
  const history = await monitorAggregationService.getHistory(id, "24h", at, { intervalMinutes: 30 });
  expect(history.bucketMs).toBe(HOUR);
  const settled = history.buckets.filter((b) => b.t >= history.from + HOUR && b.t + history.bucketMs <= at.getTime() - HOUR);
  expect(settled.length).toBeGreaterThan(15);
  expect(settled.every((b) => b.total >= 1)).toBe(true);
});

it("keeps the newest bucket on 7d in a +05:30 zone when now is before the next local edge", async () => {
  const id = await addMonitor("Kolkata now", 5);
  // An even UTC hour + 15 min: the next local two-hour edge (+05:30) is 15 minutes away, at hh:30Z.
  let at = Math.floor(now / (2 * HOUR)) * 2 * HOUR + 15 * MIN;
  if (at > now) at -= 2 * HOUR;
  await mockDatabase.insert(schema.monitorResults).values([10, 5].map((ago) => ({ monitorId: id, checkedAt: new Date(at - ago * MIN), location: "a" as MonitoringLocation, status: "up" as const, isUp: true, responseTimeMs: 100, executionGroupId: randomUUID() })));
  const history = await monitorAggregationService.getHistory(id, "7d", new Date(at), { intervalMinutes: 5, timeZone: "Asia/Kolkata" });
  const last = history.buckets[history.buckets.length - 1];
  expect(last.t).toBe(at - 15 * MIN);
  expect(last.total).toBe(2);
});

it("puts every hourly aggregate in its own bucket in a +05:30 zone on 7d", async () => {
  const id = await addMonitor("Kolkata", 30);
  const rows: (typeof schema.monitorResults.$inferInsert)[] = [];
  const start = Math.floor((now - 8 * 24 * HOUR) / HOUR) * HOUR;
  for (let t = start; t <= now - 2 * HOUR; t += 30 * MIN) {
    rows.push({ monitorId: id, checkedAt: new Date(t), location: "a" as MonitoringLocation, status: "up", isUp: true, responseTimeMs: 100, executionGroupId: randomUUID() });
  }
  await mockDatabase.insert(schema.monitorResults).values(rows);
  const aggregate = (monitorAggregationService as unknown as {
    aggregateMonitor: (id: string, period: "hourly", from: Date, to: Date) => Promise<unknown>;
  }).aggregateMonitor.bind(monitorAggregationService);
  await aggregate(id, "hourly", new Date(start), new Date(Math.floor(now / HOUR) * HOUR));
  const at = new Date();
  const history = await monitorAggregationService.getHistory(id, "7d", at, { intervalMinutes: 30, timeZone: "Asia/Kolkata" });
  expect(history.bucketMs).toBe(120 * MIN);
  const settled = history.buckets.filter((b) => b.t >= history.from + history.bucketMs && b.t + history.bucketMs <= at.getTime() - 3 * HOUR);
  expect(settled.length).toBeGreaterThan(70);
  // Two checks an hour: every two hour bucket holds exactly four, with no hour borrowed from its neighbour.
  expect(settled.every((b) => b.total === 4 && b.t % HOUR === 0)).toBe(true);
});

// The span tests share one monitor: each starts from no windows, so another test's daily window can never merge into
// its spans (whether they touch depends on the hour the suite runs).
async function clearMaintenance() {
  const [row] = await mockDatabase.select().from(schema.monitors).where(eq(schema.monitors.id, monitorId));
  await mockDatabase.delete(schema.maintenanceWindows).where(eq(schema.maintenanceWindows.organizationId, row.organizationId!));
  await mockDatabase.delete(schema.statusPages).where(eq(schema.statusPages.organizationId, row.organizationId!));
}

it("lists maintenance spans of this monitor only: its project's windows, expanded for a daily series, none from another project or monitor", async () => {
  await clearMaintenance();
  const [row] = await mockDatabase.select().from(schema.monitors).where(eq(schema.monitors.id, monitorId));
  const existing = { organizationId: row.organizationId!, projectId: row.projectId! };
  const [otherProject] = await mockDatabase.insert(schema.projects).values({ organizationId: existing.organizationId, name: "Other" }).returning();
  const otherMonitorId = await addMonitor("Spans", 10);
  const base = { organizationId: existing.organizationId, timezone: "UTC", localStartTime: "03:00", durationMinutes: 60, startsOn: "2020-01-01" };
  const [series] = await mockDatabase.insert(schema.maintenanceWindows).values({ ...base, projectId: existing.projectId, title: "Nightly", scope: "monitors", recurrence: "daily", createdAt: new Date(Date.now() - 30 * 24 * HOUR) }).returning();
  await mockDatabase.insert(schema.maintenanceWindowTargets).values({ windowId: series.id, targetType: "monitor", targetId: monitorId });
  // Targets another monitor (04:00), and a project-wide window of another project (10:00): neither may shade this monitor.
  const [elsewhere] = await mockDatabase.insert(schema.maintenanceWindows).values({ ...base, projectId: existing.projectId, title: "Other monitor", scope: "monitors", recurrence: "daily", localStartTime: "04:00" }).returning();
  await mockDatabase.insert(schema.maintenanceWindowTargets).values({ windowId: elsewhere.id, targetType: "monitor", targetId: otherMonitorId });
  await mockDatabase.insert(schema.maintenanceWindows).values({ ...base, projectId: otherProject.id, title: "Foreign", scope: "project", recurrence: "daily", localStartTime: "10:00" });

  const to = Date.now();
  const from = to - 3 * 24 * HOUR;
  const spans = await listMonitorMaintenanceSpans({ organizationId: existing.organizationId, projectId: existing.projectId, monitorId }, from, to);
  // One 03:00-04:00 UTC hour a day: three or four of them in the last three days (the clipped edges may be partial).
  expect(spans.length).toBeGreaterThanOrEqual(3);
  expect(spans.length).toBeLessThanOrEqual(4);
  expect(spans.every((s) => s.start >= from && s.end <= to && s.end - s.start <= HOUR)).toBe(true);
  expect(spans.every((s) => new Date(s.start).getUTCHours() === 3 || s.start === from)).toBe(true);
});

it("shades status-page scheduled maintenance over the monitor's components, until it was resolved", async () => {
  await clearMaintenance();
  const [row] = await mockDatabase.select().from(schema.monitors).where(eq(schema.monitors.id, monitorId));
  const scope = { organizationId: row.organizationId!, projectId: row.projectId!, monitorId };
  const to = Date.now();
  const from = to - 24 * HOUR;
  const [page] = await mockDatabase.insert(schema.statusPages).values({ organizationId: scope.organizationId, projectId: scope.projectId, name: "Status", subdomain: randomUUID().replaceAll("-", ""), status: "published" }).returning();
  const [component] = await mockDatabase.insert(schema.statusPageComponents).values({ statusPageId: page.id, name: "API" }).returning();
  await mockDatabase.insert(schema.statusPageComponentMonitors).values({ componentId: component.id, monitorId });
  const scheduled = async (start: number, end: number, extra: Record<string, unknown> = {}) => {
    const [incident] = await mockDatabase.insert(schema.incidents).values({ statusPageId: page.id, name: "Upgrade", status: "scheduled", scheduledFor: new Date(start), scheduledUntil: new Date(end), createdAt: new Date(start - HOUR), ...extra } as never).returning();
    await mockDatabase.insert(schema.incidentComponents).values({ incidentId: incident.id, componentId: component.id, newStatus: "under_maintenance" } as never);
  };
  await scheduled(to - 10 * HOUR, to - 9 * HOUR);
  // Resolved early: covered only until it was resolved.
  await scheduled(to - 6 * HOUR, to - 4 * HOUR, { status: "resolved", resolvedAt: new Date(to - 5 * HOUR) });
  const spans = await listMonitorMaintenanceSpans(scope, from, to);
  expect(spans).toContainEqual({ start: to - 10 * HOUR, end: to - 9 * HOUR });
  expect(await listMonitorMaintenanceSpans({ ...scope, monitorId: monitorId.toUpperCase() }, from, to)).toEqual(spans);
  expect(spans).toContainEqual({ start: to - 6 * HOUR, end: to - 5 * HOUR });
  // Posted an hour after its start: nothing before it existed is shaded.
  await scheduled(to - 16 * HOUR, to - 14 * HOUR, { createdAt: new Date(to - 15 * HOUR) });
  const late = await listMonitorMaintenanceSpans(scope, from, to);
  expect(late).toContainEqual({ start: to - 15 * HOUR, end: to - 14 * HOUR });
  expect(late.some((s) => s.start === to - 16 * HOUR)).toBe(false);
  await mockDatabase.delete(schema.statusPages).where(eq(schema.statusPages.id, page.id));
  expect(await listMonitorMaintenanceSpans(scope, from, to)).not.toContainEqual({ start: to - 10 * HOUR, end: to - 9 * HOUR });
});

it("leaves out cancelled windows, shows project-wide and once windows, and never shades before a window was created", async () => {
  await clearMaintenance();
  const [row] = await mockDatabase.select().from(schema.monitors).where(eq(schema.monitors.id, monitorId));
  const scope = { organizationId: row.organizationId!, projectId: row.projectId!, monitorId };
  const base = { organizationId: scope.organizationId, projectId: scope.projectId, timezone: "UTC", localStartTime: "03:00", durationMinutes: 60, startsOn: "2020-01-01" };
  const to = Date.now();
  const from = to - 3 * 24 * HOUR;
  // Project-wide once window, created before it started: one band.
  await mockDatabase.insert(schema.maintenanceWindows).values({ ...base, title: "One-off", scope: "project", recurrence: "once", occurrenceStartsAt: new Date(to - 2 * HOUR), occurrenceEndsAt: new Date(to - HOUR), createdAt: new Date(to - 3 * HOUR) });
  const spans = await listMonitorMaintenanceSpans(scope, from, to);
  // Covered, not equal: around 04:00-06:00 UTC it merges with the earlier test's daily 03:00 window.
  expect(spans.some((s) => s.start <= to - 2 * HOUR && s.end >= to - HOUR)).toBe(true);
  // Cancelled: adds no band, whatever the hour the test runs at.
  await mockDatabase.insert(schema.maintenanceWindows).values({ ...base, title: "Cancelled", scope: "project", recurrence: "daily", localStartTime: "06:00", cancelledAt: new Date() });
  expect(await listMonitorMaintenanceSpans(scope, from, to)).toEqual(spans);
  // A one-off created while already running shades only from its creation on (15:00-16:00 UTC two days ago, created 15:30).
  const day = Math.floor(to / (24 * HOUR)) * 24 * HOUR - 2 * 24 * HOUR;
  await mockDatabase.insert(schema.maintenanceWindows).values({ ...base, title: "Late one-off", scope: "project", recurrence: "once", occurrenceStartsAt: new Date(day + 15 * HOUR), occurrenceEndsAt: new Date(day + 16 * HOUR), createdAt: new Date(day + 15.5 * HOUR) });
  const late = await listMonitorMaintenanceSpans(scope, from, to);
  const covered = (t: number) => late.some((s) => s.start <= t && s.end > t);
  expect(covered(day + 15.75 * HOUR)).toBe(true);
  expect(covered(day + 15.25 * HOUR)).toBe(false);
  // A recurring window whose stored next occurrence is still ahead adds no (inverted) span.
  await mockDatabase.insert(schema.maintenanceWindows).values({ ...base, title: "Upcoming", scope: "project", recurrence: "daily", localStartTime: "23:00", occurrenceStartsAt: new Date(to + 6 * HOUR), occurrenceEndsAt: new Date(to + 7 * HOUR), createdAt: new Date(to - 60_000) });
  expect((await listMonitorMaintenanceSpans(scope, from, to)).every((s) => s.end > s.start)).toBe(true);
  // A daily window created just now with an old startsOn must not cover the days before it existed.
  const [recent] = await mockDatabase.select().from(schema.maintenanceWindows).where(eq(schema.maintenanceWindows.title, "One-off"));
  await mockDatabase.update(schema.maintenanceWindows).set({ recurrence: "daily", localStartTime: "09:00", createdAt: new Date(to - 12 * HOUR) }).where(eq(schema.maintenanceWindows.id, recent.id));
  const after = await listMonitorMaintenanceSpans(scope, from, to);
  expect(after.filter((s) => new Date(s.start).getUTCHours() === 9 && s.start < to - 12 * HOUR)).toEqual([]);
});

it("uses a recurring window's stored occurrence times, starts a clipped occurrence at creation, and is not crowded out by old one-off windows", async () => {
  await clearMaintenance();
  const [row] = await mockDatabase.select().from(schema.monitors).where(eq(schema.monitors.id, monitorId));
  const projectId = row.projectId!;
  const organizationId = row.organizationId!;
  const scope = { organizationId, projectId, monitorId };
  const to = Date.now();
  const from = to - 3 * 24 * HOUR;
  const base = { organizationId, projectId, timezone: "UTC", durationMinutes: 60, startsOn: "2020-01-01", scope: "project" as const };
  // 110 finished one-off windows from last year: none overlaps the range, so none may take a slot.
  await mockDatabase.insert(schema.maintenanceWindows).values(
    Array.from({ length: 110 }, (_, i) => ({ ...base, title: `Old ${i}`, recurrence: "once" as const, localStartTime: "01:00", occurrenceStartsAt: new Date(to - 300 * 24 * HOUR - i * HOUR), occurrenceEndsAt: new Date(to - 300 * 24 * HOUR - i * HOUR + 30 * MIN), completedAt: new Date() })),
  );
  // A daily 22:00 window whose current occurrence was ended after 20 minutes, created 90 minutes into its first rebuilt occurrence.
  const midnight = Math.floor(to / (24 * HOUR)) * 24 * HOUR;
  const storedStart = midnight - 2 * HOUR; // 22:00 yesterday
  await mockDatabase.insert(schema.maintenanceWindows).values({
    ...base, title: "Ended early", recurrence: "daily", localStartTime: "22:00",
    occurrenceStartsAt: new Date(storedStart), occurrenceEndsAt: new Date(storedStart + 20 * MIN), createdAt: new Date(from - HOUR),
  });
  const spans = await listMonitorMaintenanceSpans(scope, from, to);
  expect(spans).toContainEqual({ start: storedStart, end: storedStart + 20 * MIN });
  // The rebuilt 22:00-23:00 of that day is replaced by the real 20 minutes.
  expect(spans.some((s) => s.start === storedStart && s.end === storedStart + HOUR)).toBe(false);
});
