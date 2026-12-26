/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`). Real locks: one connection holds what paging or an account deletion
// takes first, and asks for the schedule while the other side is waiting. Only one order lets both finish.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { NextRequest } from "next/server";
import { drizzle } from "drizzle-orm/postgres-js";

let mockDatabase: ReturnType<typeof drizzle>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
jest.mock("@/lib/auth-context", () => ({ requireUserAuthContext: jest.fn(), isAuthError: jest.fn(() => false) }));
jest.mock("@/lib/session-cache", () => ({ getCachedAuthSession: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/security/same-origin", () => ({ ...jest.requireActual("@/lib/security/same-origin"), requireSessionSameOrigin: () => null }));
jest.mock("@/lib/user-avatar", () => ({ pruneAvatars: jest.fn() }));
jest.mock("@/lib/services/subscription-service", () => {
  class SubscriptionAccessDeniedError extends Error {}
  return { SubscriptionAccessDeniedError, subscriptionService: { blockUntilSubscribed: jest.fn() } };
});
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ ...jest.requireActual("@/lib/sre/sre-rate-limiter"), checkOnCallWriteRateLimit: jest.fn(async () => ({ allowed: true })) }));
jest.mock("./page-send", () => ({ sendDelivery: jest.fn(async () => "sent"), ringAgain: jest.fn(), sendHandled: jest.fn() }));

import { DELETE, PUT } from "@/app/api/organizations/members/[memberId]/route";
import { DELETE as leaveProject, PUT as setProjectRole } from "@/app/api/projects/[id]/members/route";
import { requireUserAuthContext } from "@/lib/auth-context";
import { deleteUserAccount } from "@/lib/deletion/user-account";

import { onCallTick } from "./engine";
import { addCover, removeCover, updateSchedule, type OnCallActor } from "./manage";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `oncall_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let [org, project, admin, member, other, schedule, incident, cover]: string[] = [];

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${databaseName}`;
  await promisify(execFile)(process.execPath, [path.join(APP_ROOT, "scripts/db-migrate.js")], {
    cwd: APP_ROOT, env: { ...process.env, DATABASE_URL: url.toString(), SELF_HOSTED: "true", NODE_ENV: "test" }, timeout: 90_000,
  });
  client = postgres(url.toString(), { max: 10, onnotice: () => {} });
  mockDatabase = drizzle(client);
}, 120_000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

/** `member` is on call for the project and has an incident that pages. `other` covers later today. */
beforeEach(async () => {
  await client`TRUNCATE organization, "user" CASCADE`;
  [org, project, admin, member, other, schedule, incident, cover] = Array.from({ length: 8 }, () => randomUUID());
  await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${org!}, 'o', ${org!}, now())`;
  await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${project!}, ${org!}, 'p', ${project!})`;
  for (const [id, role] of [[admin!, "org_owner"], [member!, "project_editor"], [other!, "project_editor"]] as const) {
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${id}, 'u', ${`${id}@example.test`}, true, now(), now())`;
    await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org!}, ${id}, ${role}, now())`;
    if (role === "project_editor") await client`INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (${randomUUID()}, ${project!}, ${id}, ${role}, now())`;
  }
  await client`INSERT INTO on_call_schedules (id, organization_id, name, timezone, rotation, handoff_time, anchor_date, announced_user_id, next_check_at) VALUES (${schedule!}, ${org!}, 'Primary', 'UTC', 'weekly', '00:00', (now() AT TIME ZONE 'UTC')::date - 3, ${other!}, now() + interval '1 hour')`;
  for (const [position, id] of [member!, other!].entries()) await client`INSERT INTO on_call_schedule_members (id, schedule_id, user_id, position) VALUES (${randomUUID()}, ${schedule!}, ${id}, ${position})`;
  await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at) VALUES (${cover!}, ${schedule!}, ${other!}, now() + interval '1 hour', now() + interval '2 hours')`;
  const policy = randomUUID();
  await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps, repeat_count) VALUES (${policy}, ${org!}, ${project!}, 'P', ${JSON.stringify([{ targetType: "schedule", targetId: schedule!, waitMinutes: 5 }])}::text::jsonb, 0)`;
  await client`INSERT INTO notification_policies (id, organization_id, project_id, escalation_policy_id, escalation_policy_since) VALUES (${randomUUID()}, ${org!}, ${project!}, ${policy}, now() - interval '1 hour')`;
  await client`INSERT INTO sre_incidents (id, incident_number, organization_id, project_id, title, severity, status, created_at, assignee_user_id) VALUES (${incident!}, 1, ${org!}, ${project!}, 'Down', 'sev1', 'triggered', now(), ${member!})`;
  jest.mocked(requireUserAuthContext).mockResolvedValue({ userId: admin!, organizationId: org!, projectId: null, isCliAuth: false } as never);
});

const actor = (): OnCallActor => ({ userId: admin!, organizationId: org!, orgPendingDeletion: false, project: { id: project!, userRole: "org_owner" } });
const answered = async (response: Promise<Response>) => ({ ok: (await response).ok });
const memberUrl = () => `http://localhost/api/organizations/members/${member}`;
const projectUrl = () => `http://localhost/api/projects/${project}/members`;
const inMember = () => ({ params: Promise.resolve({ memberId: member! }) });
const inProject = () => ({ params: Promise.resolve({ id: project! }) });
type Act = [string, () => Promise<{ ok: boolean }>];
const changes: Act[] = [
  ["a role change", () => answered(PUT(new NextRequest(memberUrl(), { method: "PUT", body: JSON.stringify({ role: "project_viewer" }) }), inMember()))],
  ["a removal from the organization", () => answered(DELETE(new NextRequest(memberUrl(), { method: "DELETE" }), inMember()))],
  ["a lower role in the project", () => answered(setProjectRole(new NextRequest(projectUrl(), { method: "PUT", body: JSON.stringify({ userId: member, role: "project_viewer" }) }), inProject()))],
  ["a removal from the project", () => answered(leaveProject(new NextRequest(`${projectUrl()}?userId=${member}`, { method: "DELETE" }), inProject()))],
];

