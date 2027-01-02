/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";

let mockDatabase: ReturnType<typeof drizzle>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));

const mockSubscribed = jest.fn();
jest.mock("@/lib/services/subscription-service", () => {
  class SubscriptionAccessDeniedError extends Error {}
  return { SubscriptionAccessDeniedError, subscriptionService: { blockUntilSubscribed: (...args: unknown[]) => mockSubscribed(...args) } };
});
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@/lib/rbac/middleware", () => {
  const { checkRolePermissions } = jest.requireActual("@/lib/rbac/permissions");
  return {
    checkPermissionWithContext: (resource: string, action: string, actor: { project: { userRole: string } }) => checkRolePermissions(actor.project.userRole, { [resource]: [action] }),
    resolveProjectPermissionContext: async (_userId: string, projectId: string) => actor("org_admin", projectId),
  };
});
const mockAllow = { allowed: true, remaining: 1 };
const mockTestLimit = jest.fn();
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkOnCallWriteRateLimit: jest.fn(async () => mockAllow), checkOnCallTestRateLimit: () => mockTestLimit() }));
jest.mock("@/lib/notification-providers/crypto", () => ({ decryptNotificationProviderConfig: (config: unknown) => config }));
let mockMobileApp = true;
jest.mock("@/lib/mobile/enabled", () => ({ isMobileAppEnabled: () => mockMobileApp }));
jest.mock("./page-send", () => ({ sendDelivery: jest.fn().mockResolvedValue("sent") }));

import { SubscriptionAccessDeniedError } from "@/lib/services/subscription-service";

import { saveNotificationPolicy } from "@/lib/sre/notification-policy";

import { getMobileOnCall } from "@/lib/mobile/on-call";
import { onCallTick } from "./engine";
import { watchAccess } from "./off-call";
import { loadRotation } from "./load-rotation";
import {
  addCover, createPolicy, createSchedule, deletePolicy, deleteSchedule, escalateNow, getSchedule, getSettings, incidentPaging, incidentPagingWithNext, listOnCallPeople, listPolicies, listSchedules, pageLog, passTo, recentPages,
  removeCover, saveSettings, scheduleCalendar, sendTestPage, setUpOnCall, updatePolicy, updateSchedule, type OnCallActor,
} from "./manage";
import { addPictures, picturesOf } from "./pictures";
import { onCallAt } from "./rotation";
import { leaveSchedules } from "./shift-changes";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `oncall_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;


const org = randomUUID();
const project = randomUUID();
const otherProject = randomUUID();
const otherOrg = randomUUID();
const foreignProject = randomUUID();
const people = { you: randomUUID(), sam: randomUUID(), viewer: randomUUID() };
const otherOnly = randomUUID();
const stranger = randomUUID();
const service = randomUUID();
const chat = randomUUID();
const pager = randomUUID();
const actor = (role = "org_admin", projectId: string = project, organizationId: string = org, userId: string = people.you): OnCallActor => ({ userId, organizationId, orgPendingDeletion: false, project: { id: projectId, userRole: role } });
const weekly = { name: "Primary", timezone: "Europe/Berlin", rotation: "weekly", handoffTime: "09:00", handoffWeekday: 1, memberIds: [people.you, people.sam] };
const toUser = (id: string, waitMinutes = 5) => ({ targetType: "user", targetId: id, waitMinutes });

function ok<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result as Extract<T, { ok: true }>;
}

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${databaseName}`;
  await promisify(execFile)(process.execPath, [path.join(APP_ROOT, "scripts/db-migrate.js")], {
    cwd: APP_ROOT,
    env: { ...process.env, DATABASE_URL: url.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90_000,
  });
  client = postgres(url.toString(), { max: 10, onnotice: () => {} });
  mockDatabase = drizzle(client);
  await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, 'o', ${org}, now())`;
  await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${otherOrg}, 'other', ${otherOrg}, now())`;
  for (const id of [project, otherProject]) await client`INSERT INTO projects (id, organization_id, name) VALUES (${id}, ${org}, ${id})`;
  await client`INSERT INTO projects (id, organization_id, name) VALUES (${foreignProject}, ${otherOrg}, ${foreignProject})`;
  for (const [name, id] of Object.entries(people)) {
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${id}, ${name}, ${`${name}@example.test`}, true, now(), now())`;
    const role = name === "viewer" ? "project_viewer" : "project_editor";
    await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${id}, ${role}, now())`;
    await client`INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (${randomUUID()}, ${project}, ${id}, ${role}, now())`;
  }
  await client`INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (${randomUUID()}, ${otherProject}, ${people.you}, 'project_editor', now())`;
  await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${otherOnly}, 'other', 'other@example.test', true, now(), now())`;
  await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${otherOnly}, 'project_editor', now())`;
  await client`INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (${randomUUID()}, ${otherProject}, ${otherOnly}, 'project_editor', now())`;
  await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${stranger}, 'stranger', 'stranger@example.test', true, now(), now())`;
  await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${otherOrg}, ${stranger}, 'org_admin', now())`;
  await client`INSERT INTO sre_services (id, organization_id, project_id, name) VALUES (${service}, ${org}, ${project}, 'api')`;
  await client`INSERT INTO notification_providers (id, organization_id, project_id, name, type, config, is_enabled) VALUES
    (${chat}, ${org}, ${project}, 'ops', 'slack', '{}'::jsonb, true), (${pager}, ${org}, ${project}, 'pd', 'webhook', '{"preset":"pagerduty"}'::jsonb, true)`;
}, 120_000);
beforeEach(async () => {
  mockSubscribed.mockReset().mockResolvedValue(undefined);
  mockTestLimit.mockReset().mockResolvedValue(mockAllow);
  await client`UPDATE organization SET on_call_page_severities = '{sev1,sev2}'`;
  for (const table of ["on_call_deliveries", "on_call_runs", "sre_incidents", "notification_policies", "escalation_policies", "on_call_schedules", "mobile_devices", "session"]) await client.unsafe(`DELETE FROM ${table}`);
});
afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

async function incident() {
  const id = randomUUID();
  await client`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title, severity, status) VALUES (${id}, ${org}, ${project}, ${Math.floor(Math.random() * 1e6)}, 'Down', 'sev1', 'triggered')`;
  return id;
}

async function addPhone(userId: string, opts: { criticalAllowed?: boolean } = {}) {
  const session = randomUUID();
  await client`INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at)
    VALUES (${session}, ${randomUUID()}, ${userId}, ${new Date(Date.now() + 90 * 86_400_000).toISOString()}::timestamptz, now(), now())`;
  await client`INSERT INTO mobile_devices (id, user_id, session_id, name, platform, push_token, critical_allowed)
    VALUES (${randomUUID()}, ${userId}, ${session}, 'Phone', 'ios', ${`ExponentPushToken[${randomUUID().slice(0, 16)}]`}, ${opts.criticalAllowed ?? false})`;
}

