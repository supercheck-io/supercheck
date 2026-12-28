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
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
jest.mock("@/lib/queue", () => ({ getRedisConnection: jest.fn(async () => { throw new Error("no redis"); }), queueLogger: { error: jest.fn(), warn: jest.fn() } }));
jest.mock("@/lib/sentry-lazy", () => ({ reportProblem: jest.fn() }));
const mockSend = jest.fn();
jest.mock("./page-send", () => ({ sendDelivery: (...a: unknown[]) => mockSend(...a), ringAgain: jest.fn(), sendHandled: jest.fn() }));
let mockPolar = true;
jest.mock("@/lib/feature-flags", () => ({ ...jest.requireActual("@/lib/feature-flags"), isPolarEnabled: () => mockPolar }));
const mockPlan = jest.fn();
jest.mock("@/lib/services/subscription-service", () => ({
  SubscriptionAccessDeniedError: class extends Error {},
  subscriptionService: { getOrganizationPlan: (...a: unknown[]) => mockPlan(...a), blockUntilSubscribed: async () => undefined },
}));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));
const mockAllow = { allowed: true, remaining: 1 };
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkOnCallWriteRateLimit: jest.fn(async () => mockAllow), checkOnCallTestRateLimit: jest.fn(async () => mockAllow) }));
const mockEmail = jest.fn();
const mockContent = jest.fn();
jest.mock("@/lib/email-service", () => ({ EmailService: { getInstance: () => ({ sendEmailToMultiple: (...a: unknown[]) => mockEmail(...a) }) } }));
jest.mock("@/lib/email-renderer", () => ({ renderOnCallEndingEmail: jest.fn(async (content: unknown) => { mockContent(content); return ({ subject: "On-call paging stops on", text: "t", html: "h" }); }) }));

import catalog from "@/lib/billing/plan-catalog.json";
import { buildTrialEntitlement, trialPlanLimits } from "@/lib/execution/trial-limits";

