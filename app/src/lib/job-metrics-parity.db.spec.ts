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
import { GET as k6Analytics } from "@/app/api/analytics/k6/route";

const execFileAsync = promisify(execFile);
const name = `job_parity_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let jobId: string;
let k6JobId: string;
let unstartedJobId: string;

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

  // A run that never started is placed by its creation time on every screen.
  const [unstartedJob] = await mockDatabase
    .insert(schema.jobs)
    .values([{ organizationId: org.id, projectId: project.id, name: "Unstarted", jobType: "playwright" }])
    .returning();
  unstartedJobId = unstartedJob.id;
  await mockDatabase.insert(schema.runs).values([
    { jobId: unstartedJobId, projectId: project.id, status: "passed", startedAt: hoursAgo(20), completedAt: hoursAgo(20), createdAt: hoursAgo(20), durationMs: 10_000, trigger: "manual" },
    { jobId: unstartedJobId, projectId: project.id, status: "failed", startedAt: null, completedAt: hoursAgo(10), createdAt: hoursAgo(10), durationMs: 1_000, trigger: "manual" },
  ]);

  // k6 job: the second run errored before k6 started, so it has a parent run but no k6_performance_runs row.
  const [k6Job] = await mockDatabase
    .insert(schema.jobs)
    .values([{ organizationId: org.id, projectId: project.id, name: "Load", jobType: "k6" }])
    .returning();
  k6JobId = k6Job.id;
  const k6Seeds: Array<{ status: schema.TestRunStatus; at: Date; durationMs: number; hasK6Row: boolean }> = [
    { status: "passed", at: hoursAgo(30), durationMs: 10_000, hasK6Row: true },
    { status: "error", at: hoursAgo(20), durationMs: 2_000, hasK6Row: false },
    { status: "passed", at: hoursAgo(10), durationMs: 30_000, hasK6Row: true },
    { status: "failed", at: hoursAgo(5), durationMs: 20_000, hasK6Row: true },
  ];
  for (const seed of k6Seeds) {
    const [run] = await mockDatabase
      .insert(schema.runs)
      .values({ jobId: k6JobId, projectId: project.id, status: seed.status, startedAt: seed.at, completedAt: seed.at, createdAt: seed.at, durationMs: seed.durationMs, trigger: "manual" })
      .returning();
    if (seed.hasK6Row) {
      await mockDatabase.insert(schema.k6PerformanceRuns).values({
        jobId: k6JobId, runId: run.id, organizationId: org.id, projectId: project.id,
        status: seed.status, startedAt: seed.at, completedAt: seed.at, durationMs: seed.durationMs, p95ResponseTimeMs: 100,
      });
    }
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

it("shows the same pass rate and average duration on the job page and the k6 tab, counting a run that errored before k6 started", async () => {
  const summary = await loadJobRunSummary(k6JobId, mockProjectId);
  const res = await k6Analytics(new NextRequest(`http://localhost/api/analytics/k6?jobId=${k6JobId}&period=30`));
  const { stats } = await res.json();

  // 4 finished parent runs (2 passed); counting k6 rows alone would give 2 of 3.
  expect(summary.finished30d).toBe(4);
  expect(stats.passRate).toBe(50);
  expect(stats.passRate).toBe(Math.round((summary.passed30d / summary.finished30d) * 1000) / 10);
  expect(stats.avgDurationMs).toBe(Math.round(summary.avgDurationMs ?? 0));
  expect(stats.avgDurationMs).toBe(15_500);
  // The tiles add up: the run with no k6 row is counted too.
  expect(stats).toEqual(expect.objectContaining({ totalRuns: 4, passedRuns: 2, notPassedRuns: 2, cancelledRuns: 0, inFlightRuns: 0 }));
  // k6-specific metrics stay on the k6 rows.
  expect(stats.avgP95).toBe(100);
});

it("places a run that never started by its creation time on the job page and the Playwright tab", async () => {
  const summary = await loadJobRunSummary(unstartedJobId, mockProjectId);
  const { stats, frequencyData } = await (await playwrightAnalytics(new NextRequest(`http://localhost/api/analytics/playwright?jobId=${unstartedJobId}&period=30`))).json();
  // The never-started run is bucketed by its creation day, not under a null date.
  expect(frequencyData.every((d: { date: string | null }) => d.date)).toBe(true);
  expect(summary.finished30d).toBe(2);
  expect(stats.passRate).toBe(50);
  expect(stats.avgDurationMs).toBe(Math.round(summary.avgDurationMs ?? 0));
  expect(stats.avgDurationMs).toBe(5_500);
});
