/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). Real migrations, real Postgres.
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { NextRequest } from "next/server";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
const mockContext = { userId: "", organizationId: "", project: { id: "", name: "P" }, isCliAuth: true };
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/auth-context", () => ({ requireAuthContext: jest.fn(async () => mockContext), isAuthError: () => false, authErrorStatus: () => 401 }));
jest.mock("@/lib/services/subscription-service", () => ({ subscriptionService: {}, SubscriptionAccessDeniedError: class extends Error {} }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true) }));
import { GET } from "./route";

const name = `tests_route_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot, env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" }, timeout: 90000,
  });
  client = postgres(target.toString(), { max: 4, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

it("shows each of several tests created at the same moment once across pages", async () => {
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "O", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  Object.assign(mockContext, { organizationId: org.id, project: { id: project.id, name: "P" } });
  const createdAt = new Date("2026-02-01T00:00:00Z");
  const rows = await mockDatabase.insert(schema.tests)
    .values(Array.from({ length: 7 }, (_, i) => ({ organizationId: org.id, projectId: project.id, title: `T${i}`, script: "", createdAt })))
    .returning({ id: schema.tests.id });
  const seen: string[] = [];
  for (let page = 1; page <= 4; page++) {
    const response = await GET(new NextRequest(`http://localhost/api/tests?limit=2&page=${page}`));
    expect(response.status).toBe(200);
    seen.push(...(await response.json()).data.map((row: { id: string }) => row.id));
  }
  expect(seen).toEqual(rows.map((row) => row.id).sort().reverse());
});
