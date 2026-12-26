/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). Real migrations, real Postgres.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { NextRequest } from "next/server";
import postgres from "postgres";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
let mockInvitee = { id: "", email: "", token: "" };
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/utils/auth", () => ({ auth: { api: { getSession: jest.fn() } } }));
jest.mock("next/headers", () => ({ headers: jest.fn(async () => new Headers()) }));
jest.mock("@/lib/auth-context", () => ({ ...jest.requireActual("@/lib/auth-context"), requireUserAuthContext: jest.fn(async () => ({ userId: mockInvitee.id })) }));
jest.mock("@/lib/session", () => ({ getCurrentUser: jest.fn(async () => ({ id: mockInvitee.id, email: mockInvitee.email })) }));
jest.mock("@/lib/session-cache", () => ({ getCachedAuthSession: jest.fn(async () => ({ session: { token: mockInvitee.token }, user: { id: mockInvitee.id, email: mockInvitee.email } })) }));
jest.mock("@/lib/feature-flags", () => ({ ...jest.requireActual("@/lib/feature-flags"), isCloudHosted: () => false, isPolarEnabled: () => false }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
import { logAuditEvent } from "@/lib/audit-logger";
import { GET, POST } from "./route";

const name = `invite_accept_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../../../..");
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

const softDelete = (sql: { unsafe: typeof client.unsafe }, id: string) =>
  sql.unsafe("UPDATE projects SET status = 'deleted', deleted_at = now(), purge_after = now() + interval '7 days' WHERE id = $1", [id]);

/** An organization with three projects and an invitation to the ones `pick` names, for a signed-in invitee. */
async function seed(pick: (ids: string[]) => string[], role = "project_editor") {
  const user = async () => (await mockDatabase.insert(schema.user).values({ name: "U", email: `${randomUUID()}@example.test` }).returning())[0];
  const owner = await user();
  const invitee = await user();
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  await mockDatabase.insert(schema.member).values({ organizationId: org.id, userId: owner.id, role: "org_owner", createdAt: new Date() });
  const rows = await mockDatabase.insert(schema.projects).values(["A", "B", "C"].map((n) => ({ organizationId: org.id, name: n }))).returning();
  const ids = rows.map((p) => p.id);
  const token = `tok-${randomUUID()}`;
  await client`INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at) VALUES (uuidv7(), ${token}, ${invitee.id}, now() + interval '1 day', now(), now())`;
  mockInvitee = { id: invitee.id, email: invitee.email, token };
  const [invite] = await mockDatabase.insert(schema.invitation).values({
    organizationId: org.id, email: invitee.email, role, status: "pending", inviterId: owner.id,
    expiresAt: new Date(Date.now() + 86_400_000), selectedProjects: pick(ids),
  }).returning();
  return { orgId: org.id, ids, inviteId: invite.id };
}

const accept = (id: string) => POST(new NextRequest(`http://localhost/api/invite/${id}`, { method: "POST" }), { params: Promise.resolve({ token: id }) });
const assigned = async () => (await mockDatabase.select().from(schema.projectMembers).where(eq(schema.projectMembers.userId, mockInvitee.id))).map((row) => row.projectId).sort();
const memberships = async () => mockDatabase.select().from(schema.member).where(eq(schema.member.userId, mockInvitee.id));
const statusOf = async (id: string) => (await mockDatabase.select().from(schema.invitation).where(eq(schema.invitation.id, id)))[0].status;

describe("reading an invitation", () => {
  const read = async (id: string) => (await (await GET(new NextRequest(`http://localhost/api/invite/${id}`), { params: Promise.resolve({ token: id }) })).json()).data;

  it("names the invited projects that still exist, never one of another organization", async () => {
    const other = await seed(() => []);
    const { ids, inviteId } = await seed(([a, b]) => [b, a, other.ids[2], "not-an-id"]);
    expect((await read(inviteId)).projectNames).toEqual(["A", "B"]);
    await softDelete(client, ids[0]);
    expect((await read(inviteId)).projectNames).toEqual(["B"]);
  });

  it("names none for a role that covers every project", async () => {
    const { inviteId } = await seed(([a]) => [a], "project_viewer");
    expect((await read(inviteId)).projectNames).toEqual([]);
  });
});

describe("accepting an invitation to several projects", () => {
  it("joins the projects that still exist when others were deleted or purged", async () => {
    const { ids, inviteId } = await seed(([a, b, c]) => [a, b, c]);
    await softDelete(client, ids[0]);
    await client`DELETE FROM projects WHERE id = ${ids[1]}`;
    expect((await accept(inviteId)).status).toBe(200);
    expect(await assigned()).toEqual([ids[2]]);
    expect(await statusOf(inviteId)).toBe("accepted");
    const [active] = await mockDatabase.select().from(schema.session).where(eq(schema.session.userId, mockInvitee.id));
    expect(active.activeProjectId).toBe(ids[2]);
    // The record names what was given, not what was asked for.
    expect((logAuditEvent as jest.Mock).mock.calls.at(-1)[0].metadata.projectIds).toEqual([ids[2]]);
  });

  it("refuses when none is left, says what to do and keeps the invitation open", async () => {
    const { ids, inviteId } = await seed(([a, b]) => [a, b]);
    await softDelete(client, ids[0]);
    await softDelete(client, ids[1]);
    const response = await accept(inviteId);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("The projects in this invitation were deleted. Ask your organization admin for a new invitation.");
    expect(await memberships()).toEqual([]);
    expect(await statusOf(inviteId)).toBe("pending");
  });

  it("refuses the whole invitation when one project belongs to another organization", async () => {
    const other = await seed(() => []);
    const { inviteId } = await seed(([a]) => [a, other.ids[0]]);
    const response = await accept(inviteId);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/invalid project assignments/);
    expect(await memberships()).toEqual([]);
    expect(await assigned()).toEqual([]);
  });

  it("still lets a viewer in, whose role needs no project", async () => {
    const { ids, inviteId } = await seed(([a]) => [a], "project_viewer");
    await softDelete(client, ids[0]);
    expect((await accept(inviteId)).status).toBe(200);
    expect(await memberships()).toHaveLength(1);
  });

  it.each([["leaves out a project", 2, 200], ["refuses the last project", 1, 400]] as const)("%s whose deletion is in progress", async (_name, count, status) => {
    const { ids, inviteId } = await seed((all) => all.slice(0, count));
    let commit!: () => void;
    const held = new Promise<void>((resolve) => { commit = resolve; });
    let locked!: () => void;
    const started = new Promise<void>((resolve) => { locked = resolve; });
    const deletion = client.begin(async (tx) => {
      await softDelete(tx, ids[0]);
      locked();
      await held;
    });
    await started;
    let answered = false;
    const accepting = accept(inviteId).finally(() => { answered = true; });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(answered).toBe(false); // waits for the deletion instead of joining a project that is going away
    commit();
    await deletion;
    expect((await accepting).status).toBe(status);
    expect(await assigned()).toEqual(ids.slice(1, count));
  });
});
