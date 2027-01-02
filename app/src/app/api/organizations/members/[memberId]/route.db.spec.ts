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
let mockBearer = "";
jest.mock("next/headers", () => ({ headers: async () => new Headers({ authorization: `Bearer ${mockBearer}` }) }));
let mockPolar = false;
jest.mock("@/lib/feature-flags", () => ({ ...jest.requireActual("@/lib/feature-flags"), isPolarEnabled: () => mockPolar }));
jest.mock("@/lib/session-cache", () => ({ getCachedAuthSession: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/security/same-origin", () => ({ ...jest.requireActual("@/lib/security/same-origin"), requireSessionSameOrigin: () => null }));
jest.mock("@/lib/logger/index", () => ({ createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }) }));
import { lockAccessForKeyIssuance, issueCliApiKey, issueCliApiKeyAtomically, lockParentKeyShared } from "@/lib/auth/cli-key-service";
import { requireUserAuthContext } from "@/lib/auth-context";
import { DELETE as leaveProject, PUT as setProjectRole } from "@/app/api/projects/[id]/members/route";
import { onCallTick } from "@/lib/on-call/engine";
import { GET as preview } from "./on-call/route";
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

it("keeps a lower role set for a project when an admin only adds another project", async () => {
  // Set through the public API: PUT /api/projects/{id}/members. The member dialog then sends the unchanged organization role.
  const lowered = await setProjectRole(
    new NextRequest(`http://localhost/api/projects/${first}/members`, { method: "PUT", body: JSON.stringify({ userId: memberId, role: "project_viewer" }) }),
    { params: Promise.resolve({ id: first }) },
  );
  expect(lowered.status).toBe(200);
  expect((await assignments())[first]).toBe("project_viewer");
  expect(await change("project_admin", [first, second])).toBe(200);
  expect(await assignments()).toMatchObject({ [first]: "project_viewer", [second]: "project_admin" });
});

it("keeps a lower role when the project id is sent in upper case", async () => {
  await mockDatabase.update(schema.projectMembers).set({ role: "project_viewer" }).where(eq(schema.projectMembers.projectId, first));
  expect(await change("project_admin", [first.toUpperCase()])).toBe(200);
  expect((await assignments())[first]).toBe("project_viewer");
});

it("gives a demoted organization admin the chosen role in projects they created", async () => {
  // Creating a project adds its creator as project editor, whatever their organization role.
  await mockDatabase.update(schema.member).set({ role: "org_admin" }).where(eq(schema.member.userId, memberId));
  await mockDatabase.update(schema.projectMembers).set({ role: "project_editor" }).where(eq(schema.projectMembers.userId, memberId));
  expect(await change("project_admin", [first])).toBe(200);
  expect(await assignments()).toEqual({ [first]: "project_admin", [deleted]: "project_editor" });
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

  it("refuses an admin who is suspended before the change is written", async () => {
    await signInAs("org_admin");
    const { userId } = await jest.mocked(requireUserAuthContext)();
    const before = [await memberships(), await assignments()];
    let request!: Promise<number>;
    let waiting = 0;
    await client.begin(async (tx) => {
      await tx`UPDATE "user" SET banned = true WHERE id = ${userId}`;
      let answered = false;
      request = act().finally(() => { answered = true; });
      while (!waiting && !answered) [{ waiting }] = await client<[{ waiting: number }]>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    });
    expect(await request).toBe(403);
    expect([await memberships(), await assignments()]).toEqual(before);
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

describe("a member on call", () => {
  let owner: string;
  let other: string;
  let shiftEnds: Date;
  /** Weekly, with the first of `people` on call for four more days. */
  const schedule = async (name: string, people: string[], usedBy: string[], org = organizationId) => {
    const day = new Date();
    day.setUTCHours(0, 0, 0, 0);
    const [row] = await mockDatabase.insert(schema.onCallSchedules).values({
      organizationId: org, name, timezone: "UTC", rotation: "weekly", handoffTime: "00:00",
      anchorDate: new Date(day.getTime() - 3 * 86_400_000).toISOString().slice(0, 10), nextCheckAt: new Date(Date.now() + 3_600_000),
    }).returning();
    shiftEnds = new Date(day.getTime() + 4 * 86_400_000);
    await mockDatabase.insert(schema.onCallScheduleMembers).values(people.map((userId, position) => ({ scheduleId: row.id, userId, position })));
    for (const projectId of usedBy) {
      await mockDatabase.insert(schema.escalationPolicies).values({ organizationId: org, projectId, name: `${name} policy`, steps: [{ targetType: "schedule", targetId: row.id, waitMinutes: 5 }] });
    }
    return row.id;
  };
  const notices = async () => (await mockDatabase.select().from(schema.onCallDeliveries)).map(({ kind, userId, method, scheduleId, shiftEndsAt }) => ({ kind, userId, method, scheduleId, shiftEndsAt }));
  /** Without an end: their access ended, not a shift. */
  const removedNotice = (scheduleId: string, userId = memberId) => ({ kind: "removed", userId, method: "email", scheduleId, shiftEndsAt: null });
  const ask = async (query = "", id = memberId) => {
    const response = await preview(new NextRequest(`http://localhost/api/organizations/members/${id}/on-call?${query}`), { params: Promise.resolve({ memberId: id }) });
    return { status: response.status, offCall: (await response.json()).offCall };
  };
  const save = async (role: string, selectedProjects: string[] = [], id = memberId) =>
    (await (await PUT(new NextRequest(`http://localhost/api/organizations/members/${id}`, { method: "PUT", body: JSON.stringify({ role, selectedProjects }) }), { params: Promise.resolve({ memberId: id }) })).json()).data.offCall;
  /** Due at once, so the timer tells whoever takes over. */
  const dueNow = async (id: string) => (await mockDatabase.select().from(schema.onCallSchedules).where(eq(schema.onCallSchedules.id, id)))[0].nextCheckAt.getTime() <= Date.now() + 1000;

  beforeEach(async () => {
    owner = (await mockDatabase.select().from(schema.user).where(eq(schema.user.email, "owner@example.com")))[0].id;
    other = (await mockDatabase.insert(schema.user).values({ name: "Other", email: "other@example.com" }).returning())[0].id;
    await mockDatabase.insert(schema.member).values({ userId: other, organizationId, role: "project_editor", createdAt: new Date() });
    await mockDatabase.insert(schema.projectMembers).values({ userId: other, projectId: first, role: "project_editor" });
  });

  it.each<[string, string, () => Promise<unknown>]>([
    ["is made a viewer", "role=project_viewer", () => change("project_viewer")],
    ["loses the project", "role=project_admin&project=SECOND", () => change("project_admin", [second])],
    ["is removed from the organization", "", () => remove()],
  ])("is named in the warning, told once and replaced when they are on shift and %s", async (_name, query, act) => {
    const id = await schedule("Primary", [memberId, other], [first]);
    expect(await ask(query.replace("SECOND", second))).toEqual({ status: 200, offCall: [{ id, name: "Primary", projects: ["First"], nobodyLeft: [] }] });
    expect(await notices()).toEqual([]);
    expect(await act()).toBe(200);
    expect(await notices()).toEqual([removedNotice(id)]);
    expect(await dueNow(id)).toBe(true);
    await act();
    expect(await notices()).toHaveLength(1);
  });

  it.each<[string, (init: { url: string; params: { params: Promise<{ id: string }> } }) => Promise<Response>]>([
    ["their role in the project is lowered", ({ url, params }) => setProjectRole(new NextRequest(url, { method: "PUT", body: JSON.stringify({ userId: memberId, role: "project_viewer" }) }), params)],
    ["they are taken out of the project", ({ url, params }) => leaveProject(new NextRequest(`${url}?userId=${memberId}`, { method: "DELETE" }), params)],
  ])("is told when %s", async (_name, act) => {
    const id = await schedule("Primary", [memberId, other], [first]);
    expect((await act({ url: `http://localhost/api/projects/${first}/members`, params: { params: Promise.resolve({ id: first }) } })).status).toBe(200);
    expect(await notices()).toEqual([removedNotice(id)]);
  });

  it("says nobody is left when the others on the schedule cannot be paged for the project", async () => {
    const id = await schedule("Primary", [memberId, other], [first, second]);
    await mockDatabase.insert(schema.projectMembers).values({ userId: memberId, projectId: second, role: "project_admin" });
    const lost = [{ id, name: "Primary", projects: ["First", "Second"], nobodyLeft: [{ project: "Second", coveredUntil: null }] }];
    expect((await ask("role=project_viewer")).offCall).toEqual(lost);
    expect(await save("project_viewer")).toEqual(lost);
  });

  it("warns about the one project they stop covering, without a notice while they stay on call for another", async () => {
    const id = await schedule("Primary", [memberId], [first, second]);
    await mockDatabase.insert(schema.projectMembers).values({ userId: memberId, projectId: second, role: "project_admin" });
    expect(await save("project_admin", [second])).toEqual([{ id, name: "Primary", projects: ["First"], nobodyLeft: [{ project: "First", coveredUntil: null }] }]);
    expect(await notices()).toEqual([]);
  });

  it("warns without a notice when it is not their shift", async () => {
    const id = await schedule("Primary", [other, memberId], [first]);
    expect(await save("project_viewer")).toEqual([{ id, name: "Primary", projects: ["First"], nobodyLeft: [] }]);
    expect(await notices()).toEqual([]);
  });

  it("counts cover they gave someone", async () => {
    const id = await schedule("Primary", [other], [first]);
    await mockDatabase.insert(schema.onCallOverrides).values({ scheduleId: id, userId: memberId, startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 3_600_000) });
    expect(await save("project_viewer")).toEqual([{ id, name: "Primary", projects: ["First"], nobodyLeft: [] }]);
    expect(await notices()).toMatchObject([{ kind: "removed", userId: memberId }]);
  });

  it.each<[string, string, () => Promise<unknown>]>([
    ["a lower role that can still be on call", "role=project_editor&project=FIRST", () => save("project_editor", [first])],
    ["a role for every project", "role=org_admin", () => save("org_admin")],
  ])("stays on call without a word with %s", async (_name, query, act) => {
    const id = await schedule("Primary", [memberId], [first]);
    await mockDatabase.update(schema.onCallSchedules).set({ nextCheckAt: new Date() });
    await onCallTick();
    const told = await notices();
    expect(told).toEqual([expect.objectContaining({ kind: "shift", userId: memberId, scheduleId: id })]);
    expect((await ask(query.replace("FIRST", first))).offCall).toEqual([]);
    expect(await act()).toEqual([]);
    // The timer looks again, and has nothing new to say.
    await onCallTick();
    expect(await notices()).toEqual(told);
  });

  it("says nothing about a person on no schedule, or on one that pages nobody", async () => {
    await schedule("Primary", [other], [first]);
    await schedule("Not used", [memberId], []);
    expect((await ask("role=project_viewer")).offCall).toEqual([]);
    expect(await save("project_viewer")).toEqual([]);
    expect(await notices()).toEqual([]);
  });

  it("sends nothing to someone who takes themselves out of a project", async () => {
    const id = await schedule("Primary", [memberId, other], [first]);
    await mockDatabase.update(schema.member).set({ role: "project_admin" }).where(eq(schema.member.userId, memberId));
    await mockDatabase.update(schema.projectMembers).set({ role: "project_admin" }).where(eq(schema.projectMembers.userId, memberId));
    jest.mocked(requireUserAuthContext).mockResolvedValue({ userId: memberId, organizationId, projectId: null, isCliAuth: false });
    const response = await leaveProject(new NextRequest(`http://localhost/api/projects/${first}/members?userId=${memberId}`, { method: "DELETE" }), { params: Promise.resolve({ id: first }) });
    expect(response.status).toBe(200);
    expect(await notices()).toEqual([]);
    expect(await dueNow(id)).toBe(true);
  });

  it("finds that nobody is left when two people lose access at the same time", async () => {
    const id = await schedule("Primary", [memberId, other], [first]);
    const results = await Promise.all([save("project_viewer"), save("project_viewer", [], other)]);
    expect(results.map((lost) => lost[0].nobodyLeft.length).sort()).toEqual([0, 1]);
    expect((await notices()).filter((notice) => notice.userId === memberId)).toEqual([removedNotice(id)]);
  });

  it("tells who takes over a project once when the person stays on call for another", async () => {
    const [third] = await mockDatabase.insert(schema.projects).values({ organizationId, name: "Third" }).returning();
    const id = await schedule("Primary", [memberId, other], [first, second, third.id]);
    await mockDatabase.insert(schema.projectMembers).values([
      { userId: memberId, projectId: second, role: "project_admin" }, { userId: memberId, projectId: third.id, role: "project_admin" },
      { userId: other, projectId: third.id, role: "project_editor" },
    ]);
    expect(await save("project_admin", [second])).toMatchObject([{ projects: ["First", "Third"], nobodyLeft: [] }]);
    expect(await notices()).toEqual([{ kind: "shift", userId: other, method: "email", scheduleId: id, shiftEndsAt: shiftEnds }]);
    // With that gone too, the timer finds a new person for the whole schedule and tells them.
    await save("project_viewer");
    expect((await notices()).filter((notice) => notice.userId === other)).toHaveLength(1);
  });

  it("sends the email about lost access after many changes to their shifts", async () => {
    const id = await schedule("Primary", [memberId, other], [first]);
    await mockDatabase.insert(schema.onCallDeliveries).values([1, 2, 3].map((minutes) => ({
      organizationId, projectId: first, scheduleId: id, userId: memberId, method: "email" as const, kind: "removed" as const, status: "sent" as const,
      shiftStartsAt: new Date(), shiftEndsAt: shiftEnds, createdAt: new Date(Date.now() - minutes * 60_000),
    })));
    await save("project_viewer");
    expect(await notices()).toContainEqual(removedNotice(id));
  });

  it("sends the email about lost access when earlier ones were cancelled before they went out", async () => {
    const id = await schedule("Primary", [memberId, other], [first]);
    await mockDatabase.insert(schema.onCallDeliveries).values([1, 2, 3].map((minutes) => ({
      organizationId, projectId: first, scheduleId: id, userId: memberId, method: "email" as const, kind: "removed" as const, status: "cancelled" as const, createdAt: new Date(Date.now() - minutes * 60_000),
    })));
    await save("project_viewer");
    expect((await mockDatabase.select().from(schema.onCallDeliveries)).filter((row) => row.kind === "removed" && row.status === "pending").map((row) => row.userId)).toEqual([memberId]);
  });

  it("drops what was still to be said about their shifts, and nobody else's", async () => {
    const id = await schedule("Primary", [memberId, other], [first]);
    const row = { organizationId, projectId: first, scheduleId: id, method: "email" as const };
    await mockDatabase.insert(schema.onCallDeliveries).values([{ ...row, userId: memberId, kind: "upcoming" }, { ...row, userId: memberId, kind: "removed", shiftStartsAt: new Date(), shiftEndsAt: shiftEnds }, { ...row, userId: other, kind: "upcoming" }]);
    await save("project_viewer");
    const rows = await mockDatabase.select().from(schema.onCallDeliveries);
    expect(rows.filter((one) => one.status === "pending").map((one) => [one.kind, one.userId, one.shiftEndsAt])).toEqual(expect.arrayContaining([["upcoming", other, null], ["removed", memberId, null]]));
    expect(rows.filter((one) => one.status === "cancelled").map((one) => one.userId)).toEqual([memberId, memberId]);
  });

  it("says until when someone else's cover lasts when nobody is left after it", async () => {
    const id = await schedule("Primary", [memberId], [first]);
    const endsAt = new Date(Date.now() + 7_200_000);
    await mockDatabase.insert(schema.onCallOverrides).values([
      { scheduleId: id, userId: other, startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 3_600_000) },
      { scheduleId: id, userId: other, startsAt: new Date(Date.now() + 3_600_000 - 1000), endsAt },
      // After a gap: nobody is on call before it.
      { scheduleId: id, userId: other, startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 90_000_000) },
    ]);
    const lost = [{ id, name: "Primary", projects: ["First"], nobodyLeft: [{ project: "First", coveredUntil: endsAt.toISOString() }] }];
    expect((await ask("role=project_viewer")).offCall).toEqual(lost);
    expect(await save("project_viewer")).toEqual(lost);
    // The cover has the shift, so nothing changes for anyone now.
    expect(await notices()).toEqual([]);
  });

  it("leaves out the schedules of another organization", async () => {
    const [elsewhere] = await mockDatabase.insert(schema.organization).values({ name: "Other", createdAt: new Date() }).returning();
    const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: elsewhere.id, name: "Elsewhere" }).returning();
    await mockDatabase.insert(schema.member).values({ userId: memberId, organizationId: elsewhere.id, role: "org_admin", createdAt: new Date() });
    await schedule("Theirs", [memberId], [project.id], elsewhere.id);
    expect((await ask()).offCall).toEqual([]);
    expect(await remove()).toBe(200);
    expect(await notices()).toEqual([]);
  });

  it("neither warns nor tells anyone when the plan has no on-call: nobody is paged", async () => {
    await schedule("Primary", [memberId], [first]);
    mockPolar = true;
    try {
      expect(await ask()).toEqual({ status: 200, offCall: [] });
      expect(await remove()).toBe(200);
    } finally {
      mockPolar = false;
    }
    expect(await notices()).toEqual([]);
  });

  it("shows the schedules to owners and admins only", async () => {
    await schedule("Primary", [memberId], [first]);
    expect((await ask("role=nonsense")).status).toBe(400);
    expect((await ask("role=project_editor")).status).toBe(400);
    expect((await ask("", randomUUID())).status).toBe(404);
    expect((await ask("", "not-an-id")).status).toBe(404);
    for (const [role, status] of [["org_admin", 200], ["project_admin", 403], ["project_viewer", 403]] as const) {
      await mockDatabase.update(schema.member).set({ role }).where(eq(schema.member.userId, other));
      jest.mocked(requireUserAuthContext).mockResolvedValue({ userId: other, organizationId, projectId: null, isCliAuth: false });
      const answer = await ask();
      expect(answer.status).toBe(status);
      if (status === 403) expect(answer.offCall).toBeUndefined();
    }
    jest.mocked(requireUserAuthContext).mockResolvedValue({ userId: owner, organizationId, projectId: null, isCliAuth: true });
    expect((await ask()).status).toBe(403);
  });
});

