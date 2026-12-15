/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). The dashboard must count a multi-region monitor exactly like the monitor page.
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
import { getDailyCycleCounts, getLast24hCycleCounts } from "./monitor-availability";
import { monitorAggregationService } from "./monitor-aggregation-service";
import { withDailyMetrics } from "./status-page-daily-metrics";

const execFileAsync = promisify(execFile);
const name = `monitor_availability_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let orgId: string;
let projectId: string;
let monitorId: string;

const H = 3_600_000;
const D = 24 * H;
const regions = ["us-east", "eu-central", "asia-pacific"] as const;
const dayStart = (daysAgo: number) => Math.floor(Date.now() / D) * D - daysAgo * D;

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
  client = postgres(target.toString(), { max: 5, onnotice: () => {}, connection: { TimeZone: "UTC" } });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

beforeEach(async () => {
  await client`TRUNCATE monitors, organization CASCADE`;
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "Project" }).returning();
  orgId = org.id;
  projectId = project.id;
  // Majority of 3 regions: a cycle is up when at least 2 regions are up.
  const [monitor] = await mockDatabase.insert(schema.monitors).values({
    organizationId: org.id, projectId: project.id, name: "multi", type: "http_request", target: "https://x.test", status: "up",
    createdAt: new Date(dayStart(40)),
    config: { locationConfig: { enabled: true, locations: [...regions], threshold: 50, strategy: "majority" } },
  }).returning();
  monitorId = monitor.id;
});

/** One cycle: the regions in `upRegions` are up, the rest down. */
const cycle = (at: number, upRegions: number, monitor = monitorId, extra: { maintenanceRegion?: number } = {}) =>
  regions.map((location, i) => ({
    monitorId: monitor, inMaintenance: extra.maintenanceRegion === i, checkedAt: new Date(at), isUp: i < upRegions, status: i < upRegions ? "up" : "down", responseTimeMs: i < upRegions ? 100 : null,
    location, executionGroupId: randomUUID(),
  } as const)).map((row, _i, all) => ({ ...row, executionGroupId: all[0].executionGroupId }));

async function seed(cycles: Array<[number, number]>, monitor = monitorId) {
  await mockDatabase.insert(schema.monitorResults).values(cycles.flatMap(([at, up]) => cycle(at, up, monitor)));
}
const key = (daysAgo: number) => new Date(dayStart(daysAgo)).toISOString().slice(0, 10);
const aggregateAll = async () => {
  expect((await monitorAggregationService.runDailyAggregation(10)).errors).toEqual([]);
  expect((await monitorAggregationService.runHourlyAggregation()).errors).toEqual([]);
};
const scopeNow = () => ({ organizationId: orgId, projectId, now: new Date() });

const sumWindow = async (period: "hourly" | "daily", from: Date, to: Date) => {
  const w = await monitorAggregationService.getWindowMetrics(monitorId, period, from, to);
  return { total: w.totalChecks, up: w.successfulChecks };
};

it("counts a cycle once and judges it by the monitor's region rule, as the monitor page does", async () => {
  const noon = dayStart(3) + 12 * H;
  // 2/3 up (cycle up), 2/3 up (up), 3/3 up (up), 1/3 up (down): 3 of 4 cycles up. Counting region rows would say 8 of 12.
  await seed([[noon, 2], [noon + 10 * 60_000, 2], [noon + 20 * 60_000, 3], [noon + 30 * 60_000, 1]]);
  expect((await monitorAggregationService.runDailyAggregation(10)).errors).toEqual([]);
  expect((await monitorAggregationService.runHourlyAggregation()).errors).toEqual([]);

  const scope = { organizationId: orgId, projectId, now: new Date() };
  const day = (await getDailyCycleCounts(scope)).find((d) => d.date === new Date(dayStart(3)).toISOString().slice(0, 10));
  expect(day).toEqual({ date: new Date(dayStart(3)).toISOString().slice(0, 10), total: 4, up: 3 });
  expect({ total: day!.total, up: day!.up }).toEqual(await sumWindow("daily", new Date(dayStart(3)), new Date(dayStart(2))));
});

it("counts cycles of the last 24 hours that no aggregate covers yet like the monitor page", async () => {
  const now = Date.now();
  // Recent, so the in-progress hour has no aggregate: 3/3 up, 1/3 up (down), 2/3 up.
  await seed([[now - 50 * 60_000, 3], [now - 40 * 60_000, 1], [now - 30 * 60_000, 2]]);
  const scope = { organizationId: orgId, projectId, now: new Date(now) };
  const counts = await getLast24hCycleCounts(scope);
  expect(counts).toEqual({ total: 3, up: 2 });
  expect(counts).toEqual(await sumWindow("hourly", new Date(now - D), new Date(now)));
});

it("shows a quiet project as no data", async () => {
  const scope = { organizationId: orgId, projectId, now: new Date() };
  expect(await getLast24hCycleCounts(scope)).toEqual({ total: 0, up: 0 });
  expect(await getDailyCycleCounts(scope)).toEqual([]);
  expect(await getDailyCycleCounts({ ...scope, projectId: randomUUID() })).toEqual([]);
});

it("counts yesterday once whether or not its daily aggregate exists yet", async () => {
  const noon = dayStart(1) + 12 * H;
  await seed([[noon, 2], [noon + 10 * 60_000, 1], [noon + 20 * 60_000, 3]]);
  const before = (await getDailyCycleCounts(scopeNow())).find((d) => d.date === key(1));
  expect(before).toEqual({ date: key(1), total: 3, up: 2 });
  await aggregateAll();
  expect((await getDailyCycleCounts(scopeNow())).find((d) => d.date === key(1))).toEqual(before);
});

it("reads today through the cycle counting, matching the monitor page", async () => {
  const now = new Date(dayStart(0) + 6 * H);
  await seed([[dayStart(0) + H, 2], [dayStart(0) + 2 * H, 1], [dayStart(0) + 3 * H, 1], [dayStart(0) + 4 * H, 3]]);
  const today = (await getDailyCycleCounts({ organizationId: orgId, projectId, now })).find((d) => d.date === key(0));
  expect(today).toEqual({ date: key(0), total: 4, up: 2 });
  expect({ total: today!.total, up: today!.up }).toEqual(await sumWindow("daily", new Date(dayStart(0)), now));
});

it("uses a day's located rows only when it has no combined row", async () => {
  const row = (daysAgo: number, location: string | null, total: number, up: number) =>
    ({ monitorId, periodType: "daily", periodStart: new Date(dayStart(daysAgo)), location, totalChecks: total, successfulChecks: up, failedChecks: total - up, uptimePercentage: String((up / total) * 100) }) as const;
  await mockDatabase.insert(schema.monitorAggregates).values([
    row(5, "us-east", 4, 3), row(5, "eu-central", 4, 3), // located only
    row(6, null, 4, 3), row(6, "us-east", 4, 3), row(6, "eu-central", 4, 3), // combined wins, no double count
  ]);
  const days = await getDailyCycleCounts(scopeNow());
  expect(days.find((d) => d.date === key(5))).toEqual({ date: key(5), total: 8, up: 6 });
  expect(days.find((d) => d.date === key(6))).toEqual({ date: key(6), total: 4, up: 3 });
});

it("leaves a whole cycle out when one of its regions ran in maintenance", async () => {
  const at = Date.now() - 2 * H;
  await mockDatabase.insert(schema.monitorResults).values([...cycle(at, 3, monitorId, { maintenanceRegion: 1 }), ...cycle(at + 5 * 60_000, 2)]);
  const counts = await getLast24hCycleCounts(scopeNow());
  expect(counts).toEqual({ total: 1, up: 1 });
  expect(counts).toEqual(await sumWindow("hourly", new Date(Date.now() - D), new Date()));
});

it("counts a single-region monitor's checks one by one", async () => {
  const [single] = await mockDatabase.insert(schema.monitors).values({
    organizationId: orgId, projectId, name: "single", type: "http_request", target: "https://s.test", status: "up", createdAt: new Date(dayStart(40)),
  }).returning();
  const at = Date.now() - 3 * H;
  await mockDatabase.insert(schema.monitorResults).values([true, true, false].map((isUp, i) => ({
    monitorId: single.id, checkedAt: new Date(at + i * 60_000), isUp, status: isUp ? "up" : "down", location: "us-east", executionGroupId: null,
  } as const)));
  expect(await getLast24hCycleCounts(scopeNow())).toEqual({ total: 3, up: 2 });
});

it("serves only the asked project: another project's checks never count, and it reads empty itself", async () => {
  const [other] = await mockDatabase.insert(schema.projects).values({ organizationId: orgId, name: "B" }).returning();
  const [otherMonitor] = await mockDatabase.insert(schema.monitors).values({
    organizationId: orgId, projectId: other.id, name: "b", type: "http_request", target: "https://b.test", status: "up", createdAt: new Date(dayStart(40)),
  }).returning();
  const recent = Date.now() - 2 * H;
  await seed([[recent, 3], [dayStart(2) + 12 * H, 1]]);
  await mockDatabase.insert(schema.monitorResults).values([
    { monitorId: otherMonitor.id, checkedAt: new Date(recent), isUp: false, status: "down", location: "us-east", executionGroupId: null },
  ]);
  await aggregateAll();
  const b = { organizationId: orgId, projectId: other.id, now: new Date() };
  expect(await getLast24hCycleCounts(b)).toEqual({ total: 1, up: 0 });
  expect((await getDailyCycleCounts(scopeNow())).every((d) => d.total <= 1)).toBe(true);
  expect(await getLast24hCycleCounts(scopeNow())).toEqual({ total: 1, up: 1 });
  expect(await getLast24hCycleCounts({ ...b, organizationId: randomUUID() })).toEqual({ total: 0, up: 0 });
});

it("matches the monitor page for monitors with different aggregate coverage (partial first hour, uncovered hours, tail)", async () => {
  const [second] = await mockDatabase.insert(schema.monitors).values({
    organizationId: orgId, projectId, name: "second", type: "http_request", target: "https://2.test", status: "up", createdAt: new Date(dayStart(40)),
    config: { locationConfig: { enabled: true, locations: [...regions], threshold: 50, strategy: "all" } },
  }).returning();
  const now = Date.now();
  const hourStart = Math.floor(now / H) * H;
  const cycles: Array<[number, number]> = [];
  for (let h = 23; h >= 0; h--) cycles.push([hourStart - h * H - 7 * 60_000 * (h % 3), (h % 4) + 0 > 2 ? 3 : (h % 3) + 1], [hourStart - h * H + 20 * 60_000, h % 2 ? 2 : 3]);
  await seed(cycles.filter(([at]) => at < now - 60_000));
  await seed(cycles.filter(([at]) => at < now - 60_000), second.id);
  // Aggregates for the first monitor only; the second has none, so every hour of it is read raw.
  await aggregateAll();
  await client`DELETE FROM monitor_aggregates WHERE monitor_id = ${second.id}`;
  const counts = await monitorAggregationService.getCheckCountsForMonitors([monitorId, second.id], new Date(now - D), new Date(now));
  for (const id of [monitorId, second.id]) {
    const page = await monitorAggregationService.getWindowMetrics(id, "hourly", new Date(now - D), new Date(now));
    expect(counts.get(id)).toEqual({ totalChecks: page.totalChecks, successfulChecks: page.successfulChecks });
  }
});

it("fills a day that has no aggregate row yet (inside the raw lookback) from raw checks, the same on the dashboard, status page and monitor page", async () => {
  const noon = dayStart(1) + 12 * H;
  // 2/3 up (up), 1/3 up (down), 3/3 up (up): 2 of 3 cycles up.
  await seed([[noon, 2], [noon + 10 * 60_000, 1], [noon + 20 * 60_000, 3]]);
  // No aggregation ran for that day (the aggregator failed): neighbouring days stay empty too.
  const page = (await monitorAggregationService.getWindowMetrics(monitorId, "daily", new Date(dayStart(1)), new Date(dayStart(0))));
  expect({ total: page.totalChecks, up: page.successfulChecks }).toEqual({ total: 3, up: 2 });

  const dashboard = (await getDailyCycleCounts(scopeNow())).find((d) => d.date === key(1));
  expect(dashboard).toEqual({ date: key(1), total: 3, up: 2 });

  const [statusPage] = await mockDatabase.insert(schema.statusPages).values({ organizationId: orgId, projectId, name: "S", subdomain: randomUUID().replaceAll("-", "") }).returning();
  const [component] = await mockDatabase.insert(schema.statusPageComponents).values({ statusPageId: statusPage.id, name: "C" }).returning();
  await mockDatabase.insert(schema.statusPageComponentMonitors).values({ componentId: component.id, monitorId });
  const [result] = await withDailyMetrics([{ id: component.id, aggregationMethod: "worst_case", failureThreshold: 1 }]);
  expect(result.dailyMetrics.find((d) => d.date === key(1))).toEqual({ date: key(1), totalChecks: 3, successfulChecks: 2 });

  // The same days once the aggregator has run: nothing changes.
  await aggregateAll();
  expect((await getDailyCycleCounts(scopeNow())).find((d) => d.date === key(1))).toEqual(dashboard);
});

it("shows a day older than the raw lookback with no aggregate row as no data on every surface", async () => {
  await seed([[dayStart(5) + 12 * H, 2], [dayStart(5) + 13 * H, 1]]);
  const now = new Date();
  expect((await getDailyCycleCounts(scopeNow())).find((d) => d.date === key(5))).toBeUndefined();
  const page = await monitorAggregationService.getWindowMetrics(monitorId, "daily", new Date(dayStart(5)), new Date(dayStart(4)), null, now.getTime() - 48 * H);
  expect(page.totalChecks).toBe(0);
  const [statusPage] = await mockDatabase.insert(schema.statusPages).values({ organizationId: orgId, projectId, name: "S", subdomain: randomUUID().replaceAll("-", "") }).returning();
  const [component] = await mockDatabase.insert(schema.statusPageComponents).values({ statusPageId: statusPage.id, name: "C" }).returning();
  await mockDatabase.insert(schema.statusPageComponentMonitors).values({ componentId: component.id, monitorId });
  const [result] = await withDailyMetrics([{ id: component.id, aggregationMethod: "worst_case", failureThreshold: 1 }]);
  expect(result.dailyMetrics.find((d) => d.date === key(5))).toBeUndefined();
});

it("does not read raw checks for days before the monitor existed", async () => {
  const spy = jest.spyOn(monitorAggregationService, "getRawCycleCountsForDays");
  await client`UPDATE monitors SET created_at = ${new Date(dayStart(2)).toISOString()}`;
  await getDailyCycleCounts(scopeNow());
  const pairs = spy.mock.calls[0][0];
  expect(pairs.every((pair) => pair.day >= key(2))).toBe(true);
  spy.mockRestore();
});

it("does not count an hourly aggregate that extends past an unaligned end", async () => {
  const hour = dayStart(1) + 10 * H;
  await seed([[hour + 5 * 60_000, 3], [hour + 40 * 60_000, 3]]);
  await aggregateAll();
  const end = new Date(hour + 30 * 60_000);
  const counts = await monitorAggregationService.getCheckCountsForMonitors([monitorId], new Date(hour), new Date(), end);
  expect(counts.get(monitorId)).toEqual({ totalChecks: 1, successfulChecks: 1 }); // only the cycle before `end`
});
