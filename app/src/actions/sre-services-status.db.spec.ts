/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`). Runs the real service actions against Postgres.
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

const databaseName = `services_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
let maintenance: ReturnType<typeof postgres>;
let sql: ReturnType<typeof postgres>;
let actions: typeof import("./sre-services");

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
  actions = await import("./sre-services");
}, 120_000);

afterAll(async () => {
  await sql?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

async function addService(name: string) {
  const [row] = await sql`INSERT INTO sre_services (id, organization_id, project_id, name)
    VALUES (uuidv7(), ${mockContext.organizationId}, ${mockContext.project.id}, ${name}) RETURNING id`;
  return row.id as string;
}

describe("deprecating a service through Edit", () => {
  it("retires its dependencies in both directions, as Archive does, and no others", async () => {
    const [api, database, web, worker] = await Promise.all(["api", "database", "web", "worker"].map(addService));
    const link = (source: string, target: string) => sql`INSERT INTO sre_service_dependencies
      (id, organization_id, project_id, source_service_id, target_service_id, source, confidence, status, approved_at)
      VALUES (uuidv7(), ${mockContext.organizationId}, ${mockContext.project.id}, ${source}, ${target}, 'manual', 1, 'active', now())`;
    await link(api, database);
    await link(web, api);
    await link(web, worker);
    const edges = async () =>
      (await sql`SELECT s.name AS source, t.name AS target, d.status FROM sre_service_dependencies d
        JOIN sre_services s ON s.id = d.source_service_id JOIN sre_services t ON t.id = d.target_service_id
        ORDER BY s.name, t.name`).map((row) => `${row.source}>${row.target} ${row.status}`);
    const edit = { id: api, name: "api", tier: "3" as const, tags: [] };

    expect(await actions.updateSreService({ ...edit, status: "active" })).toMatchObject({ success: true });
    expect(await edges()).toEqual(["api>database active", "web>api active", "web>worker active"]);

    expect(await actions.updateSreService({ ...edit, status: "deprecated" })).toMatchObject({ success: true });
    expect(await edges()).toEqual(["api>database stale", "web>api stale", "web>worker active"]);
  });
});
