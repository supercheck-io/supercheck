/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`).
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { NextRequest } from "next/server";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
let mockContext: { organizationId: string; project: { id: string } };
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true) }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(async () => mockContext),
  isAuthError: jest.fn(() => false),
}));
const mockOwnership = jest.fn(async ({ providerIds }: { providerIds: string[] }) => providerIds);
jest.mock("@/lib/notification-providers/ownership", () => ({ validateNotificationProviderOwnership: (input: never) => mockOwnership(input) }));
jest.mock("@/lib/job-scheduler", () => ({ scheduleJob: jest.fn(), deleteScheduledJob: jest.fn() }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/services/subscription-service", () => ({
  SubscriptionAccessDeniedError: class extends Error {},
  subscriptionService: { blockUntilSubscribed: jest.fn(), requireValidPolarCustomer: jest.fn() },
}));
import { GET } from "./route";
import { JOB_CONFLICT_ERROR, updateJob } from "@/lib/server-actions/update-job";

const execFileAsync = promisify(execFile);
const name = `jobs_list_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let logged: { query: string; params: unknown[] }[] = [];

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
  mockDatabase = drizzle(client, { schema, logger: { logQuery: (query, params) => logged.push({ query, params }) } });

}, 100000);

afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

const project = async (name: string) => {
  const [org] = await mockDatabase.insert(schema.organization).values({ name, createdAt: new Date() }).returning();
  const [row] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name }).returning();
  mockContext = { organizationId: org.id, project: { id: row.id } };
  return row;
};

const lastRuns = async () => {
  logged = [];
  const response = await GET(new NextRequest("http://localhost/api/jobs?limit=100"));
  expect(response.status).toBe(200);
  const { data } = await response.json();
  return new Map<string, { id: string; status: string; errorDetails: string | null } | null>(
    data.map((job: { name: string; lastRun: never }) => [job.name, job.lastRun]));
};

it("shows the run that started last, and a waiting run only while the job has no started one", async () => {
  const { id: projectId, organizationId } = await project("Small");
  const [mixed, waiting] = await mockDatabase.insert(schema.jobs).values(
    ["Mixed", "Waiting", "Never run"].map((jobName) => ({ organizationId, projectId, name: jobName }))).returning();
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
  const rows = await mockDatabase.insert(schema.runs).values([
    { projectId, jobId: mixed.id, status: "passed", startedAt: at(30), createdAt: at(10) },
    // Created before the run above, but it started after it.
    { projectId, jobId: mixed.id, status: "failed", startedAt: at(5), createdAt: at(40), errorDetails: "expect failed" },
    { projectId, jobId: mixed.id, status: "queued", startedAt: null, createdAt: at(1) },
    { projectId, jobId: waiting.id, status: "queued", startedAt: null, createdAt: at(1) },
  ]).returning();
  await mockDatabase.insert(schema.reports).values({
    entityType: "job", entityId: rows[1].id, reportPath: "r", status: "failed", s3Url: "s3://reports/r",
  });

  const runs = await lastRuns();
  expect(runs.get("Mixed")).toEqual(expect.objectContaining({ id: rows[1].id, status: "failed", errorDetails: "expect failed" }));
  expect(runs.get("Waiting")).toEqual(expect.objectContaining({ id: rows[3].id, status: "queued" }));
  expect(runs.get("Never run")).toBeNull();
});

it("shows the last started run when many newer runs still wait", async () => {
  const { id: projectId, organizationId } = await project("Backlog");
  const [job] = await mockDatabase.insert(schema.jobs).values({ organizationId, projectId, name: "Backlog" }).returning();
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
  const [started] = await mockDatabase.insert(schema.runs).values({ projectId, jobId: job.id, status: "passed", startedAt: at(60), createdAt: at(60) }).returning();
  await mockDatabase.insert(schema.runs).values(
    Array.from({ length: 25 }, (_, i) => ({ projectId, jobId: job.id, status: "queued" as const, startedAt: null, createdAt: at(i + 1) })));

  expect((await lastRuns()).get("Backlog")).toEqual(expect.objectContaining({ id: started.id, status: "passed" }));
});

