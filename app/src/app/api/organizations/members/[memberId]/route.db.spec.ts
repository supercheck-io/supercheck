/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). Real migrations and real Postgres.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { NextRequest } from "next/server";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/auth-context", () => ({ requireUserAuthContext: jest.fn(), isAuthError: jest.fn(() => false) }));
jest.mock("@/lib/rbac/middleware", () => ({ getUserOrgRole: jest.fn(async () => "org_owner") }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/security/same-origin", () => ({ ...jest.requireActual("@/lib/security/same-origin"), requireSessionSameOrigin: () => null }));
jest.mock("@/lib/logger/index", () => ({ createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }));
import { requireUserAuthContext } from "@/lib/auth-context";
import { PUT } from "./route";

const name = `member_role_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let organizationId: string;
let memberId: string;
let first: string;
let second: string;
let deleted: string;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../../../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot, env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" }, timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

beforeEach(async () => {
  await client`TRUNCATE organization, "user" CASCADE`;
  organizationId = (await mockDatabase.insert(schema.organization).values({ name: "Team", createdAt: new Date() }).returning())[0].id;
  const [owner, target] = await mockDatabase.insert(schema.user).values([{ name: "Owner", email: "owner@example.com" }, { name: "Member", email: "member@example.com" }]).returning();
  memberId = target.id;
  await mockDatabase.insert(schema.member).values([
    { userId: owner.id, organizationId, role: "org_owner", createdAt: new Date() },
    { userId: memberId, organizationId, role: "project_admin", createdAt: new Date() },
  ]);
  const projects = await mockDatabase.insert(schema.projects).values([
    { organizationId, name: "First" }, { organizationId, name: "Second" },
    { organizationId, name: "Deleted", status: "deleted" as const, deletedAt: new Date(), purgeAfter: new Date(Date.now() + 86400000) },
  ]).returning();
  [first, second, deleted] = projects.map((project) => project.id);
  await mockDatabase.insert(schema.projectMembers).values([first, deleted].map((projectId) => ({ userId: memberId, projectId, role: "project_admin" })));
  jest.mocked(requireUserAuthContext).mockResolvedValue({ userId: owner.id, organizationId, projectId: null, isCliAuth: false });
});

const change = async (role: string, selectedProjects: string[] = []) =>
  (await PUT(
    new NextRequest(`http://localhost/api/organizations/members/${memberId}`, { method: "PUT", body: JSON.stringify({ role, selectedProjects }) }),
    { params: Promise.resolve({ memberId }) },
  )).status;
const assignments = async () =>
  Object.fromEntries((await mockDatabase.select().from(schema.projectMembers).where(eq(schema.projectMembers.userId, memberId))).map((row) => [row.projectId, row.role]));

it("keeps access to a deleted project, with the new role, so restoring it brings the member back", async () => {
  expect(await change("project_editor", [second])).toBe(200);
  expect(await assignments()).toEqual({ [second]: "project_editor", [deleted]: "project_editor" });
});

it("keeps a lower role set for the deleted project", async () => {
  await mockDatabase.update(schema.projectMembers).set({ role: "project_viewer" }).where(eq(schema.projectMembers.projectId, deleted));
  expect(await change("project_editor", [second])).toBe(200);
  expect(await assignments()).toEqual({ [second]: "project_editor", [deleted]: "project_viewer" });
});

it("saves when a selected project is restored while the change runs", async () => {
  // Restores the project right after the kept assignment is updated, before the selected projects are read.
  await client.unsafe(`
    CREATE FUNCTION restore_project() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN UPDATE projects SET status = 'active', deleted_at = NULL, purge_after = NULL WHERE id = NEW.project_id; RETURN NEW; END $$;
    CREATE TRIGGER restore_project AFTER UPDATE ON project_members FOR EACH ROW EXECUTE FUNCTION restore_project();`);
  try {
    expect(await change("project_editor", [second, deleted])).toBe(200);
    expect(await assignments()).toEqual({ [second]: "project_editor", [deleted]: "project_editor" });
  } finally {
    await client.unsafe("DROP TRIGGER restore_project ON project_members; DROP FUNCTION restore_project();");
  }
});

it("drops every assignment for roles that reach all projects without one", async () => {
  expect(await change("project_viewer")).toBe(200);
  expect(await assignments()).toEqual({});
});
