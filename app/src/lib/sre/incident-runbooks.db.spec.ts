/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { v7 as uuidv7 } from "uuid";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

let mockDatabase: ReturnType<typeof drizzle>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));

import { listIncidentRunbooks } from "./incident-runbooks";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `incident_runbooks_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

const org = uuidv7();
const otherOrg = uuidv7();
const project = uuidv7();
const otherProject = uuidv7();
const incident = uuidv7();
const scope = { organizationId: org, projectId: project };
const shared = "https://wiki.example.com/shared";
const nightly = "https://wiki.example.com/nightly";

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
  client = postgres(url.toString(), { max: 2, onnotice: () => {} });
  mockDatabase = drizzle(client);

  for (const [id, slug] of [[org, "o"], [otherOrg, "x"]]) {
    await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${id}, ${slug}, ${id}, now())`;
  }
  await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${project}, ${org}, 'p', ${project}), (${otherProject}, ${org}, 'q', ${otherProject})`;
  await client`INSERT INTO sre_incidents (incident_number, id, organization_id, project_id, title, severity, status) VALUES (1, ${incident}, ${org}, ${project}, 'Down', 'sev2', 'triggered')`;

  let order = 0;
  const source = async (type: "monitor" | "job", name: string, runbookUrl: string | null, role = "trigger", inProject = project) => {
    const id = uuidv7();
    const alert = uuidv7();
    const config = JSON.stringify(runbookUrl ? { enabled: true, runbookUrl } : { enabled: true });
    if (type === "monitor") await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target, alert_config) VALUES (${id}, ${org}, ${inProject}, ${name}, 'http_request', 'https://example.com', ${config}::jsonb)`;
    else await client`INSERT INTO jobs (id, organization_id, project_id, name, alert_config) VALUES (${id}, ${org}, ${inProject}, ${name}, ${config}::jsonb)`;
    await client`INSERT INTO sre_alert_events (id, organization_id, project_id, fingerprint_hash, source_type, source_id, title, fired_at) VALUES (${alert}, ${org}, ${inProject}, ${alert}, ${type}, ${id}, ${name}, now())`;
    await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role, created_at) VALUES (${uuidv7()}, ${incident}, ${alert}, ${role}, ${`2026-01-01T00:0${order++}:00Z`})`;
  };
  await source("monitor", "Checkout", shared);
  await source("monitor", "Checkout copy", shared, "related");
  await source("job", "Nightly", nightly, "related");
  await source("monitor", "No link", null, "related");
  await source("monitor", "Plain http", "http://wiki.example.com", "related");
  await source("monitor", "Noise", "https://wiki.example.com/noise", "red_herring");
  await source("monitor", "Other project", "https://wiki.example.com/other", "related", otherProject);
}, 120_000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

it("gives each check's https link once, named, and nothing from noise or another project", async () => {
  expect(await listIncidentRunbooks(scope, incident)).toEqual([{ name: "Checkout", url: shared }, { name: "Nightly", url: nightly }]);
});

it("leaves out what the reader may not view", async () => {
  expect(await listIncidentRunbooks(scope, incident, { monitor: false, job: true })).toEqual([{ name: "Nightly", url: nightly }]);
  expect(await listIncidentRunbooks(scope, incident, { monitor: true, job: false })).toEqual([{ name: "Checkout", url: shared }]);
  expect(await listIncidentRunbooks(scope, incident, { monitor: false, job: false })).toEqual([]);
});

it("gives nothing to another organization or project, and never throws", async () => {
  expect(await listIncidentRunbooks({ organizationId: otherOrg, projectId: project }, incident)).toEqual([]);
  expect(await listIncidentRunbooks({ organizationId: org, projectId: otherProject }, incident)).toEqual([]);
  expect(await listIncidentRunbooks(scope, "not-a-uuid")).toEqual([]);
});

it("gives up on a slow database, so a page is not late", async () => {
  await client.begin(async (tx) => {
    await tx`LOCK TABLE sre_incident_alerts IN ACCESS EXCLUSIVE MODE`;
    const started = Date.now();
    expect(await listIncidentRunbooks(scope, incident)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(6_000);
  });
}, 20_000);
