/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). One rule on every surface: a cancelled run is not a failure and is
// left out of the pass-rate denominator, but still counts in total runs and is reported as cancelled.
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
import { GET as playwrightAnalytics } from "./playwright/route";
import { GET as k6Analytics } from "./k6/route";
import { RUN_CANCELLATION_MARKER } from "@/lib/run-cancellation-marker";

const execFileAsync = promisify(execFile);
const name = `cancelled_runs_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../../..");
  await execFileAsync(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });

  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  const [pwJob, k6Job] = await mockDatabase.insert(schema.jobs).values([
    { organizationId: org.id, projectId: project.id, name: "pw" },
    { organizationId: org.id, projectId: project.id, name: "k6", jobType: "k6" },
  ]).returning();
  mockContext = { organizationId: org.id, project: { id: project.id } };
  const at = new Date(Date.now() - 3_600_000);
  const run = (jobId: string, status: schema.TestRunStatus, errorDetails: string | null = null) =>
    ({ jobId, projectId: project.id, status, errorDetails, startedAt: at, completedAt: at, trigger: "manual" as const });
  // 1 passed, 1 failed, 1 cancelled (stored as error + marker), per job type.
  await mockDatabase.insert(schema.runs).values([
    run(pwJob.id, "passed"), run(pwJob.id, "failed"), run(pwJob.id, "error", RUN_CANCELLATION_MARKER),
  ]);
  const k6Runs = await mockDatabase.insert(schema.runs).values([
    run(k6Job.id, "passed"), run(k6Job.id, "failed"), run(k6Job.id, "error", RUN_CANCELLATION_MARKER),
    // The user cancelled after the k6 row already passed: the passed row stays a pass and is not also "cancelled".
    run(k6Job.id, "error", RUN_CANCELLATION_MARKER),
  ]).returning();
  await mockDatabase.insert(schema.k6PerformanceRuns).values(k6Runs.map((r, i) => ({
    runId: r.id, jobId: k6Job.id, projectId: project.id, organizationId: org.id, status: i === 3 ? ("passed" as const) : r.status, startedAt: at, completedAt: at,
  })));
}, 100000);

afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

it("Playwright analytics: a cancelled run counts in the total, not as a failure or in the pass rate", async () => {
  const { stats, frequencyData } = await (await playwrightAnalytics(new NextRequest("http://localhost/api/analytics/playwright"))).json();
  expect(frequencyData).toEqual([expect.objectContaining({ total: 3, passed: 1, failed: 1, cancelled: 1 })]);
  expect(stats).toEqual(expect.objectContaining({ totalRuns: 3, passedRuns: 1, notPassedRuns: 1, cancelledRuns: 1, passRate: 50 }));
});

it("k6 analytics: counts and rate follow the parent runs, like the job page", async () => {
  const { stats } = await (await k6Analytics(new NextRequest("http://localhost/api/analytics/k6"))).json();
  // Parent runs: passed 1, failed 1, cancelled 2 (one of them has a passed k6 row, but the run was cancelled).
  expect(stats).toEqual(expect.objectContaining({ totalRuns: 4, passedRuns: 1, notPassedRuns: 1, cancelledRuns: 2 }));
  expect(stats.passedRuns + stats.notPassedRuns + stats.inFlightRuns + stats.cancelledRuns).toBe(stats.totalRuns);
  expect(stats.passRate).toBe(50);
});
