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
const cycle = (at: number, upRegions: number) =>
  regions.map((location, i) => ({
    monitorId, checkedAt: new Date(at), isUp: i < upRegions, status: i < upRegions ? "up" : "down", responseTimeMs: i < upRegions ? 100 : null,
    location, executionGroupId: randomUUID(),
  } as const)).map((row, _i, all) => ({ ...row, executionGroupId: all[0].executionGroupId }));

async function seed(cycles: Array<[number, number]>) {
  await mockDatabase.insert(schema.monitorResults).values(cycles.flatMap(([at, up]) => cycle(at, up)));
}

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