it("reads a few runs per job from the index, however many runs the jobs have", async () => {
  const { id: projectId, organizationId } = await project("Busy");
  await client.unsafe(`
    INSERT INTO jobs (id, organization_id, project_id, name)
      SELECT gen_random_uuid(), '${organizationId}', '${projectId}', 'Job ' || g FROM generate_series(1, 20) g;
    INSERT INTO runs (id, project_id, job_id, status, started_at, created_at)
      SELECT gen_random_uuid(), '${projectId}', j.id, 'passed', now() - g * interval '5 minutes', now() - g * interval '5 minutes'
      FROM generate_series(1, 1000) g, jobs j WHERE j.project_id = '${projectId}';
    INSERT INTO reports (id, entity_type, entity_id, report_path, status, s3_url)
      SELECT gen_random_uuid(), 'job', r.id::text, 'r', 'passed', 's3://reports/r' FROM runs r WHERE r.project_id = '${projectId}';
    ANALYZE;
  `);

  expect([...(await lastRuns()).values()].filter(Boolean)).toHaveLength(20);

  const latest = logged.filter(({ query }) => query.includes("run_report"));
  expect(latest).toHaveLength(1);
  const [{ "QUERY PLAN": [{ Plan: root }] }] = await client.unsafe(
    `EXPLAIN (ANALYZE, FORMAT JSON) ${latest[0].query}`, latest[0].params as never[]);
  type PlanNode = { "Node Type": string; "Relation Name"?: string; "Index Name"?: string; "Actual Rows": number; "Actual Loops": number; Plans?: PlanNode[] };
  const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];
  const runReads = nodes(root).filter((node) => node["Relation Name"] === "runs");
  const reportReads = nodes(root).filter((node) => node["Relation Name"] === "reports" && node["Actual Loops"] > 0);
  expect(runReads.map((node) => node["Index Name"])).toEqual(["runs_job_created_idx", "runs_job_created_idx"]);
  // The newest 20 started runs and the newest run of each of the 20 jobs, of the 20,000 they have.
  expect(runReads.map((node) => node["Actual Rows"] * node["Actual Loops"])).toEqual([400, 20]);
  expect(reportReads.map((node) => node["Index Name"])).toEqual(["reports_entity_type_id_idx"]);
});

it("a partial alert update never undoes a channel change made at the same time", async () => {
  const { id: projectId, organizationId } = await project("Race");
  const [first, second] = await mockDatabase.insert(schema.notificationProviders).values(
    ["First", "Second"].map((name) => ({ organizationId, projectId, name, type: "slack" as const, config: {} as never }))).returning();
  const alertConfig = { enabled: true, notificationProviders: [first.id], alertOnFailure: true, failureThreshold: 1, recoveryThreshold: 1 };
  const [job] = await mockDatabase.insert(schema.jobs).values({ organizationId, projectId, name: "Race", alertConfig }).returning();
  const [test] = await mockDatabase.insert(schema.tests).values({ organizationId, projectId, title: "T", script: "", type: "browser" }).returning();
  const save = () => updateJob(
    { jobId: job.id, name: "Race", description: "", tests: [{ id: test.id }], alertConfig: { failureThreshold: 3 } },
    { userId: "user", organizationId, orgPendingDeletion: false, project: { id: projectId, name: "Race", userRole: "admin" } });
  const stored = async () => (await mockDatabase.select({ alertConfig: schema.jobs.alertConfig }).from(schema.jobs).where(eq(schema.jobs.id, job.id)))[0].alertConfig;

  // Between this update's read and its write, someone else picks another channel.
  mockOwnership.mockImplementationOnce(async ({ providerIds }) => {
    await mockDatabase.update(schema.jobs).set({ alertConfig: { ...alertConfig, notificationProviders: [second.id] } }).where(eq(schema.jobs.id, job.id));
    return providerIds;
  });
  expect(await save()).toMatchObject({ success: false, message: JOB_CONFLICT_ERROR });
  expect(await stored()).toMatchObject({ notificationProviders: [second.id], failureThreshold: 1 });

  expect(await save()).toMatchObject({ success: true });
  expect(await stored()).toMatchObject({ notificationProviders: [second.id], failureThreshold: 3 });
});
