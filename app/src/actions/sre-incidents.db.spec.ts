/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`). Runs the real incident actions against Postgres.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

const mockContext = { userId: randomUUID(), organizationId: randomUUID(), project: { id: randomUUID(), userRole: "org_owner" } };

jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/project-context", () => ({ requireProjectContext: jest.fn(async () => mockContext) }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));

const APP_ROOT = path.resolve(__dirname, "../..");
const maintenanceUrl = process.env.TEST_DATABASE_URL;
if (!maintenanceUrl) throw new Error("TEST_DATABASE_URL is required for database integration tests.");

const databaseName = `incidents_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
let maintenance: ReturnType<typeof postgres>;
let sql: ReturnType<typeof postgres>;
let actions: typeof import("./sre-incidents");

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
  const { organizationId, project } = mockContext;
  await sql`INSERT INTO organization (id, name, created_at) VALUES (${organizationId}, 'Org', now())`;
  await sql`INSERT INTO projects (id, organization_id, name) VALUES (${project.id}, ${organizationId}, 'Project')`;
  const schema = await import("@/db/schema");
  jest.doMock("@/utils/db", () => ({ db: drizzle(sql, { schema }) }));
  actions = await import("./sre-incidents");
}, 120_000);

afterAll(async () => {
  await sql?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

it("names who acknowledged an incident only while they belong to the organization", async () => {
  const { organizationId, project } = mockContext;
  const sam = randomUUID();
  const incidentId = randomUUID();
  await sql`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${sam}, 'Sam', 'sam@example.com', true, now(), now())`;
  await sql`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${organizationId}, ${sam}, 'org_admin', now())`;
  await sql`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title, severity, status, acknowledged_at, acknowledged_by_user_id)
    VALUES (${incidentId}, ${organizationId}, ${project.id}, 1, 'Checkout down', 'sev2', 'investigating', now(), ${sam})`;
  const acknowledgedBy = async () => (await actions.getSreIncidentDetails(incidentId)).detail?.incident;
  expect(await acknowledgedBy()).toMatchObject({ acknowledgedByName: "Sam" });
  await sql`DELETE FROM member WHERE user_id = ${sam}`;
  expect(await acknowledgedBy()).toMatchObject({ acknowledgedByName: null });
});
