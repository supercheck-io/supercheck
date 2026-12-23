/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`).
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
import { GET } from "./route";

const execFileAsync = promisify(execFile);
const name = `monitor_results_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let logged: { query: string; params: unknown[] }[] = [];
let monitorId: string;

const list = async (query = "") => {
  logged = [];
  const response = await GET(
    new NextRequest(`http://localhost/api/monitors/${monitorId}/results${query}`),
    { params: Promise.resolve({ id: monitorId }) },
  );
  expect(response.status).toBe(200);
  return response.json();
};

// Marks every page all-visible, as in a settled table. A snapshot held by an autovacuum worker in this new database can
// stop one VACUUM from doing that, and the planner then avoids index-only scans, so repeat it until it worked.
const vacuumResults = async () => {
  for (let attempt = 0; attempt < 20; attempt++) {
    await client.unsafe("VACUUM ANALYZE");
    const [{ settled }] = await client.unsafe("SELECT relallvisible = relpages AS settled FROM pg_class WHERE oid = 'monitor_results'::regclass");
    if (settled) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("monitor_results was not marked all-visible");
};

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../../../../..");
  await execFileAsync(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema, logger: { logQuery: (query, params) => logged.push({ query, params }) } });

  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "Project" }).returning();
  mockContext = { organizationId: org.id, project: { id: project.id } };
  const monitors = await mockDatabase.insert(schema.monitors).values(Array.from({ length: 5 }, (_, i) => ({
    organizationId: org.id, projectId: project.id, name: `Busy ${i}`, type: "http_request" as const, target: "https://b.test", status: "up" as const,
    config: { locationConfig: { enabled: true, locations: ["us-east", "eu-central"], threshold: 50, strategy: "majority" as const } },
  }))).returning();
  monitorId = monitors[0].id;

  // Five monitors with 5,000 cycles in two regions, one a minute, so the monitor under test is a part of the table.
  await client.unsafe(`
    INSERT INTO monitor_results (id, monitor_id, checked_at, location, execution_group_id, status, is_up, response_time_ms, details)
      SELECT gen_random_uuid(), m.id, now() - g * interval '1 minute', l, 'g' || g, 'up', true, 100, jsonb_build_object('body', repeat(md5(g::text), 30))
      FROM generate_series(1, 5000) g, unnest(ARRAY['us-east', 'eu-central']) l, monitors m
      WHERE NOT (g IN (5, 6) AND l = 'eu-central')`);
  // eu-central was silent in cycles 5 and 6, then reported cycle 5 late (a timeout); us-east timed out once more.
  const row = (minutes: number, location: "us-east" | "eu-central", group: string, details: object) => ({
    monitorId, checkedAt: new Date(Date.now() - minutes * 60_000), location, executionGroupId: group,
    status: "down" as const, isUp: false, responseTimeMs: null, details: details as never,
  });
  await mockDatabase.insert(schema.monitorResults).values([
    row(5, "eu-central", "g5", { synthetic: true }),
    row(4.5, "eu-central", "g5", { errorMessage: "timeout" }),
    row(6, "eu-central", "g6", { synthetic: true }),
    row(20_000, "us-east", "g20000", { errorMessage: "timeout" }),
  ]);
  await vacuumResults();
}, 150000);

afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

// The synthetic row of cycle 5 was replaced by the late result, so it is neither listed nor counted.
it.each([
  ["", 10_001],
  ["&location=eu-central", 5_000],
  ["&status=failed", 3],
  ["&status=failed&location=eu-central", 2],
])("counts each check once (%s)", async (filter, total) => {
  const { data, pagination } = await list(`?limit=100${filter}`);
  expect(pagination.total).toBe(total);
  if (total < 100) expect(data).toHaveLength(total);
});

it.each(["", "&location=eu-central"])("counts a busy monitor from the index, without reading the wide rows (%s)", async (filter) => {
  await list(`?limit=10${filter}`);
  const counts = logged.filter(({ query }) => query.includes("count(*)"));
  expect(counts).toHaveLength(1);
  const plan = (await client.unsafe(`EXPLAIN ${counts[0].query}`, counts[0].params as never[]))
    .map((line) => line["QUERY PLAN"]).join("\n");
  expect(plan).toContain("Index Only Scan");
  // `details` is only read for failed checks without a response time.
  expect(plan).toMatch(/Index Cond: .*is_up = false\).*response_time_ms IS NULL/);
  expect(plan).not.toMatch(/Seq Scan|Bitmap Heap Scan/);
});
