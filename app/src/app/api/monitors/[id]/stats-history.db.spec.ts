/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). /stats and /history share windows and must give the same counts,
// including with an aggregate missing (raw gap inside the lookback) and one missing beyond it (no data).
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { NextRequest } from "next/server";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
let mockContext: { organizationId: string; project: { id: string } };
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true) }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(async () => mockContext),
  isAuthError: jest.fn(() => false),
  authErrorStatus: jest.fn(),
}));
jest.mock("@/lib/monitor-result-retention", () => ({ getAggregateRetentionDays: jest.fn(async () => 90) }));
import { GET as stats } from "./stats/route";
import { GET as history } from "./history/route";
import { monitorAggregationService } from "@/lib/monitor-aggregation-service";

const execFileAsync = promisify(execFile);
const name = `stats_history_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let monitorId: string;
const H = 3_600_000;
const D = 24 * H;
const regions = ["us-east", "eu-central", "asia-pacific"] as const;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../../../..");
  await execFileAsync(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {}, connection: { TimeZone: "UTC" } });
  mockDatabase = drizzle(client, { schema });
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  mockContext = { organizationId: org.id, project: { id: project.id } };
  const [monitor] = await mockDatabase.insert(schema.monitors).values({
    organizationId: org.id, projectId: project.id, name: "multi", type: "http_request", target: "https://x.test", status: "up",
    createdAt: new Date(Date.now() - 60 * D),
    config: { locationConfig: { enabled: true, locations: [...regions], threshold: 50, strategy: "majority" } },
  }).returning();
  monitorId = monitor.id;

  const rows: Array<typeof schema.monitorResults.$inferInsert> = [];
  const cycle = (at: number, upRegions: number) => {
    const group = randomUUID();
    regions.forEach((location, i) => rows.push({
      monitorId, checkedAt: new Date(at), isUp: i < upRegions, status: i < upRegions ? "up" : "down",
      responseTimeMs: i < upRegions ? 100 : null, location, executionGroupId: group,
    }));
  };
  const now = Date.now();
  // A cycle every 3 hours for 28 days, with 1, 2 or 3 regions up; one old day (5 days ago) gets no aggregate.
  for (let t = now - 28 * D; t < now - 10 * 60_000; t += 3 * H) cycle(t, 1 + (Math.floor(t / H) % 3));
  for (let i = 0; i < rows.length; i += 500) await mockDatabase.insert(schema.monitorResults).values(rows.slice(i, i + 500));
  expect((await monitorAggregationService.runDailyAggregation(40)).errors).toEqual([]);
  expect((await monitorAggregationService.runHourlyAggregation()).errors).toEqual([]);
  const missing = new Date(Math.floor(now / D) * D - 5 * D).toISOString();
  await client`DELETE FROM monitor_aggregates WHERE monitor_id = ${monitorId} AND period_start >= ${missing}::timestamptz AND period_start < ${missing}::timestamptz + interval '1 day'`;
}, 150000);

afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

const get = async (route: (r: NextRequest, c: { params: Promise<{ id: string }> }) => Promise<Response>, url: string) =>
  (await route(new NextRequest(url), { params: Promise.resolve({ id: monitorId }) })).json();

it.each([
  ["24h", "period24h"],
  ["30d", "period30d"],
] as const)("/stats and /history agree on the %s window's counts and uptime", async (range, key) => {
  const s = (await get(stats, `http://localhost/api/monitors/${monitorId}/stats`)).data[key];
  const h = (await get(history, `http://localhost/api/monitors/${monitorId}/history?range=${range}`)).data.summary;
  expect(s.totalChecks).toBeGreaterThan(0);
  expect(s.totalChecks).toBe(h.totalChecks);
  expect(s.upChecks).toBe(h.upChecks);
  expect(s.uptimePercentage).toBe(h.uptimePercentage);
  expect(s.p95ResponseTimeMs).toBe(h.p95ResponseTimeMs);
});
