/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). Real migrations, real Postgres and real audit rows; only email is mocked.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
let mockEmailConfigured = true;
const mockSend = jest.fn();
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("next/headers", () => ({ headers: async () => new Headers() }));
jest.mock("@/lib/auth-context", () => ({ requireUserAuthContext: jest.fn() }));
jest.mock("@/lib/session-cache", () => ({ clearRequestCache: jest.fn(), getCachedAuthSession: jest.fn() }));
jest.mock("@/lib/logger/index", () => ({ createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }));
jest.mock("@/lib/email-service", () => ({
  isEmailConfigured: () => mockEmailConfigured,
  EmailService: { getInstance: () => ({ sendEmail: (...args: unknown[]) => mockSend(...args) }) },
}));
jest.mock("@/lib/email-renderer", () => ({
  renderOwnershipTransferEmail: async (p: { recipient: string; otherPersonName: string }) => ({ subject: p.recipient, html: p.otherPersonName, text: "t" }),
}));
let mockAdminId = "";
let mockBeforeUserDeletion: () => Promise<unknown> = async () => {};
jest.mock("@/lib/admin", () => ({ requireAdmin: jest.fn() }));
jest.mock("@/lib/session", () => ({ getCurrentUser: async () => ({ id: mockAdminId }) }));
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
jest.mock("@/lib/rbac/middleware", () => ({ isImpersonatedSession: async () => false }));
jest.mock("@/lib/session-security", () => ({ checkAdminRateLimit: async () => ({ allowed: true }) }));
jest.mock("@/lib/security/password-reset-cleanup", () => ({ revokeUserApiCredentials: jest.fn() }));
jest.mock("@/lib/user-avatar", () => ({ pruneAvatars: jest.fn() }));
// The route calls this after its first ownership check and before its transaction.
jest.mock("@/lib/deletion/organization", () => ({ soleMemberOrganizations: async () => { await mockBeforeUserDeletion(); return []; } }));
import { NextRequest } from "next/server";
import { DELETE as deleteUser } from "@/app/api/admin/users/[id]/route";
import { requireUserAuthContext } from "@/lib/auth-context";
import { leaveOrganization } from "./leave-organization";
import { sendOwnershipTransferEmails, transferOwnership } from "./transfer-ownership";