import { onCallTick, stopOnCallTimer } from "./engine";
import { onCallIsBehind } from "./health";
import { createPolicy, createSchedule, setUpOnCall, deletePolicy, updateSchedule, type OnCallActor } from "./manage";
import { watchShifts } from "./shift-changes";
import { whoIsPaged, whyNotPaged } from "./who-is-paged";
import { trialEndStopsPaging } from "./plan";
import { tellOnCallEnded, warnOnCallEnding } from "./plan-ending";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `oncallplan_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const org = randomUUID();
const project = randomUUID();
const otherProject = randomUUID();
const owner = randomUUID();
const admin = randomUUID();
const actor = (projectId = project) => ({ userId: owner, organizationId: org, project: { id: projectId, name: "p", userRole: "org_owner" } }) as unknown as OnCallActor;
const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY);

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
  await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, 'Acme', ${org}, now())`;
  for (const id of [project, otherProject]) await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${id}, ${org}, 'p', ${id})`;
  for (const [id, role] of [[owner, "org_owner"], [admin, "org_admin"]] as const) {
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${id}, ${role}, ${`${role}@example.test`}, true, now(), now())`;
    await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${id}, ${role}, now())`;
  }
}, 100_000);

afterAll(async () => {
  stopOnCallTimer();
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

type Billing = { plan?: string | null; status?: string; endsAt?: Date | null; customer?: string | null };
const billing = ({ plan = "plus", status = "active", endsAt = null, customer = "cus_1" }: Billing) =>
  client`UPDATE organization SET subscription_plan = ${plan}, subscription_status = ${status}, subscription_ends_at = ${endsAt?.toISOString() ?? null}, polar_customer_id = ${customer}, on_call_ending_notified_for = NULL, on_call_ended_notified_at = NULL WHERE id = ${org}`;
const trial = async (days: number) => {
  const row = buildTrialEntitlement(org, inDays(days - 30));
  await mockDatabase.insert((await import("@/db/schema")).executionEntitlements).values(row);
};

beforeEach(async () => {
  mockPolar = true;
  mockSend.mockReset().mockResolvedValue("sent");
  mockEmail.mockReset().mockResolvedValue({ sentCount: 1, failedAddresses: [] });
  mockPlan.mockReset().mockImplementation(async () => ({ id: "row", ...catalog.plus.limits, plan: "plus" }));
  for (const table of ["on_call_deliveries", "on_call_runs", "sre_incidents", "notification_policies", "escalation_policies", "on_call_schedules", "execution_entitlements"]) await client.unsafe(`DELETE FROM ${table}`);
  await client`UPDATE projects SET status = 'active' WHERE organization_id = ${org}`;
  await client`UPDATE organization SET deletion_requested_at = NULL WHERE id = ${org}`;
  await client`UPDATE "user" SET email_verified = true`;
  await billing({});
});

describe("plan rows", () => {
  it.each([["plus", 1], ["pro", null], ["unlimited", null]])("%s", async (plan, expected) => {
    const [row] = await client`SELECT max_on_call_schedules AS s, max_escalation_policies AS p FROM plan_limits WHERE plan = ${plan}`;
    expect(row).toEqual({ s: expected, p: expected });
  });

  it("gives a plan added without them no on-call, never unlimited", async () => {
    const [column] = await client`SELECT column_default FROM information_schema.columns WHERE table_name = 'plan_limits' AND column_name = 'max_on_call_schedules'`;
    expect(column!.column_default).toBe("0");
  });
});

describe("creating within the plan", () => {
  const schedule = (name: string) => createSchedule(actor(), { name, timezone: "UTC", rotation: "daily", handoffTime: "09:00", memberIds: [owner] });
  const policy = (name: string, projectId = project) => createPolicy(actor(projectId), { name, steps: [{ targetType: "user", targetId: owner, waitMinutes: 5 }] });

  it("Plus gets one schedule, also when two are created at once", async () => {
    const results = await Promise.all([schedule("A"), schedule("B")]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toEqual({ ok: false, code: "subscription_required", error: "Your Plus plan includes 1 on-call schedule. Upgrade to Pro to add more." });
  });

  it("Plus gets one escalation policy across all its projects, and a deleted project frees it", async () => {
    expect((await policy("A")).ok).toBe(true);
    expect(await policy("B", otherProject)).toMatchObject({ ok: false, code: "subscription_required", error: "Your Plus plan includes 1 escalation policy. Upgrade to Pro to add more." });
    await client`UPDATE projects SET status = 'deleted' WHERE id = ${project}`;
    expect((await policy("B", otherProject)).ok).toBe(true);
  });

  it("a trial has the same limits as Plus", async () => {
    mockPlan.mockResolvedValue(trialPlanLimits({ ...buildTrialEntitlement(org) } as never));
    expect((await schedule("A")).ok).toBe(true);
    expect(await schedule("B")).toMatchObject({ ok: false, error: "Your free trial includes 1 on-call schedule. Upgrade to Pro to add more." });
  });

  it("a plan without on-call names what to do", async () => {
    mockPlan.mockResolvedValue({ id: "row", plan: "free", maxOnCallSchedules: 0, maxEscalationPolicies: 0 });
    expect(await schedule("A")).toMatchObject({ ok: false, code: "subscription_required", error: "On-call is not included in your Free plan. Upgrade to Plus or Pro to use it." });
  });

  it("the short form needs room for both, and leaves nothing behind without it", async () => {
    const setUp = () => setUpOnCall(actor(), { timezone: "UTC", rotation: "daily", handoffTime: "09:00", memberIds: [owner], waitMinutes: 5 });
    expect((await policy("A", otherProject)).ok).toBe(true);
    expect(await setUp()).toMatchObject({ ok: false, code: "subscription_required", error: "Your Plus plan includes 1 escalation policy. Upgrade to Pro to add more." });
    expect(await client`SELECT 1 FROM on_call_schedules`).toHaveLength(0);
    await client`DELETE FROM escalation_policies`;
    expect((await setUp()).ok).toBe(true);
    await client`DELETE FROM escalation_policies`;
    expect(await setUp()).toMatchObject({ ok: false, error: "Your Plus plan includes 1 on-call schedule. Upgrade to Pro to add more." });
    expect(await client`SELECT 1 FROM escalation_policies`).toHaveLength(0);
  });

  it("Pro and self-hosted are not limited by a plan", async () => {
    mockPlan.mockResolvedValue({ id: "row", ...catalog.pro.limits, plan: "pro" });
    for (const name of ["A", "B"]) expect((await schedule(name)).ok).toBe(true);
    mockPolar = false;
    mockPlan.mockRejectedValue(new Error("must not be asked"));
    for (const name of ["C", "D"]) expect((await schedule(name)).ok).toBe(true);
  });

  it("after a move from Pro to Plus everything stays editable; only new ones are refused", async () => {
    mockPlan.mockResolvedValue({ id: "row", ...catalog.pro.limits, plan: "pro" });
    const [a] = [await schedule("A"), await schedule("B")];
    const [p] = [await policy("A"), await policy("B")];
    if (!a.ok || !p.ok) throw new Error("setup");
    mockPlan.mockResolvedValue({ id: "row", ...catalog.plus.limits, plan: "plus" });
    expect((await updateSchedule(actor(), a.schedule.id, { name: "A2" })).ok).toBe(true);
    expect((await schedule("C")).ok).toBe(false);
    expect((await deletePolicy(actor(), p.policy.id)).ok).toBe(true);
    expect((await policy("C")).ok).toBe(false);
  });
});

describe("paging follows the plan", () => {
  let number = 0;
  async function incident() {
    const id = randomUUID();
    number += 1;
    await client`INSERT INTO sre_incidents (id, incident_number, organization_id, project_id, title, severity, status, created_at) VALUES (${id}, ${number}, ${org}, ${project}, 't', 'sev1', 'triggered', now() - interval '10 minutes')`;
    return id;
  }
  async function policies(n = 1) {
    for (let i = 0; i < n; i += 1) {
      const id = randomUUID();
      await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps, repeat_count) VALUES (${id}, ${org}, ${project}, ${id}, ${JSON.stringify([owner, admin].map((targetId) => ({ targetType: "user", targetId, waitMinutes: 5 })))}::text::jsonb, 0)`;
      if (!i) await client`INSERT INTO notification_policies (id, organization_id, project_id, escalation_policy_id, escalation_policy_since) VALUES (${randomUUID()}, ${org}, ${project}, ${id}, now() - interval '1 hour')`;
    }
  }
  const runs = async () => (await client`SELECT 1 FROM on_call_runs`).length;

  it.each<[string, () => unknown, number]>([
    ["an active plan", () => billing({}), 1],
    ["a late payment", () => billing({ status: "past_due" }), 1],
    ["a cancelled plan that still runs", () => billing({ status: "canceled", endsAt: inDays(1) }), 1],
    ["a cancelled plan that is over", () => billing({ status: "canceled", endsAt: inDays(-1) }), 0],
    ["a cancelled plan without an end date", () => billing({ status: "canceled" }), 0],
    ["no plan", () => billing({ plan: null, status: "none", customer: null }), 0],
    ["a running trial", async () => { await billing({ plan: null, status: "none", customer: null }); await trial(3); }, 1],
    ["a trial that is over", async () => { await billing({ plan: null, status: "none", customer: null }); await trial(-1); }, 0],
    ["self-hosted", async () => { await billing({ plan: null, status: "none", customer: null }); mockPolar = false; }, 1],
  ])("%s", async (_, change, expected) => {
    await policies();
    await incident();
    await change();
    // Nobody is to be paged, so nothing is late either.
    expect(await onCallIsBehind()).toBe(expected === 1);
    await onCallTick();
    expect(await runs()).toBe(expected);
    expect(mockSend).toHaveBeenCalledTimes(expected);
  });

  it("says that the plan is why nobody is paged, also when someone took the incident", async () => {
    await policies();
    const scope = { organizationId: org, projectId: project };
    expect(await whoIsPaged(scope, "sev1")).toMatchObject({ paged: true });
    await billing({ plan: null, status: "none", customer: null });
    expect(await whoIsPaged(scope, "sev1")).toEqual({ paged: false, reason: "not_in_plan" });
    for (const taken of [null, "5 seconds", "5 minutes"]) {
      const id = await incident();
      if (taken) await client`UPDATE sre_incidents SET acknowledged_at = created_at + ${taken}::interval WHERE id = ${id}`;
      await onCallTick();
      expect(await runs()).toBe(0);
      expect(await whyNotPaged(id)).toEqual({ reason: "not_in_plan" });
    }
    // The reason goes away with a new plan.
    await billing({});
    expect(await whoIsPaged(scope, "sev1")).toMatchObject({ paged: true });
  });

  it("goes on with more policies than Plus includes", async () => {
    await policies(3);
    await incident();
    await onCallTick();
    expect(await runs()).toBe(1);
  });

  it("pages without asking the billing provider", async () => {
    mockPlan.mockRejectedValue(new Error("provider down"));
    await policies();
    await incident();
    await onCallTick();
    expect(await runs()).toBe(1);
    expect(mockPlan).not.toHaveBeenCalled();
  });

  it("finishes a page in progress when the plan ends, and starts no new one", async () => {
    await policies();
    await incident();
    await onCallTick();
    await billing({ status: "canceled", endsAt: inDays(-1) });
    await client`UPDATE on_call_runs SET next_step_at = now() - interval '1 second'`;
    await incident();
    await onCallTick();
    expect(mockSend.mock.calls.map(([d]) => (d as { userId: string }).userId)).toEqual([owner, admin]);
    expect(await runs()).toBe(1);
  });

  it("asks nobody whether they still work on it once the plan ended, and pages nobody again without an answer", async () => {
    await policies();
    await client`UPDATE escalation_policies SET ask_again_minutes = 60`;
    const id = await incident();
    await onCallTick();
    await client`UPDATE sre_incidents SET acknowledged_at = now() - interval '2 hours', acknowledged_by_user_id = ${owner} WHERE id = ${id}`;
    const due = () => client`UPDATE on_call_runs SET ask_at = now() - interval '1 second'`;
    const over = { status: "canceled", endsAt: inDays(-1) };
    const run = async () => (await client`SELECT r.status, r.asked_at IS NOT NULL AS asked, i.acknowledged_at IS NOT NULL AS acknowledged FROM on_call_runs r JOIN sre_incidents i ON i.id = r.incident_id`)[0];
    mockSend.mockClear();

    await billing(over);
    await due();
    await onCallTick();
    expect(mockSend).not.toHaveBeenCalled();
    expect(await run()).toMatchObject({ asked: false, acknowledged: true });

    await billing({});
    await due();
    await onCallTick();
    expect(mockSend.mock.calls.map(([d]) => (d as { kind: string }).kind)).toEqual(["test"]);
    expect(await run()).toMatchObject({ asked: true });

    // The time to answer is up, but the plan ended meanwhile.
    await billing(over);
    await client`UPDATE on_call_deliveries SET sent_at = now() - interval '1 hour', created_at = now() - interval '1 hour'`;
    await client`UPDATE on_call_runs SET asked_at = now() - interval '1 hour'`;
    await due();
    await onCallTick();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(await run()).toMatchObject({ status: "acknowledged", asked: false, acknowledged: true });
  });
});

