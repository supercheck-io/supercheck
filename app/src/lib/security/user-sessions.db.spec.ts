/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { NextRequest } from "next/server";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
let mockCurrent: { user: { id: string }; session: { token: string } };
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn(async () => undefined) }));
jest.mock("@/utils/auth", () => ({ auth: { api: { getSession: async () => mockCurrent } } }));
jest.mock("next/headers", () => ({ headers: async () => new Headers() }));
jest.mock("@/lib/security/same-origin", () => ({ requireSessionSameOrigin: () => null }));
jest.mock("@/lib/rbac/middleware", () => ({ isImpersonatedSession: async () => false }));

import { POST as invalidateSessions } from "@/app/api/auth/invalidate-sessions/route";
import { resetTwoFactor } from "@/lib/auth/two-factor";
import { revokeCredentialsAfterPasswordReset } from "./password-reset-cleanup";
import { suspendAccount } from "./suspend-account";

const execFileAsync = promisify(execFile);
const dbName = `user_sessions_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${dbName}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${dbName}`;
  await execFileAsync(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 4, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

let adminId: string;
let customerId: string;

async function addSession(userId: string, impersonatedBy: string | null) {
  const token = randomUUID();
  await client`INSERT INTO session (id, token, user_id, impersonated_by, expires_at, created_at, updated_at)
    VALUES (${randomUUID()}, ${token}, ${userId}, ${impersonatedBy}, now() + interval '7 days', now(), now())`;
  return token;
}
const live = async (token: string) =>
  (await client`SELECT 1 FROM session WHERE token = ${token} AND expires_at > now()`).length === 1;

beforeEach(async () => {
  adminId = randomUUID();
  customerId = randomUUID();
  await client`INSERT INTO "user" (id, name, email, role, two_factor_enabled) VALUES
    (${adminId}, 'Admin', ${`${adminId}@example.com`}, 'super_admin', true),
    (${customerId}, 'Customer', ${`${customerId}@example.com`}, 'project_viewer', false)`;
});

const appRoot = path.resolve(__dirname, "../../..");
function revokeAdminScript() {
  const target = new URL(process.env.TEST_DATABASE_URL!);
  target.pathname = `/${dbName}`;
  return execFileAsync(process.execPath, [path.join(appRoot, "scripts/revoke-admin.js"), `${adminId}@example.com`], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
  });
}

const signOut = (invalidateAll: boolean) =>
  invalidateSessions(new NextRequest("http://localhost/api/auth/invalidate-sessions", { method: "POST", body: JSON.stringify({ invalidateAll }) }));

it.each<[string, () => Promise<unknown>]>([
  ["suspending the account", () => suspendAccount(adminId, "compromised", null)],
  ["suspending the account by an id in capitals", () => suspendAccount(adminId.toUpperCase(), "compromised", null)],
  ["revoking the super admin role from the command line", () => revokeAdminScript()],
  ["resetting the second factor", () => resetTwoFactor(adminId)],
  ["resetting the password", () => revokeCredentialsAfterPasswordReset(adminId)],
  ["signing out everywhere", () => signOut(true)],
  ["signing out other sessions", () => signOut(false)],
])("%s also ends a session the person is using to act as somebody else", async (_name, revoke) => {
  const own = await addSession(adminId, null);
  mockCurrent = { user: { id: adminId }, session: { token: own } };
  const acting = await addSession(customerId, adminId);
  const customers = await addSession(customerId, null);
  await revoke();
  expect(await live(acting)).toBe(false);
  expect(await live(customers)).toBe(true); // The other person stays signed in.
});

it("keeps the current session when only the others are signed out", async () => {
  const own = await addSession(adminId, null);
  mockCurrent = { user: { id: adminId }, session: { token: own } };
  await signOut(false);
  expect(await live(own)).toBe(true);
});
