/** @jest-environment node */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";
import { RUN_CANCELLATION_MARKER, WORKER_INTERRUPTED_ERROR } from "@/lib/run-cancellation-marker";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
import { loadJobRunSummary } from "./job-run-summary";

const execFileAsync = promisify(execFile);
const name = `job_summary_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let jobId: string;
let projectId: string;
let otherProjectId: string;
const ids: Record<string, string> = {};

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
  const [project, other] = await mockDatabase
    .insert(schema.projects)
    .values([{ organizationId: org.id, name: "Project" }, { organizationId: org.id, name: "Other" }])
    .returning();
  projectId = project.id;
  otherProjectId = other.id;
  const [job] = await mockDatabase
    .insert(schema.jobs)
    .values([{ organizationId: org.id, projectId: project.id, name: "Nightly" }])
    .returning();
  jobId = job.id;

  type Seed = { key: string; status: schema.TestRunStatus; at: Date; durationMs?: number | null; errorDetails?: string; projectId?: string };
  const seeds: Seed[] = [
    { key: "passedOld", status: "passed", at: hoursAgo(50), durationMs: 10_000 },
    { key: "failed", status: "failed", at: hoursAgo(40), durationMs: 20_000 },
    { key: "error", status: "error", at: hoursAgo(30), durationMs: 0 },
    { key: "passedNew", status: "passed", at: hoursAgo(20), durationMs: 30_000 },
    { key: "blocked", status: "blocked", at: hoursAgo(15) },
    { key: "cancelled", status: "error", at: hoursAgo(10), durationMs: 99_000, errorDetails: RUN_CANCELLATION_MARKER },
    { key: "interrupted", status: "failed", at: hoursAgo(12), durationMs: 88_000, errorDetails: WORKER_INTERRUPTED_ERROR },
    { key: "queued", status: "queued", at: hoursAgo(1) },
    { key: "ancient", status: "failed", at: hoursAgo(31 * 24), durationMs: 1_000 },
    { key: "foreign", status: "failed", at: hoursAgo(2), durationMs: 1_000, projectId: otherProjectId },
  ];
  for (const seed of seeds) {
    const [row] = await mockDatabase
      .insert(schema.runs)
      .values({
        jobId,
        projectId: seed.projectId ?? projectId,
        status: seed.status,
        // The queued run has not started: its time is createdAt.
        startedAt: seed.status === "queued" ? null : seed.at,
        createdAt: seed.at,
        durationMs: seed.durationMs ?? null,
        errorDetails: seed.errorDetails ?? null,
        trigger: "manual",
      })
      .returning();
    ids[seed.key] = row.id;
  }
}, 100000);

afterAll(async () => {
  await client?.end();
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end();
});

describe("loadJobRunSummary", () => {
  it("counts 30-day runs of this project; pass rate and duration use finished, non-cancelled runs", async () => {
    const summary = await loadJobRunSummary(jobId, projectId);
    // Excludes the 31-day-old run and the other project's run.
    expect(summary.runs30d).toBe(8);
    // passed x2, failed, error (the cancellation, the run a worker restart cut off, blocked and queued runs are not finished).
    expect(summary.finished30d).toBe(4);
    expect(summary.passed30d).toBe(2);
    // Average of the positive durations of finished runs: 10s, 20s, 30s.
    expect(summary.avgDurationMs).toBe(20_000);
  });

  it("charts finished runs oldest first, errors as failures", async () => {
    const { chart } = await loadJobRunSummary(jobId, projectId);
    expect(chart.map((r) => r.id)).toEqual([ids.passedOld, ids.failed, ids.error, ids.passedNew]);
    expect(chart.map((r) => r.outcome)).toEqual(["passed", "failed", "failed", "passed"]);
  });

  it("takes the latest run that is not queued or running, showing a cancellation as cancelled", async () => {
    const { lastRun } = await loadJobRunSummary(jobId, projectId);
    expect(lastRun).toMatchObject({ id: ids.cancelled, status: "cancelled" });
  });

  it("hides the runs of a job being deleted", async () => {
    await client`update jobs set deleting_at = now() where id = ${jobId}`;
    try {
      const summary = await loadJobRunSummary(jobId, projectId);
      expect(summary).toEqual({ runs30d: 0, finished30d: 0, passed30d: 0, avgDurationMs: null, lastRun: null, chart: [] });
    } finally {
      await client`update jobs set deleting_at = null where id = ${jobId}`;
    }
  });

  it("sees nothing of this job from another project", async () => {
    const summary = await loadJobRunSummary(jobId, otherProjectId);
    // Only the run stored under that project (a stray row; real runs share the job's project).
    expect(summary.runs30d).toBe(1);
    expect(summary.lastRun?.id).toBe(ids.foreign);
    const empty = await loadJobRunSummary(randomUUID(), projectId);
    expect(empty).toEqual({ runs30d: 0, finished30d: 0, passed30d: 0, avgDurationMs: null, lastRun: null, chart: [] });
  });
});
