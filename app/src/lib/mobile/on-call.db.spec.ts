/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

let mockDatabase: ReturnType<typeof drizzle>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
jest.mock("@/lib/queue", () => ({ getRedisConnection: jest.fn(async () => { throw new Error("no redis"); }), queueLogger: { error: jest.fn(), warn: jest.fn() } }));
jest.mock("@/lib/sentry-lazy", () => ({ reportProblem: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@/lib/services/subscription-service", () => {
  class SubscriptionAccessDeniedError extends Error {}
  return { SubscriptionAccessDeniedError, subscriptionService: { blockUntilSubscribed: jest.fn().mockResolvedValue(undefined) } };
});
jest.mock("@/lib/sre/sre-rate-limiter", () => ({
  checkOnCallWriteRateLimit: jest.fn(async () => ({ allowed: true, remaining: 1 })),
  checkOnCallTestRateLimit: jest.fn(async () => ({ allowed: true, remaining: 1 })),
}));
jest.mock("@/lib/notification-providers/crypto", () => ({ decryptNotificationProviderConfig: (config: unknown) => config }));
jest.mock("@/lib/email-service", () => ({ EmailService: jest.fn(() => ({ sendEmail: jest.fn() })) }));
jest.mock("@/lib/mobile/push-client", () => ({
  ...jest.requireActual("@/lib/mobile/push-client"),
  sendPushMessages: jest.fn(),
  getPushReceipts: jest.fn(),
}));
const mockSession = jest.fn();
let mockPolar = false;
jest.mock("@/lib/feature-flags", () => ({ ...jest.requireActual("@/lib/feature-flags"), isPolarEnabled: () => mockPolar }));
jest.mock("@/lib/session-cache", () => ({ getCachedAuthSession: () => mockSession() }));

import { GET } from "@/app/api/mobile/on-call/route";
import { getMobileOnCall, myShifts } from "@/lib/mobile/on-call";
import type { ShiftView } from "@/lib/on-call/manage";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `mobile_oncall_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const DAY = 86_400_000;
let incidentNumber = 0;
const iso = (date: Date) => date.toISOString();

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
}, 120_000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

beforeEach(async () => {
  mockSession.mockReset().mockResolvedValue(null);
  await client`TRUNCATE organization, "user", verification CASCADE`;
});

async function addOrg(name: string) {
  const id = randomUUID();
  await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${id}, ${name}, ${id}, now())`;
  return id;
}

async function addProject(organizationId: string, name: string) {
  const id = randomUUID();
  await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${id}, ${organizationId}, ${name}, ${id})`;
  return id;
}

async function addUser(name: string, orgId: string | null, orgRole: string | null, projectRoles: Record<string, string> = {}) {
  const id = randomUUID();
  await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${id}, ${name}, ${`${id}@example.test`}, true, now(), now())`;
  if (orgId && orgRole) await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${orgId}, ${id}, ${orgRole}, now())`;
  for (const [projectId, role] of Object.entries(projectRoles)) {
    await client`INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (${randomUUID()}, ${projectId}, ${id}, ${role}, now())`;
  }
  return id;
}

async function addSchedule(organizationId: string, name: string, memberIds: string[], anchorDate = new Date().toISOString().slice(0, 10)) {
  const id = randomUUID();
  await client`INSERT INTO on_call_schedules (id, organization_id, name, timezone, rotation, handoff_time, anchor_date, next_check_at)
    VALUES (${id}, ${organizationId}, ${name}, 'UTC', 'daily', '00:00', ${anchorDate}, now() + interval '1 day')`;
  for (const [position, userId] of memberIds.entries()) {
    await client`INSERT INTO on_call_schedule_members (id, schedule_id, user_id, position) VALUES (${randomUUID()}, ${id}, ${userId}, ${position})`;
  }
  return id;
}

async function addPolicy(organizationId: string, projectId: string, scheduleId: string) {
  const id = randomUUID();
  await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps, repeat_count)
    VALUES (${id}, ${organizationId}, ${projectId}, ${id}, ${JSON.stringify([{ targetType: "schedule", targetId: scheduleId, waitMinutes: 5 }])}::text::jsonb, 0)`;
  return id;
}