describe("the warning before a plan ends", () => {
  const withPolicy = () => client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps, repeat_count) VALUES (${randomUUID()}, ${org}, ${project}, 'P', ${JSON.stringify([{ targetType: "user", targetId: owner, waitMinutes: 5 }])}::text::jsonb, 0)`;

  it("goes to the owner once per end date", async () => {
    await withPolicy();
    await billing({ status: "canceled", endsAt: inDays(6) });
    expect(await warnOnCallEnding()).toBe(1);
    expect(mockEmail.mock.calls[0][0]).toMatchObject({ recipients: ["org_owner@example.test"], subject: expect.stringContaining("On-call paging stops on") });
    expect(await warnOnCallEnding()).toBe(0);
    await client`UPDATE organization SET subscription_ends_at = ${inDays(5).toISOString()} WHERE id = ${org}`;
    expect(await warnOnCallEnding()).toBe(1);
  });

  it.each<[string, () => unknown]>([
    ["the end is more than 7 days away", () => billing({ status: "canceled", endsAt: inDays(8) })],
    ["the plan already ended", () => billing({ status: "canceled", endsAt: inDays(-1) })],
    ["the plan renews", () => billing({ endsAt: inDays(3) })],
    ["on-call was never set up", () => client`DELETE FROM escalation_policies`],
    ["the organization is being deleted", () => client`UPDATE organization SET deletion_requested_at = now() WHERE id = ${org}`],
    ["self-hosted", () => { mockPolar = false; }],
  ])("is not sent when %s", async (_, change) => {
    await withPolicy();
    await billing({ status: "canceled", endsAt: inDays(3) });
    await change();
    expect(await warnOnCallEnding()).toBe(0);
    expect(mockEmail).not.toHaveBeenCalled();
  });

  it("goes to the admins when no owner has a verified address", async () => {
    await withPolicy();
    await billing({ status: "canceled", endsAt: inDays(3) });
    await client`UPDATE "user" SET email_verified = false WHERE id = ${owner}`;
    await warnOnCallEnding();
    expect(mockEmail.mock.calls[0][0]).toMatchObject({ recipients: ["org_admin@example.test"] });
  });

  it("is tried again after a failed send", async () => {
    await withPolicy();
    await billing({ status: "canceled", endsAt: inDays(3) });
    mockEmail.mockResolvedValueOnce({ sentCount: 0, failedAddresses: ["org_owner@example.test"], serverFailed: true });
    expect(await warnOnCallEnding()).toBe(0);
    expect(await warnOnCallEnding()).toBe(1);
  });
});

describe("whether the end of a trial stops paging", () => {
  const withPolicy = () => client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps, repeat_count) VALUES (${randomUUID()}, ${org}, ${project}, 'P', ${JSON.stringify([{ targetType: "user", targetId: owner, waitMinutes: 5 }])}::text::jsonb, 0)`;
  beforeEach(async () => {
    await billing({ plan: null, status: "none", customer: null });
    await trial(3);
  });

  it("does with a policy in a live project, and not without one", async () => {
    expect(await trialEndStopsPaging(org)).toBe(false);
    await withPolicy();
    expect(await trialEndStopsPaging(org)).toBe(true);
  });

  it("does not when the only policy is in a deleted project", async () => {
    await withPolicy();
    await client`UPDATE projects SET status = 'deleted' WHERE id = ${project}`;
    expect(await trialEndStopsPaging(org)).toBe(false);
  });
});

