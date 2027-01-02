/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). Real migrations, real Postgres.
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
const queries: string[] = [];
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/queue", () => ({ queueLogger: { warn: jest.fn(), error: jest.fn() } }));
import { withDailyMetrics } from "./status-page-daily-metrics";

const name = `daily_metrics_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot, env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" }, timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema, logger: { logQuery: (query) => void queries.push(query) } });
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

const DAY = 86_400_000;
const today = () => Math.floor(Date.now() / DAY) * DAY;
const date = (daysAgo: number) => new Date(today() - daysAgo * DAY).toISOString().slice(0, 10);
let organizationId: string;
let projectId: string;
let pageId: string;

beforeEach(async () => {
  await client`TRUNCATE status_pages, monitors, organization CASCADE`;
  [{ id: organizationId }] = await mockDatabase.insert(schema.organization).values({ name: "O", createdAt: new Date() }).returning();
  [{ id: projectId }] = await mockDatabase.insert(schema.projects).values({ organizationId, name: "P" }).returning();
  [{ id: pageId }] = await mockDatabase.insert(schema.statusPages).values({ organizationId, projectId, name: "S", subdomain: "s", status: "published" }).returning();
});

const addMonitor = async (createdDaysAgo = 200) =>
  (await mockDatabase.insert(schema.monitors).values({ organizationId, projectId, name: randomUUID(), type: "http_request", target: "https://example.com", status: "up", createdAt: new Date(today() - createdDaysAgo * DAY) }).returning())[0].id;
const addComponent = async (monitorIds: string[]) => {
  const [component] = await mockDatabase.insert(schema.statusPageComponents).values({ statusPageId: pageId, name: randomUUID() }).returning();
  await mockDatabase.insert(schema.statusPageComponentMonitors).values(monitorIds.map((monitorId) => ({ componentId: component.id, monitorId })));
  return { id: component.id, aggregationMethod: "worst_case", failureThreshold: 1 };
};
/** `location: null` is the combined row of the day. */
const aggregate = (monitorId: string, daysAgo: number, location: string | null, totalChecks: number, successfulChecks: number) =>
  mockDatabase.insert(schema.monitorAggregates).values({ monitorId, periodType: "daily", periodStart: new Date(today() - daysAgo * DAY), location, totalChecks, successfulChecks, uptimePercentage: "100" });

it("uses a day's combined row when there is one, and adds up its locations when there is none", async () => {
  const monitorId = await addMonitor();
  await aggregate(monitorId, 89, null, 7, 7); // first day shown
  await aggregate(monitorId, 90, null, 99, 0); // before it
  await aggregate(monitorId, 5, null, 10, 9); // combined only
  // Per location only: one location, then several, then one again.
  await aggregate(monitorId, 8, "us", 10, 10);
  await aggregate(monitorId, 7, "us", 10, 8);
  await aggregate(monitorId, 7, "eu", 20, 19);
  await aggregate(monitorId, 6, "us", 10, 10);
  // Both: one location, then several, then one again.
  for (const [day, locations] of [[4, ["us"]], [3, ["us", "eu", "asia"]], [2, ["eu"]]] as const) {
    await aggregate(monitorId, day, null, 100 + day, 100);
    for (const location of locations) await aggregate(monitorId, day, location, 50, 1);
  }
  // Yesterday is not aggregated yet and today never is: both are read from the checks, a check in two regions once.
  await mockDatabase.insert(schema.monitorResults).values([
    { monitorId, checkedAt: new Date(today() - DAY + 60_000), location: "us", status: "up", isUp: true },
    { monitorId, checkedAt: new Date(today() - DAY + 120_000), location: "us", status: "down", isUp: false },
    { monitorId, checkedAt: new Date(today() + 1), location: "us", status: "up", isUp: true },
  ]);

  const [first, second] = await withDailyMetrics([await addComponent([monitorId]), await addComponent([monitorId])]);
  expect([...first.dailyMetrics].sort((a, b) => a.date.localeCompare(b.date))).toEqual([
    { date: date(89), totalChecks: 7, successfulChecks: 7 },
    { date: date(8), totalChecks: 10, successfulChecks: 10 },
    { date: date(7), totalChecks: 30, successfulChecks: 27 },
    { date: date(6), totalChecks: 10, successfulChecks: 10 },
    { date: date(5), totalChecks: 10, successfulChecks: 9 },
    { date: date(4), totalChecks: 104, successfulChecks: 100 },
    { date: date(3), totalChecks: 103, successfulChecks: 100 },
    { date: date(2), totalChecks: 102, successfulChecks: 100 },
    { date: date(1), totalChecks: 2, successfulChecks: 1 },
    { date: date(0), totalChecks: 1, successfulChecks: 1 },
  ]);
  expect(second.dailyMetrics).toEqual(first.dailyMetrics); // the same monitor on another component
});

it("decides per monitor: a combined row of one says nothing about another's day", async () => {
  const combined = await addMonitor();
  const located = await addMonitor();
  await aggregate(combined, 3, null, 10, 10);
  await aggregate(combined, 3, "us", 10, 0);
  await aggregate(located, 3, "us", 10, 5);
  await aggregate(located, 3, "eu", 10, 6);
  const [component] = await withDailyMetrics([await addComponent([combined, located])]);
  expect(component.dailyMetrics).toEqual([{ date: date(3), totalChecks: 20, successfulChecks: 11 }]);
});

it("reads the stored days in one statement, so the nightly aggregation cannot finish in between", async () => {
  const monitorId = await addMonitor();
  await aggregate(monitorId, 3, "us", 10, 5);
  const component = await addComponent([monitorId]);
  queries.length = 0;
  await withDailyMetrics([component]);
  expect(queries.filter((query) => query.includes('from "monitor_aggregates"') && query.includes("YYYY-MM-DD"))).toHaveLength(1);
});
