/** @jest-environment node */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { and, eq, isNull } from "drizzle-orm";
import * as schema from "@/db/schema";
let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
jest.mock("@/lib/queue", () => ({ queueLogger: { warn: jest.fn(), error: jest.fn() } }));
import { invalidateLocationCache } from "@/lib/location-registry";
import { resolveMonitorLocations } from "@/lib/monitor-location-routing";
import { recordSchedulingFailure } from "@/lib/monitor-scheduling-failure";
import { monitorAggregationService } from "./monitor-aggregation-service";
const execFileAsync = promisify(execFile);
const name = `monitor_aggregates_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let monitorId: string;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL)
    throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, {
    max: 1,
    onnotice: () => {},
  });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../..");
  await execFileAsync(
    process.execPath,
    [path.join(appRoot, "scripts/db-migrate.js")],
    {
      cwd: appRoot,
      env: {
        ...process.env,
        DATABASE_URL: target.toString(),
        SELF_HOSTED: "true",
        NODE_ENV: "test",
      },
      timeout: 90000,
    },
  );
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

const day = new Date();
day.setUTCHours(0, 0, 0, 0);
day.setUTCDate(day.getUTCDate() - 1);

beforeEach(async () => {
  await client`TRUNCATE monitors, organization CASCADE`;
  const [organization] = await mockDatabase
    .insert(schema.organization)
    .values({ name: "Test", createdAt: new Date() })
    .returning();
  const [project] = await mockDatabase
    .insert(schema.projects)
    .values({ organizationId: organization.id, name: "Project" })
    .returning();
  const [monitor] = await mockDatabase
    .insert(schema.monitors)
    .values({
      organizationId: organization.id,
      projectId: project.id,
      name: "API",
      type: "http_request",
      target: "https://example.com",
      status: "up",
    })
    .returning();
  monitorId = monitor.id;
});

it("rejects duplicate combined rows and makes concurrent aggregation idempotent", async () => {
  await mockDatabase.insert(schema.monitorResults).values([
    {
      monitorId,
      checkedAt: new Date(day.getTime() + 60_000),
      location: "local",
      status: "up",
      isUp: true,
    },
    {
      monitorId,
      checkedAt: new Date(day.getTime() + 120_000),
      location: "local",
      status: "down",
      isUp: false,
    },
  ]);
  const results = await Promise.all(
    Array.from({ length: 3 }, () =>
      monitorAggregationService.runDailyAggregation(),
    ),
  );
  for (const result of results) expect(result.errors).toEqual([]);
  const rows = await mockDatabase
    .select()
    .from(schema.monitorAggregates)
    .where(eq(schema.monitorAggregates.monitorId, monitorId));
  expect(rows).toHaveLength(2);
  expect(rows.find((row) => row.location === null)?.totalChecks).toBe(2);
  const combined = rows.find((row) => row.location === null)!;
  await expect(
    mockDatabase.insert(schema.monitorAggregates).values({
      ...combined,
      id: randomUUID(),
    }),
  ).rejects.toThrow();
  expect(
    (
      await monitorAggregationService.getAggregatedMetrics(
        monitorId,
        "daily",
        day,
        new Date(),
        null,
      )
    ).totalChecks,
  ).toBe(2);
});

it.each(["hourly", "daily"] as const)("keeps entirely skipped cycles neutral in %s uptime while counting observed results", async (period) => {
  const windowStart = new Date(day);
  if (period === "hourly") {
    windowStart.setTime(Date.now());
    windowStart.setUTCMinutes(0, 0, 0);
    windowStart.setUTCHours(windowStart.getUTCHours() - 1);
  }
  const aggregate = () => period === "hourly" ? monitorAggregationService.runHourlyAggregation() : monitorAggregationService.runDailyAggregation();
  await mockDatabase.insert(schema.monitorResults).values({
    monitorId, checkedAt: new Date(windowStart.getTime() + 60_000), location: "local", status: "up", isUp: true,
  });
  const metrics = () => monitorAggregationService.getAggregatedMetrics(monitorId, period, windowStart, new Date(), null);
  expect((await aggregate()).errors).toEqual([]);
  const before = await metrics();
  expect(before).toMatchObject({ totalChecks: 1, uptimePercentage: 100 });

  const cycleId = randomUUID();
  await mockDatabase.insert(schema.monitorCycles).values({
    id: cycleId, monitorId, scheduledFor: new Date(windowStart.getTime() + 120_000),
    deadlineAt: new Date(windowStart.getTime() + 180_000), expectedLocations: ["local", "eu"],
    strategy: "all", threshold: 1, status: "aborted", closedAt: new Date(windowStart.getTime() + 180_000),
    observedLocations: [], missingLocations: ["local", "eu"], notifiedAt: new Date(),
  });
  expect((await aggregate()).errors).toEqual([]);
  expect(await metrics()).toEqual(before);

  await mockDatabase.insert(schema.monitorResults).values({
    monitorId, executionGroupId: cycleId, checkedAt: new Date(windowStart.getTime() + 120_000),
    location: "local", status: "down", isUp: false,
  });
  expect((await aggregate()).errors).toEqual([]);
  expect(await metrics()).toMatchObject({ totalChecks: 2, uptimePercentage: 50 });
  const aggregates = await mockDatabase.select().from(schema.monitorAggregates).where(eq(schema.monitorAggregates.monitorId, monitorId));
  expect(aggregates.find(row => row.location === null)).toMatchObject({ totalChecks: 2, successfulChecks: 1, failedChecks: 1 });
});

const at = (minutes: number) => new Date(day.getTime() + minutes * 60_000);

it.each([
  // Two regions were expected and only one, which was up, reported before the check ended without a verdict.
  ["judges it by the regions that reported", "a", { totalChecks: 2, successfulChecks: 2 }],
  // Only a region that had already left the check reported.
  ["leaves it out when no expected region reported", "gone", { totalChecks: 1, successfulChecks: 1 }],
])("a check that ended without a verdict is not downtime: %s", async (_name, location, expected) => {
  await mockDatabase
    .update(schema.monitors)
    .set({ config: { locationConfig: { enabled: true, locations: ["a", "b"], strategy: "all", threshold: 100 } } })
    .where(eq(schema.monitors.id, monitorId));
  await mockDatabase.insert(schema.monitorCycles).values(["closed", "aborted"].map((status, i) => ({
    id: status, monitorId, scheduledFor: at(i * 10), deadlineAt: at(i * 10 + 5), expectedLocations: ["a", "b"],
    strategy: "all" as const, threshold: 100, status: status as "closed" | "aborted", closedAt: at(i * 10 + 5),
  })));
  await mockDatabase.insert(schema.monitorResults).values(
    [["closed", "a", 0], ["closed", "b", 0], ["aborted", location, 10]].map(([executionGroupId, where, minute]) => ({
      monitorId, executionGroupId: executionGroupId as string, location: where as string, checkedAt: at(minute as number),
      status: "up" as const, isUp: true, responseTimeMs: 100,
    })),
  );
  const end = new Date(day.getTime() + 86_400_000);
  const window = () => monitorAggregationService.getWindowMetrics(monitorId, "daily", day, end, null);
  expect(await window()).toMatchObject(expected);
  expect((await monitorAggregationService.getCheckCountsForMonitors([monitorId], day, new Date(), end)).get(monitorId)).toEqual(expected);
  const rawDay = await monitorAggregationService.getRawCycleCountsForDays([{ monitorId, day: day.toISOString().slice(0, 10) }], new Date());
  expect([...rawDay.values()]).toMatchObject([{ total: expected.totalChecks, up: expected.successfulChecks }]);
  // The stored daily numbers follow the same rule.
  expect((await monitorAggregationService.runDailyAggregation()).errors).toEqual([]);
  expect(await window()).toMatchObject(expected);
});

it.each([
  ["no location runs browser checks", "synthetic_test" as const, null, { isEnabled: true, supportsBrowser: false }],
  ["its only location is switched off", "http_request" as const, { enabled: true, locations: ["eu-test"], strategy: "all" as const, threshold: 100 }, { isEnabled: false, supportsBrowser: true }],
])("shows a check that could not run because %s, but keeps it out of uptime", async (_why, type, locationConfig, setup) => {
  await client`UPDATE locations SET is_enabled = false`;
  await mockDatabase.insert(schema.locations).values({ code: "eu-test", name: "EU", ...setup })
    .onConflictDoUpdate({ target: schema.locations.code, set: setup });
  invalidateLocationCache();
  const [{ projectId }] = await mockDatabase.update(schema.monitors)
    .set({ type, config: locationConfig ? { locationConfig } : null }).where(eq(schema.monitors.id, monitorId)).returning();
  const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  await mockDatabase.insert(schema.monitorResults).values({
    monitorId, checkedAt: new Date(hour - 100 * 60_000), location: "eu-test", status: "up", isUp: true, responseTimeMs: 100,
  });

  // As the scheduler does it.
  const reason: string = await resolveMonitorLocations(locationConfig, projectId!, { monitorType: type }).then(String, (error: Error) => error.message);
  await recordSchedulingFailure(monitorId, reason);
  const unchecked = and(eq(schema.monitorResults.monitorId, monitorId), eq(schema.monitorResults.isUp, false));

  const expectOnlyTheRealCheck = async () => {
    const now = new Date();
    const dayAgo = new Date(now.getTime() - 86_400_000);
    for (const location of [null, "eu-test"]) {
      expect(await monitorAggregationService.getWindowMetrics(monitorId, "hourly", dayAgo, now, location)).toMatchObject({ totalChecks: 1, uptimePercentage: 100 });
      for (const range of ["24h", "7d"] as const) {
        const { buckets } = await monitorAggregationService.getHistory(monitorId, range, now, { location });
        // A bar with only the check that did not run has no data.
        expect(buckets.filter((b) => b.total > 0)).toMatchObject([{ total: 1, up: 1 }]);
      }
    }
    expect((await monitorAggregationService.getCheckCountsForMonitors([monitorId], dayAgo, now)).get(monitorId)).toEqual({ totalChecks: 1, successfulChecks: 1 });
  };
  await expectOnlyTheRealCheck();
  // The same once its hour has been aggregated.
  await mockDatabase.update(schema.monitorResults).set({ checkedAt: new Date(hour - 30 * 60_000) }).where(unchecked);
  expect((await monitorAggregationService.runHourlyAggregation()).errors).toEqual([]);
  await expectOnlyTheRealCheck();

  // The customer still sees the check, and what to do.
  expect(reason).toContain("Choose another location");
  expect(reason).not.toContain("Super Admin");
  expect(await mockDatabase.select().from(schema.monitorResults).where(unchecked)).toMatchObject([
    { status: "error", location: "eu-test", alertsSentForFailure: 0, details: { errorMessage: `Scheduling failure: ${reason}`, notChecked: true } },
  ]);
  expect((await mockDatabase.select().from(schema.monitors).where(eq(schema.monitors.id, monitorId)))[0].status).toBe("down");
});

it("counts a 3-region majority monitor with one region always down as 100% up, per-region rows stay per region", async () => {
  await mockDatabase
    .update(schema.monitors)
    .set({ config: { locationConfig: { enabled: true, locations: ["a", "b", "c"], strategy: "majority", threshold: 50 } } })
    .where(eq(schema.monitors.id, monitorId));
  const rows = [0, 1, 2, 3].flatMap((i) =>
    [["a", true], ["b", true], ["c", false]].map(([location, isUp]) => ({
      monitorId, executionGroupId: `grp-${i}`, checkedAt: at(i * 5), location: location as string,
      status: isUp ? ("up" as const) : ("down" as const), isUp: isUp as boolean, responseTimeMs: isUp ? 100 + i : null,
    })),
  );
  await mockDatabase.insert(schema.monitorResults).values(rows);
  expect((await monitorAggregationService.runDailyAggregation()).errors).toEqual([]);
  const aggregates = await mockDatabase.select().from(schema.monitorAggregates).where(eq(schema.monitorAggregates.monitorId, monitorId));
  expect(aggregates.find((r) => r.location === null)).toMatchObject({ totalChecks: 4, successfulChecks: 4, failedChecks: 0, responseSampleCount: 8 });
  expect(aggregates.find((r) => r.location === "c")).toMatchObject({ totalChecks: 4, successfulChecks: 0, responseSampleCount: 0 });
  expect(aggregates.find((r) => r.location === "a")).toMatchObject({ totalChecks: 4, successfulChecks: 4 });
  const window = await monitorAggregationService.getWindowMetrics(monitorId, "daily", day, new Date(day.getTime() + 86_400_000), null);
  expect(window).toMatchObject({ totalChecks: 4, successfulChecks: 4, uptimePercentage: 100 });
  expect(window.p95ResponseMs).toBeGreaterThanOrEqual(100);
});

it("aggregates a monitor paused after a partial period, deletes a stale period, and never deletes periods older than the oldest raw row", async () => {
  await mockDatabase.update(schema.monitors).set({ enabled: false }).where(eq(schema.monitors.id, monitorId));
  const older = (days: number, minutes: number) => new Date(day.getTime() - days * 86_400_000 + minutes * 60_000);
  await mockDatabase.insert(schema.monitorResults).values([
    { monitorId, checkedAt: older(2, 10), location: "local", status: "up", isUp: true, responseTimeMs: 50 },
    { monitorId, checkedAt: older(1, 10), location: "local", status: "up", isUp: true, responseTimeMs: 50 },
    { monitorId, checkedAt: at(10), location: "local", status: "up", isUp: true, responseTimeMs: 50 },
  ]);
  expect((await monitorAggregationService.runDailyAggregation()).errors).toEqual([]);
  const count = async () =>
    (await mockDatabase.select().from(schema.monitorAggregates).where(eq(schema.monitorAggregates.monitorId, monitorId))).length;
  expect(await count()).toBe(6);

  // The middle day's rows disappear while older and newer raw rows remain: its aggregates are stale.
  await mockDatabase.delete(schema.monitorResults).where(and(eq(schema.monitorResults.monitorId, monitorId), eq(schema.monitorResults.checkedAt, older(1, 10))));
  expect((await monitorAggregationService.runDailyAggregation()).errors).toEqual([]);
  expect(await count()).toBe(4);

  // Raw retention purges the oldest rows: aggregates of purged days are kept, not deleted.
  await mockDatabase.delete(schema.monitorResults).where(and(eq(schema.monitorResults.monitorId, monitorId), eq(schema.monitorResults.checkedAt, older(2, 10))));
  expect((await monitorAggregationService.runDailyAggregation()).errors).toEqual([]);
  expect(await count()).toBe(4);
});

it("counts raw rows of a period no aggregate covers in the window", async () => {
  await mockDatabase.insert(schema.monitorResults).values([
    { monitorId, checkedAt: at(10), location: "local", status: "up", isUp: true, responseTimeMs: 50 },
    { monitorId, checkedAt: at(20), location: "local", status: "down", isUp: false },
  ]);
  const window = await monitorAggregationService.getWindowMetrics(monitorId, "daily", day, new Date(day.getTime() + 86_400_000), null);
  expect(window).toMatchObject({ totalChecks: 2, successfulChecks: 1, uptimePercentage: 50, avgResponseMs: 50 });
});

it("leaves maintenance checks out of uptime but keeps their response times, raw and aggregated", async () => {
  await mockDatabase.insert(schema.monitorResults).values([
    { monitorId, checkedAt: at(10), location: "local", status: "up", isUp: true, responseTimeMs: 50 },
    { monitorId, checkedAt: at(20), location: "local", status: "down", isUp: false, inMaintenance: true },
    { monitorId, checkedAt: at(30), location: "local", status: "up", isUp: true, responseTimeMs: 150, inMaintenance: true },
  ]);
  const raw = await monitorAggregationService.getWindowMetrics(monitorId, "daily", day, new Date(day.getTime() + 86_400_000), null);
  expect(raw).toMatchObject({ totalChecks: 1, successfulChecks: 1, uptimePercentage: 100, avgResponseMs: 100 });
  expect((await monitorAggregationService.runDailyAggregation()).errors).toEqual([]);
  const aggregates = await mockDatabase.select().from(schema.monitorAggregates).where(eq(schema.monitorAggregates.monitorId, monitorId));
  expect(aggregates.find((r) => r.location === null)).toMatchObject({ totalChecks: 1, successfulChecks: 1, responseSampleCount: 2 });
  expect(aggregates.find((r) => r.location === "local")).toMatchObject({ totalChecks: 1, successfulChecks: 1, responseSampleCount: 2 });
});

it("leaves a whole cycle out of uptime when only some of its regions ran inside a window", async () => {
  await mockDatabase.insert(schema.monitorResults).values([
    { monitorId, checkedAt: at(10), location: "a", status: "up", isUp: true, responseTimeMs: 40, executionGroupId: "g-mixed" },
    { monitorId, checkedAt: at(10), location: "b", status: "up", isUp: true, responseTimeMs: 60, executionGroupId: "g-mixed", inMaintenance: true },
  ]);
  const raw = await monitorAggregationService.getWindowMetrics(monitorId, "daily", day, new Date(day.getTime() + 86_400_000), null);
  expect(raw).toMatchObject({ totalChecks: 0, successfulChecks: 0 });
  expect((await monitorAggregationService.runDailyAggregation()).errors).toEqual([]);
  const aggregates = await mockDatabase.select().from(schema.monitorAggregates).where(eq(schema.monitorAggregates.monitorId, monitorId));
  expect(aggregates.find((r) => r.location === null)).toMatchObject({ totalChecks: 0, responseSampleCount: 2 });
  expect(aggregates.find((r) => r.location === "a")).toMatchObject({ totalChecks: 0 });
});

it("counts a real failure saved after a window although the cycle's replaced placeholder was inside it", async () => {
  await mockDatabase.insert(schema.monitorResults).values([
    { monitorId, checkedAt: at(10), location: "local", status: "down", isUp: false, executionGroupId: "g-late", inMaintenance: true, details: { synthetic: true } },
    { monitorId, checkedAt: at(12), location: "local", status: "down", isUp: false, responseTimeMs: 30, executionGroupId: "g-late" },
  ]);
  const raw = await monitorAggregationService.getWindowMetrics(monitorId, "daily", day, new Date(day.getTime() + 86_400_000), null);
  expect(raw).toMatchObject({ totalChecks: 1, successfulChecks: 0 });
  expect((await monitorAggregationService.runDailyAggregation()).errors).toEqual([]);
  const aggregates = await mockDatabase.select().from(schema.monitorAggregates).where(eq(schema.monitorAggregates.monitorId, monitorId));
  expect(aggregates.find((r) => r.location === null)).toMatchObject({ totalChecks: 1, successfulChecks: 0 });
});

it("summarises a window with no aggregates in SQL: cycle rule, missing region, in-flight cycle, snapshot, location filter, p95", async () => {
  await mockDatabase
    .update(schema.monitors)
    .set({ config: { locationConfig: { enabled: true, locations: ["a", "b", "c"], strategy: "majority", threshold: 50 } } })
    .where(eq(schema.monitors.id, monitorId));
  const row = (group: string, location: string, isUp: boolean, minutes: number, ms: number | null = 100) => ({
    monitorId, executionGroupId: group, checkedAt: at(minutes), location, status: isUp ? ("up" as const) : ("down" as const), isUp, responseTimeMs: isUp ? ms : null,
  });
  // g1: a,b up c down => up. g2: only a reported (old) => down. g3: snapshot "any", only a up => up.
  await mockDatabase.insert(schema.monitorCycles).values({
    id: "g3", monitorId, scheduledFor: at(30), deadlineAt: at(40), expectedLocations: ["a", "b", "c"], strategy: "any", threshold: 1, status: "closed",
  });
  await mockDatabase.insert(schema.monitorResults).values([
    row("g1", "a", true, 0, 100), row("g1", "b", true, 0, 200), row("g1", "c", false, 0),
    row("g2", "a", true, 10, 300),
    row("g3", "a", true, 30, 400),
  ]);
  // In flight right now: a reported, b and c have not. Not counted until it settles.
  await mockDatabase.insert(schema.monitorResults).values({
    monitorId, executionGroupId: "g4", checkedAt: new Date(Date.now() - 60_000), location: "a", status: "up", isUp: true, responseTimeMs: 100,
  });
  const now = new Date();
  const window = await monitorAggregationService.getWindowMetrics(monitorId, "daily", day, now, null);
  expect(window).toMatchObject({ totalChecks: 3, successfulChecks: 2 });
  // Samples: 100,200,300,400,100 -> p95 within the 5% bucket of 400.
  expect(window.p95ResponseMs).toBeGreaterThan(380);
  expect(window.p95ResponseMs).toBeLessThan(420);
  const regional = await monitorAggregationService.getWindowMetrics(monitorId, "daily", day, now, "c" as never);
  expect(regional).toMatchObject({ totalChecks: 1, successfulChecks: 0 });
});

it("lets the latest attempt of a retried region decide, the same in the aggregates and in the SQL tail", async () => {
  // History written before the one-result-per-region index can hold several attempts for a region; current workers store one.
  await client.unsafe('DROP INDEX IF EXISTS "monitor_results_group_location_uidx"');
  await mockDatabase
    .update(schema.monitors)
    .set({ config: { locationConfig: { enabled: true, locations: ["a", "b"], strategy: "all", threshold: 100 } } })
    .where(eq(schema.monitors.id, monitorId));
  const row = (group: string, location: string, isUp: boolean, minutes: number) => ({
    monitorId, executionGroupId: group, checkedAt: at(minutes), location, status: isUp ? ("up" as const) : ("down" as const), isUp, responseTimeMs: isUp ? 100 : null,
  });
  // r1: a up then down (retry failed), b up => "all" fails. r2: a down then up, b up => "all" holds.
  await mockDatabase.insert(schema.monitorResults).values([
    row("r1", "a", true, 0), row("r1", "a", false, 1), row("r1", "b", true, 0),
    row("r2", "a", false, 10), row("r2", "a", true, 11), row("r2", "b", true, 10),
  ]);
  const end = new Date(day.getTime() + 86_400_000);
  const tail = await monitorAggregationService.getWindowMetrics(monitorId, "daily", day, end, null);
  expect(tail).toMatchObject({ totalChecks: 2, successfulChecks: 1 });
  expect((await monitorAggregationService.runDailyAggregation()).errors).toEqual([]);
  const aggregated = await monitorAggregationService.getWindowMetrics(monitorId, "daily", day, end, null);
  expect(aggregated).toMatchObject({ totalChecks: 2, successfulChecks: 1 });
});

it("judges a cycle over the regions the worker enqueued when no cycle snapshot exists (flag off), in SQL and in the aggregates", async () => {
  // Config says a,b,c with "all", but region c had no live worker and was skipped: the worker judged a,b only.
  await mockDatabase
    .update(schema.monitors)
    .set({ config: { locationConfig: { enabled: true, locations: ["a", "b", "c"], strategy: "all", threshold: 100 } } })
    .where(eq(schema.monitors.id, monitorId));
  const rows: (typeof schema.monitorResults.$inferInsert)[] = [0, 10].flatMap((minutes, i) =>
    ["a", "b"].map((location) => ({
      monitorId, executionGroupId: `skip-${i}`, checkedAt: at(minutes), location, status: "up" as const, isUp: true, responseTimeMs: 100,
      details: { expectedLocations: ["a", "b"] },
    })),
  );
  // A third cycle also has a stray row from a region outside its expected set (down): it must not count.
  rows.push(
    ...["a", "b"].map((location) => ({ monitorId, executionGroupId: "skip-2", checkedAt: at(20), location, status: "up" as const, isUp: true, responseTimeMs: 100, details: { expectedLocations: ["a", "b"] } })),
    { monitorId, executionGroupId: "skip-2", checkedAt: at(20), location: "z", status: "down" as const, isUp: false, details: { expectedLocations: ["a", "b"] } },
  );
  await mockDatabase.insert(schema.monitorResults).values(rows);
  const end = new Date(day.getTime() + 86_400_000);
  expect(await monitorAggregationService.getWindowMetrics(monitorId, "daily", day, end, null)).toMatchObject({ totalChecks: 3, successfulChecks: 3 });
  expect((await monitorAggregationService.runDailyAggregation()).errors).toEqual([]);
  expect(await monitorAggregationService.getWindowMetrics(monitorId, "daily", day, end, null)).toMatchObject({ totalChecks: 3, successfulChecks: 3 });
});

it("never rewrites a period older than ordinary raw history, even when status-change rows survive retention", async () => {
  const older = new Date(day.getTime() - 3 * 86_400_000 + 60_000);
  await mockDatabase.insert(schema.monitorResults).values([
    { monitorId, checkedAt: older, location: "local", status: "down", isUp: false, isStatusChange: true },
    { monitorId, checkedAt: at(10), location: "local", status: "up", isUp: true, responseTimeMs: 50 },
  ]);
  // A previous run aggregated the old day from rows that retention has since purged (only the status change stayed).
  const oldDay = new Date(Date.UTC(older.getUTCFullYear(), older.getUTCMonth(), older.getUTCDate()));
  await mockDatabase.insert(schema.monitorAggregates).values({ monitorId, periodType: "daily", periodStart: oldDay, location: null, totalChecks: 50, successfulChecks: 49, uptimePercentage: "98.00" });
  expect((await monitorAggregationService.runDailyAggregation()).errors).toEqual([]);
  const [kept] = await mockDatabase.select().from(schema.monitorAggregates).where(and(eq(schema.monitorAggregates.monitorId, monitorId), eq(schema.monitorAggregates.periodStart, oldDay)));
  expect(kept).toMatchObject({ totalChecks: 50, successfulChecks: 49 });
});

it("never shrinks the aggregate of the period holding the oldest raw row (partly purged), but still grows it", async () => {
  await mockDatabase.insert(schema.monitorResults).values(
    Array.from({ length: 40 }, (_, i) => ({ monitorId, checkedAt: at(i), location: "local" as const, status: "up" as const, isUp: true, responseTimeMs: 10 })),
  );
  await mockDatabase.insert(schema.monitorAggregates).values([null, "local"].map((location) => ({
    monitorId, periodType: "daily" as const, periodStart: day, location, totalChecks: 100, successfulChecks: 100, uptimePercentage: "100.00",
  })));
  expect((await monitorAggregationService.runDailyAggregation()).errors).toEqual([]);
  const read = async () => (await mockDatabase.select().from(schema.monitorAggregates).where(eq(schema.monitorAggregates.monitorId, monitorId))).map((r) => r.totalChecks);
  expect(await read()).toEqual([100, 100]);
  // More raw rows than the stored aggregate: it is recomputed upwards.
  await mockDatabase.insert(schema.monitorResults).values(
    Array.from({ length: 70 }, (_, i) => ({ monitorId, checkedAt: at(100 + i), location: "local" as const, status: "up" as const, isUp: true, responseTimeMs: 10 })),
  );
  expect((await monitorAggregationService.runDailyAggregation()).errors).toEqual([]);
  expect(await read()).toEqual([110, 110]);
});

it("rewrites only the aggregates whose numbers changed, also to and from no value", async () => {
  const result = (minute: number, set: Partial<typeof schema.monitorResults.$inferInsert> = {}) =>
    mockDatabase.insert(schema.monitorResults).values({ monitorId, checkedAt: at(minute), location: "local", status: "up", isUp: true, ...set }).returning();
  // ctid moves whenever PostgreSQL writes a new version of the row.
  const rows = () => client`SELECT ctid::text AS version, location, total_checks, avg_response_ms, response_histogram FROM monitor_aggregates WHERE monitor_id = ${monitorId} ORDER BY location`;
  const run = async () => {
    const { errors, aggregatesCreated, aggregatesUpdated } = await monitorAggregationService.runDailyAggregation();
    expect(errors).toEqual([]);
    return [aggregatesCreated, aggregatesUpdated];
  };
  const [first] = await result(1); // no response time: the aggregate has NULLs
  expect(await run()).toEqual([2, 0]);
  const initial = await rows();
  expect(initial.map((row) => row.avg_response_ms)).toEqual([null, null]);
  expect(await run()).toEqual([0, 0]);
  expect(await rows()).toEqual(initial);

  await mockDatabase.update(schema.monitorResults).set({ responseTimeMs: 100 }).where(eq(schema.monitorResults.id, first.id));
  expect(await run()).toEqual([0, 2]);
  expect((await rows()).map((row) => row.avg_response_ms)).toEqual([100, 100]);
  await mockDatabase.update(schema.monitorResults).set({ responseTimeMs: null }).where(eq(schema.monitorResults.id, first.id));
  expect(await run()).toEqual([0, 2]);
  expect((await rows()).map((row) => row.avg_response_ms)).toEqual([null, null]);

  // Another region: its row is new, the combined row changes, the first region's stays as it is.
  const local = (await rows())[0];
  await result(2, { location: "eu", status: "down", isUp: false });
  expect(await run()).toEqual([1, 1]);
  expect((await rows()).find((row) => row.location === "local")).toEqual(local);
});

describe("raw purge watermark (monitors.raw_purged_before)", () => {
  const older = (days: number, minutes = 0) => new Date(day.getTime() - days * 86_400_000 + minutes * 60_000);
  const dailyOf = async (id: string, periodStart: Date) =>
    (
      await mockDatabase
        .select({ location: schema.monitorAggregates.location, totalChecks: schema.monitorAggregates.totalChecks, successfulChecks: schema.monitorAggregates.successfulChecks })
        .from(schema.monitorAggregates)
        .where(and(eq(schema.monitorAggregates.monitorId, id), eq(schema.monitorAggregates.periodType, "daily"), eq(schema.monitorAggregates.periodStart, periodStart)))
    ).sort((a, b) => String(a.location).localeCompare(String(b.location)));
  const seed = (id: string, periodStart: Date, totalChecks: number, successfulChecks: number) =>
    mockDatabase.insert(schema.monitorAggregates).values([null, "local"].map((location) => ({
      monitorId: id, periodType: "daily" as const, periodStart, location, totalChecks, successfulChecks,
      uptimePercentage: ((successfulChecks / totalChecks) * 100).toFixed(2),
    })));

  it("never rewrites a day before the watermark whose only survivors are a status change and a refused report, and still recomputes a later day", async () => {
    // Day -5 was aggregated from 12 checks; cleanup then purged it except a status change and a report storage refused.
    // An older refused report (day -6) is the oldest ordinary row, so the oldest-row rule alone would rewrite day -5.
    await mockDatabase.insert(schema.monitorResults).values([
      { monitorId, checkedAt: older(6, 60), location: "local", status: "up", isUp: true, testReportS3Url: "s3://bucket/refused-old" },
      { monitorId, checkedAt: older(5, 5), location: "local", status: "down", isUp: false, isStatusChange: true },
      { monitorId, checkedAt: older(5, 125), location: "local", status: "up", isUp: true, testReportS3Url: "s3://bucket/refused" },
      { monitorId, checkedAt: at(10), location: "local", status: "up", isUp: true, responseTimeMs: 50 },
      { monitorId, checkedAt: at(20), location: "local", status: "up", isUp: true, responseTimeMs: 50 },
      { monitorId, checkedAt: at(30), location: "local", status: "down", isUp: false },
    ]);
    await seed(monitorId, older(5), 12, 8);
    await seed(monitorId, day, 1, 1);
    await mockDatabase.update(schema.monitors).set({ rawPurgedBefore: older(4) }).where(eq(schema.monitors.id, monitorId));

    expect((await monitorAggregationService.runDailyAggregation()).errors).toEqual([]);

    expect(await dailyOf(monitorId, older(5))).toEqual([
      { location: "local", totalChecks: 12, successfulChecks: 8 },
      { location: null, totalChecks: 12, successfulChecks: 8 },
    ]);
    expect(await dailyOf(monitorId, day)).toEqual([
      { location: "local", totalChecks: 3, successfulChecks: 2 },
      { location: null, totalChecks: 3, successfulChecks: 2 },
    ]);
  });

  it("recomputes the watermark day itself and never creates a missing day before it", async () => {
    // Watermark at the start of day -4: day -4 is the oldest kept (complete) day, day -5 was purged and had no aggregate.
    await mockDatabase.insert(schema.monitorResults).values([
      { monitorId, checkedAt: older(5, 30), location: "local", status: "down", isUp: false, isStatusChange: true },
      { monitorId, checkedAt: older(4, 10), location: "local", status: "up", isUp: true, responseTimeMs: 50 },
      { monitorId, checkedAt: older(4, 20), location: "local", status: "up", isUp: true, responseTimeMs: 50 },
    ]);
    await seed(monitorId, older(4), 1, 1);
    await mockDatabase.update(schema.monitors).set({ rawPurgedBefore: older(4) }).where(eq(schema.monitors.id, monitorId));

    expect((await monitorAggregationService.runDailyAggregation()).errors).toEqual([]);

    expect(await dailyOf(monitorId, older(4))).toEqual([
      { location: "local", totalChecks: 2, successfulChecks: 2 },
      { location: null, totalChecks: 2, successfulChecks: 2 },
    ]);
    expect(await dailyOf(monitorId, older(5))).toEqual([]);
  });

  it.each([
    ["no watermark yet", null],
    ["a watermark older than the day", 10],
  ] as const)("still updates a synthetic monitor's day whose every row carries a test execution, with %s", async (_label, watermarkDaysAgo) => {
    await mockDatabase
      .update(schema.monitors)
      .set({ type: "synthetic_test", rawPurgedBefore: watermarkDaysAgo === null ? null : older(watermarkDaysAgo) })
      .where(eq(schema.monitors.id, monitorId));
    await mockDatabase.insert(schema.monitorResults).values(
      [true, true, false].map((isUp, i) => ({
        monitorId, checkedAt: at(10 * (i + 1)), location: "local" as const, status: isUp ? ("up" as const) : ("down" as const), isUp,
        responseTimeMs: isUp ? 900 : null, testExecutionId: `exec-${i}`,
      })),
    );
    await seed(monitorId, day, 1, 1);

    expect((await monitorAggregationService.runDailyAggregation()).errors).toEqual([]);

    expect(await dailyOf(monitorId, day)).toEqual([
      { location: "local", totalChecks: 3, successfulChecks: 2 },
      { location: null, totalChecks: 3, successfulChecks: 2 },
    ]);
  });
});

it("counts today's checks for several monitors in one pass, matching getWindowMetrics (aggregated hours + raw tail)", async () => {
  const [other] = await mockDatabase.insert(schema.monitors).values({
    organizationId: (await mockDatabase.select().from(schema.monitors).where(eq(schema.monitors.id, monitorId)))[0].organizationId,
    projectId: (await mockDatabase.select().from(schema.monitors).where(eq(schema.monitors.id, monitorId)))[0].projectId,
    name: "Other", type: "http_request", target: "https://example.org", status: "up",
  }).returning();
  await mockDatabase.update(schema.monitors).set({ config: { locationConfig: { enabled: true, locations: ["a", "b", "c"], strategy: "majority", threshold: 50 } } }).where(eq(schema.monitors.id, monitorId));
  const start = new Date(); start.setUTCHours(0, 0, 0, 0);
  const now = new Date(start.getTime() + 5 * 3_600_000 + 20 * 60_000);
  const at2 = (minutes: number) => new Date(start.getTime() + minutes * 60_000);
  const rows = [
    // monitor 1: a completed, aggregated hour (cycle g0) and one cycle in the raw tail hour (g1: a down, b up, c up)
    ...["a", "b", "c"].map((l) => ({ monitorId, executionGroupId: "g0", checkedAt: at2(10), location: l, status: "up" as const, isUp: true, responseTimeMs: 10 })),
    ...["a", "b", "c"].map((l) => ({ monitorId, executionGroupId: "g1", checkedAt: at2(5 * 60 + 5), location: l, status: l === "a" ? ("down" as const) : ("up" as const), isUp: l !== "a", responseTimeMs: l === "a" ? null : 10, details: { expectedLocations: ["a", "b", "c"] } })),
    // monitor 2: solo rows in an aggregated hour and in the tail
    { monitorId: other.id, checkedAt: at2(20), location: "local", status: "up" as const, isUp: true, responseTimeMs: 5 },
    { monitorId: other.id, checkedAt: at2(5 * 60 + 10), location: "local", status: "down" as const, isUp: false },
  ];
  await mockDatabase.insert(schema.monitorResults).values(rows);
  expect((await monitorAggregationService.runHourlyAggregation()).errors).toEqual([]);
  // runHourlyAggregation only covers the last 24h up to the current hour; seed the aggregates for today's hours directly.
  const batch = await monitorAggregationService.getCheckCountsForMonitors([monitorId, other.id], start, now);
  for (const id of [monitorId, other.id]) {
    const single = await monitorAggregationService.getWindowMetrics(id, "hourly", start, now, null);
    expect(batch.get(id)).toEqual({ totalChecks: single.totalChecks, successfulChecks: single.successfulChecks });
  }
  expect(batch.get(monitorId)).toEqual({ totalChecks: 2, successfulChecks: 2 });
  expect(batch.get(other.id)).toEqual({ totalChecks: 2, successfulChecks: 1 });
});

it("counts a past day up to its midnight only, judging a cycle that straddles midnight as of now", async () => {
  const [base] = await mockDatabase.select().from(schema.monitors).where(eq(schema.monitors.id, monitorId));
  const [m] = await mockDatabase.insert(schema.monitors).values({
    organizationId: base.organizationId, projectId: base.projectId, name: "Midnight", type: "http_request", target: "https://example.org", status: "up",
    config: { locationConfig: { enabled: true, locations: ["a", "b"], strategy: "all", threshold: 100 } },
  }).returning();
  const midnight = new Date(); midnight.setUTCHours(0, 0, 0, 0); midnight.setUTCDate(midnight.getUTCDate() - 3);
  const at = (seconds: number) => new Date(midnight.getTime() + seconds * 1000);
  await mockDatabase.insert(schema.monitorResults).values([
    // One cycle: region a reports before midnight, b after.
    { monitorId: m.id, executionGroupId: "mid", checkedAt: at(-10), location: "a", status: "down" as const, isUp: false, details: { expectedLocations: ["a", "b"] } },
    { monitorId: m.id, executionGroupId: "mid", checkedAt: at(10), location: "b", status: "up" as const, isUp: true, responseTimeMs: 5, details: { expectedLocations: ["a", "b"] } },
    // A check exactly at midnight belongs to the next day.
    { monitorId: m.id, checkedAt: at(0), location: "local", status: "up" as const, isUp: true, responseTimeMs: 5 },
  ]);
  const day = new Date(midnight.getTime() - 24 * 3_600_000);
  const counts = await monitorAggregationService.getCheckCountsForMonitors([m.id], day, at(20), midnight);
  expect(counts.get(m.id)).toEqual({ totalChecks: 1, successfulChecks: 0 });
});

it("keeps the latest duplicate, archives superseded rows and cascades their deletion", async () => {
  await client`DROP INDEX monitor_aggregates_combined_unique_idx`;
  await client`DROP TABLE monitor_aggregate_dedup_audit`;
  const older = {
    id: randomUUID(),
    monitorId,
    periodType: "daily" as const,
    periodStart: day,
    location: null,
    totalChecks: 5,
    successfulChecks: 5,
    uptimePercentage: "100.00",
    updatedAt: new Date(day.getTime() - 1000),
  };
  const newer = { ...older, id: randomUUID(), totalChecks: 10, updatedAt: day };
  await mockDatabase.insert(schema.monitorAggregates).values([older, newer]);
  const migration = readFileSync(
    path.resolve(
      __dirname,
      "../db/migrations/0033_monitor_aggregate_uniqueness.sql",
    ),
    "utf8",
  );
  await client.begin(async (transaction) => {
    // Mirror scripts/db-migrate.js: each migration statement runs inside a savepoint.
    await transaction`SAVEPOINT migration_statement`;
    await transaction.unsafe(migration);
    await transaction`RELEASE SAVEPOINT migration_statement`;
    // The migration serializes writers without blocking dashboard reads until commit.
    await client.begin(async (reader) => {
      await reader`SET LOCAL statement_timeout = '1s'`;
      const [visible] =
        await reader`SELECT count(*)::int AS count FROM monitor_aggregates`;
      expect(visible.count).toBe(2);
    });
  });
  expect(
    await mockDatabase
      .select()
      .from(schema.monitorAggregates)
      .where(
        and(
          eq(schema.monitorAggregates.monitorId, monitorId),
          eq(schema.monitorAggregates.periodType, "daily"),
        ),
      ),
  ).toEqual([expect.objectContaining({ id: newer.id, totalChecks: 10 })]);
  const [auditIndex] = await client`SELECT indexdef FROM pg_indexes
    WHERE tablename = 'monitor_aggregate_dedup_audit'
      AND indexname = 'monitor_aggregate_dedup_audit_monitor_idx'`;
  expect(auditIndex.indexdef).toContain("(monitor_id)");
  expect(await client`SELECT id FROM monitor_aggregate_dedup_audit`).toEqual([
    { id: older.id },
  ]);
  await mockDatabase
    .delete(schema.monitors)
    .where(eq(schema.monitors.id, monitorId));
  expect(
    await client`SELECT id FROM monitor_aggregate_dedup_audit`,
  ).toHaveLength(0);
});

it("counts a heartbeat outage in uptime: one up per ping window, one down per missed interval (B19)", async () => {
  await mockDatabase.update(schema.monitors).set({ type: "heartbeat", target: "", frequencyMinutes: 60 }).where(eq(schema.monitors.id, monitorId));
  await mockDatabase.insert(schema.monitorResults).values([
    { monitorId, checkedAt: at(60), location: "local", status: "up", isUp: true, responseTimeMs: 4200, details: { heartbeat: { kind: "ping" } } },
    { monitorId, checkedAt: at(120), location: "local", status: "up", isUp: true, responseTimeMs: null, details: { heartbeat: { kind: "ping" } } },
    { monitorId, checkedAt: at(195), location: "local", status: "down", isUp: false, details: { heartbeat: { kind: "missed" } } },
    { monitorId, checkedAt: at(255), location: "local", status: "down", isUp: false, details: { heartbeat: { kind: "fail" } } },
  ]);
  expect((await monitorAggregationService.runDailyAggregation()).errors).toEqual([]);
  const aggregates = await mockDatabase.select().from(schema.monitorAggregates).where(eq(schema.monitorAggregates.monitorId, monitorId));
  expect(aggregates.find((r) => r.location === null)).toMatchObject({ totalChecks: 4, successfulChecks: 2, failedChecks: 2 });
  const window = await monitorAggregationService.getWindowMetrics(monitorId, "daily", day, new Date(day.getTime() + 86_400_000), null);
  // Response time is the run duration, and only rows that measured one count.
  expect(window).toMatchObject({ totalChecks: 4, uptimePercentage: 50, avgResponseMs: 4200 });
});

it("keeps hourly and daily counts equal for every day after a 3-day aggregator gap", async () => {
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const dayStart = (back: number) => new Date(today.getTime() - back * 24 * 3_600_000);
  const rows = [3, 2, 1].flatMap((back, i) => Array.from({ length: 6 + i }, (_, n) => ({
    monitorId, checkedAt: new Date(dayStart(back).getTime() + (n * 3 + 1) * 3_600_000), location: "local",
    status: n % 3 === 0 ? ("down" as const) : ("up" as const), isUp: n % 3 !== 0, responseTimeMs: n % 3 === 0 ? null : 10,
  })));
  await mockDatabase.insert(schema.monitorResults).values(rows);
  // First aggregation after the gap: every day above is older than the previous hourly lookback.
  expect((await monitorAggregationService.runHourlyAggregation()).errors).toEqual([]);
  expect((await monitorAggregationService.runDailyAggregation()).errors).toEqual([]);
  for (const back of [3, 2, 1]) {
    const from = dayStart(back), to = dayStart(back - 1);
    const hourly = await monitorAggregationService.getAggregatedMetrics(monitorId, "hourly", from, to, null);
    const daily = await monitorAggregationService.getAggregatedMetrics(monitorId, "daily", from, to, null);
    expect(daily.totalChecks).toBe(6 + (3 - back));
    expect(hourly).toMatchObject({ totalChecks: daily.totalChecks, successfulChecks: daily.successfulChecks });
  }
  // Re-running is an idempotent recompute: nothing double counts.
  expect((await monitorAggregationService.runHourlyAggregation()).errors).toEqual([]);
  const again = await monitorAggregationService.getAggregatedMetrics(monitorId, "hourly", dayStart(3), today, null);
  expect(again.totalChecks).toBe(6 + 7 + 8);
});

it("catches up a lagging monitor from its own newest hourly row even when another monitor is current", async () => {
  const [base] = await mockDatabase.select().from(schema.monitors).where(eq(schema.monitors.id, monitorId));
  const [lagging] = await mockDatabase.insert(schema.monitors).values({
    organizationId: base.organizationId, projectId: base.projectId, name: "Lagging", type: "http_request", target: "https://example.org", status: "up",
  }).returning();
  const hour = new Date(); hour.setUTCMinutes(0, 0, 0);
  const at = (hoursBack: number) => new Date(hour.getTime() - hoursBack * 3_600_000);
  const check = (id: string, when: Date) => ({ monitorId: id, checkedAt: new Date(when.getTime() + 60_000), location: "local", status: "up" as const, isUp: true, responseTimeMs: 10 });
  const marker = (id: string, when: Date) => ({ monitorId: id, periodType: "hourly" as const, periodStart: when, location: null, totalChecks: 1, successfulChecks: 1, failedChecks: 0, uptimePercentage: "100" });
  // Raw checks 60h ago (inside the gap) for both; "current" is aggregated up to the previous hour, "lagging" only 100h ago.
  await mockDatabase.insert(schema.monitorResults).values([
    check(monitorId, at(100)), check(lagging.id, at(100)), check(monitorId, at(60)), check(lagging.id, at(60)),
    check(monitorId, at(1)),
  ]);
  await mockDatabase.insert(schema.monitorAggregates).values([marker(monitorId, at(1)), marker(lagging.id, at(100))]);
  expect((await monitorAggregationService.runHourlyAggregation()).errors).toEqual([]);
  const hourlyAt = async (id: string, when: Date) => (await mockDatabase.select().from(schema.monitorAggregates).where(and(
    eq(schema.monitorAggregates.monitorId, id), eq(schema.monitorAggregates.periodType, "hourly"), eq(schema.monitorAggregates.periodStart, when),
  ))).length;
  expect(await hourlyAt(lagging.id, at(60))).toBeGreaterThan(0); // lagging monitor's gap is covered
  expect(await hourlyAt(monitorId, at(60))).toBe(0); // the current monitor keeps the normal 24h window
});

it("does not advance the hourly cursor past hours whose combined row is missing", async () => {
  const hour = new Date(); hour.setUTCMinutes(0, 0, 0);
  const at = (hoursBack: number) => new Date(hour.getTime() - hoursBack * 3_600_000);
  const agg = (when: Date, location: string | null) => ({ monitorId, periodType: "hourly" as const, periodStart: when, location, totalChecks: 1, successfulChecks: 1, failedChecks: 0, uptimePercentage: "100" });
  await mockDatabase.insert(schema.monitorResults).values([60, 1].map((back) => ({
    monitorId, checkedAt: new Date(at(back).getTime() + 60_000), location: "local", status: "up" as const, isUp: true, responseTimeMs: 10,
  })));
  // A failed run left located rows up to the previous hour but combined rows only up to 100h ago.
  await mockDatabase.insert(schema.monitorAggregates).values([agg(at(100), null), agg(at(1), "local")]);
  expect((await monitorAggregationService.runHourlyAggregation()).errors).toEqual([]);
  const combinedAt = async (when: Date) => (await mockDatabase.select().from(schema.monitorAggregates).where(and(
    eq(schema.monitorAggregates.monitorId, monitorId), eq(schema.monitorAggregates.periodType, "hourly"),
    eq(schema.monitorAggregates.periodStart, when), isNull(schema.monitorAggregates.location),
  ))).length;
  expect(await combinedAt(at(60))).toBe(1);
});

describe("cycle counting for status pages and dashboards", () => {
  it("runs without just-in-time compilation, which costs far more than the query", async () => {
    // auto_explain reports the plan PostgreSQL really used. A cost limit of 0 compiles every query that allows it.
    const plans: string[] = [];
    const target = new URL(process.env.TEST_DATABASE_URL!);
    target.pathname = `/${name}`;
    const explained = postgres(target.toString(), {
      max: 1,
      onnotice: (notice) => plans.push(String(notice.message)),
    });
    const original = mockDatabase;
    try {
      await explained.unsafe(`LOAD 'auto_explain'; SET auto_explain.log_min_duration = 0; SET auto_explain.log_analyze = on;
        SET auto_explain.log_level = notice; SET jit = on; SET jit_above_cost = 0`);
      mockDatabase = drizzle(explained, { schema });
      const now = new Date();
      await original.insert(schema.monitorResults).values({
        monitorId, checkedAt: new Date(now.getTime() - 60_000), location: "local", status: "up", isUp: true, executionGroupId: randomUUID(),
      });
      plans.length = 0;
      const counts = await monitorAggregationService.getCheckCountsForMonitors([monitorId], new Date(now.getTime() - 3_600_000), now);

      await monitorAggregationService.getRawCycleCountsForDays([{ monitorId, day: now.toISOString().slice(0, 10) }], now);

      expect(counts.get(monitorId)).toMatchObject({ totalChecks: 1, successfulChecks: 1 });
      // Grouped and ungrouped checks, for the hours and for the days.
      const listed = plans.filter((plan) => plan.includes("jsonb_to_recordset"));
      expect(listed).toHaveLength(4);
      expect(listed.filter((plan) => plan.includes("JIT:"))).toEqual([]);
      // Only these queries: the session keeps its setting.
      expect((await explained`SHOW jit`)[0].jit).toBe("on");
    } finally {
      mockDatabase = original;
      await explained.end({ timeout: 5 });
    }
  });
});
