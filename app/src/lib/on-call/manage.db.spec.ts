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

const mockSubscribed = jest.fn();
jest.mock("@/lib/services/subscription-service", () => {
  class SubscriptionAccessDeniedError extends Error {}
  return { SubscriptionAccessDeniedError, subscriptionService: { blockUntilSubscribed: (...args: unknown[]) => mockSubscribed(...args) } };
});
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@/lib/rbac/middleware", () => {
  const { checkRolePermissions } = jest.requireActual("@/lib/rbac/permissions");
  return { checkPermissionWithContext: (resource: string, action: string, actor: { project: { userRole: string } }) => checkRolePermissions(actor.project.userRole, { [resource]: [action] }) };
});
const mockAllow = { allowed: true, remaining: 1 };
const mockTestLimit = jest.fn();
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkOnCallWriteRateLimit: jest.fn(async () => mockAllow), checkOnCallTestRateLimit: () => mockTestLimit() }));
jest.mock("@/lib/notification-providers/crypto", () => ({ decryptNotificationProviderConfig: (config: unknown) => config }));
jest.mock("@/lib/mobile/enabled", () => ({ isMobileAppEnabled: () => true }));
jest.mock("./page-send", () => ({ sendDelivery: jest.fn().mockResolvedValue("sent") }));

import { SubscriptionAccessDeniedError } from "@/lib/services/subscription-service";