describe("schedules", () => {
  it("shows who is on call, who is next, and keeps that when the order is edited", async () => {
    const { schedule } = ok(await createSchedule(actor(), weekly));
    expect(schedule).toMatchObject({ handoffWeekday: 1, onCallNow: { person: { name: "you" }, cover: false }, next: { person: { name: "sam" } } });
    const edited = ok(await updateSchedule(actor(), schedule.id, { memberIds: [people.sam, people.you], handoffTime: "10:00" })).schedule;
    expect(edited).toMatchObject({ handoffTime: "10:00", members: [{ name: "sam" }, { name: "you" }], onCallNow: { person: { name: "you" } } });
    expect(ok(await updateSchedule(actor(), schedule.id, { name: "First line" })).schedule).toMatchObject({ name: "First line", handoffWeekday: 1 });
  });

  it("adds and removes cover, by an editor too", async () => {
    const { schedule } = ok(await createSchedule(actor(), weekly));
    ok(await createPolicy(actor(), { name: "P", steps: [{ targetType: "schedule", targetId: schedule.id, waitMinutes: 5 }] }));
    const cover = { userId: people.sam, startsAt: new Date(Date.now() - 1000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString() };
    const covered = ok(await addCover(actor("project_editor"), schedule.id, cover)).schedule;
    expect(covered.onCallNow).toMatchObject({ person: { name: "sam" }, cover: true });
    expect(await removeCover(actor("project_editor", otherProject), schedule.id, covered.covers[0]!.id)).toMatchObject({ code: "forbidden" });
    expect(ok(await removeCover(actor("project_editor"), schedule.id, covered.covers[0]!.id)).schedule.onCallNow).toMatchObject({ person: { name: "you" } });
    expect(await addCover(actor(), schedule.id, { ...cover, endsAt: cover.startsAt })).toMatchObject({ code: "invalid" });
  });

  describe("cover from a form that showed a shift", () => {
    const shownFor = (shift: { startsAt: Date; endsAt: Date }, userId: string | null, coverId?: string | null) => ({
      shownUserId: userId ?? "", ...(coverId === undefined ? {} : { shownCoverId: coverId ?? "" }), shownFrom: shift.startsAt.toISOString(), shownTo: shift.endsAt.toISOString(),
    });

    it("saves only one of two sent at once for the same shift, and names who has it now", async () => {
      const { schedule } = ok(await createSchedule(actor(), weekly));
      const shift = schedule.onCallNow!;
      const cover = (userId: string) => ({ userId, startsAt: new Date().toISOString(), endsAt: shift.endsAt.toISOString() });
      const results = await Promise.all([addCover(actor(), schedule.id, cover(people.sam), shownFor(shift, people.you, null)), addCover(actor(), schedule.id, cover(otherOnly), shownFor(shift, people.you, null))]);
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      const winner = results[0]!.ok ? "sam" : "other";
      expect(results.find((result) => !result.ok)).toMatchObject({ code: "conflict", error: `Someone changed this shift since you opened it. Now ${winner} is on call. Check the calendar, then try again.` });
      expect(ok(await getSchedule(actor(), schedule.id)).schedule.covers).toHaveLength(1);
    });

    it("refuses when only a later part changed, or the same person's cover is another one", async () => {
      const { schedule } = ok(await createSchedule(actor(), weekly));
      const shift = schedule.next!;
      const middle = new Date((shift.startsAt.getTime() + shift.endsAt.getTime()) / 2);
      ok(await addCover(actor(), schedule.id, { userId: people.you, startsAt: middle, endsAt: shift.endsAt }));
      const whole = { userId: otherOnly, startsAt: shift.startsAt, endsAt: shift.endsAt };
      expect(await addCover(actor(), schedule.id, whole, shownFor(shift, people.sam))).toMatchObject({ code: "conflict", error: expect.stringContaining("Now you is on call for part of it.") });
      expect(await addCover(actor(), schedule.id, { ...whole, startsAt: middle }, shownFor({ startsAt: middle, endsAt: shift.endsAt }, people.you, null))).toMatchObject({ code: "conflict" });
      // The first half is still as it was shown, and so is a time outside the shift.
      ok(await addCover(actor(), schedule.id, { ...whole, endsAt: middle }, shownFor(shift, people.sam, null)));
      ok(await addCover(actor(), schedule.id, { userId: otherOnly, startsAt: shift.endsAt, endsAt: new Date(shift.endsAt.getTime() + 3_600_000) }, shownFor(shift, people.sam, null)));
    });

    it("covers time nobody had only while nobody has it, and refuses a shift it cannot read", async () => {
      const { schedule } = ok(await createSchedule(actor(), { ...weekly, memberIds: [people.you] }));
      await client`DELETE FROM on_call_schedule_members WHERE schedule_id = ${schedule.id}`;
      const gap = { startsAt: new Date(Date.now() + 3_600_000), endsAt: new Date(Date.now() + 7_200_000) };
      expect(await addCover(actor(), schedule.id, { userId: people.sam, ...gap }, { shownUserId: "nope" })).toMatchObject({ code: "invalid" });
      expect(await addCover(actor(), schedule.id, { userId: people.sam, ...gap }, shownFor(gap, people.you))).toMatchObject({ code: "conflict", error: expect.stringContaining("Now nobody is on call") });
      ok(await addCover(actor(), schedule.id, { userId: people.sam, ...gap }, shownFor(gap, null, null)));
      expect(await addCover(actor(), schedule.id, { userId: otherOnly, ...gap }, shownFor(gap, null, null))).toMatchObject({ code: "conflict" });
      // An older app says nothing about what it showed: the newest cover wins, as before.
      ok(await addCover(actor(), schedule.id, { userId: otherOnly, ...gap }, {}));
    });
  });

  it("sends the shifts of the asked days, and what follows them only when asked", async () => {
    const { schedule } = ok(await createSchedule(actor(), weekly));
    const [plain] = ok(await listSchedules(actor())).schedules;
    expect(plain).not.toHaveProperty("shifts");
    const [listed] = ok(await listSchedules(actor("project_viewer"), { days: 14 })).schedules;
    expect(listed!.shifts!.every((shift) => shift.startsAt.getTime() < Date.now() + 14 * 86_400_000)).toBe(true);
    expect(listed!.shifts!.at(-1)!.endsAt.getTime()).toBeGreaterThanOrEqual(Date.now() + 14 * 86_400_000 - 60_000);
    expect(listed).not.toHaveProperty("afterShifts");
    expect(ok(await getSchedule(actor(), schedule.id)).schedule.shifts!.length).toBeGreaterThan(listed!.shifts!.length);
    const [full] = ok(await listSchedules(actor(), { days: 30, after: true })).schedules;
    expect(full!.afterShifts).toMatchObject({ startsAt: full!.shifts!.at(-1)!.endsAt });
  });

  it.each([
    ["a weekly rotation without a weekday", { ...weekly, handoffWeekday: null }],
    ["a daily rotation with a weekday", { ...weekly, rotation: "daily" }],
    ["an unknown time zone", { ...weekly, timezone: "Mars/Base" }],
    ["the same person twice", { ...weekly, memberIds: [people.you, people.you] }],
    ["a person who can only view", { ...weekly, memberIds: [people.viewer] }],
    ["a misspelled field", { ...weekly, handofTime: "10:00" }],
  ])("refuses %s", async (_, input) => {
    expect(await createSchedule(actor(), input)).toMatchObject({ ok: false, code: "invalid" });
  });

  it("names who lost access and puts the next person on call in their turn", async () => {
    const { schedule } = ok(await createSchedule(actor(), weekly));
    expect(schedule).toMatchObject({ onCallNow: { person: { id: people.you } }, unavailable: [] });
    await client`UPDATE "user" SET banned = true WHERE id = ${people.you}`;
    try {
      const after = ok(await getSchedule(actor(), schedule.id)).schedule;
      expect(after).toMatchObject({ onCallNow: { person: { id: people.sam } }, unavailable: [{ id: people.you }] });
      expect(after.members.map((member) => member.id)).toEqual([people.you, people.sam]);
    } finally {
      await client`UPDATE "user" SET banned = false WHERE id = ${people.you}`;
    }
  });

  it("keeps the true start of a shift after cover inside it has ended", async () => {
    const { schedule } = ok(await createSchedule(actor(), { ...weekly, memberIds: [people.you] }));
    await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at) VALUES (${randomUUID()}, ${schedule.id}, ${people.sam}, now() - interval '2 minutes', now() - interval '1 minute')`;
    const now = ok(await getSchedule(actor(), schedule.id)).schedule;
    expect(now.covers).toEqual([]);
    expect(Date.now() - now.onCallNow!.startsAt.getTime()).toBeLessThan(2 * 60_000);
  });

  it("refuses a second schedule with the same name", async () => {
    ok(await createSchedule(actor(), weekly));
    expect(await createSchedule(actor(), weekly)).toMatchObject({ code: "conflict", error: "A schedule with that name already exists" });
  });

  it("cannot be deleted while a policy uses it", async () => {
    const { schedule } = ok(await createSchedule(actor(), weekly));
    const { policy } = ok(await createPolicy(actor(), { name: "P", steps: [{ targetType: "schedule", targetId: schedule.id, waitMinutes: 5 }] }));
    expect(await deleteSchedule(actor(), schedule.id)).toMatchObject({ code: "conflict" });
    ok(await deletePolicy(actor(), policy.id));
    ok(await deleteSchedule(actor(), schedule.id));
  });
});

describe("who may do what", () => {
  it("lets a viewer read, an editor not configure, and a viewer not add cover", async () => {
    const { schedule } = ok(await createSchedule(actor(), weekly));
    expect(ok(await listSchedules(actor("project_viewer"))).schedules).toHaveLength(1);
    expect(await createSchedule(actor("project_editor"), { ...weekly, name: "x" })).toMatchObject({ code: "forbidden" });
    expect(await addCover(actor("project_viewer"), schedule.id, { userId: people.sam, startsAt: new Date(), endsAt: new Date(Date.now() + 1000_000) })).toMatchObject({ code: "forbidden" });
  });

  it("lists only people who can work on the project's incidents to an editor or viewer, and other projects' people to an admin", async () => {
    for (const role of ["project_editor", "project_viewer"]) {
      const listed = ok(await listOnCallPeople(actor(role))).people;
      expect(listed.map((person) => person.id).sort()).toEqual([people.you, people.sam].sort());
      expect(listed.every((person) => person.inProject)).toBe(true);
    }
    const admin = ok(await listOnCallPeople(actor("org_admin"))).people;
    expect(admin.find((person) => person.id === otherOnly)).toMatchObject({ id: otherOnly, inProject: false });
    expect(admin.map((person) => person.id)).not.toContain(stranger);
  });

  it("counts organization viewers who cannot be on call, not responders through a project role or another organization", async () => {
    const assigned = randomUUID();
    const otherViewer = randomUUID();
    try {
      await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${assigned}, 'assigned', 'assigned@example.test', true, now(), now())`;
      await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${assigned}, 'project_editor', now())`;
      await client`INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (${randomUUID()}, ${project}, ${assigned}, 'project_admin', now())`;
      await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${otherViewer}, 'otherViewer', 'other-viewer@example.test', true, now(), now())`;
      await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${otherOrg}, ${otherViewer}, 'project_viewer', now())`;
      const listed = ok(await listOnCallPeople(actor()));
      expect(listed.viewersNotOnCall).toBe(1);
      expect(listed.people.map((person) => person.id)).toContain(assigned);
      expect(ok(await listOnCallPeople(actor("org_admin", foreignProject, otherOrg, otherViewer))).viewersNotOnCall).toBe(1);
    } finally {
      await client`DELETE FROM project_members WHERE user_id = ${assigned}`;
      await client`DELETE FROM member WHERE user_id IN (${assigned}, ${otherViewer})`;
      await client`DELETE FROM "user" WHERE id IN (${assigned}, ${otherViewer})`;
    }
  });

  it("counts only live pending invitations of this organization", async () => {
    const suffix = randomUUID();
    const future = new Date(Date.now() + 86_400_000);
    const past = new Date(Date.now() - 86_400_000);
    const insert = (label: string, organizationId: string, status: string, expiresAt: Date, role = "project_editor") => client`INSERT INTO invitation (id, organization_id, email, role, status, expires_at, inviter_id)
      VALUES (${randomUUID()}, ${organizationId}, ${`${label}-${suffix}@example.test`}, ${role}, ${status}, ${expiresAt.toISOString()}::timestamptz, ${people.you})`;
    try {
      await Promise.all([
        insert("live", org, "pending", future),
        insert("expired-date", org, "pending", past),
        insert("expired", org, "expired", future),
        insert("cancelled", org, "cancelled", future),
        insert("canceled", org, "canceled", future),
        insert("accepted", org, "accepted", future),
        insert("other-org", otherOrg, "pending", future),
        insert("viewer", org, "pending", future, "project_viewer"),
      ]);
      expect(ok(await listOnCallPeople(actor())).pendingInvitations).toBe(1);
      expect(ok(await listOnCallPeople(actor("project_viewer")))).toMatchObject({ viewersNotOnCall: 0, pendingInvitations: 0 });
    } finally {
      await client`DELETE FROM invitation WHERE email LIKE ${`%${suffix}%`}`;
    }
  });

  it("needs a plan to add, not to delete", async () => {
    const { schedule } = ok(await createSchedule(actor(), weekly));
    mockSubscribed.mockRejectedValue(new (SubscriptionAccessDeniedError as unknown as new (m: string) => Error)("no plan"));
    expect(await createSchedule(actor(), { ...weekly, name: "x" })).toMatchObject({ code: "subscription_required" });
    ok(await deleteSchedule(actor(), schedule.id));
  });
});

describe("organization schedules", () => {
  it("only lets organization owners and admins create, update and delete schedules", async () => {
    const { schedule } = ok(await createSchedule(actor("org_admin"), weekly));
    const { schedule: owned } = ok(await createSchedule(actor("org_owner"), { ...weekly, name: "Owned" }));
    for (const role of ["project_admin", "project_editor"]) {
      expect(await createSchedule(actor(role), { ...weekly, name: `by ${role}` })).toMatchObject({ code: "forbidden" });
      expect(await updateSchedule(actor(role), schedule.id, { name: "x" })).toMatchObject({ code: "forbidden" });
      expect(await deleteSchedule(actor(role), schedule.id)).toMatchObject({ code: "forbidden" });
    }
    expect(ok(await updateSchedule(actor("org_admin"), schedule.id, { name: "Renamed" })).schedule.name).toBe("Renamed");
    expect(ok(await updateSchedule(actor("org_owner"), owned.id, { name: "Owned renamed" })).schedule.name).toBe("Owned renamed");
    ok(await deleteSchedule(actor("org_admin"), schedule.id));
    ok(await deleteSchedule(actor("org_owner"), owned.id));
  });

  it("shows a schedule to a second project with each user and whom that project skips", async () => {
    const { schedule } = ok(await createSchedule(actor(), weekly));
    ok(await createPolicyIn(project, { name: "P1", steps: [{ targetType: "schedule", targetId: schedule.id, waitMinutes: 5 }] }));
    ok(await createPolicyIn(otherProject, { name: "P2", steps: [{ targetType: "schedule", targetId: schedule.id, waitMinutes: 5 }] }));
    const seen = ok(await getSchedule(actor("org_admin", otherProject), schedule.id)).schedule;
    expect(seen.usedBy).toHaveLength(2);
    expect(seen.usedBy.find((use) => use.id === project)).toMatchObject({ id: project, name: project, skipped: [] });
    expect(seen.usedBy.find((use) => use.id === otherProject)).toMatchObject({
      id: otherProject, name: otherProject, skipped: [{ id: people.sam, name: "sam" }],
    });
  });

  it("hides projects the caller cannot see from a schedule and flags that others use it", async () => {
    const { schedule } = ok(await createSchedule(actor(), { ...weekly, name: "Shared with others" }));
    ok(await createPolicyIn(project, { name: "P1", steps: [{ targetType: "schedule", targetId: schedule.id, waitMinutes: 5 }] }));
    ok(await createPolicyIn(otherProject, { name: "P2", steps: [{ targetType: "schedule", targetId: schedule.id, waitMinutes: 5 }] }));
    const hidden = ok(await getSchedule(actor("project_editor", project, org, people.sam), schedule.id)).schedule;
    expect(hidden.usedBy.map((use) => use.id)).toEqual([project]);
    expect(hidden.usedByOthers).toBe(true);
    expect(JSON.stringify(hidden)).not.toContain(otherProject);
    const admin = ok(await getSchedule(actor("org_admin"), schedule.id)).schedule;
    expect(admin.usedBy.map((use) => use.id).sort()).toEqual([project, otherProject].sort());
    expect(admin.usedByOthers).toBe(false);
  });

  it("refuses to delete a schedule while a policy of another project uses it, naming that project", async () => {
    const { schedule } = ok(await createSchedule(actor(), weekly));
    const { policy } = ok(await createPolicyIn(otherProject, { name: "P2", steps: [{ targetType: "schedule", targetId: schedule.id, waitMinutes: 5 }] }));
    expect(await deleteSchedule(actor(), schedule.id)).toMatchObject({ code: "conflict", error: expect.stringContaining(otherProject) });
    ok(await deletePolicy(actor("org_admin", otherProject), policy.id));
    ok(await deleteSchedule(actor(), schedule.id));
  });

  it("lets an editor add cover only on a schedule their project uses", async () => {
    const { schedule: used } = ok(await createSchedule(actor(), { ...weekly, name: "Used" }));
    const { schedule: unused } = ok(await createSchedule(actor(), { ...weekly, name: "Unused" }));
    ok(await createPolicyIn(project, { name: "Uses", steps: [{ targetType: "schedule", targetId: used.id, waitMinutes: 5 }] }));
    const cover = { userId: people.sam, startsAt: new Date(Date.now() - 1000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString() };
    expect(await addCover(actor("project_editor"), unused.id, cover)).toMatchObject({ code: "forbidden" });
    expect(ok(await addCover(actor("project_editor"), used.id, cover)).schedule.onCallNow).toMatchObject({ person: { name: "sam" }, cover: true });
    expect(await addCover(actor("project_editor", otherProject), used.id, cover)).toMatchObject({ code: "forbidden" });
  });

  it("refuses an editor a cover who cannot work on the project, and lets an admin add them", async () => {
    const { schedule } = ok(await createSchedule(actor(), weekly));
    ok(await createPolicyIn(project, { name: "P", steps: [{ targetType: "schedule", targetId: schedule.id, waitMinutes: 5 }] }));
    const cover = { userId: otherOnly, startsAt: new Date(Date.now() - 1000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString() };
    expect(await addCover(actor("project_editor"), schedule.id, cover)).toMatchObject({ code: "invalid", error: "Everyone paged must be able to work on this project's incidents" });
    expect(ok(await addCover(actor("org_admin"), schedule.id, cover)).schedule.onCallNow).toMatchObject({ person: { id: otherOnly }, cover: true });
  });

  it("never reaches people or schedules of another organization", async () => {
    const foreign = ok(await createSchedule(actor("org_admin", foreignProject, otherOrg, stranger), { ...weekly, name: "Foreign", memberIds: [stranger] })).schedule;
    expect(await createSchedule(actor(), { ...weekly, name: "With stranger", memberIds: [stranger] })).toMatchObject({ code: "invalid" });
    const { schedule } = ok(await createSchedule(actor(), weekly));
    expect(await updateSchedule(actor(), schedule.id, { memberIds: [people.you, stranger] })).toMatchObject({ code: "invalid" });
    const cover = { userId: stranger, startsAt: new Date(Date.now() - 1000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString() };
    expect(await addCover(actor(), schedule.id, cover)).toMatchObject({ code: "invalid" });
    for (const attempt of [getSchedule, deleteSchedule]) expect(await attempt(actor(), foreign.id)).toMatchObject({ code: "not_found" });
    expect(await updateSchedule(actor(), foreign.id, { name: "x" })).toMatchObject({ code: "not_found" });
    expect(await addCover(actor(), foreign.id, { ...cover, userId: people.sam })).toMatchObject({ code: "not_found" });
    expect(await createPolicyIn(project, { name: "Foreign step", steps: [{ targetType: "schedule", targetId: foreign.id, waitMinutes: 5 }] }))
      .toMatchObject({ code: "invalid", error: "A schedule was not found in this organization" });
  });

  it("reports and resets project paged severities against the default", async () => {
    expect(ok(await getSettings(actor()))).toEqual({ ok: true, severities: ["sev1", "sev2"], defaultSeverities: ["sev1", "sev2"], usesDefault: true });
    await client`UPDATE organization SET on_call_page_severities = '{sev1,sev3}'`;
    expect(ok(await getSettings(actor("project_admin")))).toEqual({ ok: true, severities: ["sev1", "sev3"], defaultSeverities: ["sev1", "sev3"], usesDefault: true });
    expect(ok(await saveSettings(actor("project_admin"), { severities: ["sev2"] })))
      .toEqual({ ok: true, severities: ["sev2"], defaultSeverities: ["sev1", "sev3"], usesDefault: false });
    expect(ok(await saveSettings(actor("project_admin"), { severities: null })))
      .toEqual({ ok: true, severities: ["sev1", "sev3"], defaultSeverities: ["sev1", "sev3"], usesDefault: true });
    const [row] = await client`SELECT page_severities FROM notification_policies WHERE project_id = ${project}`;
    expect(row!.page_severities).toBeNull();
    expect(ok(await getSettings(actor("project_admin")))).toEqual({ ok: true, severities: ["sev1", "sev3"], defaultSeverities: ["sev1", "sev3"], usesDefault: true });
  });

  it("refuses a schedule name already used from another project", async () => {
    ok(await createSchedule(actor("org_admin", project), { ...weekly, name: "Shared" }));
    expect(await createSchedule(actor("org_admin", otherProject), { ...weekly, name: "Shared" }))
      .toMatchObject({ code: "conflict", error: "A schedule with that name already exists" });
  });

  it("shows a shared shift notice in the page log of every project that uses the schedule", async () => {
    const { schedule } = ok(await createSchedule(actor(), { ...weekly, name: "Shared log" }));
    ok(await createPolicyIn(project, { name: "P1", steps: [{ targetType: "schedule", targetId: schedule.id, waitMinutes: 5 }] }));
    ok(await createPolicyIn(otherProject, { name: "P2", steps: [{ targetType: "schedule", targetId: schedule.id, waitMinutes: 5 }] }));
    await client`INSERT INTO on_call_deliveries (id, organization_id, project_id, kind, method, schedule_id, user_id, status) VALUES (${randomUUID()}, ${org}, ${project}, 'shift', 'email', ${schedule.id}, ${people.you}, 'sent')`;
    for (const projectId of [project, otherProject]) {
      expect(ok(await pageLog(actor("org_admin", projectId))).pages)
        .toContainEqual(expect.objectContaining({ kind: "shift", person: { id: people.you, name: "you" } }));
    }
  });

  it("leaves a schedule when a project that uses it is deleted softly or for good", async () => {
    const { schedule } = ok(await createSchedule(actor(), { ...weekly, name: "Survives" }));
    const doomed = randomUUID();
    await client`INSERT INTO projects (id, organization_id, name) VALUES (${doomed}, ${org}, ${doomed})`;
    ok(await createPolicyIn(doomed, { name: "Doomed", steps: [{ targetType: "schedule", targetId: schedule.id, waitMinutes: 5 }] }));
    await client`UPDATE projects SET status = 'deleted' WHERE id = ${doomed}`;
    expect(ok(await getSchedule(actor(), schedule.id)).schedule.id).toBe(schedule.id);
    await client`DELETE FROM projects WHERE id = ${doomed}`;
    expect(ok(await getSchedule(actor(), schedule.id)).schedule.id).toBe(schedule.id);
  });
});

// Create a policy in a given project without changing the current actor's project.
async function createPolicyIn(projectId: string, input: unknown) {
  return createPolicy(actor("org_admin", projectId), input);
}

describe("the short form", () => {
  const { name: _name, ...rotation } = weekly;
  const form = { ...rotation, waitMinutes: 5 };
  const counts = async () => (await client`SELECT (SELECT count(*)::int FROM on_call_schedules) AS schedules, (SELECT count(*)::int FROM on_call_schedule_members) AS members, (SELECT count(*)::int FROM escalation_policies) AS policies, (SELECT count(*)::int FROM notification_policies WHERE escalation_policy_id IS NOT NULL) AS links`)[0];
  const NOTHING = { schedules: 0, members: 0, policies: 0, links: 0 };

  it("makes a schedule and a policy for the whole project that pages the next person in turn", async () => {
    const { schedule, policy } = ok(await setUpOnCall(actor("org_owner"), form));
    expect(schedule).toMatchObject({ name: project, rotation: "weekly", onCallNow: { person: { name: "you" } }, next: { person: { name: "sam" } }, usedBy: [{ id: project }] });
    const onCall = { targetType: "schedule", targetId: schedule.id, waitMinutes: 5, targetName: project };
    expect(policy).toMatchObject({ name: project, wholeProject: true, repeatCount: 0 });
    expect(policy.steps).toEqual([onCall, { ...onCall, next: true }]);
    // Two people to page, then only one: the policy says that it goes on with them.
    expect(policy).not.toHaveProperty("onePersonRounds");
    await client`DELETE FROM on_call_schedule_members WHERE user_id = ${people.sam}`;
    expect(ok(await listPolicies(actor())).policies).toMatchObject([{ repeatCount: 0, onePersonRounds: 10 }]);
    await client`INSERT INTO on_call_schedule_members (id, schedule_id, user_id, position) VALUES (${randomUUID()}, ${schedule.id}, ${people.sam}, 1)`;
    expect(await counts()).toEqual({ schedules: 1, members: 2, policies: 1, links: 1 });
    expect(ok(await sendTestPage(actor(), policy.id)).people.map((p) => p.name)).toEqual(["you"]);
    expect(await deleteSchedule(actor(), schedule.id)).toMatchObject({ code: "conflict" });
  });

  it("saves one of two sent at once", async () => {
    const results = await Promise.all([setUpOnCall(actor(), form), setUpOnCall(actor(), form)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toMatchObject({ code: "conflict", error: expect.stringContaining("already has an escalation policy") });
    expect(await counts()).toEqual({ schedules: 1, members: 2, policies: 1, links: 1 });
  });

  it("changes nothing in a project that has a policy, also one that is not used", async () => {
    ok(await createPolicy(actor(), { name: "Mine", steps: [toUser(people.sam)] }));
    expect(await setUpOnCall(actor(), form)).toMatchObject({ code: "conflict" });
    expect(await counts()).toEqual({ ...NOTHING, policies: 1 });
  });

  it("leaves nothing behind when the policy cannot be saved", async () => {
    await client.unsafe("ALTER TABLE escalation_policies ADD CONSTRAINT refuse_all CHECK (false) NOT VALID");
    try {
      await expect(setUpOnCall(actor(), form)).rejects.toThrow();
      expect(await counts()).toEqual(NOTHING);
    } finally {
      await client.unsafe("ALTER TABLE escalation_policies DROP CONSTRAINT refuse_all");
    }
    // The schedule's name is taken: refused as a whole too.
    ok(await createSchedule(actor(), { ...weekly, name: project }));
    expect(await setUpOnCall(actor(), form)).toMatchObject({ code: "conflict", error: "A schedule with that name already exists" });
    expect(await counts()).toEqual({ ...NOTHING, schedules: 1, members: 2 });
  });

  it("is for owners and admins, on a plan that is paid", async () => {
    for (const role of ["project_admin", "project_editor", "project_viewer"]) expect(await setUpOnCall(actor(role), form)).toMatchObject({ code: "forbidden" });
    mockSubscribed.mockRejectedValue(new (SubscriptionAccessDeniedError as unknown as new (m: string) => Error)("no plan"));
    expect(await setUpOnCall(actor(), form)).toMatchObject({ code: "subscription_required" });
    expect(await counts()).toEqual(NOTHING);
  });

  it.each([
    ["someone who can only view", { ...form, memberIds: [people.you, people.viewer] }],
    ["someone who works only in another project", { ...form, memberIds: [people.you, otherOnly] }],
    ["someone of another organization", { ...form, memberIds: [stranger] }],
    ["nobody", { ...form, memberIds: [] }],
    ["no weekday", { ...form, handoffWeekday: null }],
    ["no wait", { ...form, waitMinutes: 0 }],
    ["a name", { ...form, name: "x" }],
  ])("refuses %s", async (_, input) => {
    expect(await setUpOnCall(actor(), input)).toMatchObject({ code: "invalid" });
    expect(await counts()).toEqual(NOTHING);
  });
});

describe("policies", () => {
  it("keeps the next person in turn as a step, and only after whoever is on call", async () => {
    const { schedule } = ok(await createSchedule(actor(), weekly));
    const onCall = { targetType: "schedule", targetId: schedule.id, waitMinutes: 5 };
    const { policy } = ok(await createPolicy(actor(), { name: "A", steps: [onCall, { ...onCall, next: true }] }));
    expect(ok(await updatePolicy(actor(), policy.id, { name: "B" })).policy.steps).toEqual([{ ...onCall, targetName: "Primary" }, { ...onCall, next: true, targetName: "Primary" }]);
    for (const steps of [[{ ...onCall, next: true }], [{ ...onCall, next: true }, onCall], [toUser(people.you), { ...toUser(people.you), next: true }], [onCall, { ...onCall, next: false }]]) {
      expect(await updatePolicy(actor(), policy.id, { steps })).toMatchObject({ code: "invalid" });
    }
  });

  it("covers the project and services, and moves a service from one policy to another", async () => {
    const first = ok(await createPolicy(actor(), { name: "A", steps: [toUser(people.you), { targetType: "channel", targetId: chat, waitMinutes: 10 }], wholeProject: true, serviceIds: [service] })).policy;
    expect(first).toMatchObject({ repeatCount: 1, wholeProject: true, services: [{ name: "api" }], steps: [{ targetName: "you" }, { targetName: "ops" }] });
    const second = ok(await createPolicy(actor(), { name: "B", steps: [toUser(people.sam)], serviceIds: [service] })).policy;
    expect(second.services).toHaveLength(1);
    expect(ok(await listPolicies(actor())).policies.find((p) => p.name === "A")).toMatchObject({ wholeProject: true, services: [] });
    expect(ok(await updatePolicy(actor(), second.id, { serviceIds: [] })).policy.services).toEqual([]);
  });

  it("asks again after an hour unless told otherwise, and an edit keeps the choice", async () => {
    const { policy } = ok(await createPolicy(actor(), { name: "A", steps: [toUser(people.you)] }));
    expect(policy.askAgainMinutes).toBe(60);
    expect(ok(await updatePolicy(actor(), policy.id, { askAgainMinutes: null })).policy.askAgainMinutes).toBeNull();
    expect(ok(await updatePolicy(actor(), policy.id, { name: "A2" })).policy.askAgainMinutes).toBeNull();
    expect(await updatePolicy(actor(), policy.id, { askAgainMinutes: 45 })).toMatchObject({ ok: false });
  });

  it("lets only one of two unused policies take the project when neither may replace the other", async () => {
    const [a, b] = [ok(await createPolicy(actor(), { name: "A", steps: [toUser(people.you)] })), ok(await createPolicy(actor(), { name: "B", steps: [toUser(people.sam)] }))];
    const take = (id: string) => updatePolicy(actor(), id, { wholeProject: true, keepCurrent: true });
    const results = await Promise.all([take(a.policy.id), take(b.policy.id)]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toMatchObject({ code: "conflict" });
    const [winner, loser] = results[0]!.ok ? [a, b] : [b, a];
    ok(await take(winner.policy.id));
    expect(ok(await updatePolicy(actor(), loser.policy.id, { wholeProject: true })).policy.wholeProject).toBe(true);
  });

  it("keeps the start moment when nothing about the link changes", async () => {
    const { policy } = ok(await createPolicy(actor(), { name: "A", steps: [toUser(people.you)], wholeProject: true, serviceIds: [service] }));
    await client`UPDATE notification_policies SET escalation_policy_since = '2026-01-01'`;
    await client`UPDATE sre_services SET escalation_policy_since = '2026-01-01'`;
    ok(await updatePolicy(actor(), policy.id, { name: "A2", wholeProject: true, serviceIds: [service] }));
    const [row] = await client`SELECT n.escalation_policy_since AS n, s.escalation_policy_since AS s FROM notification_policies n, sre_services s`;
    expect([new Date(row!.n).getUTCMonth(), new Date(row!.s).getUTCMonth()]).toEqual([0, 0]);
  });

  it.each([
    ["a schedule that does not exist", [{ targetType: "schedule", targetId: randomUUID(), waitMinutes: 5 }]],
    ["a person who can only view", [toUser(people.viewer)]],
    ["a paging webhook", [{ targetType: "channel", targetId: pager, waitMinutes: 5 }]],
    ["no steps", []],
    ["six steps", Array.from({ length: 6 }, () => toUser(people.you))],
    ["no wait", [toUser(people.you, 0)]],
  ])("refuses %s", async (_, steps) => {
    expect(await createPolicy(actor(), { name: "A", steps })).toMatchObject({ code: "invalid" });
  });

  it("sends the test of a policy with only channels to Notifications", async () => {
    const { policy } = ok(await createPolicy(actor(), { name: "A", steps: [{ targetType: "channel", targetId: chat, waitMinutes: 5 }] }));
    expect(await sendTestPage(actor(), policy.id)).toMatchObject({ code: "conflict", error: expect.stringContaining("Test the channels under Notifications") });
  });

  it("saves nothing when a service is unknown", async () => {
    expect(await createPolicy(actor(), { name: "A", steps: [toUser(people.you)], serviceIds: [randomUUID()] })).toMatchObject({ code: "invalid" });
    expect(ok(await listPolicies(actor())).policies).toEqual([]);
  });

  it("stores which severities page", async () => {
    expect(ok(await listPolicies(actor())).severities).toEqual(["sev1", "sev2"]);
    ok(await saveSettings(actor(), { severities: ["sev3", "sev1"] }));
    expect(ok(await listPolicies(actor())).severities).toEqual(["sev1", "sev3"]);
    expect(await saveSettings(actor(), { severities: [] })).toMatchObject({ code: "invalid" });
  });

  it("sends a test page once to each person, within the limit", async () => {
    const { schedule } = ok(await createSchedule(actor(), weekly));
    const { policy } = ok(await createPolicy(actor(), { name: "A", steps: [{ targetType: "schedule", targetId: schedule.id, waitMinutes: 5 }, toUser(people.you), toUser(people.sam)] }));
    expect(ok(await sendTestPage(actor(), policy.id)).people.map((p) => p.name)).toEqual(["you", "sam"]);
    mockTestLimit.mockResolvedValue({ allowed: false });
    expect(await sendTestPage(actor(), policy.id)).toMatchObject({ code: "rate_limited" });
    expect(await client`SELECT 1 FROM on_call_deliveries WHERE kind = 'test'`).toHaveLength(2);
  });
});

it("shows an incident's pages, passes and moves them on, and counts them", async () => {
  ok(await createPolicy(actor(), { name: "A", steps: [toUser(people.you), toUser(people.sam)], wholeProject: true }));
  const id = await incident();
  expect(ok(await incidentPaging(actor(), id)).paging).toBeNull();
  await onCallTick();
  const paging = ok(await incidentPaging(actor("project_viewer"), id)).paging!;
  expect(paging).toMatchObject({ status: "paging", position: 1, pagedNow: { person: { name: "you" }, step: 1, status: "sent" }, next: { type: "user", name: "sam" } });
  expect(await incidentPaging(actor("project_admin", otherProject), id)).toMatchObject({ ok: false, code: "not_found" });

  expect(await escalateNow(actor("project_viewer"), id, paging.position)).toMatchObject({ code: "forbidden" });
  expect(await passTo(actor("project_editor"), id, people.viewer)).toMatchObject({ code: "invalid" });
  expect(paging.runId).toEqual(expect.any(String));
  expect(await escalateNow(actor("project_editor"), id, paging.position, randomUUID())).toMatchObject({ code: "conflict", error: expect.stringContaining("already moved on") });
  expect(await passTo(actor("project_editor"), id, people.sam, { runId: paging.runId, position: 2 })).toMatchObject({ code: "conflict", error: expect.stringContaining("already moved on") });
  ok(await escalateNow(actor("project_editor"), id, paging.position, paging.runId));
  expect(await escalateNow(actor("project_editor"), id, paging.position)).toMatchObject({ code: "conflict" });
  await onCallTick();
  expect(ok(await incidentPaging(actor(), id)).paging!.pagedNow).toMatchObject({ person: { name: "sam" }, step: 2 });
  expect(await passTo(actor(), id, people.sam)).toMatchObject({ code: "conflict", error: expect.stringContaining("already paged") });

  await client`UPDATE sre_incidents SET acknowledged_at = now(), acknowledged_by_user_id = ${people.sam} WHERE id = ${id}`;
  await onCallTick();
  expect(ok(await incidentPaging(actor(), id)).paging).toMatchObject({ status: "acknowledged", next: null, pagedNow: null });
  const log = ok(await pageLog(actor()));
  expect(log.pages.map((page) => page.person?.name)).toEqual(["sam", "you"]);
  expect(log.stats).toMatchObject({ acknowledged: 1, medianAcknowledgeMinutes: expect.any(Number), people: [{ name: "sam", pages: 1 }, { name: "you", pages: 1 }] });
});

it("names the next person in turn as next on the incident, then the one person on call again until the limit", async () => {
  let nextUserId: string | null = null;
  const setUp = async (memberIds: string[]) => {
    for (const table of ["on_call_runs", "sre_incidents", "notification_policies", "escalation_policies", "on_call_schedules"]) await client.unsafe(`DELETE FROM ${table}`);
    ok(await setUpOnCall(actor(), { timezone: "Europe/Berlin", rotation: "weekly", handoffTime: "09:00", handoffWeekday: 1, memberIds, waitMinutes: 5 }));
    await client`UPDATE notification_policies SET escalation_policy_since = now() - interval '1 hour'`;
    const id = await incident();
    await onCallTick();
    nextUserId = ok(await incidentPagingWithNext(actor(), id)).nextUserId;
    return ok(await incidentPaging(actor(), id)).paging;
  };
  expect(await setUp([people.you, people.sam])).toMatchObject({ pagedNow: { person: { name: "you" } }, next: { type: "schedule", name: "sam" } });
  expect(nextUserId).toBe(people.sam);
  expect(await setUp([people.you])).toMatchObject({ pagedNow: { person: { name: "you" } }, next: { type: "schedule", name: "you" } });
  expect(nextUserId).toBe(people.you);
  await client`UPDATE on_call_runs SET position = 19`;
  await client`UPDATE on_call_deliveries SET position = 18 WHERE kind = 'page'`;
  const [last] = await client`SELECT incident_id FROM on_call_runs`;
  expect(ok(await incidentPagingWithNext(actor(), last!.incident_id))).toMatchObject({ paging: { next: { type: "admins", name: null } }, nextUserId: null });

  // The steps after it are paged again too.
  await client`UPDATE escalation_policies SET repeat_count = 1, steps = steps || ${JSON.stringify([toUser(people.sam)])}::text::jsonb`;
  await client`DELETE FROM on_call_runs`;
  await client`DELETE FROM sre_incidents`;
  const id = await incident();
  for (let i = 0; i < 2; i += 1) {
    await onCallTick();
    await client`UPDATE on_call_runs SET next_step_at = now() WHERE incident_id = ${id}`;
  }
  expect(ok(await incidentPaging(actor(), id)).paging).toMatchObject({ position: 3, pagedNow: { person: { name: "sam" } }, next: { type: "schedule", name: "you" } });

  // Two people, and a step that finds nobody left of them: the admins come instead of a repeat.
  await client`INSERT INTO on_call_schedule_members (id, schedule_id, user_id, position) SELECT ${randomUUID()}, id, ${people.sam}, 1 FROM on_call_schedules`;
  await client`UPDATE escalation_policies SET steps = jsonb_build_array(steps->0, steps->1, steps->1)`;
  await client`DELETE FROM on_call_runs`;
  await client`DELETE FROM sre_incidents`;
  const two = await incident();
  for (let i = 0; i < 2; i += 1) {
    await onCallTick();
    await client`UPDATE on_call_runs SET next_step_at = now() WHERE incident_id = ${two}`;
  }
  expect(ok(await incidentPaging(actor(), two)).paging).toMatchObject({ position: 2, next: { type: "admins", name: null } });
});

it("names the channel or the person of the next step", async () => {
  ok(await createPolicy(actor(), { name: "A", steps: [toUser(people.you), { targetType: "channel", targetId: chat, waitMinutes: 5 }, toUser(people.sam)], wholeProject: true }));
  const id = await incident();
  await onCallTick();
  expect(ok(await incidentPaging(actor(), id)).paging).toMatchObject({ next: { type: "channel", name: "ops" } });
  await client`UPDATE on_call_runs SET position = 2 WHERE incident_id = ${id}`;
  expect(ok(await incidentPaging(actor(), id)).paging).toMatchObject({ next: { type: "user", name: "sam" } });
});

it("names who is really paged next when the person of a step lost access, also in the next round, and the admins when nobody is left", async () => {
  ok(await createPolicy(actor(), { name: "A", steps: [toUser(people.sam), { targetType: "channel", targetId: chat, waitMinutes: 5 }, toUser(people.you)], repeatCount: 1, wholeProject: true }));
  const id = await incident();
  await onCallTick();
  await client`UPDATE "user" SET banned = true WHERE id = ${people.sam}`;
  const next = async (position: number) => {
    await client`UPDATE on_call_runs SET position = ${position} WHERE incident_id = ${id}`;
    return ok(await incidentPaging(actor(), id)).paging!.next;
  };
  try {
    expect(await next(3)).toMatchObject({ type: "channel", name: "ops" });
    await client`UPDATE on_call_runs SET steps = jsonb_build_array(steps->2, steps->0) WHERE incident_id = ${id}`;
    expect(await next(1)).toMatchObject({ type: "user", name: "you" });
    expect(await next(3)).toMatchObject({ type: "admins", name: null });
  } finally {
    await client`UPDATE "user" SET banned = false WHERE id = ${people.sam}`;
  }
});

it("reads a schedule once for a list of policies that all use it", async () => {
  ok(await setUpOnCall(actor(), { timezone: "UTC", rotation: "weekly", handoffTime: "09:00", handoffWeekday: 1, memberIds: [people.you], waitMinutes: 5 }));
  const reads = async () => {
    const select = jest.spyOn(mockDatabase, "select");
    const { policies } = ok(await listPolicies(actor()));
    const count = select.mock.calls.length;
    select.mockRestore();
    expect(policies.every((policy) => policy.onePersonRounds === 10)).toBe(true);
    return { policies: policies.length, count };
  };
  const one = await reads();
  for (const name of ["B", "C"]) await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps, repeat_count) SELECT ${randomUUID()}, organization_id, project_id, ${name}, steps, 0 FROM escalation_policies LIMIT 1`;
  expect(await reads()).toEqual({ policies: one.policies + 2, count: one.count });
});

