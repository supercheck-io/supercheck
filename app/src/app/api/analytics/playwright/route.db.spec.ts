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
import { WORKER_INTERRUPTED_ERROR } from "@/lib/run-cancellation-marker";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
let mockContext: { organizationId: string; project: { id: string } };
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true) }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(async () => mockContext),
  isAuthError: jest.fn(() => false),
}));
import { GET } from "./route";

const execFileAsync = promisify(execFile);
const name = `playwright_analytics_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

// 23:30 UTC two days ago: already the next day in Kolkata.
const day = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
const startedAt = new Date(`${day(2)}T23:30:00Z`);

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
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "Project" }).returning();
  const [job] = await mockDatabase.insert(schema.jobs).values({ organizationId: org.id, projectId: project.id, name: "Nightly" }).returning();
  await mockDatabase.insert(schema.runs).values({ projectId: project.id, jobId: job.id, status: "passed", startedAt, completedAt: startedAt });
  await mockDatabase.insert(schema.runs).values({ projectId: project.id, jobId: job.id, status: "failed", startedAt, completedAt: startedAt, errorDetails: WORKER_INTERRUPTED_ERROR });
  mockContext = { organizationId: org.id, project: { id: project.id } };
}, 120_000);

afterAll(async () => {
  await client?.end();
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end();
});

it.each([
  ["", day(2)],
  ["?tz=Asia/Kolkata", day(1)],
  ["?tz=Asia/Calcutta", day(1)],
  ["?tz=Not/AZone", day(2)],
])("counts a run on the viewer's own day (%s)", async (query, expected) => {
  const response = await GET(new NextRequest(`http://localhost/api/analytics/playwright${query}`));
  expect(response.status).toBe(200);
  expect((await response.json()).frequencyData).toEqual([expect.objectContaining({ date: expected, passed: 1, failed: 0 })]);
});

it("leaves a run that a worker restart cut off out of the failures and the pass rate", async () => {
  const { stats } = await (await GET(new NextRequest("http://localhost/api/analytics/playwright"))).json();
  expect(stats).toMatchObject({ totalRuns: 2, notPassedRuns: 0, passRate: 100 });
});
