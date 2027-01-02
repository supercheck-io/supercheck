/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`). Proves who is reminded or told, and that it happens once.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq, sql } from "drizzle-orm";
import * as schema from "@/db/schema";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/invite/[token]/route";
import { logAuditEvent } from "./audit-logger";
import { sendInvitationReminders, sendJoinedNotes } from "./invitation-emails";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
// Real @react-email/render needs a dynamic import Jest cannot run.
jest.mock("@react-email/render", () => {
  const { renderToStaticMarkup } = jest.requireActual("react-dom/server");
  return { plainTextSelectors: [], render: async (el: React.ReactElement) => renderToStaticMarkup(el) };
});
const mockSend = jest.fn();
// The real accept route and the real audit logger, for one signed-in person.
let mockViewer = { id: "", email: "", token: "" };
let mockPolar = false;
jest.mock("@/utils/auth", () => ({ auth: { api: { getSession: jest.fn() } } }));
jest.mock("next/headers", () => ({ headers: jest.fn(async () => new Headers()) }));
jest.mock("@/lib/auth-context", () => ({ ...jest.requireActual("@/lib/auth-context"), requireUserAuthContext: jest.fn(async () => ({ userId: mockViewer.id })) }));
jest.mock("@/lib/session", () => ({ getCurrentUser: jest.fn(async () => mockViewer) }));
jest.mock("@/lib/session-cache", () => ({ getCachedAuthSession: jest.fn(async () => ({ session: { token: mockViewer.token }, user: mockViewer })) }));
jest.mock("@/lib/feature-flags", () => ({ ...jest.requireActual("@/lib/feature-flags"), isPolarEnabled: () => mockPolar }));
let mockConfigured = true;
jest.mock("@/lib/email-service", () => ({
  isEmailConfigured: () => mockConfigured,
  EmailService: { getInstance: () => ({ sendEmail: (options: unknown) => mockSend(options) }) },
}));

const name = `invite_emails_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const HOUR = 3_600_000;
const NOW = new Date();
const inHours = (hours: number) => new Date(NOW.getTime() + hours * HOUR);
const logs: string[] = [];
const queries: Array<{ query: string; params: unknown[] }> = [];

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 6, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema, logger: { logQuery: (query, params) => void queries.push({ query, params }) } });
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

beforeEach(async () => {
  await mockDatabase.delete(schema.invitation);
  await mockDatabase.delete(schema.auditLogs);
  await mockDatabase.delete(schema.lifecycleEmails);
  mockSend.mockReset().mockResolvedValue({ success: true });
  mockConfigured = true;
  mockPolar = false;
  logs.length = 0;
  for (const method of ["log", "error"] as const) jest.spyOn(console, method).mockImplementation((...args) => void logs.push(args.join(" ")));
});

const newUser = async (values: Partial<typeof schema.user.$inferInsert> = {}) =>
  (await mockDatabase.insert(schema.user).values({ name: "Priya", email: `${randomUUID()}@acme.io`, emailVerified: true, ...values }).returning())[0];

async function team(inviter: Partial<typeof schema.user.$inferInsert> = {}, org: Partial<typeof schema.organization.$inferInsert> = {}, role: "org_owner" | "org_admin" | "project_viewer" = "org_admin") {
  const [{ id: orgId }] = await mockDatabase.insert(schema.organization).values({ name: "Acme", createdAt: new Date(), ...org }).returning();
  const { id: inviterId, email: inviterEmail } = await newUser(inviter);
  await mockDatabase.insert(schema.member).values({ organizationId: orgId, userId: inviterId, role, createdAt: new Date() });
  return { orgId, inviterId, inviterEmail };
}
type Team = Awaited<ReturnType<typeof team>>;

const invite = async (at: Team, values: Partial<typeof schema.invitation.$inferInsert> = {}) =>
  (await mockDatabase.insert(schema.invitation).values({
    organizationId: at.orgId, inviterId: at.inviterId, email: `${randomUUID()}@new.io`, role: "project_viewer", status: "pending", expiresAt: inHours(47), selectedProjects: [], ...values,
  }).returning())[0];
