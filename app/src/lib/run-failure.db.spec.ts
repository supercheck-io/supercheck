/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

let mockDatabase: ReturnType<typeof drizzle>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
const mockAllowed = jest.fn();
jest.mock("@/lib/rbac/middleware", () => ({ requireAuth: async () => ({ userId: "u1" }), hasPermissionForUser: (...args: unknown[]) => mockAllowed(...args) }));
const mockReport = jest.fn();
jest.mock("@/lib/report-failure", () => ({ ...jest.requireActual("@/lib/report-failure"), loadReport: async (url: string | null) => (url ? mockReport(url) : null) }));

import { RUN_CANCELLATION_MARKER } from "@/lib/run-cancellation-marker";
import { loadRunFailure } from "./run-failure";

const APP_ROOT = path.resolve(__dirname, "../..");
const databaseName = `run_failure_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const [org, project, otherProject] = [randomUUID(), randomUUID(), randomUUID()];
const [pay, search, foreign] = [randomUUID(), randomUUID(), randomUUID()];
let minute = 0;

async function addJob(type = "playwright") {
  const id = randomUUID();
  await client`INSERT INTO jobs (id, organization_id, project_id, name, job_type, status) VALUES (${id}, ${org}, ${project}, ${`Nightly ${id}`}, ${type}, 'failed')`;
  return id;
}

async function addRun(jobId: string | null, status: string, extra: { error?: string; metadata?: Record<string, unknown>; report?: boolean } = {}) {
  const id = randomUUID();
  const at = new Date(Date.UTC(2026, 11, 1, 0, minute++)).toISOString();
  await client`INSERT INTO runs (id, job_id, project_id, status, error_details, metadata, created_at) VALUES (${id}, ${jobId}, ${project}, ${status}, ${extra.error ?? null}, ${JSON.stringify(extra.metadata ?? {})}::text::jsonb, ${at})`;
  if (extra.report) await client`INSERT INTO reports (id, entity_type, entity_id, report_path, status, s3_url) VALUES (${randomUUID()}, 'job', ${id}, 'x', 'failed', ${`http://storage/reports/${id}/index.html`})`;
  return id;
}

const report = (failed: number, more = {}) => ({
  counts: { failed, flaky: 0, passed: 5 - failed, skipped: 0 },
  tests: [],
  failures: failed ? [{ title: "Pays with a card", message: "Error: button is disabled\n\nmore", screenshot: null, line: 42, testId: pay, alone: true, ...more }] : [],
});

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${databaseName}`;
  await promisify(execFile)(process.execPath, [path.join(APP_ROOT, "scripts/db-migrate.js")], {
    cwd: APP_ROOT,
    env: { ...process.env, DATABASE_URL: url.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90_000,
  });
  client = postgres(url.toString(), { max: 1, onnotice: () => {} });
  mockDatabase = drizzle(client);
  await client.unsafe("SET session_replication_role = replica");
  for (const id of [project, otherProject]) await client`INSERT INTO projects (id, organization_id, name) VALUES (${id}, ${org}, 'Shop')`;
  for (const [id, title, owner] of [[pay, "Checkout", project], [search, "Search", project], [foreign, "Theirs", otherProject]])
    await client`INSERT INTO tests (id, organization_id, project_id, title, type, script) VALUES (${id}, ${org}, ${owner}, ${title}, 'browser', '')`;
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

beforeEach(() => {
  mockAllowed.mockReset().mockResolvedValue(true);
  mockReport.mockReset();
});

it("names the failed test, why, where, and that it passed before", async () => {
  const job = await addJob();
  await addRun(job, "passed", { metadata: { testStatuses: { [pay]: "passed" } } });
  await addRun(job, "error", { error: RUN_CANCELLATION_MARKER }); // says nothing about the test
  const run = await addRun(job, "failed", { report: true, metadata: { testStatuses: { [pay]: "failed", [search]: "passed" } } });
  mockReport.mockResolvedValue(report(1));
  expect(await loadRunFailure(run)).toEqual({
    title: "Pays with a card", count: { failed: 1, total: 2 }, reason: "button is disabled", line: 42, test: { id: pay, title: "Checkout" },
    previous: "passed", incidents: [], runAgain: { jobId: job, jobName: `Nightly ${job}` },
  });
});

it("counts several failures, names the first, and shortens a very long error", async () => {
  const job = await addJob();
  await addRun(job, "failed", { metadata: { testStatuses: { [pay]: "failed" } } });
  // Counted like Tests Executed: saved tests, not the five inside them that the report lists.
  const run = await addRun(job, "failed", { report: true, metadata: { testStatuses: { [pay]: "failed", [search]: "failed", [foreign]: "passed" } } });
  mockReport.mockResolvedValue(report(3, { message: "x".repeat(5000) }));
  const failure = await loadRunFailure(run);
  expect(failure).toMatchObject({ title: "Pays with a card", count: { failed: 2, total: 3 }, previous: "failed" });
  expect(failure!.reason).toHaveLength(301);
});

it("does not say a test failed before when another test of its script may have", async () => {
  const job = await addJob();
  await addRun(job, "failed", { metadata: { testStatuses: { [pay]: "failed" } } });
  const run = await addRun(job, "failed", { report: true });
  mockReport.mockResolvedValue(report(1, { alone: false }));
  expect(await loadRunFailure(run)).toMatchObject({ title: "Pays with a card", previous: null });
});

it.each([[true, null], [false, null], [true, 0]])("says in minutes that a run hit its time limit (report: %s)", async (hasReport, failures) => {
  const run = await addRun(await addJob(), "failed", { error: "Execution timed out after 3600000ms", report: hasReport });
  mockReport.mockResolvedValue(failures === null ? null : report(0));
  expect(await loadRunFailure(run)).toMatchObject({ title: null, count: null, reason: "Your job execution timed out after 60 minutes.", previous: null });
});

it("does not count the script that the run's time limit cut off as a failed test", async () => {
  const run = await addRun(await addJob(), "failed", { error: "Execution timed out after 3600000ms", report: true, metadata: { testStatuses: { [search]: "failed", [pay]: "failed" } } });
  const reason = "Your job execution timed out after 60 minutes.";
  // Cut off without a failure, and with a report that cannot be read.
  for (const readable of [report(0), null]) {
    mockReport.mockResolvedValue(readable);
    expect(await loadRunFailure(run)).toMatchObject({ title: null, count: null, test: null, reason, previous: null });
  }
  // A test that did fail before the limit is still named.
  mockReport.mockResolvedValue(report(1));
  expect(await loadRunFailure(run)).toMatchObject({ title: "Pays with a card", count: null, test: { id: pay }, reason: "button is disabled" });
});

it("does not say a test failed before when that run was cut off at its time limit", async () => {
  for (const [id, previous] of [[pay, null], [search, "passed"]] as const) {
    const job = await addJob();
    await addRun(job, "failed", { error: "Execution timed out after 3600000ms", metadata: { testStatuses: { [search]: "passed", [pay]: "failed" } } });
    expect(await loadRunFailure(await addRun(job, "failed", { metadata: { testStatuses: { [id]: "failed" } } }))).toMatchObject({ test: { id }, previous });
  }
});

it("has nothing to say about a cancelled, passed, running or blocked run", async () => {
  const job = await addJob();
  expect(await loadRunFailure(await addRun(job, "error", { error: RUN_CANCELLATION_MARKER }))).toBeNull();
  for (const status of ["passed", "running", "queued", "blocked"]) expect(await loadRunFailure(await addRun(job, status))).toBeNull();
  expect(await loadRunFailure(randomUUID())).toBeNull();
  const deleted = await addRun(job, "failed");
  expect(await loadRunFailure(deleted)).not.toBeNull();
  await client`UPDATE jobs SET deleting_at = now() WHERE id = ${job}`;
  expect(await loadRunFailure(deleted)).toBeNull();
});

it("gives the stored reason of a run without a report, without infrastructure detail on Cloud", async () => {
  const job = await addJob();
  const known = await addRun(job, "error", { error: "Execution capacity stayed full for 30 minutes; the run was not started" });
  expect(await loadRunFailure(known)).toMatchObject({ title: null, reason: "Execution capacity stayed full for 30 minutes; the run was not started" });
  const internal = await loadRunFailure(await addRun(job, "error", { error: "connect ECONNREFUSED 10.0.0.1:443" }));
  expect(internal!.reason).toContain("without producing a report");
});

it("still names the failed test when its report cannot be read, and does not guess the reason", async () => {
  const run = await addRun(await addJob(), "failed", { report: true, error: "something else", metadata: { testStatuses: { [search]: "failed", [pay]: "passed" } } });
  mockReport.mockResolvedValue(null);
  expect(await loadRunFailure(run)).toMatchObject({ title: "Search", count: { failed: 1, total: 2 }, reason: null, line: null, test: { id: search } });
});

it("names the first of several failed tests in the order of the job when there is no report", async () => {
  const job = await addJob();
  // The stored results come back sorted by id, so the job has them the other way round.
  const order = [pay, search].sort().reverse();
  for (const [position, id] of order.entries()) await client`INSERT INTO job_tests (job_id, test_case_id, order_position) VALUES (${job}, ${id}, ${position})`;
  const run = await addRun(job, "failed", { error: "x", metadata: { testStatuses: { [pay]: "failed", [search]: "failed" } } });
  expect(await loadRunFailure(run)).toMatchObject({ count: { failed: 2, total: 2 }, test: { id: order[0] } });
});

it("has no test to open when it was deleted or is another project's", async () => {
  const run = await addRun(await addJob(), "failed", { report: true });
  for (const testId of [randomUUID(), foreign]) {
    mockReport.mockResolvedValue(report(1, { testId }));
    expect(await loadRunFailure(run)).toMatchObject({ title: "Pays with a card", test: null });
  }
});

it("names the missed threshold of a k6 run and never reads a Playwright report for it", async () => {
  const job = await addJob("k6");
  const addK6 = async (status: string, error?: string, test = search) => {
    const run = await addRun(job, status, { error, report: true });
    await client`INSERT INTO k6_performance_runs (id, test_id, job_id, run_id, organization_id, project_id, status, started_at) VALUES (${randomUUID()}, ${test}, ${job}, ${run}, ${org}, ${project}, ${status}, now())`;
    return run;
  };
  await addK6("passed");
  await addK6("failed", undefined, pay); // the job ran another test then
  const run = await addK6("failed", "1 threshold crossed: http_req_duration p(95)<500. See the report for details.");
  expect(await loadRunFailure(run)).toMatchObject({ title: "Search", count: null, reason: "1 threshold crossed: http_req_duration p(95)<500.", previous: "passed", test: { id: search } });
  expect(mockReport).not.toHaveBeenCalled();
  const other = await addJob("k6");
  await client`UPDATE k6_performance_runs SET job_id = ${other} WHERE run_id = ${run}`;
  await client`UPDATE runs SET job_id = ${other} WHERE id = ${run}`;
  expect(await loadRunFailure(run)).toMatchObject({ previous: null });
});

it("does not take a script without a test for a failed one", async () => {
  const job = await addJob();
  const empty = { testStatuses: { [pay]: "passed", [search]: "failed" }, testsNotRun: [search] };
  const first = await addRun(job, "failed", { report: true, error: "No test found in the script of: Search", metadata: empty });
  mockReport.mockResolvedValue(report(0));
  expect(await loadRunFailure(first)).toMatchObject({ title: null, count: null, test: null, reason: "No test found in the script of: Search" });
  // With a real failure beside it, only what ran counts.
  const second = await addRun(job, "failed", { metadata: { testStatuses: { [search]: "failed", [pay]: "failed", [foreign]: "passed" }, testsNotRun: [search] } });
  expect(await loadRunFailure(second)).toMatchObject({ title: "Checkout", count: { failed: 1, total: 2 }, previous: "passed" });
  // It did not run before, so it did not fail before.
  const third = await addRun(job, "failed", { metadata: { testStatuses: { [search]: "failed" } } });
  await client`UPDATE runs SET metadata = ${JSON.stringify(empty)}::text::jsonb WHERE id = ${second}`;
  expect(await loadRunFailure(third)).toMatchObject({ title: "Search", previous: null });
});

it("knows a single test run by its test, and offers no job to run again", async () => {
  await addRun(null, "passed", { metadata: { testId: pay } });
  const run = await addRun(null, "failed", { report: true, metadata: { testId: pay } });
  mockReport.mockResolvedValue({ ...report(1), counts: { failed: 1, flaky: 0, passed: 0, skipped: 0 } });
  expect(await loadRunFailure(run)).toMatchObject({ count: null, previous: "passed", test: { id: pay }, runAgain: null, incidents: [] });
});

it("shows the open incident, but not to somebody who may not view incidents or run jobs", async () => {
  const job = await addJob();
  const run = await addRun(job, "failed");
  const [incident, event] = [randomUUID(), randomUUID()];
  await client`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title, severity, status) VALUES (${incident}, ${org}, ${project}, 1, 'Checkout is down', 'sev2', 'triggered')`;
  await client`INSERT INTO sre_alert_events (id, organization_id, project_id, fingerprint_hash, source_type, source_id, title, fired_at) VALUES (${event}, ${org}, ${project}, 'f', 'job', ${job}, 'alert', now())`;
  await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role) VALUES (${randomUUID()}, ${incident}, ${event}, 'trigger')`;
  expect(await loadRunFailure(run)).toMatchObject({ incidents: [{ id: incident, severity: "sev2", assignee: null }], runAgain: { jobId: job } });
  // A viewer sees the incident and no Run again.
  mockAllowed.mockImplementation(async (_user, resource) => resource === "sre_incident");
  expect(await loadRunFailure(run)).toMatchObject({ incidents: [{ id: incident }], runAgain: null });
  mockAllowed.mockResolvedValue(false);
  expect(await loadRunFailure(run)).toMatchObject({ incidents: [], runAgain: null });
  expect(mockAllowed).toHaveBeenCalledWith("u1", "job", "trigger", { organizationId: org, projectId: project });
});

it("leaves the page standing when something fails", async () => {
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  mockAllowed.mockRejectedValue(new Error("down"));
  expect(await loadRunFailure(await addRun(await addJob(), "failed"))).toMatchObject({ title: null, reason: null, runAgain: null });
});
