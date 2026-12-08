/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
// Upgrade from a database at migration 0101 that already holds monitor and job alerts: 0102 backfills project_id,
// keeps the rows when their monitor or job is deleted, and validates its NOT VALID foreign keys after commit.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";

const execFileAsync = promisify(execFile);
const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `alert_keep_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let databaseUrl: string;

const migrate = (cwd: string) =>
  execFileAsync(process.execPath, [path.join(APP_ROOT, "scripts/db-migrate.js")], {
    cwd,
    env: { ...process.env, DATABASE_URL: databaseUrl, SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 120_000,
  });
const org = randomUUID();
const project = randomUUID();
const monitorId = randomUUID();
const jobId = randomUUID();
const insertAlert = (over: Record<string, unknown>) =>
  client`INSERT INTO alert_history ${client({ id: randomUUID(), type: "monitor_failure", message: "m", target: "API", provider: "p", status: "sent", ...over } as Record<string, string>)}`;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${databaseName}`;
  databaseUrl = url.toString();
  client = postgres(databaseUrl, { max: 1, onnotice: () => {} });

  const work = mkdtempSync(path.join(os.tmpdir(), "upgrade-0101-"));
  try {
    cpSync(path.join(APP_ROOT, "src/db/migrations"), path.join(work, "src/db/migrations"), {
      recursive: true,
      filter: (src) => !/\/0102_[^/]*\.sql$/.test(src),
    });
    await migrate(work);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  await client`INSERT INTO organization (id, name, created_at) VALUES (${org}, 'o', now())`;
  await client`INSERT INTO projects (id, organization_id, name) VALUES (${project}, ${org}, 'p')`;
  await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target) VALUES (${monitorId}, ${org}, ${project}, 'API', 'http_request', 'https://example.com')`;
  await client`INSERT INTO jobs (id, organization_id, project_id, name) VALUES (${jobId}, ${org}, ${project}, 'Nightly')`;
  await insertAlert({ target_type: "monitor", monitor_id: monitorId });
  await insertAlert({ target_type: "job", job_id: jobId, type: "job_failed", target: "Nightly" });
}, 240_000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

it("backfills project_id on existing monitor and job alerts and validates the new foreign keys", async () => {
  await migrate(APP_ROOT);
  const rows = await client`SELECT project_id FROM alert_history`;
  expect(rows).toHaveLength(2);
  expect(rows.every((r) => r.project_id === project)).toBe(true);
  const fks = await client`SELECT conname, convalidated FROM pg_constraint WHERE conrelid = 'alert_history'::regclass AND contype = 'f' ORDER BY conname`;
  expect(fks).toEqual([
    { conname: "alert_history_job_id_jobs_id_fk", convalidated: true },
    { conname: "alert_history_monitor_id_monitors_id_fk", convalidated: true },
    { conname: "alert_history_project_id_projects_id_fk", convalidated: true },
  ]);
}, 180_000);

it("keeps alerts after their monitor or job is deleted", async () => {
  await client`DELETE FROM monitors WHERE id = ${monitorId}`;
  await client`DELETE FROM jobs WHERE id = ${jobId}`;
  const rows = await client`SELECT monitor_id, job_id, project_id, target_type FROM alert_history ORDER BY target_type`;
  expect(rows).toEqual([
    { monitor_id: null, job_id: null, project_id: project, target_type: "job" },
    { monitor_id: null, job_id: null, project_id: project, target_type: "monitor" },
  ]);
});

it("a second deploy is a no-op", async () => {
  await migrate(APP_ROOT);
  expect(await client`SELECT 1 FROM alert_history`).toHaveLength(2);
});