describe("after a plan or trial has ended", () => {
  const scheduleId = randomUUID();
  const over = () => client`UPDATE organization SET subscription_status = 'canceled', subscription_ends_at = now() - interval '1 minute' WHERE id = ${org}`;
  const again = () => client`UPDATE organization SET subscription_status = 'active', subscription_ends_at = NULL WHERE id = ${org}`;
  const due = () => client`UPDATE on_call_schedules SET next_check_at = now() - interval '1 second'`;
  const notices = async () => (await client`SELECT DISTINCT user_id, kind, created_at FROM on_call_deliveries WHERE kind IN ('shift', 'upcoming', 'removed')`).length;
  const setUp = async () => {
    await client`INSERT INTO on_call_schedules (id, organization_id, name, timezone, rotation, handoff_time, anchor_date) VALUES (${scheduleId}, ${org}, 'Primary', 'UTC', 'weekly', '09:00', '2026-01-05')`;
    await client`INSERT INTO on_call_schedule_members (id, schedule_id, user_id, position) VALUES (${randomUUID()}, ${scheduleId}, ${owner}, 0)`;
    await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps, repeat_count) VALUES (${randomUUID()}, ${org}, ${project}, 'P', ${JSON.stringify([{ targetType: "schedule", targetId: scheduleId, waitMinutes: 5 }])}::text::jsonb, 0)`;
    await due();
  };

  it.each<[string, () => unknown]>([
    ["the plan", over],
    ["the trial", async () => { await billing({ plan: null, status: "none", customer: null }); await trial(-1); }],
  ])("nobody is told they are on call once %s is over", async (_, end) => {
    await setUp();
    await end();
    await onCallTick();
    expect(await notices()).toBe(0);
    // Someone else takes the rest of their shift.
    const cover = () => mockDatabase.transaction(async (tx) => {
      const tell = await watchShifts(tx as never, { id: scheduleId, organizationId: org }, randomUUID(), new Date());
      await tx.execute(sql`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at) VALUES (${randomUUID()}, ${scheduleId}, ${admin}, now(), now() + interval '2 days')`);
      await tell(new Date(), inDays(2));
    });
    await cover();
    expect(await notices()).toBe(0);
    await billing({});
    await client`DELETE FROM on_call_overrides`;
    await cover();
    expect(await notices()).toBe(1);
  });

  it("the person on shift hears it once when it starts again in the middle of the shift", async () => {
    await setUp();
    await onCallTick();
    expect(await notices()).toBe(1);
    await client`UPDATE on_call_deliveries SET created_at = now() - interval '3 hours'`;
    await over();
    for (let i = 0; i < 3; i += 1) { await due(); await onCallTick(); }
    expect(await notices()).toBe(1);
    await again();
    for (let i = 0; i < 3; i += 1) { await due(); await onCallTick(); }
    expect(await notices()).toBe(2);
  });

  it("a notice that still waits when the plan ends is dropped", async () => {
    await setUp();
    mockSend.mockRejectedValue(new Error("mail server down"));
    await onCallTick();
    expect(mockSend).toHaveBeenCalled();
    await over();
    mockSend.mockClear();
    await client`UPDATE on_call_deliveries SET retry_at = now() - interval '1 second'`;
    await onCallTick();
    expect(mockSend).not.toHaveBeenCalled();
    expect((await client`SELECT DISTINCT status FROM on_call_deliveries`).map((row) => row.status)).toEqual(["cancelled"]);
  });

  it("self-hosted goes on as before", async () => {
    mockPolar = false;
    await over();
    await setUp();
    await onCallTick();
    expect(await notices()).toBe(1);
    expect(await tellOnCallEnded()).toBe(0);
  });

  it("owners and admins are told once, with who was on the schedule, and again only after another end", async () => {
    await setUp();
    expect(await tellOnCallEnded()).toBe(0);
    await over();
    mockEmail.mockResolvedValueOnce({ sentCount: 0, failedAddresses: ["org_owner@example.test"], serverFailed: true });
    expect(await tellOnCallEnded()).toBe(0);
    expect(await tellOnCallEnded()).toBe(1);
    expect(mockContent).toHaveBeenLastCalledWith(expect.objectContaining({ organizationName: "Acme", endsAt: null, schedules: [{ title: "Primary", value: "org_owner" }] }));
    expect([...mockEmail.mock.calls.at(-1)![0].recipients].sort()).toEqual(["org_admin@example.test", "org_owner@example.test"]);
    expect(await tellOnCallEnded()).toBe(0);
    await again();
    expect(await tellOnCallEnded()).toBe(0);
    await over();
    expect(await tellOnCallEnded()).toBe(1);
  });

  it("nobody is told when on-call was never set up", async () => {
    await over();
    expect(await tellOnCallEnded()).toBe(0);
    expect(mockEmail).not.toHaveBeenCalled();
  });
});