import { onCallTick } from "./engine";
import {
  addCover, createPolicy, createSchedule, deletePolicy, deleteSchedule, escalateNow, getSchedule, incidentPaging, listOnCallPeople, listPolicies, listSchedules, pageLog, passTo,
  removeCover, saveSettings, scheduleCalendar, sendTestPage, updatePolicy, updateSchedule, type OnCallActor,
} from "./manage";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `oncall_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;


const org = randomUUID();
const project = randomUUID();
const otherProject = randomUUID();
const people = { you: randomUUID(), sam: randomUUID(), viewer: randomUUID() };
const service = randomUUID();
const chat = randomUUID();
const pager = randomUUID();
const actor = (role = "project_admin", projectId = project): OnCallActor => ({ userId: people.you, organizationId: org, orgPendingDeletion: false, project: { id: projectId, userRole: role } });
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
  await client`INSERT INTO organization (id, name, slug, created_at, on_call_enabled_at) VALUES (${org}, 'o', ${org}, now(), now() - interval '1 day')`;
  for (const id of [project, otherProject]) await client`INSERT INTO projects (id, organization_id, name) VALUES (${id}, ${org}, ${id})`;
  for (const [name, id] of Object.entries(people)) {
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${id}, ${name}, ${`${name}@example.test`}, true, now(), now())`;
    const role = name === "viewer" ? "project_viewer" : "project_editor";
    await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${id}, ${role}, now())`;
    await client`INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (${randomUUID()}, ${project}, ${id}, ${role}, now())`;
  }
  await client`INSERT INTO sre_services (id, organization_id, project_id, name) VALUES (${service}, ${org}, ${project}, 'api')`;
  await client`INSERT INTO notification_providers (id, organization_id, project_id, name, type, config, is_enabled) VALUES
    (${chat}, ${org}, ${project}, 'ops', 'slack', '{}'::jsonb, true), (${pager}, ${org}, ${project}, 'pd', 'webhook', '{"preset":"pagerduty"}'::jsonb, true)`;
}, 120_000);
beforeEach(async () => {
  mockSubscribed.mockReset().mockResolvedValue(undefined);
  mockTestLimit.mockReset().mockResolvedValue(mockAllow);
  await client`UPDATE organization SET on_call_enabled_at = now() - interval '1 day'`;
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
    const cover = { userId: people.sam, startsAt: new Date(Date.now() - 1000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString() };
    const covered = ok(await addCover(actor("project_editor"), schedule.id, cover)).schedule;
    expect(covered.onCallNow).toMatchObject({ person: { name: "sam" }, cover: true });
    expect(await removeCover(actor("project_editor", otherProject), schedule.id, covered.covers[0]!.id)).toMatchObject({ code: "not_found" });
    expect(ok(await removeCover(actor("project_editor"), schedule.id, covered.covers[0]!.id)).schedule.onCallNow).toMatchObject({ person: { name: "you" } });
    expect(await addCover(actor(), schedule.id, { ...cover, endsAt: cover.startsAt })).toMatchObject({ code: "invalid" });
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
    expect(await createSchedule(actor(), weekly)).toMatchObject({ code: "conflict", error: "This project already has a schedule with that name" });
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
  it("lets a viewer read, an editor not configure, and nobody reach another project", async () => {
    const { schedule } = ok(await createSchedule(actor(), weekly));
    expect(ok(await listSchedules(actor("project_viewer"))).schedules).toHaveLength(1);
    expect(await createSchedule(actor("project_editor"), { ...weekly, name: "x" })).toMatchObject({ code: "forbidden" });
    expect(await addCover(actor("project_viewer"), schedule.id, { userId: people.sam, startsAt: new Date(), endsAt: new Date(Date.now() + 1000_000) })).toMatchObject({ code: "forbidden" });
    for (const attempt of [getSchedule, deleteSchedule]) expect(await attempt(actor("project_admin", otherProject), schedule.id)).toMatchObject({ code: "not_found" });
    expect(await updateSchedule(actor("project_admin", otherProject), schedule.id, { name: "x" })).toMatchObject({ code: "not_found" });
  });

  it("does nothing while the beta is off", async () => {
    await client`UPDATE organization SET on_call_enabled_at = NULL`;
    expect(await listSchedules(actor())).toMatchObject({ code: "not_found" });
    expect(await createSchedule(actor(), weekly)).toMatchObject({ code: "not_found" });
  });

  it("needs a plan to add, not to delete", async () => {
    const { schedule } = ok(await createSchedule(actor(), weekly));
    mockSubscribed.mockRejectedValue(new (SubscriptionAccessDeniedError as unknown as new (m: string) => Error)("no plan"));
    expect(await createSchedule(actor(), { ...weekly, name: "x" })).toMatchObject({ code: "subscription_required" });
    ok(await deleteSchedule(actor(), schedule.id));
  });
});

describe("policies", () => {
  it("covers the project and services, and moves a service from one policy to another", async () => {
    const first = ok(await createPolicy(actor(), { name: "A", steps: [toUser(people.you), { targetType: "channel", targetId: chat, waitMinutes: 10 }], wholeProject: true, serviceIds: [service] })).policy;
    expect(first).toMatchObject({ repeatCount: 1, wholeProject: true, services: [{ name: "api" }], steps: [{ targetName: "you" }, { targetName: "ops" }] });
    const second = ok(await createPolicy(actor(), { name: "B", steps: [toUser(people.sam)], serviceIds: [service] })).policy;
    expect(second.services).toHaveLength(1);
    expect(ok(await listPolicies(actor())).policies.find((p) => p.name === "A")).toMatchObject({ wholeProject: true, services: [] });
    expect(ok(await updatePolicy(actor(), second.id, { serviceIds: [] })).policy.services).toEqual([]);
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
  ok(await escalateNow(actor("project_editor"), id, paging.position));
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
  expect(ok(await getSchedule(actor(), schedule.id)).schedule.noPhone.map((person) => person.name).sort()).toEqual(["sam", "you"]);
});

describe("calendar", () => {
  const day = (n: number) => new Date(Date.now() + n * 86_400_000);

  it("shows past and future days with cover that ended long ago, and only to its own project", async () => {
    const { schedule } = ok(await createSchedule(actor(), { ...weekly, name: "Calendar" }));
    const [cover] = await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at) VALUES (uuidv7(), ${schedule.id}, ${people.sam}, ${day(-20).toISOString()}::timestamptz, ${day(-19).toISOString()}::timestamptz) RETURNING id`;
    const { shifts } = ok(await scheduleCalendar(actor("project_viewer"), schedule.id, { from: day(-25).toISOString(), to: day(30).toISOString() }));
    expect(shifts).toContainEqual(expect.objectContaining({ coverId: cover!.id, person: { id: people.sam, name: "sam" } }));
    expect(shifts.at(-1)!.endsAt.getTime()).toBeGreaterThanOrEqual(day(30).getTime() - 1000);
    expect(await scheduleCalendar(actor("project_admin", otherProject), schedule.id, { from: day(0), to: day(1) })).toMatchObject({ ok: false, code: "not_found" });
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