it("explains an expired hold in both page histories without counting a send", async () => {
  ok(await createPolicy(actor(), { name: "A", steps: [toUser(people.you)], wholeProject: true }));
  const id = await incident();
  await onCallTick();
  await client`UPDATE on_call_runs SET status = 'stopped', ended_at = now() WHERE incident_id = ${id}`;
  await client`UPDATE on_call_deliveries SET status = 'cancelled', position = NULL, sent_at = NULL, user_id = NULL`;
  const entry = { reason: "Checks were paused or in maintenance for too long.", status: "cancelled", step: null, method: null };
  expect(ok(await incidentPaging(actor(), id)).paging).toMatchObject({ status: "stopped", pages: [entry] });
  expect(ok(await pageLog(actor()))).toMatchObject({ pages: [entry], stats: { people: [] } });
  await client`UPDATE sre_incidents SET reopened_at = now() WHERE id = ${id}`;
  const reopened = ok(await incidentPaging(actor(), id)).paging!;
  expect(reopened.pages[0]).toMatchObject({ method: null, status: "cancelled" });
  expect(reopened.pages[0]).not.toHaveProperty("reason");
});

it("does not repeat the outcome of earlier pages once the incident is reopened", async () => {
  ok(await createPolicy(actor(), { name: "A", steps: [toUser(people.you)], wholeProject: true }));
  const id = await incident();
  await onCallTick();
  await client`UPDATE on_call_runs SET status = 'exhausted', ended_at = now() WHERE incident_id = ${id}`;
  expect(ok(await incidentPaging(actor(), id)).paging).toMatchObject({ status: "exhausted" });
  await client`UPDATE sre_incidents SET reopened_at = now() WHERE id = ${id}`;
  expect(ok(await incidentPaging(actor(), id)).paging).toMatchObject({ status: "stopped" });
});