const name = `transfer_owner_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let organizationId: string;
let otherOrganizationId: string;
let owner: string;
let editor: string;
let viewer: string;
let outsider: string;
let projectId: string;
let otherProjectId: string;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot, env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" }, timeout: 90000,
  });
  client = postgres(target.toString(), { max: 8, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

const addUser = async (label: string) =>
  (await mockDatabase.insert(schema.user).values({ name: label, email: `${label.toLowerCase()}@example.com` }).returning())[0].id;

beforeEach(async () => {
  jest.clearAllMocks();
  mockEmailConfigured = true;
  mockSend.mockResolvedValue({ success: true, message: "" });
  await client`TRUNCATE organization, "user" CASCADE`;
  [owner, editor, viewer, outsider] = [await addUser("Owner"), await addUser("Editor"), await addUser("Viewer"), await addUser("Outsider")];
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Team", createdAt: new Date(), polarCustomerId: "cus_1", subscriptionStatus: "active" }).returning();
  const [other] = await mockDatabase.insert(schema.organization).values({ name: "Other", createdAt: new Date() }).returning();
  organizationId = org.id;
  otherOrganizationId = other.id;
  projectId = (await mockDatabase.insert(schema.projects).values({ organizationId, name: "Project" }).returning())[0].id;
  otherProjectId = (await mockDatabase.insert(schema.projects).values({ organizationId: otherOrganizationId, name: "Elsewhere" }).returning())[0].id;
  await mockDatabase.insert(schema.member).values([
    { userId: owner, organizationId, role: "org_owner", createdAt: new Date() },
    { userId: editor, organizationId, role: "project_editor", createdAt: new Date() },
    { userId: viewer, organizationId, role: "project_viewer", createdAt: new Date() },
    { userId: editor, organizationId: otherOrganizationId, role: "project_editor", createdAt: new Date() },
    { userId: outsider, organizationId: otherOrganizationId, role: "org_owner", createdAt: new Date() },
  ]);
  await mockDatabase.insert(schema.projectMembers).values([
    { userId: editor, projectId, role: "project_editor" },
    { userId: editor, projectId: otherProjectId, role: "project_editor" },
  ]);
});

const roles = async (org = organizationId) =>
  Object.fromEntries((await mockDatabase.select().from(schema.member).where(eq(schema.member.organizationId, org))).map((m) => [m.userId, m.role]));
const audits = () => mockDatabase.select().from(schema.auditLogs).where(eq(schema.auditLogs.action, "organization_ownership_transferred"));
const transfer = (to = editor, by = owner) => transferOwnership({ organizationId, actorUserId: by, newOwnerUserId: to });

it("swaps the two roles, drops the new owner's project assignments here only, and records it", async () => {
  await expect(transfer()).resolves.toEqual({
    organizationName: "Team",
    previousOwner: { name: "Owner", email: "owner@example.com" },
    newOwner: { name: "Editor", email: "editor@example.com" },
  });
  expect(await roles()).toEqual({ [owner]: "org_admin", [editor]: "org_owner", [viewer]: "project_viewer" });
  expect(await roles(otherOrganizationId)).toEqual({ [editor]: "project_editor", [outsider]: "org_owner" });
  expect(await mockDatabase.select().from(schema.projectMembers)).toMatchObject([{ userId: editor, projectId: otherProjectId }]);
  const [row, ...rest] = await audits();
  expect(rest).toHaveLength(0);
  expect(row).toMatchObject({ userId: owner, organizationId });
  expect(JSON.stringify(row.details)).toContain("project_editor");
  // The subscription belongs to the organization and is not touched.
  expect((await mockDatabase.select().from(schema.organization).where(eq(schema.organization.id, organizationId)))[0]).toMatchObject({ polarCustomerId: "cus_1", subscriptionStatus: "active" });
});

it("lets the new owner hand it back and the previous owner leave", async () => {
  await transfer();
  await expect(transfer(viewer, owner)).rejects.toMatchObject({ status: 403 });
  await transfer(owner, editor);
  expect(await roles()).toMatchObject({ [owner]: "org_owner", [editor]: "org_admin" });
  jest.mocked(requireUserAuthContext).mockResolvedValue({ userId: editor, organizationId, projectId: null, isCliAuth: false });
  await leaveOrganization(organizationId);
  expect(await roles()).toEqual({ [owner]: "org_owner", [viewer]: "project_viewer" });
});

it.each([
  ["a non-owner", () => transfer(viewer, editor), 403],
  ["an owner of another organization", () => transfer(viewer, outsider), 403],
  ["someone who is not a member", () => transfer(outsider), 404],
  ["an unknown user", () => transfer(randomUUID()), 404],
  ["the owner themselves", () => transfer(owner), 400],
])("refuses %s and changes nothing", async (_label, run, status) => {
  const before = await roles();
  await expect(run()).rejects.toMatchObject({ status });
  expect(await roles()).toEqual(before);
  expect(await audits()).toHaveLength(0);
});

it("refuses a suspended member and a platform administrator, and accepts one whose suspension is over", async () => {
  const set = (values: Partial<typeof schema.user.$inferInsert>) => mockDatabase.update(schema.user).set(values).where(eq(schema.user.id, editor));
  await set({ banned: true, banExpires: null });
  await expect(transfer()).rejects.toMatchObject({ status: 409 });
  await set({ banned: false, role: "super_admin" });
  await expect(transfer()).rejects.toMatchObject({ status: 409 });
  expect(await roles()).toMatchObject({ [owner]: "org_owner", [editor]: "project_editor" });
  await set({ role: "project_viewer", banned: true, banExpires: new Date(Date.now() - 1000) });
  await transfer();
  expect(await roles()).toMatchObject({ [editor]: "org_owner" });
});

describe("a member who owns another organization", () => {
  const refused = { status: 409, message: expect.stringContaining("already owns another organization") };

  it("is refused, because an account can open only one organization it owns", async () => {
    await mockDatabase.insert(schema.member).values({ userId: outsider, organizationId, role: "org_admin", createdAt: new Date() });
    await expect(transfer(outsider)).rejects.toMatchObject(refused);
    expect(await roles()).toMatchObject({ [owner]: "org_owner", [outsider]: "org_admin" });
    expect(await audits()).toHaveLength(0);
  });

  it("gets only one of two organizations handed over at the same moment", async () => {
    const both = await Promise.allSettled([
      transfer(editor),
      transferOwnership({ organizationId: otherOrganizationId, actorUserId: outsider, newOwnerUserId: editor }),
    ]);
    expect(both.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(both.find((result) => result.status === "rejected")).toMatchObject({ reason: refused });
    const owned = await mockDatabase.select().from(schema.member).where(and(eq(schema.member.userId, editor), eq(schema.member.role, "org_owner")));
    expect(owned).toHaveLength(1);
  });
});

it("refuses while the organization is pending deletion", async () => {
  await mockDatabase.update(schema.organization).set({ deletionRequestedAt: new Date(), deletionPurgeAfter: new Date(Date.now() + 86400000) }).where(eq(schema.organization.id, organizationId));
  await expect(transfer()).rejects.toMatchObject({ name: expect.any(String), message: expect.stringMatching(/delet/i) });
  expect(await roles()).toMatchObject({ [owner]: "org_owner" });
});

it("rolls everything back when the audit row cannot be written", async () => {
  await client.unsafe(`ALTER TABLE audit_logs ADD CONSTRAINT no_transfer CHECK (action <> 'organization_ownership_transferred') NOT VALID`);
  try {
    await expect(transfer()).rejects.toThrow();
  } finally {
    await client.unsafe(`ALTER TABLE audit_logs DROP CONSTRAINT no_transfer`);
  }
  expect(await roles()).toMatchObject({ [owner]: "org_owner", [editor]: "project_editor" });
  expect(await mockDatabase.select().from(schema.projectMembers).where(eq(schema.projectMembers.projectId, projectId))).toHaveLength(1);
});

it("lets exactly one of two simultaneous transfers win", async () => {
  for (let round = 0; round < 5; round++) {
    await mockDatabase.update(schema.member).set({ role: "org_admin" }).where(eq(schema.member.organizationId, organizationId));
    await mockDatabase.update(schema.member).set({ role: "org_owner" }).where(and(eq(schema.member.userId, owner), eq(schema.member.organizationId, organizationId)));
    const results = await Promise.allSettled([transfer(editor), transfer(viewer)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { status: 403 } });
    expect(Object.values(await roles()).filter((role) => role === "org_owner")).toHaveLength(1);
  }
});

it("never leaves the organization without an owner when the target leaves at the same moment", async () => {
  for (let round = 0; round < 5; round++) {
    await client`DELETE FROM member WHERE organization_id = ${organizationId}`;
    await mockDatabase.insert(schema.member).values([
      { userId: owner, organizationId, role: "org_owner", createdAt: new Date() },
      { userId: editor, organizationId, role: "project_editor", createdAt: new Date() },
    ]);
    jest.mocked(requireUserAuthContext).mockResolvedValue({ userId: editor, organizationId, projectId: null, isCliAuth: false });
    const results = await Promise.allSettled([transfer(), leaveOrganization(organizationId)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    // A deadlock would surface as a database error instead of one of our own refusals.
    expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ status: expect.any(Number) });
    expect(Object.values(await roles()).filter((role) => role === "org_owner")).toHaveLength(1);
  }
});

describe("when an administrator deletes the new owner's account at the same moment", () => {
  const remove = () => deleteUser(new NextRequest(`http://localhost/api/admin/users/${editor}`, { method: "DELETE" }), { params: Promise.resolve({ id: editor }) });
  beforeEach(() => { mockAdminId = outsider; mockBeforeUserDeletion = async () => {}; });

  it("keeps the account when the transfer lands after the first ownership check", async () => {
    mockBeforeUserDeletion = () => transfer();
    const response = await remove();
    expect(response.status).toBe(409);
    expect(await roles()).toMatchObject({ [editor]: "org_owner" });
  });

  it("refuses the transfer when the account is already gone", async () => {
    expect((await remove()).status).toBe(200);
    await expect(transfer()).rejects.toMatchObject({ status: 404 });
    expect(await roles()).toMatchObject({ [owner]: "org_owner" });
  });

  it("lets exactly one of the two win", async () => {
    for (let round = 0; round < 5; round++) {
      await client`DELETE FROM member WHERE organization_id = ${organizationId}`;
      editor = await addUser(`Editor${round}`);
      await mockDatabase.insert(schema.member).values([
        { userId: owner, organizationId, role: "org_owner", createdAt: new Date() },
        { userId: editor, organizationId, role: "project_editor", createdAt: new Date() },
      ]);
      const [transferred, removed] = await Promise.allSettled([transfer(), remove()]);
      const status = (removed as PromiseFulfilledResult<Response>).value.status;
      if (transferred.status === "fulfilled") expect(status).toBe(409);
      else {
        expect(status).toBe(200);
        expect(transferred.reason).toMatchObject({ status: 404 });
      }
      expect(Object.values(await roles()).filter((role) => role === "org_owner")).toHaveLength(1);
    }
  });
});

describe("emails", () => {
  const done = { organizationName: "Team", previousOwner: { name: "Ada", email: "ada@example.com" }, newOwner: { name: "Grace", email: "grace@example.com" } };

  it("tells each person about the other", async () => {
    await sendOwnershipTransferEmails(done);
    expect(mockSend.mock.calls.map(([mail]) => [mail.to, mail.subject, mail.html])).toEqual([
      ["grace@example.com", "new_owner", "Ada"],
      ["ada@example.com", "previous_owner", "Grace"],
    ]);
  });

  it("still tries the second person when the first fails, and never throws", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    mockSend.mockRejectedValueOnce(new Error("smtp down")).mockResolvedValueOnce({ success: false, message: "" });
    await expect(sendOwnershipTransferEmails(done)).resolves.toBeUndefined();
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(2);
    log.mockRestore();
  });

  it("sends nothing without a mail server", async () => {
    mockEmailConfigured = false;
    await sendOwnershipTransferEmails(done);
    expect(mockSend).not.toHaveBeenCalled();
  });
});
