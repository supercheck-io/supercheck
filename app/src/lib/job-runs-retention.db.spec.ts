/** @jest-environment node */
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

let mockDatabase: ReturnType<typeof drizzle>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("./s3-cleanup", () => ({
  createS3CleanupService: () => ({
    // A run whose artifact URL is "bad" can never be deleted.
    getRunArtifactInputs: (run: { reportS3Url?: string | null }) => { if (run.reportS3Url === "bad") throw new Error("bad url"); return []; },
    deleteReports: async () => ({ success: true, deletedObjects: [], failedObjects: [] }),
    getFailedReportEntityIds: () => [],
  }),
}));
jest.mock("@/lib/resource-deletion/linked-records", () => ({ removeK6RunLinks: async () => undefined }));
jest.mock("./feature-flags", () => ({ isPolarEnabled: () => false }));
jest.mock("./monitor-aggregation-service", () => ({ monitorAggregationService: {} }));
import { JobRunsCleanupStrategy } from "./data-lifecycle-service";

const databaseName = `playground_retention_${randomUUID().replaceAll("-", "")}`;
const now = Date.parse("2026-10-24T12:00:00Z");
const ago = (hours: number) => new Date(now - hours * 3600000).toISOString();
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1 });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL); url.pathname = `/${databaseName}`;
  client = postgres(url.toString(), { max: 1 });
  mockDatabase = drizzle(client);
  await client.unsafe(`CREATE TABLE organization (id text PRIMARY KEY);
    CREATE TABLE plan_limits (plan text, job_data_retention_days integer);
    CREATE TABLE runs (id uuid PRIMARY KEY, job_id uuid, status text,
      created_at timestamp, completed_at timestamp, report_s3_url text, logs_s3_url text, metadata jsonb);
    CREATE TABLE jobs (id uuid PRIMARY KEY, organization_id text);
    CREATE TABLE reports (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid, created_by_user_id uuid,
      entity_type text NOT NULL, entity_id text NOT NULL, report_path text NOT NULL, status text DEFAULT 'running',
      s3_url text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now())`);
});
afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});
afterEach(() => jest.restoreAllMocks());

it("expires only old terminal playground runs, including historical rows without completion time", async () => {
  jest.spyOn(Date, "now").mockReturnValue(now);
  for (const status of ["passed", "failed", "error", "blocked"]) {
    await client`INSERT INTO runs VALUES (${randomUUID()},NULL,${status},${ago(48)},${ago(25)})`;
  }
  for (const status of ["queued", "running", "pending"]) {
    await client`INSERT INTO runs VALUES (${randomUUID()},NULL,${status},${ago(72)},NULL)`;
  }
  // Old creation does not shorten the report lifetime after a delayed execution.
  await client`INSERT INTO runs VALUES (${randomUUID()},NULL,'passed',${ago(72)},${ago(23)})`;
  await client`INSERT INTO runs VALUES (${randomUUID()},NULL,'passed',${ago(72)},${ago(24)})`;
  await client`INSERT INTO runs VALUES (${randomUUID()},NULL,'error',${ago(25)},NULL)`;
  await client`INSERT INTO runs VALUES (${randomUUID()},${randomUUID()},'passed',${ago(25)},${ago(25)})`;
  const config = { entityType: "job_runs" as const, cronSchedule: "0 * * * *", enabled: true, retentionDays: 90 };
  const result = await new JobRunsCleanupStrategy(config).execute(true);
  expect(result).toMatchObject({ success: true, recordsDeleted: 5, details: { playgroundRunsDeleted: 5 } });
  const longer = await new JobRunsCleanupStrategy({ ...config, customConfig: { playgroundMaxAgeHours: 48 } }).execute(true);
  expect(longer).toMatchObject({ success: true, recordsDeleted: 0 });
  expect((await client`SELECT count(*) FROM runs`)[0].count).toBe("11");
});