it("refuses a clock offset as a time zone", async () => {
  expect(await createSchedule(actor(), { ...weekly, timezone: "+05:30" })).toMatchObject({ code: "invalid" });
});

it("counts an acknowledgement that came after the last step, so slow answers do not make the numbers look better", async () => {
  ok(await createPolicy(actor(), { name: "A", steps: [toUser(people.you)], wholeProject: true }));
  const id = await incident();
  await onCallTick();
  await client`UPDATE on_call_runs SET status = 'exhausted', ended_at = now() WHERE incident_id = ${id}`;
  expect(ok(await pageLog(actor())).stats).toMatchObject({ acknowledged: 0, medianAcknowledgeMinutes: null });
  await client`UPDATE sre_incidents SET acknowledged_at = created_at + interval '40 minutes' WHERE id = ${id}`;
  expect(ok(await pageLog(actor())).stats).toMatchObject({ acknowledged: 1, medianAcknowledgeMinutes: 40 });
});

it("counts a page once when it went out by email and by phone", async () => {
  await addPhone(people.you);
  ok(await createPolicy(actor(), { name: "A", steps: [toUser(people.you)], wholeProject: true }));
  const id = await incident();
  await onCallTick();
  const deliveries = await client`SELECT method, status FROM on_call_deliveries ORDER BY method`;
  expect(deliveries.map((row) => `${row.method}:${row.status}`)).toEqual(["email:sent", "push:sent"]);
  const log = ok(await pageLog(actor()));
  expect(log.pages.every((page) => page.incident?.id === id)).toBe(true);
  expect(log.stats.people).toEqual([{ id: people.you, name: "you", pages: 1, nightPages: expect.any(Number) }]);
});

