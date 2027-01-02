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
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
jest.mock("@/lib/session-cache", () => ({ getCachedAuthSession: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/security/same-origin", () => ({ ...jest.requireActual("@/lib/security/same-origin"), requireSessionSameOrigin: () => null }));
import { requireUserAuthContext } from "@/lib/auth-context";
import { logAuditEvent } from "@/lib/audit-logger";
import { DELETE, POST, PUT } from "./route";

const name = `project_members_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let projectId: string;
let actorId: string;
let targetId: string;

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

type OrgRole = typeof schema.member.$inferSelect.role;
/** An actor with `orgRole` (none when null) who is assigned to the project with `projectRole`, and an editor to act on. */
async function setUp(orgRole: OrgRole | null, projectRole: string | null, userRole: "super_admin" | null = null) {
  jest.clearAllMocks();
  await client`TRUNCATE organization, "user" CASCADE`;
  const [{ id: organizationId }] = await mockDatabase.insert(schema.organization).values({ name: "Team", createdAt: new Date() }).returning();
  const people = await mockDatabase.insert(schema.user).values([
    { name: "Actor", email: "actor@example.com", role: userRole, twoFactorEnabled: true }, { name: "Target", email: "target@example.com" },
  ]).returning();
  [actorId, targetId] = people.map((person) => person.id);
  await mockDatabase.insert(schema.member).values([
    ...(orgRole ? [{ userId: actorId, organizationId, role: orgRole, createdAt: new Date() }] : []),
    { userId: targetId, organizationId, role: "project_editor" as const, createdAt: new Date() },
  ]);
  [{ id: projectId }] = await mockDatabase.insert(schema.projects).values({ organizationId, name: "First" }).returning();
  if (projectRole) await mockDatabase.insert(schema.projectMembers).values({ userId: actorId, projectId, role: projectRole });
  jest.mocked(requireUserAuthContext).mockResolvedValue({ userId: actorId, organizationId, projectId: null, isCliAuth: false });
}

const params = () => ({ params: Promise.resolve({ id: projectId }) });
const url = () => `http://localhost/api/projects/${projectId}/members`;
const send = (method: "POST" | "PUT", role: string) => new NextRequest(url(), { method, body: JSON.stringify({ userId: targetId, role }) });
const assigned = () => mockDatabase.insert(schema.projectMembers).values({ userId: targetId, projectId, role: "project_editor" });
const targetRole = async () => (await mockDatabase.select().from(schema.projectMembers).where(eq(schema.projectMembers.userId, targetId)))[0]?.role ?? null;

const CALLS = {
  add: { before: async () => {}, act: () => POST(send("POST", "project_editor"), params()), status: 201, role: "project_editor" },
  "change the role of": { before: assigned, act: () => PUT(send("PUT", "project_viewer"), params()), status: 200, role: "project_viewer" },
  remove: { before: assigned, act: () => DELETE(new NextRequest(`${url()}?userId=${targetId}`, { method: "DELETE" }), params()), status: 200, role: null },
};

describe.each(Object.entries(CALLS))("who may %s a project member", (_name, { before, act, status, role }) => {
  it.each<[string, OrgRole | null, string | null, "super_admin" | null]>([
    ["organization owner", "org_owner", null, null],
    ["organization admin", "org_admin", null, null],
    ["project admin", "project_admin", "project_admin", null],
    ["super admin of no organization", null, null, "super_admin"],
  ])("lets an %s", async (_actor, orgRole, projectRole, userRole) => {
    await setUp(orgRole, projectRole, userRole);
    await before();
    expect((await act()).status).toBe(status);
    expect(await targetRole()).toBe(role);
  });

  // The change that ends the access is not committed yet when the request reads it: only a check under the locks waits for it.
  it.each<[string, OrgRole | null, string | null, "super_admin" | null, () => string, number]>([
    ["organization admin who is demoted", "org_admin", null, null, () => `UPDATE member SET role = 'project_viewer' WHERE user_id = '${actorId}'`, 403],
    ["organization admin who is removed", "org_admin", null, null, () => `DELETE FROM member WHERE user_id = '${actorId}'`, 404],
    ["project admin who is made an editor of the project", "project_admin", "project_admin", null, () => `UPDATE project_members SET role = 'project_editor' WHERE user_id = '${actorId}'`, 403],
    ["project admin who is taken off the project", "project_admin", "project_admin", null, () => `DELETE FROM project_members WHERE user_id = '${actorId}'`, 403],
    ["organization admin who is suspended", "org_admin", null, null, () => `UPDATE "user" SET banned = true WHERE id = '${actorId}'`, 403],
    ["super admin who is suspended", null, null, "super_admin", () => `UPDATE "user" SET banned = true WHERE id = '${actorId}'`, 403],
    ["super admin who is demoted", null, null, "super_admin", () => `UPDATE "user" SET role = 'project_viewer' WHERE id = '${actorId}'`, 404],
  ])("refuses an %s before the change is written", async (_actor, orgRole, projectRole, userRole, end, refused) => {
    await setUp(orgRole, projectRole, userRole);
    await before();
    const kept = await targetRole();
    let request!: Promise<Response>;
    let waiting = 0;
    await client.begin(async (tx) => {
      await tx.unsafe(end());
      let answered = false;
      request = act().finally(() => { answered = true; });
      while (!waiting && !answered) [{ waiting }] = await client<[{ waiting: number }]>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    });
    expect(waiting).toBe(1);
    expect((await request).status).toBe(refused);
    expect(await targetRole()).toBe(kept);
    expect(logAuditEvent).not.toHaveBeenCalled();
  });
});