// Each organization has `bad` runs that never delete (bad artifact URL), then `good` runs behind them.
const seedOrg = async (org: string, good: number, bad = 2000) => {
  const jobId = randomUUID();
  await client`INSERT INTO organization VALUES (${org})`;
  await client`INSERT INTO jobs VALUES (${jobId}, ${org})`;
  await client`INSERT INTO runs (id, job_id, status, created_at, report_s3_url)
    SELECT gen_random_uuid(), ${jobId}, 'failed', ${ago(24 * 60)}::timestamp + n * interval '1 second', 'bad' FROM generate_series(1, ${bad}::int) n`;
  await client`INSERT INTO runs (id, job_id, status, created_at)
    SELECT gen_random_uuid(), ${jobId}, 'passed', ${ago(24 * 50)}::timestamp + n * interval '1 second' FROM generate_series(1, ${good}::int) n`;
};
const reset = async () => {
  jest.spyOn(Date, "now").mockReturnValue(now);
  await client`DELETE FROM runs`; await client`DELETE FROM jobs`; await client`DELETE FROM organization`;
};
const run = (maxRecordsPerRun: number) => new JobRunsCleanupStrategy({
  entityType: "job_runs" as const, cronSchedule: "0 * * * *", enabled: true, retentionDays: 30, batchSize: 1000, maxRecordsPerRun,
}).execute(false);
const count = async (where: "passed" | "all") =>
  Number((await (where === "passed" ? client`SELECT count(*) FROM runs WHERE status = 'passed'` : client`SELECT count(*) FROM runs`))[0].count);

it("revisits a capped organization past its undeletable runs with the unused budget", async () => {
  await reset();
  await seedOrg("org-a", 50); await seedOrg("org-b", 0, 0);
  const result = await run(5000);
  expect(result.recordsDeleted).toBe(50);
  expect(await count("passed")).toBe(0);
  expect(await count("all")).toBe(2000);
});

it("stops the revisit at the budget when it is only a little over one cap", async () => {
  await reset();
  await seedOrg("org-a", 50); await seedOrg("org-b", 0, 0);
  const result = await run(2030);
  expect(result.recordsDeleted).toBe(30);
  expect(result.details.recordsProcessed).toBe(2030);
  expect(await count("passed")).toBe(20);
});

it("never processes more than the budget when it is smaller than one cap", async () => {
  await reset();
  await seedOrg("org-a", 50); await seedOrg("org-b", 0, 0);
  const result = await run(1500);
  expect(result.details.recordsProcessed).toBe(1500);
  expect(result.recordsDeleted).toBe(0);
});

it("shares the leftover budget between capped organizations in order", async () => {
  await reset();
  await seedOrg("org-a", 50); await seedOrg("org-b", 50); await seedOrg("org-c", 0, 0);
  const result = await run(5000);
  expect(result.recordsDeleted).toBe(100);
  expect(await count("passed")).toBe(0);
  await reset();
  await seedOrg("org-a", 50); await seedOrg("org-b", 50); await seedOrg("org-c", 0, 0);
  const tight = await run(4030);
  expect(tight.recordsDeleted).toBe(30);
  expect(await count("passed")).toBe(70);
});

it("gives expired playground runs their budget before a capped organization's revisit", async () => {
  await reset();
  await seedOrg("org-a", 50); await seedOrg("org-b", 0, 0);
  for (let i = 0; i < 5; i++) await client`INSERT INTO runs (id, status, created_at, completed_at) VALUES (${randomUUID()}, 'passed', ${ago(72)}, ${ago(48)})`;
  const result = await run(2050);
  expect(result.details.playgroundRunsDeleted).toBe(5);
  expect(result.recordsDeleted).toBe(50);
  expect(result.details.recordsProcessed).toBe(2050);
});

it("stops at a batch boundary once the run's lock signal aborts", async () => {
  jest.spyOn(Date, "now").mockReturnValue(now);
  await client`TRUNCATE runs`;
  for (let i = 0; i < 3; i++) await client`INSERT INTO runs VALUES (${randomUUID()},NULL,'passed',${ago(72)},${ago(48)})`;
  const config = { entityType: "job_runs" as const, cronSchedule: "0 * * * *", enabled: true, retentionDays: 90 };
  const controller = new AbortController();
  controller.abort();
  const aborted = await new JobRunsCleanupStrategy(config).execute(false, { signal: controller.signal });
  expect(aborted.recordsDeleted).toBe(0);
  expect((await client`SELECT count(*) FROM runs`)[0].count).toBe("3");
  expect((await new JobRunsCleanupStrategy(config).execute()).recordsDeleted).toBe(3);
});
