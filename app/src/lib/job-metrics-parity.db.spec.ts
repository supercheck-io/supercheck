/** @jest-environment node */
// The job page and the Runs analytics tab must show the same Pass rate and Average duration for the same job and period.
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { NextRequest } from "next/server";
import * as schema from "@/db/schema";
import { RUN_CANCELLATION_MARKER } from "@/lib/run-cancellation-marker";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
let mockProjectId = "";
let mockOrgId = "";
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true) }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(async () => ({ project: { id: mockProjectId }, organizationId: mockOrgId })),
  isAuthError: jest.fn(() => false),
  authErrorStatus: jest.fn(),
}));
import { loadJobRunSummary } from "./job-run-summary";
import { GET as playwrightAnalytics } from "@/app/api/analytics/playwright/route";

const execFileAsync = promisify(execFile);
const name = `job_parity_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let jobId: string;

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3600_000);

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

  const [org] = await mockDatabase.insert(schema.organization).values([{ name: "Org", createdAt: new Date() }]).returning();
  const [project] = await mockDatabase.insert(schema.projects).values([{ organizationId: org.id, name: "Project" }]).returning();
  mockOrgId = org.id;
  mockProjectId = project.id;
  const [job] = await mockDatabase
    .insert(schema.jobs)
    .values([{ organizationId: org.id, projectId: project.id, name: "Nightly", jobType: "playwright" }])
    .returning();
  jobId = job.id;

  // Every outcome that must (passed, failed, error) or must not (blocked, cancelled, queued, running) count.
  const seeds: Array<{ status: schema.TestRunStatus; at: Date; durationMs: number | null; errorDetails?: string }> = [
    { status: "passed", at: hoursAgo(50), durationMs: 10_000 },
    { status: "failed", at: hoursAgo(40), durationMs: 20_000 },
    { status: "error", at: hoursAgo(30), durationMs: 0 },
    { status: "passed", at: hoursAgo(20), durationMs: 30_000 },
    { status: "blocked", at: hoursAgo(15), durationMs: 5_000 },
    { status: "error", at: hoursAgo(10), durationMs: 99_000, errorDetails: RUN_CANCELLATION_MARKER },
    { status: "queued", at: hoursAgo(1), durationMs: null },
    { status: "running", at: hoursAgo(1), durationMs: null },
  ];
  for (const seed of seeds) {
    await mockDatabase.insert(schema.runs).values({
      jobId,
      projectId: project.id,
      status: seed.status,
      startedAt: seed.at,
      completedAt: seed.status === "queued" || seed.status === "running" ? null : seed.at,
      createdAt: seed.at,
      durationMs: seed.durationMs,
      errorDetails: seed.errorDetails ?? null,
      trigger: "manual",
    });
  }
}, 100000);

afterAll(async () => {
  await client?.end();
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end();
});

it("shows the same pass rate and average duration on the job page and the Playwright tab at 30 days", async () => {
  const summary = await loadJobRunSummary(jobId, mockProjectId);
  const res = await playwrightAnalytics(new NextRequest(`http://localhost/api/analytics/playwright?jobId=${jobId}&period=30`));
  const { stats } = await res.json();

  // Finished: passed x2, failed and the zero-length error; blocked, cancelled, queued and running are left out.
  expect(summary.finished30d).toBe(4);
  expect(stats.passRate).toBe(Math.round((summary.passed30d / summary.finished30d) * 1000) / 10);
  expect(stats.passRate).toBe(50);
  // 10s, 20s and 30s: the zero-length error and the cancelled and blocked runs are not averaged.
  expect(stats.avgDurationMs).toBe(Math.round(summary.avgDurationMs ?? 0));
  expect(stats.avgDurationMs).toBe(20_000);
});