const setInvite = (id: string, values: Partial<typeof schema.invitation.$inferInsert>) => mockDatabase.update(schema.invitation).set(values).where(eq(schema.invitation.id, id));
const recipients = () => mockSend.mock.calls.map(([options]) => options.to as string).sort();
const claims = () => mockDatabase.select().from(schema.lifecycleEmails);
const remind = (now = NOW) => sendInvitationReminders({ now });

async function accept(person: typeof schema.user.$inferSelect, invitationId: string) {
  const token = randomUUID();
  await client`INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at) VALUES (uuidv7(), ${token}, ${person.id}, now() + interval '1 day', now(), now())`;
  mockViewer = { id: person.id, email: person.email, token };
  return (await POST(new NextRequest(`http://localhost/api/invite/${invitationId}`, { method: "POST" }), { params: Promise.resolve({ token: invitationId }) })).status;
}

describe("reminder", () => {
  it("goes only to open invitations with one to two days left", async () => {
    const at = await team();
    const due = await invite(at);
    for (const hours of [-1, 23, 49]) await invite(at, { expiresAt: inHours(hours) });
    for (const status of ["accepted", "rejected", "cancelled"]) await invite(at, { status });
    expect(await remind()).toEqual({ sent: 1, skipped: 0, failed: 0, unknown: 0 });
    expect(recipients()).toEqual([due.email]);
    const [{ subject, html }] = mockSend.mock.calls[0];
    expect(subject).toBe("Reminder: Priya invited you to Acme on Supercheck");
    expect(html).toContain(`/invite/${due.id}`);
    // Self-hosted, so the plan has on-call.
    expect(html).toContain("put on call");
    expect(html).toContain(due.expiresAt.toUTCString().replace("GMT", "UTC"));
    await remind();
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it("skips an organization being deleted and an inviter who can no longer invite", async () => {
    await invite(await team({}, { deletionRequestedAt: NOW } as never));
    await invite(await team({}, {}, "project_viewer"));
    await invite(await team({ banned: true }));
    const gone = await team();
    await invite(gone);
    await mockDatabase.delete(schema.member).where(eq(schema.member.organizationId, gone.orgId));
    await remind();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("skips a platform administrator, who cannot accept", async () => {
    const person = await newUser({ role: "super_admin" });
    const { id } = await invite(await team(), { email: person.email });
    await remind();
    expect(mockSend).not.toHaveBeenCalled();
    expect(await accept(person, id)).toBe(400);
  });

  describe("with billing", () => {
    const paid = { subscriptionPlan: "pro" as const, subscriptionStatus: "active" as const, polarCustomerId: "c" };
    const trial = (at: Team, maxTeamMembers: number, hours = 24 * 5) =>
      mockDatabase.insert(schema.executionEntitlements).values({ organizationId: at.orgId, expiresAt: inHours(hours), maxTeamMembers });

    // The inviter holds one seat. The open invitation holds none of its own.
    it.each([
      ["a trial with one free seat", {}, 2, true],
      ["a trial without a free seat", {}, 1, false],
      ["an ended trial", {}, "ended", false],
      ["no plan or trial", {}, null, false],
      ["a paid plan", paid, null, true],
      ["an ended paid plan", { ...paid, subscriptionStatus: "canceled" as const, subscriptionEndsAt: inHours(-1) }, null, false],
    ] as const)("%s: reminds exactly when accepting works", async (_name, org, seats, allowed) => {
      mockPolar = true;
      const at = await team({}, { ...org, ...("polarCustomerId" in org ? { polarCustomerId: randomUUID() } : {}) });
      if (seats === "ended") await trial(at, 5, -1);
      else if (seats) await trial(at, seats);
      const person = await newUser();
      const { id } = await invite(at, { email: person.email });
      expect(await remind()).toMatchObject({ sent: allowed ? 1 : 0 });
      expect(await claims()).toHaveLength(allowed ? 1 : 0);
      expect(await accept(person, id)).toBe(allowed ? 200 : 402);
    });

    it("is not held up by many invitations that cannot be accepted", async () => {
      mockPolar = true;
      const blocked = await team();
      for (let i = 0; i < 51; i += 1) await invite(blocked, { expiresAt: inHours(30) });
      const open = await team();
      await trial(open, 2);
      const { email } = await invite(open);
      await remind();
      expect(recipients()).toEqual([email]);
    });
  });

  it("skips someone who is already a member", async () => {
    const at = await team();
    const { id, email } = await newUser();
    await mockDatabase.insert(schema.member).values({ organizationId: at.orgId, userId: id, role: "project_viewer", createdAt: new Date() });
    await invite(at, { email: email.toUpperCase() });
    await remind();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("names the projects that are left, and skips an invitation with none", async () => {
    const at = await team();
    const [left, deleted] = await mockDatabase.insert(schema.projects)
      .values([{ organizationId: at.orgId, name: "Storefront" }, { organizationId: at.orgId, name: "Gone", status: "deleted" as const }]).returning();
    await invite(at, { role: "project_editor", selectedProjects: [deleted.id] });
    const list = await invite(at, { role: "project_editor", selectedProjects: [left.id, deleted.id] });
    // Older invitations hold the list as JSON text.
    const text = await invite(at, { role: "project_admin", selectedProjects: JSON.stringify([left.id]) });
    await remind();
    expect(recipients()).toEqual([list.email, text.email].sort());
    for (const [{ html }] of mockSend.mock.calls) {
      expect(html).toContain("Storefront");
      expect(html).not.toContain("Gone");
    }
  });

  it("is sent once when two replicas run together", async () => {
    const at = await team();
    for (let i = 0; i < 5; i += 1) await invite(at);
    await Promise.all([remind(), remind(), remind()]);
    expect(mockSend).toHaveBeenCalledTimes(5);
    expect(new Set(recipients()).size).toBe(5);
  });

  it.each(["accepted", "rejected", "cancelled"])("is not sent when the invitation is %s while the run waits for it", async (status) => {
    const at = await team();
    const { id } = await invite(at);
    let running: Promise<unknown> | undefined;
    await mockDatabase.transaction(async (tx) => {
      // As accepting does: organization first, then the invitation.
      await tx.select().from(schema.organization).where(eq(schema.organization.id, at.orgId)).for("update");
      running = remind();
      await waitForLock();
      await tx.update(schema.invitation).set({ status }).where(eq(schema.invitation.id, id));
    });
    await running;
    expect(mockSend).not.toHaveBeenCalled();
    expect(await claims()).toHaveLength(0);
  });

  it("does not deadlock with the inviter's account being deleted", async () => {
    const at = await team();
    await invite(at);
    let running: Promise<unknown> | undefined;
    await mockDatabase.transaction(async (tx) => {
      await tx.select().from(schema.user).where(eq(schema.user.id, at.inviterId)).for("update");
      running = remind();
      await waitForLock();
      await tx.delete(schema.user).where(eq(schema.user.id, at.inviterId));
    });
    await running;
    expect(mockSend).not.toHaveBeenCalled();
    expect(logs.join("\n")).not.toContain("failed:");
  });

  it("is left out for a day after the invitation was sent again by hand", async () => {
    const at = await team();
    const resent = await invite(at);
    const other = await invite(at);
    await logAuditEvent({ userId: at.inviterId, organizationId: at.orgId, action: "invitation_resent", resource: "invitation", resourceId: resent.id, success: true });
    await remind();
    expect(recipients()).toEqual([other.email]);
    await mockDatabase.update(schema.auditLogs).set({ createdAt: inHours(-25) });
    await remind();
    expect(recipients()).toEqual([other.email, resent.email].sort());
  });

  it("is sent again only for a new expiry date", async () => {
    const at = await team();
    const { id } = await invite(at);
    await remind();
    await setInvite(id, { expiresAt: inHours(24 * 7) });
    await remind();
    expect(mockSend).toHaveBeenCalledTimes(1);
    await remind(inHours(24 * 5 + 1));
    await remind(inHours(24 * 5 + 2));
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  it("retries a send that certainly failed, three times at most, but never one that may have gone out", async () => {
    await invite(await team());
    mockSend.mockResolvedValue({ success: false, notDelivered: true });
    for (let i = 0; i < 5; i += 1) await remind();
    expect(mockSend).toHaveBeenCalledTimes(3);
    await mockDatabase.delete(schema.lifecycleEmails);
    mockSend.mockReset().mockRejectedValue(new Error("socket hang up"));
    expect(await remind()).toMatchObject({ unknown: 1 });
    await remind();
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it("stops at a mail server failure, and records an address that cannot get mail as skipped", async () => {
    const at = await team();
    await invite(at);
    await invite(at);
    mockSend.mockResolvedValueOnce({ success: false, notDelivered: true, serverFailed: true });
    expect(await remind()).toMatchObject({ failed: 1, sent: 0 });
    mockSend.mockResolvedValue({ success: true, skipped: true });
    expect(await remind()).toMatchObject({ skipped: 2 });
  });

  it("stops at a mail server failure also when that cannot be recorded", async () => {
    const at = await team();
    await invite(at);
    await invite(at);
    mockSend.mockResolvedValue({ success: false, notDelivered: true, serverFailed: true });
    const update = jest.spyOn(mockDatabase, "update").mockImplementationOnce(() => { throw new Error("database away"); });
    await remind();
    update.mockRestore();
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it("never logs the invitation link or an address", async () => {
    const { id, email } = await invite(await team());
    mockSend.mockResolvedValue({ success: false, notDelivered: true, serverFailed: true, error: `/invite/${id}` });
    await remind();
    mockSend.mockResolvedValue({ success: true });
    await remind();
    expect(logs.join("\n")).toContain("[INVITATION_EMAILS]");
    expect(logs.join("\n")).not.toMatch(new RegExp(`${id}|${email}`));
  });
});

/** Waits until another connection is blocked on a lock. */
async function waitForLock() {
  for (let i = 0; i < 100; i += 1) {
    const [{ count }] = await maintenance`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = ${name} AND wait_event_type = 'Lock'`;
    if (count > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("nothing waited for the lock");
}

describe("joined note", () => {
  async function join(at: Team, hoursAgo: number, person: string) {
    const { id, email } = await newUser({ name: person });
    const { id: invitationId } = await invite(at, { email, status: "accepted" });
    await mockDatabase.insert(schema.member).values({ organizationId: at.orgId, userId: id, role: "project_viewer", createdAt: new Date() });
    await mockDatabase.insert(schema.auditLogs).values({ userId: id, organizationId: at.orgId, action: "member_joined", details: { invitationId } as never, createdAt: inHours(-hoursAgo) });
    return { id, invitationId };
  }
  const tell = (now = NOW) => sendJoinedNotes({ now });

  it("ignores a join recorded for another organization", async () => {
    const { invitationId } = await join(await team(), 1, "Ada");
    const record = (organizationId: string) => mockDatabase.update(schema.auditLogs).set({ organizationId })
      .where(sql`${schema.auditLogs.details}->>'invitationId' = ${invitationId}`);
    const [own] = await mockDatabase.select({ id: schema.auditLogs.organizationId }).from(schema.auditLogs).where(sql`${schema.auditLogs.details}->>'invitationId' = ${invitationId}`);
    await record((await team()).orgId);
    await tell();
    expect(mockSend).not.toHaveBeenCalled();
    await record(own!.id!);
    expect(await tell()).toMatchObject({ sent: 1 });
  });

  it("tells the inviter once, in one email for people who joined close together", async () => {
    const at = await team();
    await join(at, 0.6, "Ada");
    await join(at, 0.1, "Grace");
    const other = await team();
    await join(other, 0.1, "Later");
    expect(await tell()).toMatchObject({ sent: 1 });
    expect(recipients()).toEqual([at.inviterEmail]);
    const [{ subject, html }] = mockSend.mock.calls[0];
    expect(subject).toBe("[Supercheck] 2 people joined Acme");
    expect(html).toMatch(/Ada[\s\S]*Grace/);
    await tell();
    expect(mockSend).toHaveBeenCalledTimes(1);
    await tell(inHours(0.5));
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockSend.mock.calls[1][0]).toMatchObject({ to: other.inviterEmail, subject: "[Supercheck] Later joined Acme" });
  });

  it("finds a join recorded by the accept route itself", async () => {
    const at = await team();
    const person = await newUser({ name: "Ada" });
    const { id } = await invite(at, { email: person.email });
    expect(await accept(person, id)).toBe(200);
    const [record] = await mockDatabase.select().from(schema.auditLogs).where(eq(schema.auditLogs.action, "member_joined"));
    expect(record).toMatchObject({ organizationId: at.orgId, userId: person.id, details: { invitationId: id } });
    expect(await tell(new Date(Date.now() + HOUR))).toMatchObject({ sent: 1 });
    expect(mockSend.mock.calls[0][0]).toMatchObject({ to: at.inviterEmail, subject: "[Supercheck] Ada joined Acme" });
    expect(mockSend.mock.calls[0][0].html).toContain(`/switch-organization?org=${at.orgId}&amp;tab=members`);
  });

  it("looks invitations up by their key, and ignores a record with a malformed id", async () => {
    const at = await team();
    await join(at, 1, "Ada");
    await mockDatabase.insert(schema.auditLogs).values(["nope", "", `${randomUUID()}x`, null].map((invitationId) => (
      { userId: at.inviterId, organizationId: at.orgId, action: "member_joined", details: { invitationId } as never, createdAt: inHours(-1) })));
    await client`INSERT INTO invitation (id, organization_id, email, role, status, expires_at, inviter_id)
      SELECT uuidv7(), ${at.orgId}, 'x' || n || '@new.io', 'project_viewer', 'cancelled', now(), ${at.inviterId} FROM generate_series(1, 2000) n`;
    await client`ANALYZE invitation`;
    queries.length = 0;
    expect(await tell()).toMatchObject({ sent: 1 });
    const lookup = queries.find(({ query }) => query.includes('from "audit_logs"'))!;
    const plan = await client.unsafe(`EXPLAIN ${lookup.query}`, lookup.params as never[]);
    expect(plan.map((row) => row["QUERY PLAN"]).join("\n")).toContain("invitation_pkey");
  });

  it("is sent once when two replicas run together", async () => {
    const at = await team();
    for (const person of ["A", "B", "C"]) await join(at, 1, person);
    await Promise.all([tell(), tell(), tell()]);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(await claims()).toHaveLength(3);
  });

  it("counts a person once who joined, left and joined again", async () => {
    const at = await team();
    const { id } = await join(at, 1, "Ada");
    const { id: again } = await invite(at, { status: "accepted" });
    await mockDatabase.insert(schema.auditLogs).values({ userId: id, organizationId: at.orgId, action: "member_joined", details: { invitationId: again } as never, createdAt: inHours(-0.5) });
    await tell();
    await tell();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0].subject).toBe("[Supercheck] Ada joined Acme");
    expect(await claims()).toHaveLength(2);
  });

  it("keeps organizations apart, and skips old joins, people who left and inviters who can no longer invite", async () => {
    const at = await team();
    await join(at, 25, "Old");
    const left = await join(at, 1, "Left");
    await mockDatabase.delete(schema.member).where(eq(schema.member.userId, left.id));
    await join(await team({}, {}, "project_viewer"), 1, "Demoted");
    await join(await team({}, { deletionRequestedAt: NOW } as never), 1, "Deleting");
    await tell();
    expect(mockSend).not.toHaveBeenCalled();
    const second = await team();
    // A record that names another organization's invitation is ignored.
    await mockDatabase.update(schema.auditLogs).set({ organizationId: second.orgId });
    await tell();
    expect(mockSend).not.toHaveBeenCalled();
  });
});

it("does nothing without mail settings", async () => {
  mockConfigured = false;
  await invite(await team());
  expect(await remind()).toBeNull();
  expect(await sendJoinedNotes()).toBeNull();
  expect(mockSend).not.toHaveBeenCalled();
  expect(await claims()).toHaveLength(0);
  expect(logs).toEqual([]);
});