it.each([["change", () => change("project_editor", [first])], ["removal", () => remove()]])(
  "refuses a %s by an admin who is demoted while it runs", async (_name, act) => {
    const [admin] = await mockDatabase.insert(schema.user).values({ name: "Admin", email: "admin@example.com" }).returning();
    await mockDatabase.insert(schema.member).values({ userId: admin.id, organizationId, role: "org_admin", createdAt: new Date() });
    jest.mocked(requireUserAuthContext).mockResolvedValue({ userId: admin.id, organizationId, projectId: null, isCliAuth: false });
    let running: Promise<number> | undefined;
    await mockDatabase.transaction(async (tx) => {
      await tx.update(schema.member).set({ role: "project_viewer" }).where(eq(schema.member.userId, admin.id));
      running = act();
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    expect(await running).toBe(403);
    expect(await mockDatabase.select({ role: schema.member.role }).from(schema.member).where(eq(schema.member.userId, memberId))).toEqual([{ role: "project_admin" }]);
  });

describe("keys of a removed member", () => {
  const mint = async (organization: string, projectId: string, name: string, parentKeyId?: string) => {
    const issued = await issueCliApiKeyAtomically({ userId: memberId, organizationId: organization, projectId, name, parentKeyId });
    if (!issued.ok) throw new Error(issued.reason);
    return issued.key;
  };
  /** The real check every API route runs on a CLI token. */
  const signIn = (token: string) => {
    mockBearer = token;
    return jest.requireActual<typeof import("@/lib/auth-context")>("@/lib/auth-context").requireAuthContext();
  };
  const keyNames = async () => (await mockDatabase.select({ name: schema.apikey.name }).from(schema.apikey)).map((key) => key.name).sort();
  const rejoin = async () => {
    await mockDatabase.insert(schema.member).values({ userId: memberId, organizationId, role: "project_admin", createdAt: new Date() });
    await mockDatabase.insert(schema.projectMembers).values({ userId: memberId, projectId: first, role: "project_admin" });
  };

  it("refuses a CLI token from before the removal after the person joins again", async () => {
    const { plaintext } = await mint(organizationId, first, "laptop");
    await expect(signIn(plaintext)).resolves.toMatchObject({ userId: memberId, organizationId });

    expect(await remove()).toBe(200);
    await rejoin();

    await expect(signIn(plaintext)).rejects.toThrow("Invalid or expired CLI token");
    // The name is free again, and a new token works.
    await expect(signIn((await mint(organizationId, first, "laptop")).plaintext)).resolves.toMatchObject({ userId: memberId });
  });

  it("keeps tokens of other organizations, other people's tokens and recorder keys", async () => {
    const [elsewhere] = await mockDatabase.insert(schema.organization).values({ name: "Other", createdAt: new Date() }).returning();
    const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: elsewhere.id, name: "Elsewhere" }).returning();
    const [{ userId: owner }] = await mockDatabase.select().from(schema.member).where(eq(schema.member.role, "org_owner"));
    await mint(organizationId, first, "first project");
    await mint(organizationId, deleted, "deleted project");
    await mockDatabase.insert(schema.member).values({ userId: memberId, organizationId: elsewhere.id, role: "project_viewer", createdAt: new Date() });
    await mint(elsewhere.id, project.id, "elsewhere");
    const dates = { createdAt: new Date(), updatedAt: new Date() };
    await mockDatabase.insert(schema.apikey).values([
      { name: "owner", key: "owner", referenceId: owner, projectId: first, ...dates },
      // A recorder key has no project: it reaches every organization the person is in.
      { name: "recorder", key: "recorder", prefix: "ext", referenceId: memberId, metadata: { organizationId }, ...dates },
    ]);

    expect(await remove()).toBe(200);

    expect(await keyNames()).toEqual(["elsewhere", "owner", "recorder"]);
  });

  it.each(["token", "trigger key"])("ends a %s that one of their tokens is creating during the removal", async (kind) => {
    const parent = await mint(organizationId, first, "parent");
    const [job] = await mockDatabase.insert(schema.jobs).values({ organizationId, projectId: first, name: "Job" }).returning();
    let removal: Promise<number> | undefined;
    await mockDatabase.transaction(async (tx) => {
      if (kind === "token") {
        await issueCliApiKey(tx, { userId: memberId, organizationId, projectId: first, name: "child", parentKeyId: parent.id });
      } else {
        await lockParentKeyShared(tx, parent.id);
        await tx.insert(schema.apikey).values({ name: "child", key: "child", referenceId: memberId, jobId: job.id, metadata: { parentKeyId: parent.id }, createdAt: new Date(), updatedAt: new Date() });
      }
      removal = remove();
      await waitForLockWait();
    });
    expect(await removal).toBe(200);
    expect(await mockDatabase.select({ name: schema.apikey.name }).from(schema.apikey).where(eq(schema.apikey.enabled, true))).toEqual([]);
  });

  it("ends a key created from the browser during the removal, and refuses one after it", async () => {
    let removal: Promise<number> | undefined;
    await mockDatabase.transaction(async (tx) => {
      expect(await lockAccessForKeyIssuance(tx, memberId, organizationId, first)).toBe(true);
      await issueCliApiKey(tx, { userId: memberId, organizationId, projectId: first, name: "late" });
      removal = remove();
      await waitForLockWait();
    });
    expect(await removal).toBe(200);
    expect(await keyNames()).toEqual([]);
    await expect(issueCliApiKeyAtomically({ userId: memberId, organizationId, projectId: first, name: "later" })).resolves.toEqual({ ok: false, reason: "access_ended" });
  });

  it("ends connected AI apps of this organization, so a new invitation does not reconnect them", async () => {
    const [elsewhere] = await mockDatabase.insert(schema.organization).values({ name: "Other", createdAt: new Date() }).returning();
    const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: elsewhere.id, name: "Elsewhere" }).returning();
    await mockDatabase.insert(schema.projectMembers).values({ userId: memberId, projectId: project.id, role: "project_viewer" });
    const [{ userId: owner }] = await mockDatabase.select().from(schema.member).where(eq(schema.member.role, "org_owner"));
    const dates = { createdAt: new Date(), updatedAt: new Date() };
    await mockDatabase.insert(schema.oauthClient).values({ clientId: "app", name: "App", redirectUris: ["https://app.example/callback"], ...dates } as never);
    for (const [userId, projectId] of [[memberId, first], [memberId, deleted], [memberId, project.id], [owner, first]]) {
      await mockDatabase.insert(schema.oauthConsent).values({ userId, clientId: "app", referenceId: projectId, scopes: ["mcp:read"], ...dates } as never);
      await mockDatabase.insert(schema.oauthRefreshToken).values({ token: `${userId}${projectId}`, userId, clientId: "app", referenceId: projectId, scopes: ["mcp:read"], expiresAt: new Date(Date.now() + 86_400_000), createdAt: new Date() } as never);
    }

    expect(await remove()).toBe(200);
    await rejoin();

    const kept = [`${memberId} ${project.id}`, `${owner} ${first}`].sort();
    for (const table of [schema.oauthConsent, schema.oauthRefreshToken]) {
      const rows = await mockDatabase.select({ userId: table.userId, referenceId: table.referenceId }).from(table);
      expect(rows.map((row) => `${row.userId} ${row.referenceId}`).sort()).toEqual(kept);
    }
  });

  it("ends a command line sign-in that was approved but has not fetched its token", async () => {
    const grant = { deviceCodeHash: "a", userCodeHash: "a", clientId: "cli", status: "approved" as const, expiresAt: new Date(Date.now() + 600_000), approvedUserId: memberId, approvedProjectId: first };
    await mockDatabase.insert(schema.deviceAuthorizations).values([grant, { ...grant, deviceCodeHash: "b", userCodeHash: "b", status: "consumed" as const }]);
    expect(await remove()).toBe(200);
    expect(await mockDatabase.select({ status: schema.deviceAuthorizations.status }).from(schema.deviceAuthorizations)).toEqual([{ status: "consumed" }]);
  });
});

/** Until another connection of this database waits for a lock. */
async function waitForLockWait() {
  for (let attempt = 0; attempt < 200; attempt++) {
    const [{ waiting }] = await client<{ waiting: number }[]>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (waiting > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Nothing waited for a lock");
}
