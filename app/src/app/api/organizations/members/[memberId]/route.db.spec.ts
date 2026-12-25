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
jest.mock("@/lib/logger/index", () => ({ createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }));
import { requireUserAuthContext } from "@/lib/auth-context";
import { DELETE, PUT } from "./route";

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

const change = async (role: string, selectedProjects: string[] = [], id = memberId) =>
  (await PUT(
    new NextRequest(`http://localhost/api/organizations/members/${id}`, { method: "PUT", body: JSON.stringify({ role, selectedProjects }) }),
    { params: Promise.resolve({ memberId: id }) },
  )).status;
const remove = async (id = memberId) =>
  (await DELETE(new NextRequest(`http://localhost/api/organizations/members/${id}`, { method: "DELETE" }), { params: Promise.resolve({ memberId: id }) })).status;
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

type OrgRole = typeof schema.member.$inferSelect.role;
/** Adds a user with this role in the organization (none when null) and signs in as them. */
async function signInAs(role: OrgRole | null) {
  const [actor] = await mockDatabase.insert(schema.user).values({ name: "Actor", email: "actor@example.com" }).returning();
  if (role) await mockDatabase.insert(schema.member).values({ userId: actor.id, organizationId, role, createdAt: new Date() });
  jest.mocked(requireUserAuthContext).mockResolvedValue({ userId: actor.id, organizationId, projectId: null, isCliAuth: false });
}
const memberships = async (userId = memberId) =>
  (await mockDatabase.select().from(schema.member).where(eq(schema.member.userId, userId))).map((row) => ({ organizationId: row.organizationId, role: row.role }));

describe.each([
  ["remove", () => remove()],
  ["change the role of", () => change("project_editor", [second])],
])("who may %s a member", (_name, act) => {
  const setRole = (role: OrgRole) => mockDatabase.update(schema.member).set({ role }).where(eq(schema.member.userId, memberId));

  it.each<[OrgRole, OrgRole, number]>([
    ["org_admin", "org_owner", 403],
    ["org_admin", "org_admin", 403],
    ["org_owner", "org_owner", 403],
    ["org_admin", "project_admin", 200],
    ["org_owner", "org_admin", 200],
  ])("an %s acting on an %s gets %i", async (actor, target, status) => {
    await signInAs(actor);
    await setRole(target);
    const before = [await memberships(), await assignments()];
    expect(await act()).toBe(status);
    const after = [await memberships(), await assignments()];
    if (status === 200) expect(after).not.toEqual(before);
    else expect(after).toEqual(before);
  });

  it.each<["project admin" | "former member", OrgRole | null]>([["project admin", "project_admin"], ["former member", null]])(
    "refuses a %s of the organization", async (_actor, role) => {
      await signInAs(role);
      expect(await act()).toBe(403);
      expect(await memberships()).toEqual([{ organizationId, role: "project_admin" }]);
    });

  // The first read sees the old role; only the check under the row lock can see the new one.
  it.each<OrgRole>(["org_owner", "org_admin"])("refuses an admin when the member becomes an %s before the change is written", async (role) => {
    await signInAs("org_admin");
    const kept = await assignments();
    let request!: Promise<number>;
    let waiting = 0;
    await client.begin(async (tx) => {
      await tx`UPDATE member SET role = ${role} WHERE user_id = ${memberId}`;
      let answered = false;
      request = act().finally(() => { answered = true; });
      while (!waiting && !answered) [{ waiting }] = await client<[{ waiting: number }]>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    });
    expect(await request).toBe(403);
    expect(waiting).toBe(1);
    expect(await memberships()).toEqual([{ organizationId, role }]);
    expect(await assignments()).toEqual(kept);
  });
});

it("answers 404 for a member of another organization only, and leaves them as they are", async () => {
  const [other] = await mockDatabase.insert(schema.organization).values({ name: "Other", createdAt: new Date() }).returning();
  const [outsider] = await mockDatabase.insert(schema.user).values({ name: "Outsider", email: "outsider@example.com" }).returning();
  await mockDatabase.insert(schema.member).values({ userId: outsider.id, organizationId: other.id, role: "project_viewer", createdAt: new Date() });
  expect(await remove(outsider.id)).toBe(404);
  expect(await change("project_editor", [second], outsider.id)).toBe(404);
  expect(await memberships(outsider.id)).toEqual([{ organizationId: other.id, role: "project_viewer" }]);
});

it("removes a member from this organization only", async () => {
  const [other] = await mockDatabase.insert(schema.organization).values({ name: "Other", createdAt: new Date() }).returning();
  const [otherProject] = await mockDatabase.insert(schema.projects).values({ organizationId: other.id, name: "Elsewhere" }).returning();
  await mockDatabase.insert(schema.member).values({ userId: memberId, organizationId: other.id, role: "project_editor", createdAt: new Date() });
  await mockDatabase.insert(schema.projectMembers).values({ userId: memberId, projectId: otherProject.id, role: "project_editor" });
  expect(await remove()).toBe(200);
  expect(await memberships()).toEqual([{ organizationId: other.id, role: "project_editor" }]);
  expect(await assignments()).toEqual({ [otherProject.id]: "project_editor" });
});
