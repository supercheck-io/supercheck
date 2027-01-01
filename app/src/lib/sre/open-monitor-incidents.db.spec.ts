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

import { findOpenIncidentsByJob, findOpenIncidentsByMonitor } from "./incident-resources";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `monitor_incidents_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const org = randomUUID();
const otherOrg = randomUUID();
const project = randomUUID();
const otherProject = randomUUID();
const assignee = randomUUID();
const [api, web, declared, quiet, mapped] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
let number = 0;

async function incident(title: string, severity: string, opened: string, extra: { org?: string; project?: string; status?: string; assignee?: string } = {}) {
  const id = randomUUID();
  await client`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title, severity, status, assignee_user_id, created_at)
    VALUES (${id}, ${extra.org ?? org}, ${extra.project ?? project}, ${++number}, ${title}, ${severity}, ${extra.status ?? "triggered"}, ${extra.assignee ?? null}, ${opened})`;
  return id;
}

async function alert(incidentId: string, monitorId: string, extra: { org?: string; project?: string; role?: string; sourceType?: string } = {}) {
  const id = randomUUID();
  await client`INSERT INTO sre_alert_events (id, organization_id, project_id, fingerprint_hash, source_type, source_id, title, fired_at)
    VALUES (${id}, ${extra.org ?? org}, ${extra.project ?? project}, ${id}, ${extra.sourceType ?? "monitor"}, ${monitorId}, 'alert', now())`;
  await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role) VALUES (${randomUUID()}, ${incidentId}, ${id}, ${extra.role ?? "trigger"})`;
}

const affects = (incidentId: string, resourceId: string, type = "monitor") =>
  client`INSERT INTO sre_incident_resources (id, incident_id, resource_type, resource_id) VALUES (${randomUUID()}, ${incidentId}, ${type}, ${resourceId})`;

async function service(monitorId: string, status = "active") {
  const id = randomUUID();
  await client`INSERT INTO sre_services (id, organization_id, project_id, name, status) VALUES (${id}, ${org}, ${project}, ${id}, ${status})`;
  await client`INSERT INTO sre_service_resources (id, service_id, resource_type, resource_id) VALUES (${randomUUID()}, ${id}, 'monitor', ${monitorId})`;
  return id;
}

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
  await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${assignee}, 'Ada', ${`${assignee}@example.test`}, true, now(), now())`;

  const later = await incident("later, severe", "sev1", "2026-12-02T00:00:00Z", { assignee });
  const first = await incident("first, severe", "sev1", "2026-12-01T00:00:00Z");
  const minor = await incident("minor, shared", "sev3", "2026-11-01T00:00:00Z", { status: "investigating" });
  await alert(later, api);
  await alert(first, api);
  await alert(first, api); // A second alert of one monitor must not count the incident twice.
  await affects(first, api); // Nor must being listed as affected too.
  await alert(minor, api);
  await alert(minor, web);
  await affects(await incident("declared", "sev2", "2026-12-01T00:00:00Z"), declared);
  await affects(await incident("the service's", "sev2", "2026-12-01T00:00:00Z"), await service(mapped), "service");
  await affects(await incident("a merged service's", "sev1", "2026-12-01T00:00:00Z"), await service(quiet, "merged"), "service");

  await alert(await incident("resolved", "sev1", "2026-12-01T00:00:00Z", { status: "resolved" }), quiet);
  await alert(await incident("not the cause", "sev1", "2026-12-01T00:00:00Z"), quiet, { role: "red_herring" });
  await alert(await incident("a job's", "sev1", "2026-12-01T00:00:00Z"), quiet, { sourceType: "job" });
  for (const foreign of [{ project: otherProject }, { org: otherOrg }]) {
    const id = await incident("foreign", "sev1", "2026-12-01T00:00:00Z", foreign);
    await alert(id, quiet, foreign);
    await affects(id, quiet);
  }
  // Each side's own tenant columns count: a link across projects shows nothing.
  await alert(await incident("our incident, foreign alert", "sev1", "2026-12-01T00:00:00Z"), quiet, { project: otherProject });
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

const scope = { organizationId: org, projectId: project };

it("returns each monitor's open incidents, most severe then oldest", async () => {
  const found = await findOpenIncidentsByMonitor(scope, [api, web, declared, quiet, mapped]);
  const titles = (id: string) => found.get(id)?.map((row) => row.title);
  expect(titles(api)).toEqual(["first, severe", "later, severe", "minor, shared"]);
  expect(titles(web)).toEqual(["minor, shared"]);
  expect(titles(declared)).toEqual(["declared"]);
  expect(titles(mapped)).toEqual(["the service's"]);
  expect(found.has(quiet)).toBe(false);
  expect(found.get(api)?.map((row) => row.assignee)).toEqual([null, { id: assignee, name: "Ada", image: null }, null]);
});

it("returns a job's open incidents once each, and none that are resolved, not the cause or another project's", async () => {
  const job = randomUUID();
  const fromJob = (incidentId: string, extra = {}) => alert(incidentId, job, { sourceType: "job", ...extra });
  const minor = await incident("job, minor", "sev3", "2026-11-01T00:00:00Z");
  const severe = await incident("job, severe", "sev2", "2026-12-01T00:00:00Z", { assignee });
  await fromJob(minor);
  await fromJob(severe);
  await fromJob(severe);
  await fromJob(await incident("resolved", "sev1", "2026-12-01T00:00:00Z", { status: "resolved" }));
  await fromJob(await incident("not the cause", "sev1", "2026-12-01T00:00:00Z"), { role: "red_herring" });
  await fromJob(await incident("foreign", "sev1", "2026-12-01T00:00:00Z", { project: otherProject }), { project: otherProject });
  await fromJob(await incident("foreign alert", "sev1", "2026-12-01T00:00:00Z"), { project: otherProject });
  await alert(await incident("a monitor's", "sev1", "2026-12-01T00:00:00Z"), job);
  expect((await findOpenIncidentsByJob(scope, job)).map((row) => [row.title, row.assignee?.name ?? null])).toEqual([["job, severe", "Ada"], ["job, minor", null]]);
});

it("returns nothing for no monitors", async () => {
  await expect(findOpenIncidentsByMonitor(scope, [])).resolves.toEqual(new Map());
});
