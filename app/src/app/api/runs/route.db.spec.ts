/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`).
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { NextRequest } from "next/server";
import postgres from "postgres";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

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
const name = `runs_list_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let logged: { query: string; params: unknown[] }[] = [];

let project: { organizationId: string; project: { id: string } };
let bulkProject: typeof project;
const ids: Record<string, string> = {};
const at = (minutesAgo: number) => new Date(Date.UTC(2026, 0, 10, 12, 0) - minutesAgo * 60_000);

const list = async (query = "") => {
  const response = await GET(new NextRequest(`http://localhost/api/runs${query}`));
  expect(response.status).toBe(200);
  return response.json();
};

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

  // Ten organizations with one project each: the first holds the small, readable data set, the second the large one.
  const orgs = await mockDatabase.insert(schema.organization)
    .values(Array.from({ length: 10 }, (_, i) => ({ name: `Org ${i}`, createdAt: new Date() }))).returning();
  const projects = await mockDatabase.insert(schema.projects)
    .values(orgs.map((org) => ({ organizationId: org.id, name: "Project" }))).returning();
  project = { organizationId: orgs[0].id, project: { id: projects[0].id } };
  bulkProject = { organizationId: orgs[1].id, project: { id: projects[1].id } };

  const [job, deletingJob, foreignJob] = await mockDatabase.insert(schema.jobs).values([
    { organizationId: orgs[0].id, projectId: projects[0].id, name: "Nightly", cronSchedule: "0 0 * * *" },
    { organizationId: orgs[0].id, projectId: projects[0].id, name: "Deleting" },
    { organizationId: orgs[2].id, projectId: projects[2].id, name: "Foreign" },
  ]).returning();
  const run = async (key: string, values: Partial<typeof schema.runs.$inferInsert>) => {
    const [row] = await mockDatabase.insert(schema.runs)
      .values({ projectId: projects[0].id, jobId: job.id, status: "passed", ...values }).returning();
    ids[key] = row.id;
  };
  await run("old", { startedAt: at(30), createdAt: at(31) });
  // Queued after "old" started and before "new" did: it has no start time, so its creation time places it.
  await run("queued", { status: "queued", createdAt: at(20) });
  await run("new", { startedAt: at(10), createdAt: at(40), metadata: { cronSchedule: "5 5 * * *" } });
  await run("playground", { jobId: null, startedAt: at(1) });
  await run("deleting", { jobId: deletingJob.id, startedAt: at(1) });
  // A trigger refuses new runs of a job already being deleted, so the flag comes after its run.
  await mockDatabase.update(schema.jobs).set({ deletingAt: new Date() }).where(eq(schema.jobs.id, deletingJob.id));
  await run("foreign", { jobId: foreignJob.id, startedAt: at(1) });
  await mockDatabase.insert(schema.reports).values([
    { entityType: "job", entityId: ids.new, reportPath: "/r", status: "passed", s3Url: "http://storage/new" },
    // A second, empty report row must not hide the stored one, in whichever order the two are read.
    { entityType: "k6_job", entityId: ids.new, reportPath: "/r", status: "failed", s3Url: null },
    { entityType: "job", entityId: ids.old, reportPath: "/r", status: "failed", s3Url: null },
    // A single-test report is not a job report, even when it carries the run's id.
    { entityType: "test", entityId: ids.queued, reportPath: "/r", status: "passed", s3Url: "http://storage/queued" },
  ]);

  await client.unsafe(`
    INSERT INTO jobs (id, organization_id, project_id, name)
      SELECT gen_random_uuid(), organization_id, id, 'Bulk ' || g FROM projects, generate_series(1, 5) g
      WHERE id <> '${projects[0].id}';
    INSERT INTO runs (id, job_id, project_id, status, started_at, created_at, logs)
      SELECT gen_random_uuid(), j.id, j.project_id, 'passed', now() - g * interval '1 minute', now() - g * interval '1 minute', repeat('x', 300)
      FROM generate_series(1, 4000) g, jobs j WHERE j.project_id = '${projects[1].id}';
    INSERT INTO reports (id, entity_type, entity_id, report_path, status, s3_url)
      SELECT gen_random_uuid(), 'job', id::text, '/r', 'passed', 'http://storage/' || id FROM runs WHERE project_id = '${projects[1].id}';
  `);
  await client.unsafe("VACUUM ANALYZE");
}, 100000);

beforeEach(() => {
  mockContext = project;
  logged = [];
});

afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

it("lists the project's job runs newest first, without playground, deleting or other organizations' jobs", async () => {
  const { data, pagination } = await list();
  expect(data.map((run: { id: string }) => run.id)).toEqual([ids.new, ids.queued, ids.old]);
  expect(pagination.total).toBe(3);
  expect(data[0]).toMatchObject({ jobName: "Nightly", jobType: "playwright", cronSchedule: "5 5 * * *" });
  expect(data[2].cronSchedule).toBe("0 0 * * *");
});

it("gives a report address only to runs with a stored job report", async () => {
  const { data } = await list();
  expect(data.map((run: { reportUrl: string | null }) => run.reportUrl))
    .toEqual([`/api/test-results/${ids.new}/report/index.html`, null, null]);
});

it("pages through the runs, and answers an empty page past the end", async () => {
  expect((await list("?limit=1&page=2")).data.map((run: { id: string }) => run.id)).toEqual([ids.queued]);
  const beyond = await list("?limit=10&page=2");
  expect(beyond.data).toEqual([]);
  expect(beyond.pagination.total).toBe(3);
});

it.each(["?limit=20", ""])("reads only the listed runs and their reports from a large project (%s)", async (query) => {
  mockContext = bulkProject;
  const { data, pagination } = await list(query);
  expect(pagination.total).toBe(20000);
  expect(data).toHaveLength(query ? 20 : 1000);
  expect(data.every((run: { reportUrl: string | null }) => run.reportUrl)).toBe(true);

  const plans = await Promise.all(logged.filter(({ query }) => !query.includes("count(*)")).map(async ({ query, params }) =>
    (await client.unsafe(`EXPLAIN ${query}`, params as never[])).map((row) => row["QUERY PLAN"]).join("\n")));
  const page = plans.find((plan) => plan.includes(" on runs"))!;
  expect(page).toContain("runs_project_recent_idx");
  expect(page).not.toMatch(/Sort|Seq Scan on runs/);
  const reports = plans.find((plan) => plan.includes(" on reports"))!;
  expect(reports).toContain("reports_entity_type_id_idx");
  expect(reports).not.toContain("Seq Scan");
});