async function addWaiting(organizationId: string, projectId: string, userId: string, title: string) {
  const id = randomUUID();
  const runId = randomUUID();
  incidentNumber += 1;
  await client`INSERT INTO sre_incidents (id, incident_number, organization_id, project_id, title, severity, status, created_at)
    VALUES (${id}, ${incidentNumber}, ${organizationId}, ${projectId}, ${title}, 'sev1', 'triggered', now())`;
  await client`INSERT INTO on_call_runs (id, organization_id, project_id, incident_id, opened_at, steps, repeat_count, status, position, next_step_at)
    SELECT ${runId}, ${organizationId}, ${projectId}, id, coalesce(reopened_at, created_at),
      ${JSON.stringify([{ targetType: "user", targetId: userId, waitMinutes: 5 }])}::text::jsonb, 0, 'paging', 1, now() + interval '5 minutes'
    FROM sre_incidents WHERE id = ${id}`;
  await client`INSERT INTO on_call_deliveries (id, organization_id, project_id, kind, run_id, position, user_id, method, status, sent_at)
    VALUES (${randomUUID()}, ${organizationId}, ${projectId}, 'page', ${runId}, 0, ${userId}, 'push', 'sent', now())`;
  return id;
}

describe("myShifts", () => {
  const person = (id: string) => ({ id, name: id[0]!.toUpperCase() + id.slice(1) });
  const shift = (userId: string, from: number, to: number): ShiftView => ({
    person: person(userId), startsAt: new Date(from), endsAt: new Date(to), cover: false, coverId: null,
  });

  it("joins a person's shifts that follow each other at once, and names who follows", () => {
    const shifts = [shift("me", 0, 10), shift("me", 10, 20), shift("sam", 20, 30)];
    expect(myShifts(shifts, "me")).toEqual([
      { startsAt: new Date(0), endsAt: new Date(20), then: person("sam") },
    ]);
  });

  it("keeps shifts apart when someone else is between them, and leaves a gap as no next person", () => {
    expect(myShifts([shift("me", 0, 10), shift("sam", 10, 20), shift("me", 20, 30)], "me", shift("me", 30, 40))).toEqual([
      { startsAt: new Date(0), endsAt: new Date(10), then: person("sam") },
      { startsAt: new Date(20), endsAt: null, then: null },
    ]);
    expect(myShifts([shift("me", 0, 10), shift("sam", 20, 30)], "me")).toEqual([
      { startsAt: new Date(0), endsAt: new Date(10), then: null },
    ]);
  });

  it("keeps the last shift that was read, also one that has not started, with who follows", () => {
    expect(myShifts([shift("sam", 0, 20), shift("me", 20, 30)], "me", shift("sam", 30, 40))).toEqual([{ startsAt: new Date(20), endsAt: new Date(30), then: person("sam") }]);
    expect(myShifts([shift("me", 0, 10)], "me", null)).toEqual([{ startsAt: new Date(0), endsAt: new Date(10), then: null }]);
    expect(myShifts([shift("me", 0, 10)], "me", shift("sam", 15, 20))).toEqual([{ startsAt: new Date(0), endsAt: new Date(10), then: null }]);
  });
});

