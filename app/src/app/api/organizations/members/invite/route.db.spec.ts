/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). Two admins invite into the last free seat at the same time.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { NextRequest } from "next/server";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
let mockOrganizationId = "";
let mockAdmins: string[] = [];
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/deletion/org-state");
jest.mock("@/lib/auth-context", () => ({ requireUserAuthContext: jest.fn(async () => ({ userId: mockAdmins.shift(), organizationId: mockOrganizationId })), isAuthError: () => false }));
jest.mock("@/lib/rbac/middleware", () => ({ getUserOrgRole: jest.fn(async () => "org_admin") }));
jest.mock("@/lib/queue", () => ({ getRedisConnection: jest.fn(async () => ({ status: "ready", eval: async () => 0, zrem: async () => 1 })) }));
jest.mock("@/lib/email-service", () => ({ EmailService: { getInstance: () => ({ sendEmail: async () => ({ success: true }) }) } }));
jest.mock("@/lib/email-renderer", () => ({ renderOrganizationInvitationEmail: async () => ({ subject: "", text: "", html: "" }) }));
jest.mock("@/lib/email-recipient-policy", () => ({ isUndeliverableRecipient: () => false }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
// Two seats, one already used.
jest.mock("@/lib/middleware/plan-enforcement", () => ({
  checkTeamMemberLimit: async (_organizationId: string, count: number) => ({ allowed: count < 2, limit: 2, error: "Team member limit reached" }),
}));
import { POST } from "./route";

const name = `invite_seats_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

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
  client = postgres(target.toString(), { max: 6, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
  const users = await mockDatabase.insert(schema.user)
    .values([{ name: "A", email: "a@example.test" }, { name: "B", email: "b@example.test" }]).returning();
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  await mockDatabase.insert(schema.member).values({ organizationId: org.id, userId: users[0].id, role: "org_owner", createdAt: new Date() });
  mockOrganizationId = org.id;
  mockAdmins = users.map((user) => user.id);
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

it("gives the last seat to exactly one of two simultaneous invitations", async () => {
  const invite = (email: string) => POST(new NextRequest("http://localhost/api/organizations/members/invite", {
    method: "POST", body: JSON.stringify({ email, role: "project_viewer", selectedProjects: [] }),
  }));
  const responses = await Promise.all([invite("c@example.test"), invite("d@example.test")]);
  const statuses = responses.map((r) => r.status);
  expect(statuses.sort()).toEqual([200, 403]);
  expect(await mockDatabase.select().from(schema.invitation)).toHaveLength(1);
});
