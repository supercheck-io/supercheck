/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`). Works out service health from real rows.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

const APP_ROOT = path.resolve(__dirname, "../../..");
const maintenanceUrl = process.env.TEST_DATABASE_URL;
if (!maintenanceUrl) throw new Error("TEST_DATABASE_URL is required for database integration tests.");

const databaseName = `service_health_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
const organizationId = randomUUID();
const projectId = randomUUID();
const otherProjectId = randomUUID();
let maintenance: ReturnType<typeof postgres>;
let sql: ReturnType<typeof postgres>;
let getServiceHealth: typeof import("./service-health").getServiceHealth;

beforeAll(async () => {
  maintenance = postgres(maintenanceUrl, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const target = new URL(maintenanceUrl);
  target.pathname = `/${databaseName}`;
  await promisify(execFile)(process.execPath, [path.join(APP_ROOT, "scripts/db-migrate.js")], {
    cwd: APP_ROOT,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90_000,
  });
  sql = postgres(target.toString(), { max: 1, onnotice: () => {} });
  await sql`INSERT INTO organization (id, name, created_at) VALUES (${organizationId}, 'Org', now())`;
  for (const id of [projectId, otherProjectId]) await sql`INSERT INTO projects (id, organization_id, name) VALUES (${id}, ${organizationId}, ${id})`;
  const schema = await import("@/db/schema");
  jest.doMock("@/utils/db", () => ({ db: drizzle(sql, { schema }) }));
  ({ getServiceHealth } = await import("./service-health"));
}, 120_000);

afterAll(async () => {
  await sql?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

type Linked = { status: string; enabled?: boolean; project?: string; deleting?: boolean };

async function service(...linked: Linked[]) {
  const [row] = await sql`INSERT INTO sre_services (id, organization_id, project_id, name)
    VALUES (uuidv7(), ${organizationId}, ${projectId}, ${randomUUID()}) RETURNING id`;
  const monitorIds: string[] = [];
  for (const monitor of linked) {
    const [created] = await sql`INSERT INTO monitors (id, organization_id, project_id, name, type, target, status, enabled, deleting_at)
      VALUES (uuidv7(), ${organizationId}, ${monitor.project ?? projectId}, 'm', 'http_request', 'https://example.com', ${monitor.status}, ${monitor.enabled ?? true}, ${monitor.deleting ? new Date().toISOString() : null}) RETURNING id`;
    await sql`INSERT INTO sre_service_resources (id, service_id, resource_type, resource_id) VALUES (uuidv7(), ${row.id}, 'monitor', ${created.id})`;
    monitorIds.push(created.id);
  }
  return { id: row.id as string, monitorIds };
}
const healthOf = (serviceId: string) => getServiceHealth({ organizationId, projectId, serviceId });
const incident = (serviceId: string, number: number, severity: string, status = "triggered") => sql`INSERT INTO sre_incidents
  (id, organization_id, project_id, incident_number, title, severity, status, primary_service_id)
  VALUES (uuidv7(), ${organizationId}, ${projectId}, ${number}, 'x', ${severity}, ${status}, ${serviceId})`;

it.each([
  [["up", "up"], "healthy", 1, "2 of 2 linked monitors are up."],
  [["up", "down"], "degraded", 0.5, "1 of 2 linked monitors are up."],
  [["down", "error"], "failing", 0, "0 of 2 linked monitors are up."],
  [["up"], "healthy", 1, "1 of 1 linked monitor is up."],
])("reads monitors %j as %s", async (statuses, health, healthScore, explanation) => {
  const { id } = await service(...statuses.map((status) => ({ status })));
  expect(await healthOf(id)).toEqual({ health, healthScore, explanation, activeIncidentCount: 0, firingAlertCount: 0 });
});

it("leaves out monitors that are not being checked, being deleted or in another project", async () => {
  const { id } = await service(
    { status: "up" }, { status: "paused" }, { status: "pending" }, { status: "down", enabled: false },
    { status: "down", deleting: true }, { status: "down", project: otherProjectId },
  );
  expect(await healthOf(id)).toMatchObject({ health: "healthy", healthScore: 1, explanation: "1 of 1 linked monitor is up." });
});

it("leaves out a monitor that is down during maintenance", async () => {
  const { id, monitorIds } = await service({ status: "up" }, { status: "down" });
  expect(await healthOf(id)).toMatchObject({ health: "degraded" });
  const [window] = await sql`INSERT INTO maintenance_windows (id, organization_id, project_id, title, scope, recurrence, timezone, local_start_time, duration_minutes, starts_on, occurrence_starts_at, occurrence_ends_at)
    VALUES (uuidv7(), ${organizationId}, ${projectId}, 'w', 'monitors', 'once', 'UTC', '00:00', 120, current_date, now() - interval '1 hour', now() + interval '1 hour') RETURNING id`;
  await sql`INSERT INTO maintenance_window_targets (id, window_id, target_type, target_id) VALUES (uuidv7(), ${window.id}, 'monitor', ${monitorIds[1]})`;
  expect(await healthOf(id)).toMatchObject({ health: "healthy", healthScore: 1 });
});

it("is unknown without a checked monitor, and says what to do", async () => {
  expect(await healthOf((await service()).id)).toMatchObject({ health: "unknown", healthScore: null, explanation: "Link a monitor to see this service's health." });
  expect(await healthOf((await service({ status: "paused" })).id)).toMatchObject({ health: "unknown", explanation: "No linked monitor is being checked right now." });
});

it("lets an open incident decide before monitors, and a resolved one not", async () => {
  const { id } = await service({ status: "up" });
  await incident(id, 1, "sev1", "resolved");
  expect(await healthOf(id)).toMatchObject({ health: "healthy", activeIncidentCount: 0 });
  await incident(id, 2, "sev3");
  expect(await healthOf(id)).toMatchObject({ health: "degraded", healthScore: null, activeIncidentCount: 1 });
  await incident(id, 3, "sev2");
  expect(await healthOf(id)).toMatchObject({ health: "failing", activeIncidentCount: 2 });
});
