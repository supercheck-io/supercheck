/** @jest-environment node */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";
let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
jest.mock("@/lib/auth-context", () => ({ requireUserAuthContext: jest.fn() }));
jest.mock("@/lib/session-cache", () => ({ clearRequestCache: jest.fn() }));
jest.mock("next/headers", () => ({ headers: async () => new Headers() }));
jest.mock("@/lib/logger/index", () => ({ createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }));
// Audit persistence is intentionally real; a database failure must abort the leave transaction.
import { leaveOrganization } from "./leave-organization";
import { requireUserAuthContext } from "@/lib/auth-context";
import { clearRequestCache } from "@/lib/session-cache";
import { logAuditEvent } from "@/lib/audit-logger";
const name = `leave_org_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let userId: string;
let organizationId: string;
let otherOrganizationId: string;
let projectId: string;
beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required for disposable database");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL); target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot, env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" }, timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);
afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});
beforeEach(async () => {
  jest.clearAllMocks();
  await client`TRUNCATE organization, "user" CASCADE`;
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Team", createdAt: new Date() }).returning();
  const [other] = await mockDatabase.insert(schema.organization).values({ name: "Personal", createdAt: new Date() }).returning();
  organizationId = org.id; otherOrganizationId = other.id;
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId, name: "Project" }).returning(); projectId = project.id;
  const [user] = await mockDatabase.insert(schema.user).values({ name: "Member", email: `${randomUUID()}@example.com` }).returning(); userId = user.id;
  await mockDatabase.insert(schema.member).values([
    { userId, organizationId, role: "project_editor", createdAt: new Date() },
    { userId, organizationId: otherOrganizationId, role: "org_owner", createdAt: new Date() },
  ]);
  await mockDatabase.insert(schema.projectMembers).values({ userId, projectId, role: "project_editor" });
  await mockDatabase.insert(schema.session).values([
    { userId, createdAt: new Date(), updatedAt: new Date(), token: "active", expiresAt: new Date(Date.now() + 60000), activeOrganizationId: organizationId, activeProjectId: projectId },
    { userId, createdAt: new Date(), updatedAt: new Date(), token: "legacy", expiresAt: new Date(Date.now() + 60000), activeProjectId: projectId },
    { userId, createdAt: new Date(), updatedAt: new Date(), token: "other", expiresAt: new Date(Date.now() + 60000), activeOrganizationId: otherOrganizationId },
  ]);
  jest.mocked(requireUserAuthContext).mockResolvedValue({ userId, organizationId, projectId: null, isCliAuth: false });
});
it("commits the real audit row and clears all affected sessions while preserving other memberships", async () => {
  await leaveOrganization(organizationId);
  expect(await mockDatabase.select().from(schema.projectMembers)).toHaveLength(0);
  expect(await mockDatabase.select().from(schema.member)).toMatchObject([{ organizationId: otherOrganizationId }]);
  const sessions = await mockDatabase.select().from(schema.session);
  expect(sessions.filter(s => s.token !== "other")).toEqual(expect.arrayContaining([
    expect.objectContaining({ token: "active", activeOrganizationId: null, activeProjectId: null }),
    expect.objectContaining({ token: "legacy", activeOrganizationId: null, activeProjectId: null }),
  ]));
  expect(sessions.find(s => s.token === "other")?.activeOrganizationId).toBe(otherOrganizationId);
  expect(await mockDatabase.select().from(schema.auditLogs)).toEqual(expect.arrayContaining([expect.objectContaining({ action: "member_left", userId, organizationId })]));
});
it("deletes the leaver's CLI tokens of this organization and keeps those of their other organizations", async () => {
  const [personal] = await mockDatabase.insert(schema.projects).values({ organizationId: otherOrganizationId, name: "Personal" }).returning();
  const dates = { createdAt: new Date(), updatedAt: new Date() };
  await mockDatabase.insert(schema.apikey).values([
    { name: "team", key: "team", referenceId: userId, projectId, ...dates },
    { name: "personal", key: "personal", referenceId: userId, projectId: personal.id, ...dates },
  ]);
  await leaveOrganization(organizationId);
  expect(await mockDatabase.select({ name: schema.apikey.name, enabled: schema.apikey.enabled }).from(schema.apikey)).toEqual([{ name: "personal", enabled: true }]);
});
it("disconnects the leaver's AI apps from this organization, and keeps those of their other organizations", async () => {
  const [personal] = await mockDatabase.insert(schema.projects).values({ organizationId: otherOrganizationId, name: "Personal" }).returning();
  const clientId = "agent";
  await mockDatabase.insert(schema.oauthClient).values({ clientId, redirectUris: ["http://127.0.0.1/callback"] });
  for (const referenceId of [projectId, personal.id]) {
    const grant = { clientId, userId, referenceId, scopes: ["mcp:read"], createdAt: new Date() };
    const expiresAt = new Date(Date.now() + 86_400_000);
    await mockDatabase.insert(schema.oauthConsent).values({ ...grant, updatedAt: new Date() });
    const [refresh] = await mockDatabase.insert(schema.oauthRefreshToken).values({ ...grant, token: randomUUID(), expiresAt }).returning();
    await mockDatabase.insert(schema.oauthAccessToken).values({ ...grant, token: randomUUID(), refreshId: refresh.id, expiresAt });
  }
  await leaveOrganization(organizationId);
  for (const table of [schema.oauthConsent, schema.oauthRefreshToken, schema.oauthAccessToken]) {
    expect(await mockDatabase.select({ projectId: table.referenceId }).from(table)).toEqual([{ projectId: personal.id }]);
  }
});
it("tells whoever takes over their shift for a project, and not the person who leaves", async () => {
  const [stays, takes] = await mockDatabase.insert(schema.user).values(["Stays", "Takes"].map((name) => ({ name, email: `${randomUUID()}@example.com` }))).returning();
  const [second] = await mockDatabase.insert(schema.projects).values({ organizationId, name: "Second" }).returning();
  await mockDatabase.insert(schema.member).values([stays, takes].map((user) => ({ userId: user.id, organizationId, role: "project_editor" as const, createdAt: new Date() })));
  await mockDatabase.insert(schema.projectMembers).values([{ userId: stays.id, projectId: second.id, role: "project_editor" }, { userId: takes.id, projectId, role: "project_editor" }]);
  const [schedule] = await mockDatabase.insert(schema.onCallSchedules).values({
    organizationId, name: "Primary", timezone: "UTC", rotation: "weekly", handoffTime: "00:00", anchorDate: new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10), announcedUserId: stays.id,
  }).returning();
  // The first one has the shift, the others only where that person cannot be paged.
  await mockDatabase.insert(schema.onCallScheduleMembers).values([stays.id, userId, takes.id].map((id, position) => ({ scheduleId: schedule.id, userId: id, position })));
  await mockDatabase.insert(schema.escalationPolicies).values([projectId, second.id].map((id) => ({ organizationId, projectId: id, name: "Policy", steps: [{ targetType: "schedule" as const, targetId: schedule.id, waitMinutes: 5 }] })));
  await leaveOrganization(organizationId);
  expect(await mockDatabase.select().from(schema.onCallDeliveries)).toMatchObject([{ kind: "shift", userId: takes.id, projectId, status: "pending" }]);
});
it("rolls back membership, assignments and session context when the real audit insert fails", async () => {
  await client.unsafe(`CREATE FUNCTION reject_leave_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$`);
  await client.unsafe(`CREATE TRIGGER reject_leave_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION reject_leave_audit()`);
  try {
    await expect(leaveOrganization(organizationId)).rejects.toThrow();
    expect(await mockDatabase.select().from(schema.member).where(eq(schema.member.organizationId, organizationId))).toHaveLength(1);
    expect(await mockDatabase.select().from(schema.projectMembers)).toHaveLength(1);
    expect((await mockDatabase.select().from(schema.session).where(eq(schema.session.token, "active")))[0].activeOrganizationId).toBe(organizationId);
    expect(clearRequestCache).not.toHaveBeenCalled();
    // Existing callers still use best-effort audit behavior by default.
    await expect(logAuditEvent({ userId, organizationId, action: "test", resource: "member", success: true })).resolves.toBeUndefined();
  } finally {
    await client.unsafe(`DROP TRIGGER reject_leave_audit ON audit_logs`);
    await client.unsafe(`DROP FUNCTION reject_leave_audit()`);
  }
});