it("lists people on call whose phone cannot wake them", async () => {
  const { schedule } = ok(await createSchedule(actor(), weekly));
  expect(schedule.noPhone.map((person) => person.name).sort()).toEqual(["sam", "you"]);
  await addPhone(people.you, { criticalAllowed: true });
  expect(ok(await getSchedule(actor(), schedule.id)).schedule.noPhone.map((person) => person.name)).toEqual(["sam"]);
  await client`UPDATE mobile_devices SET critical_allowed = false`;
  const quiet = ok(await getSchedule(actor(), schedule.id)).schedule;
  expect(quiet.noPhone.map((person) => person.name)).toEqual(["sam"]);
  expect(quiet.quietPhone.map((person) => person.name)).toEqual(["you"]);
  const listed = ok(await listOnCallPeople(actor())).people;
  expect(listed.find((person) => person.name === "you")?.emailOnly).toBe(false);
  expect(listed.find((person) => person.name === "sam")?.emailOnly).toBe(true);
});

it("lists everyone as reached by email only where there is no mobile app", async () => {
  mockMobileApp = false;
  try {
    const { schedule } = ok(await createSchedule(actor(), weekly));
    expect(schedule.noPhone.map((person) => person.name).sort()).toEqual(["sam", "you"]);
    expect(schedule.quietPhone).toEqual([]);
    expect(new Set(ok(await listOnCallPeople(actor())).people.map((person) => person.emailOnly))).toEqual(new Set([true]));
  } finally {
    mockMobileApp = true;
  }
});

