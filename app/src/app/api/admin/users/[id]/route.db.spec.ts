/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). Real migrations and real Postgres.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { NextRequest } from "next/server";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/session", () => ({ getCurrentUser: jest.fn(), getActiveOrganization: jest.fn() }));
jest.mock("@/utils/auth", () => ({ auth: { api: { getSession: jest.fn() } } }));
jest.mock("next/headers", () => ({ headers: jest.fn(async () => new Headers()) }));
jest.mock("@/lib/session-cache", () => ({ getCachedAuthSession: jest.fn(async () => ({ session: { token: "admin-session" } })) }));
jest.mock("@/lib/audit-logger", () => ({ logAdminEvent: jest.fn(), logImpersonationEvent: jest.fn() }));
jest.mock("@/lib/session-security", () => ({ ...jest.requireActual("@/lib/session-security"), checkAdminRateLimit: jest.fn(async () => ({ allowed: true })) }));
jest.mock("@/lib/security/same-origin", () => ({ ...jest.requireActual("@/lib/security/same-origin"), requireSessionSameOrigin: () => null }));
jest.mock("@/lib/user-avatar", () => ({ pruneAvatars: jest.fn() }));
import { auth } from "@/utils/auth";
import { getCurrentUser } from "@/lib/session";
import { logImpersonationEvent } from "@/lib/audit-logger";
import { deleteUserAccount } from "@/lib/deletion/user-account";
import { POST, PUT } from "./route";

const name = `admin_user_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let adminId: string;
let otherAdminId: string;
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

const actAs = (id: string) => jest.mocked(getCurrentUser).mockResolvedValue({ id } as never);

beforeEach(async () => {
  jest.clearAllMocks();
  await client`TRUNCATE "user" CASCADE`;
  const people = await mockDatabase.insert(schema.user).values([
    { name: "Admin", email: "admin@example.com", role: "super_admin", twoFactorEnabled: true },
    { name: "Other admin", email: "other@example.com", role: "super_admin", twoFactorEnabled: true },
    { name: "Target", email: "target@example.com" },
  ]).returning();
  [adminId, otherAdminId, targetId] = people.map((person) => person.id);
  await mockDatabase.insert(schema.session).values({ token: "admin-session", userId: adminId, expiresAt: new Date(Date.now() + 3_600_000), createdAt: new Date(), updatedAt: new Date() });
  jest.mocked(auth.api.getSession).mockResolvedValue({ session: { id: "s", token: "admin-session" }, user: { id: adminId } } as never);
  actAs(adminId);
});

const call = (handler: typeof POST, method: string, id: string, body: unknown) =>
  handler(new NextRequest(`http://localhost/api/admin/users/${id}`, { method, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
const impersonate = () => call(POST, "POST", targetId, { action: "impersonate" });
const sessions = async () => (await mockDatabase.select().from(schema.session)).map(({ userId, impersonatedBy }) => ({ userId, impersonatedBy }));

it("turns the admin's session into one of the person", async () => {
  expect((await impersonate()).status).toBe(200);
  expect(await sessions()).toEqual([{ userId: targetId, impersonatedBy: adminId }]);
});

// The role is read when the request starts; only a check in the switch itself can see that it ended since.
it("refuses an admin who is demoted before the session is switched", async () => {
  let request!: Promise<Response>;
  let waiting = 0;
  await client.begin(async (tx) => {
    await tx`SELECT id FROM "user" WHERE id = ${targetId} FOR UPDATE`;
    let answered = false;
    request = impersonate().finally(() => { answered = true; });
    while (!waiting && !answered) [{ waiting }] = await client<[{ waiting: number }]>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    await tx`UPDATE "user" SET role = 'project_viewer' WHERE id = ${adminId}`;
  });
  expect(waiting).toBe(1);
  expect((await request).status).toBe(403);
  expect((await sessions()).filter((row) => row.impersonatedBy)).toEqual([]);
  expect(logImpersonationEvent).not.toHaveBeenCalled();
});

it("ends an impersonation that started just before its admin is demoted", async () => {
  expect((await impersonate()).status).toBe(200);
  actAs(otherAdminId);
  expect((await call(PUT, "PUT", adminId, { role: "project_viewer" })).status).toBe(200);
  expect(await sessions()).toEqual([]);
});

it("ends an impersonation that starts while its admin's account is being deleted", async () => {
  await client`INSERT INTO verification (id, identifier, value, expires_at) VALUES (${randomUUID()}, 'trust-device', ${adminId}, now() + interval '1 day')`;
  let deletion!: Promise<unknown>;
  await client.begin(async (tx) => {
    // One of the last rows the deletion takes: everything before it is done by now.
    await tx`SELECT 1 FROM verification FOR UPDATE`;
    deletion = deleteUserAccount({ userId: adminId, actorUserId: otherAdminId, confirmedOrganizationIds: [], deletedOrganizationIds: [], onOrganizationRequested: async () => {}, audit: async () => {} });
    for (let waiting = 0; !waiting; ) [{ waiting }] = await client<[{ waiting: number }]>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    expect((await impersonate()).status).toBe(200);
  });
  expect(await deletion).toEqual({ ok: true });
  expect(await sessions()).toEqual([]);
});