/** Runs `act` while `first` is held, then takes the schedule as well. */
async function against(first: (tx: postgres.TransactionSql) => Promise<unknown>, act: () => Promise<unknown>) {
  let result!: Promise<unknown>;
  let done = false;
  await client.begin(async (tx) => {
    await first(tx);
    result = act().finally(() => { done = true; });
    result.catch(() => {});
    for (let waiting = 0; !waiting && !done; ) {
      [{ waiting }] = await client<[{ waiting: number }]>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    }
    await tx`SELECT 1 FROM on_call_schedules WHERE id = ${schedule!} FOR UPDATE`;
  });
  return result;
}
const tick = async () => { await onCallTick(); return { ok: true }; };
const holdIncident = (tx: postgres.TransactionSql) => tx`SELECT 1 FROM sre_incidents WHERE id = ${incident!} FOR SHARE`;
const holdOrganization = (tx: postgres.TransactionSql) => tx`SELECT 1 FROM organization WHERE id = ${org!} FOR UPDATE`;
const deletion: Act = ["an account deletion", () => deleteUserAccount({ userId: member!, actorUserId: member!, confirmedOrganizationIds: [], deletedOrganizationIds: [], onOrganizationRequested: async () => {}, audit: async () => {} })];

it.each([...changes, deletion])("%s and a page of the same incident both finish", async (_name, act) => {
  expect(await against(holdIncident, act)).toMatchObject({ ok: true });
}, 30_000);

it.each<Act>([
  ...changes,
  ["a new cover", () => addCover(actor(), schedule!, { userId: other!, startsAt: new Date().toISOString(), endsAt: new Date(Date.now() + 7_200_000).toISOString() })],
  ["a cover that ends", () => removeCover(actor(), schedule!, cover!)],
  ["a new rotation", () => updateSchedule(actor(), schedule!, { memberIds: [other!] })],
  ["a page", async () => {
    await client`INSERT INTO on_call_runs (id, organization_id, project_id, incident_id, opened_at, policy_id, steps, repeat_count)
      SELECT ${randomUUID()}, i.organization_id, i.project_id, i.id, i.created_at, p.id, p.steps, p.repeat_count FROM sre_incidents i, escalation_policies p`;
    await tick();
    // The timer only logs a deadlock: the page is then missing.
    return { ok: (await client`SELECT 1 FROM on_call_deliveries WHERE kind = 'page'`).length > 0 };
  }],
  ["a shift that starts", async () => {
    await client`UPDATE sre_incidents SET status = 'resolved'`;
    await client`UPDATE on_call_schedules SET next_check_at = now()`;
    return tick();
  }],
])("%s and an account deletion in the organization both finish", async (_name, act) => {
  expect(await against(holdOrganization, act)).toMatchObject({ ok: true });
}, 30_000);

it("sees a cover that is being added for the person at the same moment, or refuses it", async () => {
  await client`DELETE FROM on_call_schedule_members WHERE user_id = ${member!}`;
  await client`DELETE FROM on_call_overrides`;
  const range = { startsAt: new Date(Date.now() - 1000).toISOString(), endsAt: new Date(Date.now() + 7_200_000).toISOString() };
  // The schedule is held, so the cover waits with the person locked, and the role change waits for the cover.
  let added!: ReturnType<typeof addCover>;
  let changed!: Promise<Response>;
  const waitFor = async (n: number) => {
    for (let waiting = 0, until = Date.now() + 10_000; waiting < n && Date.now() < until; ) [{ waiting }] = await client<[{ waiting: number }]>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
  };
  await client.begin(async (tx) => {
    await tx`SELECT 1 FROM on_call_schedules WHERE id = ${schedule!} FOR UPDATE`;
    added = addCover(actor(), schedule!, { userId: member!, ...range });
    await waitFor(1);
    changed = PUT(new NextRequest(memberUrl(), { method: "PUT", body: JSON.stringify({ role: "project_viewer" }) }), inMember());
    await Promise.race([waitFor(2), changed]);
  });
  expect(await added).toMatchObject({ ok: true });
  expect((await (await changed).json()).data.offCall).toMatchObject([{ id: schedule, projects: ["p"], nobodyLeft: [] }]);
  expect(await addCover(actor(), schedule!, { userId: member!, ...range })).toMatchObject({ ok: false, code: "invalid" });
}, 30_000);