describe("calendar", () => {
  const day = (n: number) => new Date(Date.now() + n * 86_400_000);

  it("names who is on call now for a step that is overdue", async () => {
    const schedule = ok(await createSchedule(actor(), { ...weekly, memberIds: [people.you] })).schedule;
    ok(await createPolicy(actor(), { name: "P", steps: [{ targetType: "schedule", targetId: schedule.id, waitMinutes: 5 }], wholeProject: true }));
    const id = await incident();
    await onCallTick();
    await client`UPDATE on_call_runs SET position = 0, next_step_at = now() - interval '3 minutes' WHERE incident_id = ${id}`;
    await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at) VALUES (${randomUUID()}, ${schedule.id}, ${people.sam}, now() - interval '1 minute', now() + interval '1 hour')`;
    expect(ok(await incidentPaging(actor(), id)).paging!.next).toMatchObject({ name: "sam" });
  });

  it("shows past and future days with cover that ended long ago, and only to its own project", async () => {
    const { schedule } = ok(await createSchedule(actor(), { ...weekly, name: "Calendar" }));
    const [cover] = await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at) VALUES (uuidv7(), ${schedule.id}, ${people.sam}, ${day(-20).toISOString()}::timestamptz, ${day(-19).toISOString()}::timestamptz) RETURNING id`;
    const { shifts } = ok(await scheduleCalendar(actor("project_viewer"), schedule.id, { from: day(-25).toISOString(), to: day(30).toISOString() }));
    expect(shifts).toContainEqual(expect.objectContaining({ coverId: cover!.id, person: { id: people.sam, name: "sam" } }));
    expect(shifts.at(-1)!.endsAt.getTime()).toBeGreaterThanOrEqual(day(30).getTime() - 1000);
    expect(await scheduleCalendar(actor("org_admin", foreignProject, otherOrg, stranger), schedule.id, { from: day(0), to: day(1) })).toMatchObject({ ok: false, code: "not_found" });
    ok(await deleteSchedule(actor(), schedule.id));
  });

  it("puts handovers at the schedule's own time across Berlin's clock change and on an Auckland schedule", async () => {
    const { schedule: berlin } = ok(await createSchedule(actor(), { ...weekly, name: "Berlin" }));
    const berlinHandovers = ok(await scheduleCalendar(actor("project_viewer"), berlin.id, { from: "2026-03-28T00:00:00.000Z", to: "2026-03-31T00:00:00.000Z" })).handovers;
    expect(berlinHandovers.map((at) => at.toISOString())).toEqual([
      "2026-03-28T08:00:00.000Z", "2026-03-29T07:00:00.000Z", "2026-03-30T07:00:00.000Z",
    ]);
    const { schedule: auckland } = ok(await createSchedule(actor(), {
      name: "Auckland", timezone: "Pacific/Auckland", rotation: "daily", handoffTime: "09:00", memberIds: [people.you],
    }));
    const aucklandHandovers = ok(await scheduleCalendar(actor("project_viewer"), auckland.id, { from: "2026-04-03T00:00:00.000Z", to: "2026-04-07T00:00:00.000Z" })).handovers;
    expect(aucklandHandovers.map((at) => at.toISOString())).toEqual([
      "2026-04-03T20:00:00.000Z", "2026-04-04T21:00:00.000Z", "2026-04-05T21:00:00.000Z", "2026-04-06T21:00:00.000Z",
    ]);
  });

  it.each([["no range", {}], ["the end first", { from: day(2), to: day(1) }], ["too many days", { from: day(0), to: day(63) }], ["a time far away", { from: "2099-01-01", to: "2099-01-02" }]])("refuses %s", async (_, range) => {
    expect(await scheduleCalendar(actor(), randomUUID(), range)).toMatchObject({ ok: false, code: "invalid" });
  });
});

it("does not offer a banned person", async () => {
  await client`UPDATE "user" SET banned = true WHERE id = ${people.sam}`;
  try {
    expect(ok(await listOnCallPeople(actor())).people.map((person) => person.id)).not.toContain(people.sam);
  } finally {
    await client`UPDATE "user" SET banned = false WHERE id = ${people.sam}`;
  }
});