describe("getMobileOnCall", () => {
  it("returns the person's shifts over two projects, joined where cover continues them, and no end when alone", async () => {
    const org = await addOrg("Acme");
    const one = await addProject(org, "One");
    const two = await addProject(org, "Two");
    const me = await addUser("Maya", org, "org_owner", { [one]: "project_admin", [two]: "project_admin" });
    const sam = await addUser("Sam", org, "project_editor", { [two]: "project_editor" });
    const priya = await addUser("Priya", org, "project_editor", { [two]: "project_editor" });
    const anchor = new Date().toISOString().slice(0, 10);
    const todayStart = new Date(Date.parse(`${anchor}T00:00:00.000Z`));
    const alone = await addSchedule(org, "Alone", [me], anchor);
    const joined = await addSchedule(org, "Joined", [me, sam, priya], anchor);
    await addPolicy(org, one, alone);
    await addPolicy(org, two, joined);
    // Maya covers Sam's day tomorrow, continuing today's shift; the day after is Priya.
    await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at, created_by_user_id)
      VALUES (${randomUUID()}, ${joined}, ${me}, ${iso(new Date(todayStart.getTime() + DAY))}::timestamptz, ${iso(new Date(todayStart.getTime() + 2 * DAY))}::timestamptz, ${sam})`;

    const result = await getMobileOnCall(me);
    expect(result.waiting).toEqual([]);
    expect(result.schedules.map((schedule) => schedule.id).sort()).toEqual([alone, joined].sort());

    const aloneView = result.schedules.find((schedule) => schedule.id === alone)!;
    expect(aloneView.project).toEqual({ id: one, name: "One" });
    expect(aloneView.mine).toHaveLength(1);
    expect(aloneView.mine[0]).toMatchObject({ endsAt: null, then: null });

    const joinedView = result.schedules.find((schedule) => schedule.id === joined)!;
    expect(joinedView.project).toEqual({ id: two, name: "Two" });
    expect(joinedView.mine[0]).toEqual({
      startsAt: todayStart,
      endsAt: new Date(todayStart.getTime() + 2 * DAY),
      then: { id: priya, name: "Priya" },
    });
    expect(joinedView.mine.length).toBeGreaterThan(1);
  });

  it("keeps the only coming turn of someone in a long weekly rotation", async () => {
    const org = await addOrg("Acme");
    const project = await addProject(org, "One");
    const team = [];
    for (const name of ["Ana", "Ben", "Cleo", "Dana"]) team.push(await addUser(name, org, "project_editor", { [project]: "project_editor" }));
    const me = await addUser("Maya", org, "project_editor", { [project]: "project_editor" });
    // Ana's week began two days ago, so Maya's begins in 26 days and ends in 33.
    const anchor = new Date(Date.now() - 2 * DAY).toISOString().slice(0, 10);
    const schedule = await addSchedule(org, "Long", [...team, me], anchor);
    await client`UPDATE on_call_schedules SET rotation = 'weekly' WHERE id = ${schedule}`;
    await addPolicy(org, project, schedule);
    const start = new Date(Date.parse(`${anchor}T00:00:00.000Z`) + 28 * DAY);
    expect((await getMobileOnCall(me)).schedules[0]!.mine).toEqual([{ startsAt: start, endsAt: new Date(start.getTime() + 7 * DAY), then: { id: team[0], name: "Ana" } }]);
  });

  it("never returns schedules or waiting incidents from a project or organization the person lost access to", async () => {
    const org = await addOrg("Acme");
    const mineProject = await addProject(org, "Mine");
    const lostProject = await addProject(org, "Lost");
    const otherOrg = await addOrg("Other");
    const otherProject = await addProject(otherOrg, "Theirs");
    const me = await addUser("Maya", org, "project_editor", { [mineProject]: "project_editor" });
    // Leftover rows on a project and an organization the person cannot reach any more.
    const accessible = await addSchedule(org, "Mine", [me]);
    const lostSchedule = await addSchedule(org, "Lost", [me]);
    const otherSchedule = await addSchedule(otherOrg, "Theirs", [me]);
    await addPolicy(org, mineProject, accessible);
    await addPolicy(org, lostProject, lostSchedule);
    await addPolicy(otherOrg, otherProject, otherSchedule);
    const accessibleIncident = await addWaiting(org, mineProject, me, "Accessible incident");
    const lostIncident = await addWaiting(org, lostProject, me, "Lost incident");
    const otherIncident = await addWaiting(otherOrg, otherProject, me, "Other org incident");

    const result = await getMobileOnCall(me);
    expect(result.schedules.map((schedule) => schedule.id)).toEqual([accessible]);
    expect(result.waiting.map((incident) => incident.id)).toEqual([accessibleIncident]);
    expect([lostSchedule, otherSchedule, lostIncident, otherIncident]).toHaveLength(4);
    expect(await client`SELECT 1 FROM on_call_schedule_members WHERE user_id = ${me}`).toHaveLength(3);
    expect(await client`SELECT 1 FROM on_call_deliveries WHERE user_id = ${me}`).toHaveLength(3);
  });

  it("keeps a paged incident in the list while a hold outlasts two days, until paging really stops", async () => {
    const org = await addOrg("Acme");
    const project = await addProject(org, "Mine");
    const me = await addUser("Maya", org, "project_editor", { [project]: "project_editor" });
    const id = await addWaiting(org, project, me, "Held incident");
    await client`UPDATE sre_incidents SET created_at = now() - interval '3 days' WHERE id = ${id}`;
    await client`UPDATE on_call_runs SET opened_at = (SELECT created_at FROM sre_incidents WHERE id = ${id}) WHERE incident_id = ${id}`;
    await client`INSERT INTO sre_incident_timeline_events (id, incident_id, event_type, actor_type, event_data)
      SELECT gen_random_uuid(), r.incident_id, 'notification', 'system', jsonb_build_object('state', 'paging_held', 'runId', r.id, 'position', r.position)
      FROM on_call_runs r WHERE r.incident_id = ${id}`;
    expect((await getMobileOnCall(me)).waiting.map((incident) => incident.id)).toEqual([id]);
    await client`UPDATE on_call_runs SET status = 'stopped' WHERE incident_id = ${id}`;
    expect((await getMobileOnCall(me)).waiting).toEqual([]);
  });

  it("does not return a schedule no escalation policy uses", async () => {
    const org = await addOrg("Acme");
    const project = await addProject(org, "P");
    const me = await addUser("Maya", org, "org_owner", { [project]: "project_admin" });
    await addSchedule(org, "Unused", [me]);
    expect((await getMobileOnCall(me)).schedules).toEqual([]);
  });

  it("shows nobody on call while the plan does not include it", async () => {
    const org = await addOrg("Acme");
    const project = await addProject(org, "P");
    const me = await addUser("Maya", org, "org_owner", { [project]: "project_admin" });
    await addPolicy(org, project, await addSchedule(org, "Primary", [me]));
    expect((await getMobileOnCall(me)).schedules).toHaveLength(1);
    mockPolar = true;
    try {
      expect((await getMobileOnCall(me)).schedules).toEqual([]);
    } finally {
      mockPolar = false;
    }
  });

  it("returns a schedule used by two projects once", async () => {
    const org = await addOrg("Acme");
    const one = await addProject(org, "One");
    const two = await addProject(org, "Two");
    const me = await addUser("Maya", org, "org_owner", { [one]: "project_admin", [two]: "project_admin" });
    const shared = await addSchedule(org, "Shared", [me]);
    await addPolicy(org, one, shared);
    await addPolicy(org, two, shared);
    const result = await getMobileOnCall(me);
    expect(result.schedules).toHaveLength(1);
    expect(result.schedules[0]).toMatchObject({ id: shared, project: { id: one, name: "One" }, canCover: true });
  });

  it("opens a schedule through a project where the person can update incidents", async () => {
    const org = await addOrg("Acme");
    const viewerProject = await addProject(org, "Alpha");
    const editorProject = await addProject(org, "Beta");
    const me = await addUser("Maya", org, "project_editor", { [viewerProject]: "project_viewer", [editorProject]: "project_editor" });
    const shared = await addSchedule(org, "Shared", [me]);
    await addPolicy(org, viewerProject, shared);
    await addPolicy(org, editorProject, shared);
    const result = await getMobileOnCall(me);
    expect(result.schedules).toHaveLength(1);
    expect(result.schedules[0]).toMatchObject({ id: shared, project: { id: editorProject, name: "Beta" }, canCover: true });
  });

  it("returns no shifts and no cover for a viewer in the only using project", async () => {
    const org = await addOrg("Acme");
    const project = await addProject(org, "P");
    const me = await addUser("Maya", org, "project_viewer", { [project]: "project_viewer" });
    const schedule = await addSchedule(org, "Solo", [me]);
    await addPolicy(org, project, schedule);
    const result = await getMobileOnCall(me);
    expect(result.schedules).toHaveLength(1);
    expect(result.schedules[0]).toMatchObject({ id: schedule, project: { id: project, name: "P" }, canCover: false, mine: [] });
  });
});

describe("GET /api/mobile/on-call", () => {
  it("refuses a request without a phone session", async () => {
    mockSession.mockResolvedValue(null);
    const missing = await GET();
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: "Authentication required" });

    mockSession.mockResolvedValue({ user: { id: randomUUID(), name: "Maya", email: "maya@example.test" }, session: { token: randomUUID() } });
    const browser = await GET();
    expect(browser.status).toBe(403);
    expect(await browser.json()).toMatchObject({ code: "NOT_A_PHONE" });
  });
});
