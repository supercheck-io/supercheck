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
import { DELETE, GET, POST } from "./route";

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

  it("ends what is left of an earlier membership", async () => {
    const { ids, inviteId } = await seed((all) => all);
    const dates = { createdAt: new Date(), updatedAt: new Date() };
    await mockDatabase.insert(schema.apikey).values({ name: "old", key: randomUUID(), prefix: "cli", referenceId: mockInvitee.id, projectId: ids[0], ...dates });
    const clientId = randomUUID();
    await mockDatabase.insert(schema.oauthClient).values({ clientId, name: "App", redirectUris: [], ...dates } as never);
    await mockDatabase.insert(schema.oauthConsent).values({ userId: mockInvitee.id, clientId, referenceId: ids[0], scopes: ["mcp:read"], ...dates } as never);

    expect((await accept(inviteId)).status).toBe(200);

    expect(await mockDatabase.select().from(schema.apikey).where(eq(schema.apikey.referenceId, mockInvitee.id))).toHaveLength(0);
    expect(await mockDatabase.select().from(schema.oauthConsent).where(eq(schema.oauthConsent.userId, mockInvitee.id))).toHaveLength(0);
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

const decline = (id: string, headers: Record<string, string> = {}) =>
  DELETE(new NextRequest(`http://localhost/api/invite/${id}`, { method: "DELETE", headers }), { params: Promise.resolve({ token: id }) });

describe("declining an invitation", () => {
  it("ends it, so it cannot be declined or accepted again, and the address can be invited at once", async () => {
    const { orgId, inviteId } = await seed(([a]) => [a]);
    expect((await decline(inviteId)).status).toBe(200);
    expect(await statusOf(inviteId)).toBe("rejected");
    expect(logAuditEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: "invitation_declined", organizationId: orgId, resourceId: inviteId }), expect.anything(), { strict: true });

    for (const again of [await decline(inviteId), await accept(inviteId)]) {
      expect(again.status).toBe(400);
      expect(await again.json()).toEqual({ error: "This invitation was declined. An organization admin can send you a new one.", code: "INVITE_UNAVAILABLE" });
    }
    expect(await memberships()).toEqual([]);
    const [first] = await mockDatabase.select().from(schema.invitation).where(eq(schema.invitation.id, inviteId));
    await mockDatabase.insert(schema.invitation).values({
      organizationId: orgId, email: first.email, role: first.role, status: "pending", inviterId: first.inviterId, expiresAt: first.expiresAt,
    });
  });

  it("is not declined by opening the link or from another site", async () => {
    const { inviteId } = await seed(([a]) => [a]);
    await GET(new NextRequest(`http://localhost/api/invite/${inviteId}`), { params: Promise.resolve({ token: inviteId }) });
    expect((await decline(inviteId, { origin: "https://evil.example" })).status).toBe(403);
    expect(await statusOf(inviteId)).toBe("pending");
  });

  it.each(["accepted", "cancelled", "expired"] as const)("leaves one that is %s as it is", async (state) => {
    const { inviteId } = await seed(([a]) => [a]);
    await mockDatabase.update(schema.invitation)
      .set(state === "expired" ? { expiresAt: new Date(Date.now() - 1000) } : { status: state })
      .where(eq(schema.invitation.id, inviteId));
    const response = await decline(inviteId);
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe("INVITE_UNAVAILABLE");
    expect(await statusOf(inviteId)).toBe(state === "expired" ? "pending" : state);
  });

  it("answers 404 for an unknown and 400 for a malformed link", async () => {
    expect((await decline(randomUUID())).status).toBe(404);
    expect((await decline("nope")).status).toBe(400);
  });

  it("stays open when the record of it cannot be written", async () => {
    const { inviteId } = await seed(([a]) => [a]);
    (logAuditEvent as jest.Mock).mockRejectedValueOnce(new Error("no audit"));
    jest.spyOn(console, "error").mockImplementationOnce(() => {});
    expect((await decline(inviteId)).status).toBe(500);
    expect(await statusOf(inviteId)).toBe("pending");
  });

  it("lets only one win when accept and decline arrive together", async () => {
    for (let round = 0; round < 6; round++) {
      const { inviteId } = await seed(([a]) => [a]);
      const [accepted, declined] = await Promise.all(round % 2 ? [accept(inviteId), decline(inviteId)] : [decline(inviteId), accept(inviteId)].reverse());
      expect([accepted.status, declined.status].sort()).toEqual([200, 400]);
      expect(await statusOf(inviteId)).toBe(accepted.status === 200 ? "accepted" : "rejected");
      expect(await memberships()).toHaveLength(accepted.status === 200 ? 1 : 0);
    }
  });
});