describe("shift change notices", () => {
  const useInBoth = async (scheduleId: string) => {
    ok(await createPolicyIn(project, { name: "Uses schedule", steps: [{ targetType: "schedule", targetId: scheduleId, waitMinutes: 5 }] }));
    ok(await createPolicyIn(otherProject, { name: "Uses schedule", steps: [{ targetType: "schedule", targetId: scheduleId, waitMinutes: 5 }] }));
  };
  const notices = async (scheduleId: string) => (await client`SELECT kind, user_id, shift_starts_at, shift_ends_at FROM on_call_deliveries WHERE schedule_id = ${scheduleId} ORDER BY kind, user_id`)
    .map((row) => ({
      kind: row.kind as string, userId: row.user_id as string,
      startsAt: row.shift_starts_at ? new Date(row.shift_starts_at) : null,
      endsAt: row.shift_ends_at ? new Date(row.shift_ends_at) : null,
    }));

  it("tells the person who loses a running shift when an admin adds cover for now, and nobody else", async () => {
    const { schedule } = ok(await createSchedule(actor(), { ...weekly, name: "Running shift", memberIds: [people.sam] }));
    await useInBoth(schedule.id);
    const endsAt = new Date(Date.now() + 3_600_000);
    const before = Date.now();
    ok(await addCover(actor(), schedule.id, { userId: otherOnly, startsAt: new Date(Date.now() - 1000).toISOString(), endsAt: endsAt.toISOString() }));
    const after = Date.now();
    const rows = await notices(schedule.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "removed", userId: people.sam });
    expect(rows[0]!.startsAt!.getTime()).toBeGreaterThanOrEqual(before - 2000);
    expect(rows[0]!.startsAt!.getTime()).toBeLessThanOrEqual(after + 1000);
    expect(Math.abs(rows[0]!.endsAt!.getTime() - endsAt.getTime())).toBeLessThan(1000);
  });

  it("never tells the admin who gives away their own running shift", async () => {
    const { schedule } = ok(await createSchedule(actor(), { ...weekly, name: "Admin loses shift", memberIds: [people.sam] }));
    await useInBoth(schedule.id);
    ok(await addCover(actor("org_admin", project, org, people.sam), schedule.id, {
      userId: otherOnly, startsAt: new Date(Date.now() - 1000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString(),
    }));
    expect(await notices(schedule.id)).toEqual([]);
  });

  it("tells the cover person about a shift three days away and the covered person it was removed", async () => {
    const { schedule } = ok(await createSchedule(actor(), { ...weekly, name: "Planned cover", memberIds: [people.sam] }));
    await useInBoth(schedule.id);
    const startsAt = new Date(Date.now() + 3 * 86_400_000);
    const endsAt = new Date(startsAt.getTime() + 3_600_000);
    ok(await addCover(actor(), schedule.id, { userId: otherOnly, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() }));
    const rows = await notices(schedule.id);
    expect(rows).toHaveLength(2);
    const upcoming = rows.find((row) => row.kind === "upcoming")!;
    const removed = rows.find((row) => row.kind === "removed")!;
    expect(upcoming).toMatchObject({ kind: "upcoming", userId: otherOnly });
    expect(removed).toMatchObject({ kind: "removed", userId: people.sam });
    expect(Math.abs(upcoming.startsAt!.getTime() - startsAt.getTime())).toBeLessThan(1000);
    expect(Math.abs(removed.startsAt!.getTime() - startsAt.getTime())).toBeLessThan(1000);
    expect(Math.abs(removed.endsAt!.getTime() - endsAt.getTime())).toBeLessThan(1000);
  });

  it("leaves a cover starting in five hours to the timer, but still tells the covered person", async () => {
    const { schedule } = ok(await createSchedule(actor(), { ...weekly, name: "Tomorrow cover", memberIds: [people.sam] }));
    await useInBoth(schedule.id);
    const startsAt = new Date(Date.now() + 5 * 3_600_000);
    const endsAt = new Date(startsAt.getTime() + 2 * 3_600_000);
    ok(await addCover(actor(), schedule.id, { userId: otherOnly, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() }));
    const rows = await notices(schedule.id);
    expect(rows.filter((row) => row.kind === "upcoming")).toEqual([]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "removed", userId: people.sam });
    expect(Math.abs(rows[0]!.startsAt!.getTime() - startsAt.getTime())).toBeLessThan(1000);
    expect(Math.abs(rows[0]!.endsAt!.getTime() - endsAt.getTime())).toBeLessThan(1000);
  });

  it("tells the cover person when someone else removes their cover, and not when they remove it themselves", async () => {
    const { schedule } = ok(await createSchedule(actor(), { ...weekly, name: "Cover removed", memberIds: [people.sam] }));
    await useInBoth(schedule.id);
    const makeCover = async () => {
      const id = randomUUID();
      await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at) VALUES (${id}, ${schedule.id}, ${otherOnly}, now() - interval '1 hour', now() + interval '1 hour')`;
      return id;
    };
    const first = await makeCover();
    ok(await removeCover(actor(), schedule.id, first));
    let rows = await notices(schedule.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "removed", userId: otherOnly });

    await client`DELETE FROM on_call_deliveries`;
    const own = await makeCover();
    ok(await removeCover(actor("org_admin", otherProject, org, otherOnly), schedule.id, own));
    rows = await notices(schedule.id);
    expect(rows).toEqual([]);
  });

  it("tells the person on call when updateSchedule removes them, and nobody on a rename or a change keeping them on call", async () => {
    const { schedule } = ok(await createSchedule(actor(), { ...weekly, name: "Members", memberIds: [people.sam, people.you] }));
    ok(await createPolicyIn(project, { name: "Uses schedule", steps: [{ targetType: "schedule", targetId: schedule.id, waitMinutes: 5 }] }));
    expect(ok(await getSchedule(actor(), schedule.id)).schedule.onCallNow).toMatchObject({ person: { id: people.sam } });

    ok(await updateSchedule(actor(), schedule.id, { name: "Members renamed" }));
    expect(await notices(schedule.id)).toEqual([]);
    ok(await updateSchedule(actor(), schedule.id, { memberIds: [people.sam, people.you] }));
    expect(await notices(schedule.id)).toEqual([]);
    ok(await updateSchedule(actor(), schedule.id, { memberIds: [people.sam] }));
    expect(await notices(schedule.id)).toEqual([]);

    ok(await updateSchedule(actor(), schedule.id, { memberIds: [people.you] }));
    const rows = await notices(schedule.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "removed", userId: people.sam });
  });

  it("tells the person on call now when they get back a later part of their own shift", async () => {
    const { schedule } = ok(await createSchedule(actor(), { ...weekly, name: "Evening back", memberIds: [people.sam] }));
    await useInBoth(schedule.id);
    const id = randomUUID();
    await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at) VALUES (${id}, ${schedule.id}, ${otherOnly}, now() + interval '5 hours', now() + interval '8 hours')`;
    ok(await removeCover(actor(), schedule.id, id));
    const rows = await notices(schedule.id);
    expect(rows.map((row) => [row.kind, row.userId])).toEqual([["removed", otherOnly], ["upcoming", people.sam]]);
    expect(Math.abs(rows[1]!.startsAt!.getTime() - Date.now() - 5 * 3_600_000)).toBeLessThan(5000);
  });

  it("tells someone who covers for longer than their own turn from when the extra time starts", async () => {
    const { schedule } = ok(await createSchedule(actor(), { name: "Longer", timezone: "UTC", rotation: "daily", handoffTime: "00:00", memberIds: [people.sam, otherOnly] }));
    await useInBoth(schedule.id);
    const now = ok(await getSchedule(actor(), schedule.id)).schedule.onCallNow!;
    const other = now.person.id === people.sam ? otherOnly : people.sam;
    ok(await addCover(actor(), schedule.id, { userId: now.person.id, startsAt: new Date(Date.now() - 1000).toISOString(), endsAt: new Date(now.endsAt.getTime() + 3_600_000).toISOString() }));
    const rows = await notices(schedule.id);
    expect(rows.map((row) => [row.kind, row.userId, row.startsAt!.getTime()])).toEqual([["removed", other, now.endsAt.getTime()], ["upcoming", now.person.id, now.endsAt.getTime()]]);
  });

  it("sends no notices for a schedule no policy uses", async () => {
    const { schedule } = ok(await createSchedule(actor(), { ...weekly, name: "Unused schedule", memberIds: [people.sam] }));
    ok(await addCover(actor(), schedule.id, { userId: otherOnly, startsAt: new Date(Date.now() - 1000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString() }));
    const [cover] = await client`SELECT id FROM on_call_overrides WHERE schedule_id = ${schedule.id}`;
    ok(await removeCover(actor(), schedule.id, cover!.id));
    ok(await updateSchedule(actor(), schedule.id, { memberIds: [otherOnly] }));
    expect(await notices(schedule.id)).toEqual([]);
  });

  it("sends at most three removed notices to one person and schedule in an hour", async () => {
    const { schedule } = ok(await createSchedule(actor(), { ...weekly, name: "Quiet hours", memberIds: [people.sam] }));
    await useInBoth(schedule.id);
    for (let i = 0; i < 4; i += 1) {
      ok(await addCover(actor(), schedule.id, { userId: otherOnly, startsAt: new Date(Date.now() - 1000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString() }));
      const [cover] = await client`SELECT id FROM on_call_overrides WHERE schedule_id = ${schedule.id} ORDER BY created_at DESC, id DESC LIMIT 1`;
      ok(await removeCover(actor(), schedule.id, cover!.id));
    }
    const rows = await client`SELECT user_id, count(*)::int AS n FROM on_call_deliveries WHERE schedule_id = ${schedule.id} AND kind = 'removed' GROUP BY user_id`;
    expect(rows.find((row) => row.user_id === people.sam)?.n).toBe(3);
    expect(rows.every((row) => row.n <= 3)).toBe(true);
  });
});

describe("access that is given back", () => {
  it("tells the only person on the schedule that they are on call again", async () => {
    const { schedule } = ok(await createSchedule(actor(), { ...weekly, name: "Only one", memberIds: [people.you] }));
    ok(await createPolicy(actor(), { name: "P", steps: [{ targetType: "schedule", targetId: schedule.id, waitMinutes: 5 }], wholeProject: true }));
    const role = (value: string) => mockDatabase.transaction(async (tx) => {
      const tell = await watchAccess(tx as unknown as Parameters<typeof watchAccess>[0], { organizationId: org, userId: people.you }, people.sam);
      await tx.execute(sql`UPDATE project_members SET role = ${value} WHERE user_id = ${people.you} AND project_id = ${project}`);
      await tell();
    });
    try {
      await onCallTick();
      await role("project_viewer");
      await onCallTick();
      await role("project_editor");
      await onCallTick();
      expect((await client`SELECT kind FROM on_call_deliveries WHERE schedule_id = ${schedule.id} AND user_id = ${people.you} AND kind IN ('shift', 'removed') AND method = 'email' ORDER BY created_at, id`).map((row) => row.kind)).toEqual(["shift", "removed", "shift"]);
    } finally {
      await client`UPDATE project_members SET role = 'project_editor' WHERE user_id = ${people.you} AND project_id = ${project}`;
    }
  });

  it("tells the person who is on call again at once, not within the hour", async () => {
    const { schedule } = ok(await createSchedule(actor(), weekly));
    ok(await createPolicy(actor(), { name: "P", steps: [{ targetType: "schedule", targetId: schedule.id, waitMinutes: 5 }], wholeProject: true }));
    const role = (value: string) => mockDatabase.transaction(async (tx) => {
      const tell = await watchAccess(tx as unknown as Parameters<typeof watchAccess>[0], { organizationId: org, userId: people.you }, people.sam);
      await tx.execute(sql`UPDATE project_members SET role = ${value} WHERE user_id = ${people.you} AND project_id = ${project}`);
      await tell();
    });
    const told = async () => (await client`SELECT kind, user_id FROM on_call_deliveries WHERE run_id IS NULL AND kind IN ('shift', 'removed') AND method = 'email' ORDER BY created_at, id`)
      .map((row) => `${row.kind}:${Object.entries(people).find(([, id]) => id === row.user_id)?.[0]}`);
    try {
      await onCallTick();
      expect(await told()).toEqual(["shift:you"]);
      await role("project_viewer");
      await onCallTick();
      expect((await told()).sort()).toEqual(["removed:you", "shift:sam", "shift:you"]);
      await role("project_editor");
      await onCallTick();
      // A page goes to "you" from this moment on.
      await incident();
      await client`UPDATE notification_policies SET escalation_policy_since = now() - interval '1 hour'`;
      await onCallTick();
      expect(await client`SELECT user_id FROM on_call_deliveries WHERE kind = 'page'`).toEqual([{ user_id: people.you }]);
      expect((await told()).filter((line) => line === "shift:you")).toHaveLength(2);
    } finally {
      await client`UPDATE project_members SET role = 'project_editor' WHERE user_id = ${people.you} AND project_id = ${project}`;
    }
  });
});

describe("leaveSchedules", () => {
  const extra = [randomUUID(), randomUUID()];
  const DAY = 86_400_000;

  beforeAll(async () => {
    for (const [index, id] of extra.entries()) {
      await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${id}, ${`extra${index}`}, ${`extra${index}@example.test`}, true, now(), now())`;
      await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${id}, 'project_editor', now())`;
      await client`INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (${randomUUID()}, ${project}, ${id}, 'project_editor', now())`;
    }
  });

  const daily = (members: string[], name: string) => ({ name, timezone: "UTC", rotation: "daily", handoffTime: "00:00", memberIds: members });
  const leave = (userId: string) => mockDatabase.transaction((tx) => leaveSchedules(tx as unknown as Parameters<typeof leaveSchedules>[0], userId));
  const rotationOf = async (scheduleId: string) => (await loadRotation({ organizationId: org, projectId: null }, scheduleId, new Date()))!;
  const expectedAfter = (rotation: { memberIds: string[] }, current: string, leaver: string) => {
    const start = rotation.memberIds.indexOf(current);
    return [...rotation.memberIds.slice(start), ...rotation.memberIds.slice(0, start)].filter((id) => id !== leaver);
  };
  const handover = (daysAhead: number) => new Date(Math.floor(Date.now() / DAY) * DAY + daysAhead * DAY + 3_600_000);

  it("keeps the current person and continues the order across the next eight days when someone not on call leaves", async () => {
    const { schedule } = ok(await createSchedule(actor(), daily([people.you, people.sam, ...extra], "Daily four")));
    const before = await rotationOf(schedule.id);
    const current = onCallAt(before, new Date())!.userId;
    const leaver = [people.you, people.sam, ...extra].find((id) => id !== current)!;
    await leave(leaver);
    const after = await rotationOf(schedule.id);
    expect(onCallAt(after, new Date())!.userId).toBe(current);
    const expected = expectedAfter(before, current, leaver);
    expect(expected[0]).toBe(current);
    for (let day = 0; day < 8; day += 1) {
      expect(onCallAt(after, handover(day))?.userId).toBe(expected[day % expected.length]);
    }
  });

  it("hands over to the next person in the old order when the person on call leaves", async () => {
    const { schedule } = ok(await createSchedule(actor(), daily([people.you, people.sam, ...extra], "Daily four moves on")));
    const before = await rotationOf(schedule.id);
    const current = onCallAt(before, new Date())!.userId;
    await leave(current);
    const after = await rotationOf(schedule.id);
    const expected = expectedAfter(before, current, current);
    expect(onCallAt(after, new Date())!.userId).toBe(expected[0]);
    for (let day = 0; day < 8; day += 1) {
      expect(onCallAt(after, handover(day))?.userId).toBe(expected[day % expected.length]);
    }
  });

  it("tells the person who is on call again at once when whoever covers them, and is not in the rotation, deletes their account", async () => {
    const { schedule } = ok(await createSchedule(actor(), daily([people.you], "Covered from outside")));
    ok(await createPolicy(actor(), { name: "P", steps: [{ targetType: "schedule", targetId: schedule.id, waitMinutes: 5 }], wholeProject: true }));
    const cover = extra[0]!;
    // Told within the last hour that the shift is theirs, before the cover took it.
    await onCallTick();
    await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at) VALUES (${randomUUID()}, ${schedule.id}, ${cover}, now() - interval '1 hour', now() + interval '1 day')`;
    await client`UPDATE on_call_schedules SET next_check_at = now() WHERE id = ${schedule.id}`;
    await onCallTick();
    expect((await client`SELECT announced_user_id FROM on_call_schedules WHERE id = ${schedule.id}`)[0]!.announced_user_id).toBe(cover);
    // As deleteUserAccount does.
    await mockDatabase.transaction(async (tx) => {
      await leaveSchedules(tx as unknown as Parameters<typeof leaveSchedules>[0], cover);
      await tx.execute(sql`DELETE FROM "user" WHERE id = ${cover}`);
    });
    expect(onCallAt(await rotationOf(schedule.id), new Date())!.userId).toBe(people.you);
    await onCallTick();
    expect(await client`SELECT 1 FROM on_call_deliveries WHERE kind = 'shift' AND method = 'email' AND user_id = ${people.you}`).toHaveLength(2);
  });

  it("leaves a one-member schedule with no members and no error", async () => {
    const { schedule } = ok(await createSchedule(actor(), daily([people.you], "Solo")));
    await expect(leave(people.you)).resolves.toBeUndefined();
    expect(await client`SELECT 1 FROM on_call_schedule_members WHERE schedule_id = ${schedule.id}`).toHaveLength(0);
    expect(ok(await getSchedule(actor(), schedule.id)).schedule.members).toEqual([]);
  });
});

describe("recent pages", () => {
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  /** An incident that opened an hour ago with a run that pages you, then Sam. */
  async function opened() {
    const incidentId = await incident();
    const run = randomUUID();
    await client`UPDATE sre_incidents SET created_at = ${ago(60)}::timestamptz WHERE id = ${incidentId}`;
    await client`INSERT INTO on_call_runs (id, organization_id, project_id, incident_id, opened_at, steps, repeat_count, status, position, next_step_at)
      SELECT ${run}, ${org}, ${project}, id, created_at, ${JSON.stringify([toUser(people.you), toUser(people.sam)])}::text::jsonb, 0, 'paging', 1, now() + interval '5 minutes' FROM sre_incidents WHERE id = ${incidentId}`;
    return { incidentId, run };
  }
  const delivery = (run: string | null, over: { kind?: string; position?: number | null; userId?: string; method?: string; status?: string; minutes?: number } = {}) => {
    const row = { kind: "page", position: 0, userId: people.you, method: "push", status: "sent", minutes: 50, ...over };
    return client`INSERT INTO on_call_deliveries (id, organization_id, project_id, kind, run_id, position, user_id, method, status, created_at)
      VALUES (${randomUUID()}, ${org}, ${project}, ${row.kind}, ${run}, ${row.position}, ${row.userId}, ${row.method}, ${row.status}, ${ago(row.minutes)}::timestamptz)`;
  };
  const read = async (role = "project_viewer") => ok(await recentPages(actor(role))).pages;

  it("gives one entry per person and step with the ways it went out, newest first, without tests and shift notices", async () => {
    const { incidentId, run } = await opened();
    await delivery(run, { method: "email", minutes: 51 });
    await delivery(run);
    await delivery(run, { position: 1, userId: people.sam, method: "email", status: "failed", minutes: 40 });
    await delivery(null, { kind: "test", position: null, minutes: 5 });
    await delivery(null, { kind: "shift", position: null, minutes: 5 });
    await delivery(run, { method: "call", status: "cancelled", minutes: 5 });
    const list = await read();
    expect(list).toMatchObject([
      { person: { name: "sam" }, step: 2, methods: [], acknowledged: false },
      { person: { name: "you" }, step: 1, methods: ["push", "email"], acknowledged: false, incident: { id: incidentId, title: "Down" } },
    ]);
  });

  it("counts an answer that came after the page, and says nothing about an earlier opening", async () => {
    const { incidentId, run } = await opened();
    await delivery(run);
    await client`UPDATE sre_incidents SET acknowledged_at = ${ago(30)}::timestamptz WHERE id = ${incidentId}`;
    await delivery(run, { position: 1, userId: people.sam, minutes: 10 });
    expect((await read()).map((page) => [page.person!.name, page.acknowledged])).toEqual([["sam", false], ["you", true]]);
    await client`UPDATE sre_incidents SET reopened_at = now(), acknowledged_at = NULL WHERE id = ${incidentId}`;
    expect((await read()).map((page) => page.acknowledged)).toEqual([null, null]);
  });

  it("shows a new page to the same person as unanswered when paging started again, and leaves out one still on its way", async () => {
    const { incidentId, run } = await opened();
    await delivery(run);
    await client`UPDATE sre_incidents SET acknowledged_at = ${ago(30)}::timestamptz WHERE id = ${incidentId}`;
    await delivery(run, { minutes: 10 });
    await delivery(run, { method: "email", status: "pending", minutes: 9 });
    expect((await read()).map((page) => [page.person!.name, page.methods, page.acknowledged])).toEqual([["you", ["push"], false], ["you", ["push"], true]]);
  });

  it("never shows pages of another project or organization, and needs the right to see incidents", async () => {
    const { run } = await opened();
    await delivery(run);
    expect(await read()).toHaveLength(1);
    expect(ok(await recentPages(actor("project_viewer", otherProject))).pages).toEqual([]);
    expect(ok(await recentPages(actor("org_admin", foreignProject, otherOrg, stranger))).pages).toEqual([]);
    // The project of one organization asked for through another.
    expect(ok(await recentPages(actor("org_admin", project, otherOrg, stranger))).pages).toEqual([]);
    expect(await recentPages(actor("nobody"))).toMatchObject({ code: "forbidden" });
  });
});

it("never saves a policy with a channel that is being deleted at the same moment", async () => {
  const doomed = randomUUID();
  for (const save of [
    () => createPolicy(actor(), { name: "Doomed", steps: [{ targetType: "channel", targetId: doomed, waitMinutes: 5 }] }).then((r) => r.ok),
    () => saveNotificationPolicy({ organizationId: org, projectId: project, userId: people.you }, { channelIds: [doomed], emailServiceOwnersOnSev12: false, renotifyUnackedMinutes: null, autoInvestigateOnOpen: false }).then((r) => r.success),
    () => saveNotificationPolicy({ organizationId: org, projectId: project, userId: people.you }, { channelIds: [], emailServiceOwnersOnSev12: false, renotifyUnackedMinutes: null, renotifyRepeatMinutes: null, renotifyMax: 3, escalateAfterMinutes: 30, escalateChannelId: doomed, escalateUserId: null, autoInvestigateOnOpen: false }).then((r) => r.success),
  ]) {
    await client`INSERT INTO notification_providers (id, organization_id, project_id, name, type, config, is_enabled) VALUES (${doomed}, ${org}, ${project}, 'doomed', 'slack', '{}'::jsonb, true)`;
    let saving!: Promise<boolean>;
    await client.begin(async (tx) => {
      await tx`SELECT 1 FROM notification_providers WHERE id = ${doomed} FOR UPDATE`;
      saving = save();
      await new Promise((resolve) => setTimeout(resolve, 500));
      await tx`DELETE FROM notification_providers WHERE id = ${doomed}`;
    });
    expect(await saving).toBe(false);
  }
});

it("stores uppercase channel UUIDs in lowercase", async () => {
  const id = "fedcba98-7654-4321-8fed-cba987654321";
  await client`INSERT INTO notification_providers (id, organization_id, project_id, name, type, config, is_enabled) VALUES (${id}, ${org}, ${project}, 'lower', 'slack', '{}'::jsonb, true)`;
  const saved = await saveNotificationPolicy(
    { organizationId: org, projectId: project, userId: people.you },
    {
      channelIds: [id.toUpperCase()],
      emailServiceOwnersOnSev12: false,
      renotifyUnackedMinutes: null,
      renotifyRepeatMinutes: null,
      renotifyMax: 3,
      escalateAfterMinutes: 30,
      escalateChannelId: id.toUpperCase(),
      escalateUserId: null,
      autoInvestigateOnOpen: false,
    },
  );
  expect(saved).toEqual({ success: true });
  const [row] = await client`SELECT channel_ids, escalate_channel_id FROM notification_policies WHERE project_id = ${project}`;
  expect(row).toEqual({ channel_ids: [id], escalate_channel_id: id });
});

it("counts a channel as used when a policy stored its id in upper case", async () => {
  const id = "abcdefab-cdef-4abc-8def-abcdefabcdef";
  await client`INSERT INTO notification_providers (id, organization_id, project_id, name, type, config, is_enabled) VALUES (${id}, ${org}, ${project}, 'upper', 'slack', '{}'::jsonb, true)`;
  const { loadChannelUsage } = await import("@/lib/notification-providers/channel-usage");
  await client`INSERT INTO notification_policies (organization_id, project_id, channel_ids) VALUES (${org}, ${project}, ${JSON.stringify([id.toUpperCase()])}::text::jsonb) ON CONFLICT (project_id) DO UPDATE SET channel_ids = excluded.channel_ids`;
  expect(await createPolicy(actor(), { name: "Upper", steps: [{ targetType: "channel", targetId: id.toUpperCase(), waitMinutes: 5 }] })).toMatchObject({ ok: true });
  expect((await loadChannelUsage(project, [id])).get(id)).toMatchObject({ policy: true, onCall: true });
});

describe("pictures", () => {
  const mine = "/avatars/notionists-03.svg";
  const sams = `/api/users/${people.sam}/avatar?v=${"a".repeat(32)}.png`;
  const setImage = (id: string, image: string | null) => client`UPDATE "user" SET image = ${image} WHERE id = ${id}`;
  beforeEach(async () => { await setImage(people.you, mine); await setImage(people.sam, sams); await setImage(stranger, mine); });
  afterEach(async () => { await client`UPDATE "user" SET image = NULL`; });

  async function answers() {
    const { schedule } = ok(await createSchedule(actor(), weekly));
    ok(await createPolicy(actor(), { name: "A", steps: [toUser(people.you), toUser(people.sam), { targetType: "schedule", targetId: schedule.id, waitMinutes: 5 }], wholeProject: true }));
    const id = await incident();
    await onCallTick();
    const range = { from: new Date().toISOString(), to: new Date(Date.now() + 20 * 86_400_000).toISOString() };
    return {
      list: ok(await listSchedules(actor(), { days: 15 })), one: ok(await getSchedule(actor(), schedule.id)), calendar: ok(await scheduleCalendar(actor(), schedule.id, range)),
      log: ok(await pageLog(actor())), people: ok(await listOnCallPeople(actor())), paging: ok(await incidentPaging(actor(), id)), recent: ok(await recentPages(actor())),
    };
  }

  it("are in no answer that the command line, MCP and the phone read", async () => {
    const shared = JSON.stringify(await answers());
    const phone = await getMobileOnCall(people.you);
    expect(phone.schedules[0]!.members).toEqual([{ id: people.you, name: "you" }, { id: people.sam, name: "sam" }]);
    expect(shared).toContain(people.sam);
    for (const added of ['"image"', "/avatar", "nextUserId"]) expect(shared + JSON.stringify(phone)).not.toContain(added);
  });

  it("are added to everyone in an answer, as the member list has them", async () => {
    const { list, one, calendar, log, people: roster } = await answers();
    for (const answer of [list, one, calendar, log, roster]) await addPictures(org, answer);
    const pictureOf = { [people.you]: mine, [people.sam]: sams } as Record<string, string>;
    const shown = [...list.schedules, one.schedule].flatMap((schedule) => [...schedule.members, schedule.onCallNow!.person, schedule.next!.person, ...schedule.shifts!.map((shift) => shift.person)]);
    shown.push(...calendar.shifts.map((shift) => shift.person!), ...log.pages.map((page) => page.person!));
    for (const person of [...shown, ...roster.people.filter((one) => one.id !== otherOnly)]) expect(person.image).toBe(pictureOf[person.id]);
    // Only people: a schedule and a project have an id and a name too. Who has no picture gets no field.
    expect(list.schedules[0]).not.toHaveProperty("image");
    expect(roster.people.find((person) => person.id === otherOnly)).not.toHaveProperty("image");
  });

  it("are never those of someone outside the organization", async () => {
    expect(await picturesOf(org, [people.you, stranger])).toEqual(new Map([[people.you, mine]]));
    expect(await picturesOf(otherOrg, [people.you, stranger])).toEqual(new Map([[stranger, mine]]));
    expect(await addPictures(otherOrg, { person: { id: people.you, name: "you" } })).toEqual({ person: { id: people.you, name: "you" } });
  });

  it("leave the answer as it is when they cannot be read", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    const answer = { person: { id: "not-an-id", name: "you" } };
    expect(await addPictures(org, answer)).toEqual({ person: { id: "not-an-id", name: "you" } });
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});
