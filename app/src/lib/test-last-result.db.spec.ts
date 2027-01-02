/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));

import { RUN_CANCELLATION_MARKER, WORKER_INTERRUPTED_ERROR } from "./run-cancellation-marker";
import { loadTestLastResults } from "./test-last-result";

const APP_ROOT = path.resolve(__dirname, "../..");
const databaseName = `last_result_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
type Place = { organizationId: string; projectId: string };
let here: Place, sibling: Place;

const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000);
const ALL = { viewJobs: true, viewRuns: true, viewMonitors: true };

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${databaseName}`;
  await promisify(execFile)(process.execPath, [path.join(APP_ROOT, "scripts/db-migrate.js")], {
    cwd: APP_ROOT, env: { ...process.env, DATABASE_URL: url.toString(), SELF_HOSTED: "true", NODE_ENV: "test" }, timeout: 90_000,
  });
  client = postgres(url.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100_000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

beforeEach(async () => {
  const [org] = await mockDatabase.insert(schema.organization).values({ name: randomUUID(), createdAt: new Date() }).returning();
  const projects = await mockDatabase.insert(schema.projects).values(["a", "b"].map((name) => ({ organizationId: org!.id, name }))).returning();
  [here, sibling] = projects.map((project) => ({ organizationId: org!.id, projectId: project.id })) as [Place, Place];
});

async function addTest(place = here) {
  const [row] = await mockDatabase.insert(schema.tests).values({ ...place, title: randomUUID(), script: "", type: "browser" } as typeof schema.tests.$inferInsert).returning();
  return row!.id;
}
async function addJob(name: string, testIds: string[], over: Partial<typeof schema.jobs.$inferInsert> = {}, place = here) {
  const [row] = await mockDatabase.insert(schema.jobs).values({ ...place, name, ...over } as typeof schema.jobs.$inferInsert).returning();
  await mockDatabase.insert(schema.jobTests).values(testIds.map((testId) => ({ jobId: row!.id, testId })));
  return row!.id;
}
async function addRun(jobId: string, minutes: number, over: Partial<typeof schema.runs.$inferInsert> = {}) {
  const [row] = await mockDatabase.insert(schema.runs)
    .values({ jobId, projectId: here.projectId, status: "passed", createdAt: ago(minutes + 1), completedAt: ago(minutes), ...over } as typeof schema.runs.$inferInsert).returning();
  return row!.id;
}
const recorded = (statuses: Record<string, string>, notRun: string[] = []) => ({ metadata: { testStatuses: statuses, testsNotRun: notRun } });
async function addMonitor(name: string, testId: string, over: Partial<typeof schema.monitors.$inferInsert> = {}, place = here) {
  const [row] = await mockDatabase.insert(schema.monitors)
    .values({ ...place, name, type: "synthetic_test", target: "x", config: { testId }, ...over } as typeof schema.monitors.$inferInsert).returning();
  return row!.id;
}
const addCheck = (monitorId: string, testId: string | null, minutes: number, status: "up" | "down" | "error", over: Partial<typeof schema.monitorResults.$inferInsert> = {}) =>
  mockDatabase.insert(schema.monitorResults)
    .values({ monitorId, status, isUp: status === "up", checkedAt: ago(minutes), testExecutionId: testId && `${testId}-1a2b3c4d`, ...over } as typeof schema.monitorResults.$inferInsert);

const load = async (testId: string, may = ALL, place = here) => (await loadTestLastResults(place, [testId], may)).get(testId)!;
const latest = async (testId: string) => (await load(testId)).latest;

it("says that no job and no monitor uses a test", async () => {
  const test = await addTest();
  // A Playground run does not count.
  await mockDatabase.insert(schema.runs).values({ projectId: here.projectId, status: "passed", metadata: { testId: test }, completedAt: ago(1) } as typeof schema.runs.$inferInsert);
  expect(await load(test)).toEqual({ jobs: [], monitors: [], used: false, latest: null });
});

it("says that a used test never ran", async () => {
  const test = await addTest();
  const job = await addJob("Nightly", [test]);
  await addRun(job, 1, { status: "running", completedAt: null });
  await addRun(job, 1, { status: "queued", completedAt: null });
  await addRun(job, 1, { status: "blocked" });
  expect(await load(test)).toEqual({ jobs: ["Nightly"], monitors: [], used: true, latest: null });
});

it("takes the latest of two jobs and names both", async () => {
  const test = await addTest();
  const [nightly, smoke] = [await addJob("nightly", [test]), await addJob("API smoke", [test])];
  await addRun(nightly, 90, recorded({ [test]: "failed" }));
  const run = await addRun(nightly, 30, { status: "failed", ...recorded({ [test]: "failed" }) });
  await addRun(smoke, 60, recorded({ [test]: "passed" }));
  expect(await load(test)).toEqual({ jobs: ["API smoke", "nightly"], monitors: [], used: true, latest: { outcome: "failed", at: ago(30).toISOString(), href: `/runs/${run}` } });
});

it("reads each test's own result in a run where only some failed", async () => {
  const [good, bad, later] = [await addTest(), await addTest(), await addTest()];
  const job = await addJob("Checkout", [good, bad, later]);
  await addRun(job, 5, { status: "failed", ...recorded({ [good]: "passed", [bad]: "failed" }) });
  const results = await loadTestLastResults(here, [good, bad, later], ALL);
  expect([good, bad, later].map((id) => results.get(id)!.latest?.outcome)).toEqual(["passed", "failed", undefined]);
});

it("does not take the run's own result for a test without one", async () => {
  const test = await addTest();
  const job = await addJob("Old", [test]);
  await addRun(job, 20, recorded({ [test]: "passed" }));
  for (const [minutes, metadata] of [[9, {}], [8, { testStatuses: {} }], [7, { testStatuses: "odd" }]] as const) {
    const run = await addRun(job, minutes, { status: "failed", metadata });
    expect(await latest(test)).toMatchObject({ outcome: "unknown", href: `/runs/${run}` });
  }
});

it("says nothing about a test that was cut off, skipped or did not run", async () => {
  const [test, done] = [await addTest(), await addTest()];
  const job = await addJob("Slow", [test, done]);
  await addRun(job, 9, { status: "failed", errorDetails: "Execution timed out after 300000ms", ...recorded({ [done]: "passed", [test]: "failed" }) });
  expect((await latest(test))?.outcome).toBe("unknown");
  expect((await latest(done))?.outcome).toBe("passed");
  await addRun(job, 8, recorded({ [done]: "passed", [test]: "skipped" }));
  expect((await latest(test))?.outcome).toBe("unknown");
  await addRun(job, 7, { status: "failed", ...recorded({ [done]: "passed", [test]: "failed" }, [test]) });
  expect((await latest(test))?.outcome).toBe("unknown");
});

it("looks past cancelled and interrupted runs", async () => {
  const test = await addTest();
  const job = await addJob("Nightly", [test]);
  const run = await addRun(job, 30, recorded({ [test]: "passed" }));
  await addRun(job, 20, { status: "error", errorDetails: RUN_CANCELLATION_MARKER });
  await addRun(job, 10, { status: "failed", errorDetails: WORKER_INTERRUPTED_ERROR });
  expect(await latest(test)).toMatchObject({ outcome: "passed", href: `/runs/${run}` });
});

it("leaves out a job that is being deleted, and its runs", async () => {
  const test = await addTest();
  const job = await addJob("Gone", [test]);
  await addRun(job, 5, recorded({ [test]: "passed" }));
  expect((await load(test)).latest?.outcome).toBe("passed");
  await mockDatabase.update(schema.jobs).set({ deletingAt: new Date() }).where(eq(schema.jobs.id, job));
  expect(await load(test)).toEqual({ jobs: [], monitors: [], used: false, latest: null });
});

it("reads a performance test from the run that ran it", async () => {
  const [test, earlier] = [await addTest(), await addTest()];
  const job = await addJob("Load", [test], { jobType: "k6" });
  const ran = async (testId: string, minutes: number, status: "passed" | "failed" | "error") => {
    const runId = await addRun(job, minutes, { status });
    await mockDatabase.insert(schema.k6PerformanceRuns).values({ ...here, jobId: job, runId, testId, status } as typeof schema.k6PerformanceRuns.$inferInsert);
  };
  await ran(earlier, 30, "failed");
  expect(await latest(test)).toBeNull();
  await ran(test, 40, "passed");
  expect((await latest(test))?.outcome).toBe("passed");
  await ran(test, 20, "failed");
  expect((await latest(test))?.outcome).toBe("failed");
  await ran(test, 10, "error");
  expect((await latest(test))?.outcome).toBe("unknown");
});

describe("a test that only a monitor uses", () => {
  it("takes the latest check that ran it, and fails when it failed in one location", async () => {
    const test = await addTest();
    const monitor = await addMonitor("Sign-in", test);
    expect(await load(test)).toEqual({ jobs: [], monitors: ["Sign-in"], used: true, latest: null });
    await addCheck(monitor, test, 60, "up", { executionGroupId: "one" });
    expect(await latest(test)).toEqual({ outcome: "passed", at: ago(60).toISOString(), href: `/monitors/${monitor}` });
    await addCheck(monitor, test, 31, "down", { executionGroupId: "two", location: "eu-central" });
    await addCheck(monitor, test, 30, "up", { executionGroupId: "two", location: "us-east" });
    expect(await latest(test)).toMatchObject({ outcome: "failed", at: ago(30).toISOString() });
  });

  it("keeps the last finished check while another location of a newer one still runs, but not for ever", async () => {
    const test = await addTest();
    const monitor = await addMonitor("Sign-in", test);
    const cycle = (id: string, status: "open" | "closed", deadlineAt: Date) => mockDatabase.insert(schema.monitorCycles)
      .values({ id, monitorId: monitor, scheduledFor: ago(2), deadlineAt, expectedLocations: ["eu-central", "us-east"], strategy: "majority", threshold: 50, status })
      .onConflictDoUpdate({ target: schema.monitorCycles.id, set: { status, deadlineAt } });
    await cycle("one", "closed", ago(50));
    await addCheck(monitor, test, 60, "down", { executionGroupId: "one", location: "eu-central" });
    await cycle("two", "open", ago(-5));
    await addCheck(monitor, test, 1, "up", { executionGroupId: "two", location: "eu-central" });
    expect(await latest(test)).toMatchObject({ outcome: "failed", at: ago(60).toISOString() });
    // The other location never answers.
    await cycle("two", "open", ago(0));
    expect(await latest(test)).toMatchObject({ outcome: "passed", at: ago(1).toISOString() });
    await cycle("two", "closed", ago(-5));
    expect(await latest(test)).toMatchObject({ outcome: "passed", at: ago(1).toISOString() });
  });

  it("sees a location that failed in a check with the most locations", async () => {
    const test = await addTest();
    const monitor = await addMonitor("Everywhere", test);
    await addCheck(monitor, test, 31, "down", { executionGroupId: "one", location: "first" });
    for (let n = 1; n < 50; n += 1) await addCheck(monitor, test, 30, "up", { executionGroupId: "one", location: `l${n}` });
    expect(await latest(test)).toMatchObject({ outcome: "failed" });
  });

  it("looks past a check that ran no test or the monitor's earlier one", async () => {
    const [test, earlier] = [await addTest(), await addTest()];
    const monitor = await addMonitor("Sign-in", test);
    await addCheck(monitor, test, 60, "up");
    await addCheck(monitor, earlier, 50, "down");
    await addCheck(monitor, null, 40, "error");
    await addCheck(monitor, null, 30, "down", { details: { synthetic: true } as never });
    expect(await latest(test)).toMatchObject({ outcome: "passed", at: ago(60).toISOString() });
  });

  it("says nothing about a check that could not finish", async () => {
    const test = await addTest();
    const monitor = await addMonitor("Sign-in", test);
    await addCheck(monitor, test, 20, "down", { details: { errorMessage: "Execution timed out after 300000ms" } });
    expect((await latest(test))?.outcome).toBe("unknown");
    await addCheck(monitor, test, 10, "error");
    expect((await latest(test))?.outcome).toBe("unknown");
  });

  it("leaves out a monitor that is being deleted", async () => {
    const test = await addTest();
    await addCheck(await addMonitor("Gone", test, { deletingAt: new Date() }), test, 5, "up");
    expect((await load(test)).used).toBe(false);
  });

  it("takes the later of a job run and a check", async () => {
    const test = await addTest();
    await addRun(await addJob("Nightly", [test]), 20, recorded({ [test]: "passed" }));
    await addCheck(await addMonitor("Sign-in", test), test, 10, "down");
    expect((await latest(test))?.outcome).toBe("failed");
  });
});

it("reads nothing of another project", async () => {
  const test = await addTest();
  await addJob("Theirs", [test], {}, sibling);
  await addMonitor("Theirs too", test, {}, sibling);
  expect((await load(test)).used).toBe(false);
  expect((await load(test, ALL, { organizationId: randomUUID(), projectId: sibling.projectId })).used).toBe(false);
});

it("leaves out names and links that the viewer may not open, not the result", async () => {
  const [byJob, byMonitor] = [await addTest(), await addTest()];
  await addRun(await addJob("Nightly", [byJob]), 5, recorded({ [byJob]: "passed" }));
  await addCheck(await addMonitor("Sign-in", byMonitor), byMonitor, 5, "up");
  const none = { viewJobs: false, viewRuns: false, viewMonitors: false };
  for (const id of [byJob, byMonitor]) expect(await load(id, none)).toMatchObject({ jobs: [], monitors: [], used: true, latest: { outcome: "passed", href: null } });
});

it("reads a full page in one query, without reading a large table from end to end", async () => {
  const tests = await Promise.all(Array.from({ length: 200 }, () => addTest()));
  for (let n = 0; n < 20; n += 1) await addJob(`job ${n}`, tests.slice(n * 10, n * 10 + 20));
  for (const test of tests.slice(0, 10)) await addMonitor(`monitor ${test}`, test);
  const metadata = { testStatuses: Object.fromEntries(tests.map((id) => [id, "passed"])) };
  await client`INSERT INTO runs (id, job_id, project_id, status, metadata, created_at, completed_at) SELECT gen_random_uuid(), j.id, j.project_id, 'passed', ${JSON.stringify(metadata)}::text::jsonb, now() - n * interval '1 hour', now() - n * interval '1 hour' FROM jobs j, generate_series(1, 300) n WHERE j.project_id = ${here.projectId}`;
  await client`INSERT INTO projects (id, organization_id, name) SELECT gen_random_uuid(), ${here.organizationId}, 'p' || n FROM generate_series(1, 1000) n`;
  await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target, config) SELECT gen_random_uuid(), organization_id, id, 'm' || n, 'synthetic_test', 'x', '{"testId":"x"}' FROM projects, generate_series(1, 10) n WHERE name LIKE 'p%'`;
  await client`INSERT INTO monitor_results (id, monitor_id, status, is_up, checked_at, test_execution_id, execution_group_id) SELECT gen_random_uuid(), m.id, 'up', true, now() - n * interval '1 minute', (m.config->>'testId') || '-1', m.id || ':' || n FROM monitors m, generate_series(1, 20) n`;
  await client`INSERT INTO monitor_cycles (id, monitor_id, scheduled_for, deadline_at, expected_locations, strategy, threshold, status, closed_at) SELECT m.id || ':' || n, m.id, now(), now(), '["local"]', 'majority', 50, 'closed', now() FROM monitors m, generate_series(1, 5) n`;
  await client`INSERT INTO jobs (id, organization_id, project_id, name) SELECT gen_random_uuid(), organization_id, id, 'j' || n FROM projects, generate_series(1, 5) n WHERE name LIKE 'p%'`;
  await client`INSERT INTO tests (id, organization_id, project_id, title, script, type) SELECT id, organization_id, project_id, name, '', 'browser' FROM jobs WHERE name LIKE 'j%' AND name NOT LIKE 'job%'`;
  await client`INSERT INTO job_tests (job_id, test_case_id) SELECT id, id FROM jobs WHERE id IN (SELECT id FROM tests)`;
  await client`INSERT INTO runs (id, job_id, project_id, status, completed_at) SELECT gen_random_uuid(), id, project_id, 'failed', now() FROM jobs, generate_series(1, 10) n WHERE id IN (SELECT id FROM tests)`;
  await client`INSERT INTO k6_performance_runs (id, organization_id, project_id, run_id, status) SELECT gen_random_uuid(), ${here.organizationId}, project_id, id, 'passed' FROM runs WHERE status = 'failed'`;
  await client`ANALYZE`;

  const queries: Array<{ text: string; params: unknown[] }> = [];
  const plain = mockDatabase;
  mockDatabase = drizzle(client, { schema, logger: { logQuery: (text, params) => { queries.push({ text, params }); } } });
  const results = await loadTestLastResults(here, tests, ALL).finally(() => { mockDatabase = plain; });
  expect(tests.every((id) => results.get(id)!.latest?.outcome === "passed")).toBe(true);
  expect(queries).toHaveLength(1);
  const plan = (await client.unsafe(`EXPLAIN (ANALYZE, BUFFERS) ${queries[0]!.text}`, queries[0]!.params as never[])).map((row) => row["QUERY PLAN"]).join("\n");
  if (process.env.SHOW_PLAN) process.stdout.write(`${plan}\n`);
  expect(plan).not.toMatch(/Seq Scan on (runs|monitor_results|monitor_cycles|monitors|jobs|job_tests|k6_performance_runs)\b/);
  expect(plan).toMatch(/runs_job_created_idx/);
}, 60_000);
