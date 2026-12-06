/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db).
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

let mockDatabase: ReturnType<typeof drizzle>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
import { getMonitorWindowStats } from "./monitor-window-stats";

const databaseName = `monitor_window_stats_${randomUUID().replaceAll("-", "")}`;
const now = new Date("2026-10-24T12:00:00Z");
const monitorId = randomUUID();
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

// The calculation the route used before it moved into SQL, over loaded rows.
const reference = (rows: { status: string; ms: number | null }[]) => {
  const times = rows.map((r) => r.ms).filter((t): t is number => t !== null).sort((a, b) => a - b);
  const p95 = times[Math.floor(times.length * 0.95)] || times[times.length - 1];
  return {
    avgResponseMs: times.length ? times.reduce((a, b) => a + b, 0) / times.length : null,
    p95ResponseMs: times.length ? p95 : null,
    successRate: (rows.filter((r) => r.status === "up").length / rows.length) * 100,
    checkCount: rows.length,
  };
};

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1 });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL); url.pathname = `/${databaseName}`;
  client = postgres(url.toString(), { max: 1 });
  mockDatabase = drizzle(client);
  await client.unsafe(`CREATE TABLE monitor_results (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), monitor_id uuid, status text,
    response_time_ms integer, is_up boolean, checked_at timestamptz, execution_group_id text, location text, details jsonb)`);
});
afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

const insert = (status: string, ms: number | null, hoursAgo: number, details: object | null = null) =>
  client`INSERT INTO monitor_results (monitor_id, status, response_time_ms, is_up, checked_at, details)
    VALUES (${monitorId}, ${status}, ${ms}, ${status === "up"}, ${new Date(now.getTime() - hoursAgo * 3600000).toISOString()}, ${details ? client.json(details as never) : null})`;

it("matches the in-memory aggregates for each window and ignores other monitors and older rows", async () => {
  const day = [] as { status: string; ms: number | null }[];
  const week = [] as { status: string; ms: number | null }[];
  for (let i = 0; i < 37; i++) {
    const row = { status: i % 5 === 0 ? "down" : "up", ms: i % 7 === 0 ? null : 100 + i * 13 };
    await insert(row.status, row.ms, 1 + (i % 22));
    day.push(row); week.push(row);
  }
  for (let i = 0; i < 23; i++) {
    const row = { status: i % 3 === 0 ? "down" : "up", ms: 50 + i * 41 };
    await insert(row.status, row.ms, 30 + i * 6);
    week.push(row);
  }
  await insert("up", 5, 24 * 7 + 1); // outside both windows
  await client`INSERT INTO monitor_results (monitor_id, status, response_time_ms, is_up, checked_at) VALUES (${randomUUID()}, 'up', 9, true, ${now.toISOString()})`;

  const { stats24h, stats7d } = await getMonitorWindowStats(monitorId, now);

  expect(stats24h).toEqual(reference(day));
  expect(stats7d).toEqual(reference(week));
});

it("reports an empty window as null stats", async () => {
  const { stats24h, stats7d } = await getMonitorWindowStats(randomUUID(), now);
  const empty = { avgResponseMs: null, p95ResponseMs: null, successRate: null, checkCount: 0 };
  expect(stats24h).toEqual(empty);
  expect(stats7d).toEqual(empty);
});

it("falls back to the window max when the p95 is 0 ms", async () => {
  const id = randomUUID();
  for (let i = 0; i < 21; i++)
    await client`INSERT INTO monitor_results (monitor_id, status, response_time_ms, is_up, checked_at)
      VALUES (${id}, 'up', ${i === 20 ? 100 : 0}, true, ${new Date(now.getTime() - 3600000).toISOString()})`;
  const { stats24h } = await getMonitorWindowStats(id, now);
  expect(stats24h.p95ResponseMs).toBe(100);
});
