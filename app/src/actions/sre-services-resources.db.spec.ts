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

describe("linked resources on the service page", () => {
  it("names a linked monitor that is older than the picker's list, but not a deleted one", async () => {
    const { organizationId, project } = mockContext;
    const service = await addService("api");
    const [monitor] = await sql`INSERT INTO monitors (id, organization_id, project_id, name, type, target, updated_at)
      VALUES (uuidv7(), ${organizationId}, ${project.id}, 'Checkout monitor', 'http_request', 'https://example.com', now() - interval '1 day') RETURNING id`;
    await sql`INSERT INTO monitors (id, organization_id, project_id, name, type, target)
      SELECT uuidv7(), ${organizationId}::uuid, ${project.id}::uuid, 'Newer ' || n, 'http_request', 'https://example.com' FROM generate_series(1, 200) n`;
    const gone = randomUUID();
    await sql`INSERT INTO sre_service_resources (id, service_id, resource_type, resource_id)
      VALUES (uuidv7(), ${service}, 'monitor', ${monitor.id}), (uuidv7(), ${service}, 'monitor', ${gone})`;

    const result = await actions.getSreServiceDetail({ id: service });
    const names = new Map(result.detail?.resources.map((resource) => [resource.resourceId, resource.resourceName]));
    expect(names.get(monitor.id)).toBe("Checkout monitor");
    expect(names.get(gone)).toBe("Unavailable resource");
    // The picker itself stays bounded to the most recent 200.
    expect(result.detail?.resourceCandidates.some((candidate) => candidate.id === monitor.id)).toBe(false);
  });
});
