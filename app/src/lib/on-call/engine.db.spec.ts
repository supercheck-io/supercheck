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
const mockSend = jest.fn();
jest.mock("./page-send", () => ({ sendDelivery: (...a: unknown[]) => mockSend(...a), ringAgain: jest.fn(), sendHandled: jest.fn() }));
const mockNotify = jest.fn().mockResolvedValue(true);
jest.mock("@/lib/sre/incident-notifier", () => ({ notifyIncidentEvent: (...a: unknown[]) => mockNotify(...a) }));

import { onCallTick, passRun, escalateRun, startOnCallTimer, stopOnCallTimer } from "./engine";
import { onCallIsBehind } from "./health";
import { reportProblem } from "@/lib/sentry-lazy";
import { renotifyUnacknowledgedIncidents } from "@/lib/sre/incident-renotify";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `oncall_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let databaseUrl: string;

const org = randomUUID();
const project = randomUUID();
const otherProject = randomUUID();
const people = { you: randomUUID(), sam: randomUUID(), priya: randomUUID(), outsider: randomUUID() };
const otherDev = randomUUID();
const nameOf = (id: string | null) => Object.entries({ ...people, otherDev }).find(([, value]) => value === id)?.[0] ?? id;
const MINUTE = 60_000;
let number = 0;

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
  databaseUrl = url.toString();
  client = postgres(url.toString(), { max: 10, onnotice: () => {} });
  mockDatabase = drizzle(client);
  await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, 'o', ${org}, now())`;
  for (const id of [project, otherProject]) await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${id}, ${org}, 'p', ${id})`;
  for (const [name, id] of Object.entries(people)) {
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${id}, ${name}, ${`${name}@example.test`}, true, now(), now())`;
  }
  for (const name of ["you", "sam", "priya"] as const) {
    await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${people[name]}, ${name === "you" ? "org_owner" : "project_editor"}, now())`;
    await client`INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (${randomUUID()}, ${project}, ${people[name]}, ${name === "you" ? "project_admin" : "project_editor"}, now())`;
  }
  await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${otherDev}, 'otherDev', 'otherDev@example.test', true, now(), now())`;
  await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${otherDev}, 'project_editor', now())`;
  await client`INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (${randomUUID()}, ${otherProject}, ${otherDev}, 'project_editor', now())`;
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

type Step = { targetType: "schedule" | "user" | "channel"; targetId: string; waitMinutes: number; next?: true };
const user = (id: string, waitMinutes = 5): Step => ({ targetType: "user", targetId: id, waitMinutes });

async function policy(steps: Step[], repeatCount = 0, targetProject = project) {
  const id = randomUUID();
  await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps, repeat_count) VALUES (${id}, ${org}, ${targetProject}, ${id}, ${JSON.stringify(steps)}::text::jsonb, ${repeatCount})`;
  await client`INSERT INTO notification_policies (id, organization_id, project_id, escalation_policy_id, escalation_policy_since) VALUES (${randomUUID()}, ${org}, ${targetProject}, ${id}, now() - interval '1 hour')`;
  return id;
}

async function incident(extra: { severity?: string; opened?: string; service?: string; projectId?: string } = {}) {
  const id = randomUUID();
  number += 1;
  await client`INSERT INTO sre_incidents (id, incident_number, organization_id, project_id, title, severity, status, primary_service_id, created_at)
    VALUES (${id}, ${number}, ${org}, ${extra.projectId ?? project}, 't', ${extra.severity ?? "sev1"}, 'triggered', ${extra.service ?? null}, now() - ${extra.opened ?? "1 second"}::interval)`;
  return id;
}

const raised = async (incidentId: string, previous: string, current: string, ago: string) => {
  const id = randomUUID();
  await client`INSERT INTO sre_incident_timeline_events (id, incident_id, event_type, event_data, actor_type, created_at)
    VALUES (${id}, ${incidentId}, 'state_change', ${JSON.stringify({ state: "incident_updated", previous: { severity: previous }, current: { severity: current } })}::text::jsonb, 'user', now() - ${ago}::interval)`;
};

const run = async (id: string) => (await client`SELECT * FROM on_call_runs WHERE incident_id = ${id} ORDER BY opened_at DESC LIMIT 1`)[0];
const log = async (id: string) =>
  (await client`SELECT d.position, d.user_id, d.method, d.kind, d.status, d.attempts FROM on_call_deliveries d JOIN on_call_runs r ON r.id = d.run_id WHERE r.incident_id = ${id} ORDER BY d.created_at, d.id`)
    .map((d) => `${d.kind}:${d.position}:${nameOf(d.user_id)}:${d.status}`);
/** Makes the current step's wait, and any retry, be over. */
const waitOver = async () => {
  await client`UPDATE on_call_runs SET next_step_at = now() - interval '1 second' WHERE status = 'paging'`;
  await client`UPDATE on_call_deliveries SET retry_at = now() - interval '1 second' WHERE status = 'pending'`;
};
const notes = async (id: string) =>
  (await client`SELECT event_data FROM sre_incident_timeline_events WHERE incident_id = ${id} ORDER BY created_at, id`).map((e) => e.event_data as { state: string; assigneeUserId?: string });
const sentTo = () => mockSend.mock.calls.map(([d]) => nameOf((d as { userId: string }).userId));

beforeEach(async () => {
  mockSend.mockReset().mockResolvedValue("sent");
  mockNotify.mockClear();
  jest.mocked(reportProblem).mockClear();
  for (const table of ["on_call_deliveries", "on_call_runs", "sre_incidents", "notification_policies", "sre_services", "escalation_policies", "on_call_schedules", "maintenance_windows", "sre_alert_events"]) await client.unsafe(`DELETE FROM ${table}`);
  await client`UPDATE organization SET deletion_requested_at = NULL, on_call_page_severities = '{sev1,sev2}' WHERE id = ${org}`;
  await client`UPDATE projects SET status = 'active' WHERE organization_id = ${org}`;
  await client`UPDATE "user" SET banned = false, ban_expires = NULL`;
});

describe("which incidents page", () => {
  it("pages the first step at once and records it", async () => {
    await policy([user(people.you), user(people.sam)]);
    const id = await incident();
    await onCallTick();
    expect(sentTo()).toEqual(["you"]);
    expect(await log(id)).toEqual(["page:0:you:sent"]);
    expect(await run(id)).toMatchObject({ status: "paging", position: 1 });
  });

  it.each([
    ["the organization is being deleted", async () => { await client`UPDATE organization SET deletion_requested_at = now() WHERE id = ${org}`; }],
    ["the policy was linked after it opened", async () => { await client`UPDATE notification_policies SET escalation_policy_since = now()`; }],
    ["no policy is linked", async () => { await client`UPDATE notification_policies SET escalation_policy_id = NULL`; }],
    ["it is acknowledged", async () => { await client`UPDATE sre_incidents SET acknowledged_at = now()`; }],
    ["it is resolved", async () => { await client`UPDATE sre_incidents SET status = 'resolved'`; }],
    ["its severity is not paged", async () => { await client`UPDATE sre_incidents SET severity = 'sev3'`; }],
  ])("never when %s", async (_, change) => {
    await policy([user(people.you)]);
    await incident({ opened: "5 minutes" });
    await change();
    await onCallTick();
    expect(mockSend).not.toHaveBeenCalled();
    expect(await client`SELECT 1 FROM on_call_runs`).toHaveLength(0);
  });

  it("uses the service's own policy before the project's", async () => {
    await policy([user(people.you)]);
    const own = randomUUID();
    const service = randomUUID();
    await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps) VALUES (${own}, ${org}, ${project}, 'own', ${JSON.stringify([user(people.priya)])}::text::jsonb)`;
    await client`INSERT INTO sre_services (id, organization_id, project_id, name, escalation_policy_id, escalation_policy_since) VALUES (${service}, ${org}, ${project}, 's', ${own}, now() - interval '1 hour')`;
    await incident({ service });
    await onCallTick();
    expect(sentTo()).toEqual(["priya"]);
  });

  it("never uses a policy of another project", async () => {
    const id = await policy([user(people.you)]);
    await client`UPDATE escalation_policies SET project_id = ${otherProject} WHERE id = ${id}`;
    await incident();
    await onCallTick();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("skips an old incident unless its severity was raised within two days", async () => {
    await policy([user(people.you)]);
    await client`UPDATE notification_policies SET escalation_policy_since = now() - interval '10 days' WHERE project_id = ${project}`;
    const old = await incident({ opened: "5 days" });
    await onCallTick();
    expect(mockSend).not.toHaveBeenCalled();
    expect(await client`SELECT 1 FROM on_call_runs`).toHaveLength(0);

    await raised(old, "sev3", "sev1", "1 minute");
    await onCallTick();
    expect(sentTo()).toEqual(["you"]);
    expect(await log(old)).toEqual(["page:0:you:sent"]);
    await onCallTick();
    expect(sentTo()).toEqual(["you"]);

    await client`DELETE FROM sre_incidents WHERE id = ${old}`;
    mockSend.mockClear();
    const lowered = await incident({ opened: "5 days" });
    const stale = await incident({ opened: "5 days" });
    await raised(lowered, "sev1", "sev3", "1 minute");
    await raised(stale, "sev3", "sev1", "3 days");
    await onCallTick();
    expect(mockSend).not.toHaveBeenCalled();
    expect(await client`SELECT 1 FROM on_call_runs`).toHaveLength(0);
  });

  it("pages sev from the organization default with an existing policy row, and lets the project's own list win over it", async () => {
    await client`UPDATE organization SET on_call_page_severities = '{sev2,sev3}' WHERE id = ${org}`;
    await policy([user(people.you)]);
    const [existing] = await client`SELECT page_severities FROM notification_policies WHERE project_id = ${project}`;
    expect(existing!.page_severities).toBeNull();
    const defaultOnly = await incident({ severity: "sev3" });
    const notInDefault = await incident({ severity: "sev1" });
    await onCallTick();
    expect(await run(defaultOnly)).toMatchObject({ status: "paging" });
    expect(await run(notInDefault)).toBeUndefined();

    await client`DELETE FROM on_call_deliveries`;
    await client`DELETE FROM on_call_runs`;
    await client`DELETE FROM sre_incidents`;
    await client`UPDATE notification_policies SET page_severities = '{sev1}' WHERE project_id = ${project}`;
    const [own] = await client`SELECT page_severities FROM notification_policies WHERE project_id = ${project}`;
    expect(own!.page_severities).toEqual(["sev1"]);
    const projectOnly = await incident({ severity: "sev1" });
    const orgOnly = await incident({ severity: "sev3" });
    await onCallTick();
    expect(await run(projectOnly)).toMatchObject({ status: "paging" });
    expect(await run(orgOnly)).toBeUndefined();
  });
});

describe("escalation", () => {
  it("waits, moves to the next step, repeats, then emails the admins once", async () => {
    await policy([user(people.sam), user(people.priya)], 1);
    const id = await incident();
    await onCallTick();
    await onCallTick();
    expect(sentTo()).toEqual(["sam"]);
    for (let i = 0; i < 6; i += 1) {
      await waitOver();
      await onCallTick();
    }
    expect(await log(id)).toEqual(["page:0:sam:sent", "page:1:priya:sent", "page:2:sam:sent", "page:3:priya:sent", "fallback:4:you:sent"]);
    expect(await run(id)).toMatchObject({ status: "exhausted" });
  });

  it("goes to the next step at once when nobody is on call, and says so", async () => {
    const schedule = randomUUID();
    await client`INSERT INTO on_call_schedules (id, organization_id, name, timezone, rotation, handoff_time, anchor_date) VALUES (${schedule}, ${org}, 'empty', 'UTC', 'weekly', '09:00', '2026-01-05')`;
    await policy([{ targetType: "schedule", targetId: schedule, waitMinutes: 30 }, user(people.sam)]);
    const id = await incident();
    await onCallTick();
    expect(await log(id)).toEqual(["page:0:null:nobody", "page:1:sam:sent"]);
  });

  it("pages the on-call person only in the project that can page them, and the next person in the other", async () => {
    const schedule = randomUUID();
    const anchor = new Date().toISOString().slice(0, 10);
    await client`INSERT INTO on_call_schedules (id, organization_id, name, timezone, rotation, handoff_time, anchor_date, next_check_at) VALUES (${schedule}, ${org}, 'shared', 'UTC', 'daily', '00:00', ${anchor}, now() + interval '1 day')`;
    await client`INSERT INTO on_call_schedule_members (id, schedule_id, user_id, position) VALUES (${randomUUID()}, ${schedule}, ${people.sam}, 0), (${randomUUID()}, ${schedule}, ${otherDev}, 1)`;
    const step: Step = { targetType: "schedule", targetId: schedule, waitMinutes: 5 };
    await policy([step]);
    await policy([step], 0, otherProject);
    const mine = await incident();
    const theirs = await incident({ projectId: otherProject });
    await onCallTick();
    expect(await log(mine)).toEqual(["page:0:sam:sent"]);
    expect(await log(theirs)).toEqual(["page:0:otherDev:sent"]);
  });

  it.each([
    ["removed from the project", async () => { await client`UPDATE escalation_policies SET steps = ${JSON.stringify([user(people.outsider), user(people.sam)])}::text::jsonb`; }],
    ["banned", async () => { await client`UPDATE "user" SET banned = true WHERE id = ${people.priya}`; }],
  ])("skips a person who was %s", async (_, change) => {
    await policy([user(people.priya), user(people.sam)]);
    await change();
    await incident();
    await onCallTick();
    expect(sentTo()).toEqual(["sam"]);
  });

  it("goes straight to the admins when no step reaches anyone", async () => {
    await policy([user(people.outsider), user(people.outsider)], 5);
    const id = await incident();
    await onCallTick();
    expect(await log(id)).toEqual(["page:0:outsider:nobody", "page:1:outsider:nobody", "fallback:12:you:sent"]);
  });

  it("pages the next person when cover cannot work in the project, and the cover in a project they can", async () => {
    const schedule = randomUUID();
    const anchor = new Date().toISOString().slice(0, 10);
    await client`INSERT INTO on_call_schedules (id, organization_id, name, timezone, rotation, handoff_time, anchor_date, next_check_at) VALUES (${schedule}, ${org}, 'covered access', 'UTC', 'daily', '00:00', ${anchor}, now() + interval '1 day')`;
    await client`INSERT INTO on_call_schedule_members (id, schedule_id, user_id, position) VALUES (${randomUUID()}, ${schedule}, ${people.sam}, 0), (${randomUUID()}, ${schedule}, ${people.priya}, 1)`;
    await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at) VALUES (${randomUUID()}, ${schedule}, ${otherDev}, now() - interval '1 hour', now() + interval '1 hour')`;
    const step: Step = { targetType: "schedule", targetId: schedule, waitMinutes: 5 };
    await policy([step]);
    await policy([step], 0, otherProject);
    const mine = await incident();
    const theirs = await incident({ projectId: otherProject });
    await onCallTick();
    expect(await log(mine)).toEqual(["page:0:priya:sent"]);
    expect(await log(theirs)).toEqual(["page:0:otherDev:sent"]);
  });

  it("asks the schedule who is on call, with cover", async () => {
    const schedule = randomUUID();
    await client`INSERT INTO on_call_schedules (id, organization_id, name, timezone, rotation, handoff_time, anchor_date, next_check_at) VALUES (${schedule}, ${org}, 's', 'UTC', 'weekly', '09:00', '2026-01-05', now() + interval '1 day')`;
    await client`INSERT INTO on_call_schedule_members (id, schedule_id, user_id, position) VALUES (${randomUUID()}, ${schedule}, ${people.sam}, 0)`;
    await policy([{ targetType: "schedule", targetId: schedule, waitMinutes: 5 }]);
    await incident();
    await onCallTick();
    await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at) VALUES (${randomUUID()}, ${schedule}, ${people.priya}, now() - interval '1 hour', now() + interval '1 hour')`;
    await incident();
    await onCallTick();
    expect(sentTo()).toEqual(["sam", "priya"]);
  });

  describe("the next person in turn", () => {
    /** A weekly rotation whose first member had their first turn `weeks` weeks ago, and a policy that pages whoever is on call, then the next person. */
    async function rotation(memberIds: string[], { weeks = 0, repeats = 0, extra = [] as Step[] } = {}) {
      const id = randomUUID();
      const anchor = new Date(Date.now() - weeks * 7 * 86_400_000).toISOString().slice(0, 10);
      await client`INSERT INTO on_call_schedules (id, organization_id, name, timezone, rotation, handoff_time, anchor_date, next_check_at) VALUES (${id}, ${org}, ${id}, 'UTC', 'weekly', '00:00', ${anchor}, now() + interval '1 day')`;
      for (const [position, userId] of memberIds.entries()) await client`INSERT INTO on_call_schedule_members (id, schedule_id, user_id, position) VALUES (${randomUUID()}, ${id}, ${userId}, ${position})`;
      const onCall: Step = { targetType: "schedule", targetId: id, waitMinutes: 5 };
      await policy([onCall, { ...onCall, next: true }, ...extra], repeats);
      return id;
    }
    const cover = (scheduleId: string, userId: string) => client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at) VALUES (${randomUUID()}, ${scheduleId}, ${userId}, now() - interval '1 hour', now() + interval '1 hour')`;
    const steps = async (count: number) => {
      for (let i = 0; i < count; i += 1) { await waitOver(); await onCallTick(); }
    };
    /** Messages written together have no order among them. */
    const logged = async (id: string) => (await log(id)).sort();

    it.each([[0, "sam", "priya"], [1, "priya", "you"], [2, "you", "sam"], [3, "sam", "priya"]])("is paged in week %i of the rotation, then the admins", async (weeks, first, second) => {
      await rotation([people.sam, people.priya, people.you], { weeks });
      const id = await incident();
      await onCallTick();
      await steps(2);
      expect(await log(id)).toEqual([`page:0:${first}:sent`, `page:1:${second}:sent`, "fallback:2:you:sent"]);
    });

    it("follows the person covering, who is paged first and only once", async () => {
      const id = await rotation([people.sam, people.priya, people.you]);
      await cover(id, people.priya);
      const covered = await incident();
      await onCallTick();
      await steps(1);
      expect(await log(covered)).toEqual(["page:0:priya:sent", "page:1:you:sent"]);
    });

    it("is the next in turn when someone outside the rotation covers", async () => {
      await cover(await rotation([people.sam, people.you]), people.priya);
      const id = await incident();
      await onCallTick();
      await steps(1);
      expect(await log(id)).toEqual(["page:0:priya:sent", "page:1:you:sent"]);
    });

    it.each([[0], [2]])("with one person pages them again until the limit, and the other admins after the first page and at the end (%i repeats)", async (repeats) => {
      await rotation([people.sam], { repeats });
      const id = await incident();
      await onCallTick();
      await steps(1);
      const first = ["page:0:sam:sent", "page:1:null:nobody", "fallback:null:you:sent", "page:2:sam:sent"];
      expect(await logged(id)).toEqual([...first].sort());
      expect(await run(id)).toMatchObject({ status: "paging", position: 3 });
      await steps(8);
      const again = [...first, ...[4, 6, 8, 10, 12, 14, 16, 18].map((position) => `page:${position}:sam:sent`)];
      expect(await logged(id)).toEqual([...again].sort());
      expect((await notes(id)).filter(({ state }) => state === "nobody")).toHaveLength(1);
      expect(await run(id)).toMatchObject({ status: "paging" });
      const ends = async () => (await notes(id)).flatMap(({ state }) => (["admins_told", "exhausted"].includes(state) ? [state] : []));
      expect(await ends()).toEqual(["admins_told"]);
      // Not so soon after the first message to the admins that the two would go together.
      await client`UPDATE on_call_deliveries SET sent_at = sent_at - interval '1 hour' WHERE status = 'sent'`;
      await steps(1);
      expect(await logged(id)).toEqual([...again, "fallback:20:you:sent"].sort());
      expect(await ends()).toEqual(["admins_told", "exhausted"]);
      expect(await run(id)).toMatchObject({ status: "exhausted" });
    });

    it("with one person stops as soon as they acknowledge", async () => {
      await rotation([people.sam]);
      const id = await incident();
      await onCallTick();
      await steps(2);
      const before = await log(id);
      expect(before).toContain("page:4:sam:sent");
      await client`UPDATE sre_incidents SET acknowledged_at = now(), acknowledged_by_user_id = ${people.sam} WHERE id = ${id}`;
      await steps(2);
      expect(await log(id)).toEqual(before);
      expect(await run(id)).toMatchObject({ status: "acknowledged" });
    });

    it("sends the one person no second message when they are the only admin too", async () => {
      await rotation([people.you]);
      const id = await incident();
      await onCallTick();
      await steps(1);
      expect(await log(id)).toEqual(["page:0:you:sent", "page:1:null:nobody", "page:2:you:sent"]);
      await steps(9);
      expect((await log(id)).at(-1)).toBe("fallback:20:you:sent");
      expect(await run(id)).toMatchObject({ status: "exhausted" });
    });

    it("sends an admin whom the first step pages again no second message", async () => {
      const schedule = await rotation([people.sam]);
      const onCall: Step = { targetType: "schedule", targetId: schedule, waitMinutes: 5 };
      await client`UPDATE escalation_policies SET steps = ${JSON.stringify([user(people.you), onCall, { ...onCall, next: true }])}::text::jsonb`;
      const id = await incident();
      await onCallTick();
      await steps(2);
      expect(await log(id)).toEqual(["page:0:you:sent", "page:1:sam:sent", "page:2:null:nobody", "page:3:you:sent"]);
    });

    it("pages the steps after it again too while one person is on call", async () => {
      await rotation([people.sam], { extra: [user(people.priya)] });
      const id = await incident();
      await onCallTick();
      await steps(1);
      const before = ["page:0:sam:sent", "page:1:null:nobody", "page:2:priya:sent"];
      expect(await log(id)).toEqual(before);
      await steps(2);
      expect(await logged(id)).toEqual([...before, "fallback:null:you:sent", "page:3:sam:sent", "page:5:priya:sent"].sort());
    });

    it("pages someone added while the one person was paged again, then keeps to the repeats of the policy", async () => {
      const schedule = await rotation([people.sam], { repeats: 1 });
      const id = await incident();
      await onCallTick();
      await client`INSERT INTO on_call_schedule_members (id, schedule_id, user_id, position) VALUES (${randomUUID()}, ${schedule}, ${people.priya}, 1)`;
      await steps(4);
      expect(await log(id)).toEqual(["page:0:sam:sent", "page:1:priya:sent", "page:2:sam:sent", "page:3:priya:sent", "fallback:4:you:sent"]);
    });

    it.each([[1, 0], [3, 0], [3, 1]])("pages someone added in the last wait of round %i, then ends (%i repeats)", async (rounds, repeats) => {
      const schedule = await rotation([people.sam], { repeats, extra: [user(people.you)] });
      const id = await incident();
      await onCallTick();
      await steps(rounds * 2 - 1);
      await client`INSERT INTO on_call_schedule_members (id, schedule_id, user_id, position) VALUES (${randomUUID()}, ${schedule}, ${people.priya}, 1)`;
      const before = (await log(id)).length;
      await steps(4);
      const first = rounds * 3;
      expect((await log(id)).slice(before)).toEqual([`page:${first}:sam:sent`, `page:${first + 1}:priya:sent`, `page:${first + 2}:you:sent`, expect.stringMatching(/^fallback:\d+:you:(sent|pending)$/)]);
      expect(await run(id)).toMatchObject({ status: "exhausted" });
    });

    const swap = (schedule: string, from: string, to: string) => client`UPDATE on_call_schedule_members SET user_id = ${to} WHERE schedule_id = ${schedule} AND user_id = ${from}`;

    it("pages whoever replaces the one person in the last wait of the last round, then ends", async () => {
      const schedule = await rotation([people.sam], { extra: [user(people.you)] });
      const id = await incident();
      await onCallTick();
      await steps(19);
      await swap(schedule, people.sam, people.priya);
      const before = (await log(id)).length;
      await steps(4);
      expect((await log(id)).slice(before)).toEqual(["page:30:priya:sent", "page:32:you:sent", expect.stringMatching(/^fallback:33:you:(sent|pending)$/)]);
      expect(await run(id)).toMatchObject({ status: "exhausted" });
    });

    it.each([["two people", false], ["one person", true]])("ends after one more round when someone new comes in every last wait, starting with %s", async (_name, alone) => {
      const schedule = await rotation(alone ? [people.sam] : [people.sam, people.priya]);
      const next: Step = { targetType: "schedule", targetId: schedule, waitMinutes: 5, next: true };
      await client`UPDATE escalation_policies SET steps = steps || ${JSON.stringify([...(alone ? [] : [next]), user(alone ? people.you : people.sam)])}::text::jsonb`;
      const id = await incident();
      await onCallTick();
      let [out, back] = alone ? [people.sam, people.priya] : [people.priya, people.you];
      // The person is replaced each time the last step of a round waits.
      const size = alone ? 3 : 4;
      for (let tick = 0; tick < 60; tick += 1) {
        const { position, status } = await run(id);
        if (status !== "paging") break;
        if (position % size === 0) { await swap(schedule, out!, back!); [out, back] = [back, out]; }
        await steps(1);
      }
      expect(await run(id)).toMatchObject({ status: "exhausted", position: alone ? 33 : 8 });
      expect((await log(id)).at(-1)).toMatch(alone ? /^fallback:33:you/ : /^fallback:8:you/);
    });

    it.each([[0], [2]])("with two people goes to the admins at once when a step finds nobody left (%i repeats)", async (repeats) => {
      const schedule = await rotation([people.sam, people.priya], { repeats });
      const last: Step = { targetType: "schedule", targetId: schedule, waitMinutes: 5, next: true };
      await client`UPDATE escalation_policies SET steps = steps || ${JSON.stringify([last])}::text::jsonb`;
      const id = await incident();
      await onCallTick();
      await steps(2);
      expect(await log(id)).toEqual(["page:0:sam:sent", "page:1:priya:sent", "page:2:null:nobody", `fallback:${3 * (repeats + 1)}:you:sent`]);
      expect(await run(id)).toMatchObject({ status: "exhausted" });
    });

    it("passes over a next person who lost access, and pages the one person again when nobody else is left", async () => {
      await rotation([people.sam, people.priya, people.you]);
      await client`UPDATE "user" SET banned = true WHERE id = ${people.priya}`;
      const id = await incident();
      await onCallTick();
      await steps(1);
      expect(await log(id)).toEqual(["page:0:sam:sent", "page:1:you:sent"]);

      await client`DELETE FROM notification_policies`;
      await rotation([people.sam, people.priya]);
      const two = await incident();
      await onCallTick();
      await waitOver();
      await onCallTick();
      expect(await logged(two)).toEqual(["fallback:null:you:sent", "page:0:sam:sent", "page:1:null:nobody", "page:2:sam:sent"]);
    });

    it("never pages the same person twice in a row when the turn changes between the steps", async () => {
      const id = await rotation([people.sam, people.priya, people.you]);
      const during = await incident();
      await onCallTick();
      await client`UPDATE on_call_schedules SET anchor_date = anchor_date - 7 WHERE id = ${id}`;
      await steps(1);
      expect(await log(during)).toEqual(["page:0:sam:sent", "page:1:priya:sent"]);
    });

    it("skips the person someone passed the page to", async () => {
      await rotation([people.sam, people.priya, people.you]);
      const id = await incident();
      await onCallTick();
      await passRun({ organizationId: org, projectId: project, userId: people.sam }, id, people.priya);
      await onCallTick();
      await steps(1);
      expect(await log(id)).toEqual(["page:0:sam:sent", "page:0:priya:sent", "page:1:you:sent"]);
    });

    it("starts over with whoever is on call when the steps repeat", async () => {
      await rotation([people.sam, people.priya], { repeats: 1 });
      const id = await incident();
      await onCallTick();
      await steps(3);
      expect(await log(id)).toEqual(["page:0:sam:sent", "page:1:priya:sent", "page:2:sam:sent", "page:3:priya:sent"]);
    });
  });

  it("keeps the steps it started with when the policy is deleted", async () => {
    const id = await policy([user(people.you), user(people.sam)]);
    await incident();
    await onCallTick();
    await client`DELETE FROM escalation_policies WHERE id = ${id}`;
    await waitOver();
    await onCallTick();
    expect(sentTo()).toEqual(["you", "sam"]);
  });
});

describe("stopping", () => {
  it.each([
    ["acknowledged", "acknowledged", async (id: string) => { await client`UPDATE sre_incidents SET acknowledged_at = now(), acknowledged_by_user_id = ${people.you} WHERE id = ${id}`; }],
    ["resolved", "resolved", async (id: string) => { await client`UPDATE sre_incidents SET status = 'resolved', resolved_at = now() WHERE id = ${id}`; }],
    ["lowered in severity", "stopped", async (id: string) => { await client`UPDATE sre_incidents SET renotify_stopped_at = now() WHERE id = ${id}`; }],
    ["in a deleted project", "stopped", async () => { await client`UPDATE projects SET status = 'deleted' WHERE id = ${project}`; }],
  ])("pages nobody else once %s", async (_, status, change) => {
    await policy([user(people.you), user(people.sam)]);
    const id = await incident();
    await onCallTick();
    await change(id);
    await waitOver();
    await onCallTick();
    expect(sentTo()).toEqual(["you"]);
    expect(await run(id)).toMatchObject({ status });
  });

  it("does not send a page that was waiting when someone acknowledged", async () => {
    await policy([user(people.you)]);
    const id = await incident();
    mockSend.mockRejectedValueOnce(new Error("mail server down"));
    await onCallTick();
    await client`UPDATE sre_incidents SET acknowledged_at = now() WHERE id = ${id}`;
    await waitOver();
    await onCallTick();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(await log(id)).toEqual(["page:0:you:cancelled"]);
  });

  it("never escalates and acknowledges at once: an acknowledge that commits first wins", async () => {
    await policy([user(people.you), user(people.sam)]);
    const id = await incident();
    await onCallTick();
    await waitOver();
    let tick: Promise<unknown> | undefined;
    await client.begin(async (tx) => {
      await tx`UPDATE sre_incidents SET acknowledged_at = now(), acknowledged_by_user_id = ${people.you} WHERE id = ${id}`;
      tick = onCallTick();
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    await tick;
    await onCallTick();
    expect(sentTo()).toEqual(["you"]);
    expect(await run(id)).toMatchObject({ status: "acknowledged" });
  });

  it("pages again when the incident reopens", async () => {
    await policy([user(people.you), user(people.sam)]);
    const id = await incident();
    await onCallTick();
    await client`UPDATE sre_incidents SET reopened_at = now() WHERE id = ${id}`;
    await onCallTick();
    expect(sentTo()).toEqual(["you", "you"]);
    const runs = await client`SELECT status FROM on_call_runs WHERE incident_id = ${id} ORDER BY opened_at`;
    expect(runs.map((r) => r.status)).toEqual(["resolved", "paging"]);
  });
});

async function ageRun(id: string, age: string) {
  await client`UPDATE sre_incidents SET created_at = now() - ${age}::interval WHERE id = ${id}`;
  await client`UPDATE on_call_runs SET opened_at = (SELECT created_at FROM sre_incidents WHERE id = ${id}),
    next_step_at = now() - interval '10 minutes' WHERE incident_id = ${id}`;
}

describe("two apps and crashes", () => {
  it("sends each page once when several apps tick together", async () => {
    const channels = [randomUUID(), randomUUID()];
    for (const id of channels) await client`INSERT INTO notification_providers (id, organization_id, project_id, name, type, config) VALUES (${id}, ${org}, ${project}, ${id}, 'slack', '{}'::jsonb)`;
    await policy(channels.map((targetId) => ({ targetType: "channel", targetId, waitMinutes: 5 })));
    const ids = [await incident(), await incident(), await incident()];
    mockSend.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve("sent"), 50)));
    await Promise.all(Array.from({ length: 5 }, () => onCallTick()));
    expect(mockSend).toHaveBeenCalledTimes(3);
    await waitOver();
    await Promise.all(Array.from({ length: 5 }, () => onCallTick()));
    expect(mockSend).toHaveBeenCalledTimes(6);
    for (const id of ids) expect(await log(id)).toEqual(["page:0:null:sent", "page:1:null:sent"]);
  });

  it("sends the page later when the app died after taking it", async () => {
    await policy([user(people.you)]);
    const id = await incident();
    // An app that never finished: the page is taken, and nothing was saved after it.
    let finish: (outcome: string) => void = () => {};
    mockSend.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const dead = onCallTick();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await log(id)).toEqual(["page:0:you:pending"]);
    await onCallTick();
    expect(mockSend).toHaveBeenCalledTimes(1);
    await client`UPDATE on_call_deliveries SET retry_at = now() - interval '1 second'`;
    await onCallTick();
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(await log(id)).toEqual(["page:0:you:sent"]);
    finish("failed");
    await dead;
  });

  it("retries a failed page, then gives up and moves on without waiting", async () => {
    await policy([user(people.you, 60), user(people.sam)]);
    const id = await incident();
    mockSend.mockImplementation(async (d: { userId: string }) => { if (d.userId === people.you) throw new Error("down"); return "sent"; });
    await onCallTick();
    for (let i = 0; i < 4; i += 1) {
      await client`UPDATE on_call_deliveries SET retry_at = now() - interval '1 second' WHERE status = 'pending'`;
      await onCallTick();
    }
    await onCallTick();
    expect(await log(id)).toEqual(["page:0:you:failed", "page:1:sam:sent"]);
  });

  it("keeps trying to reach the admins through a long mail outage, and says it could not send", async () => {
    await policy([user(people.sam)]);
    const id = await incident();
    mockSend.mockRejectedValue(new Error("mail server down"));
    await onCallTick();
    for (let i = 0; i < 12; i += 1) {
      await client`UPDATE on_call_deliveries SET retry_at = now() - interval '1 second' WHERE status = 'pending'`;
      await onCallTick();
    }
    expect(await log(id)).toEqual(["page:0:sam:failed", "fallback:1:you:pending"]);
    // One note and one report each, however long the outage lasts.
    expect((await notes(id)).filter((n) => n.state === "failed").map((n) => nameOf(n.assigneeUserId!))).toEqual(["sam", "you"]);
    expect(reportProblem).toHaveBeenCalledTimes(2);
    const [wait] = await client`SELECT retry_at <= now() + interval '5 minutes' AS soon FROM on_call_deliveries WHERE status = 'pending'`;
    expect(wait!.soon).toBe(true);
    mockSend.mockReset().mockResolvedValue("sent");
    await client`UPDATE on_call_deliveries SET retry_at = now() WHERE status = 'pending'`;
    await onCallTick();
    expect(await log(id)).toEqual(["page:0:sam:failed", "fallback:1:you:sent"]);
  });

  it("stops trying to reach the admins after two days", async () => {
    await policy([user(people.outsider)]);
    const id = await incident();
    mockSend.mockRejectedValue(new Error("mail server down"));
    await onCallTick();
    await ageRun(id, "3 days");
    await client`UPDATE on_call_deliveries SET retry_at = now(), created_at = now() - interval '3 days', attempts = 9 WHERE status = 'pending'`;
    await onCallTick();
    expect(await log(id)).toContain("fallback:1:you:cancelled");
  });

  it("moves on when both people of a step could not be reached at the same moment", async () => {
    await policy([user(people.you, 1440), user(people.sam)]);
    const id = await incident();
    mockSend.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve("failed"), 20)));
    await client`UPDATE notification_policies SET page_severities = '{sev1}'`;
    for (let round = 0; round < 10; round += 1) {
      await client`DELETE FROM on_call_runs`;
      // Both messages of step 1 are due in one batch.
      const run = randomUUID();
      await client`INSERT INTO on_call_runs (id, organization_id, project_id, incident_id, opened_at, steps, repeat_count, position, next_step_at)
        SELECT ${run}, ${org}, ${project}, id, created_at, ${JSON.stringify([user(people.you, 1440), user(people.sam)])}::text::jsonb, 0, 1, now() + interval '1 day' FROM sre_incidents WHERE id = ${id}`;
      for (const who of [people.you, people.priya]) await client`INSERT INTO on_call_deliveries (id, organization_id, project_id, kind, run_id, position, user_id, method) VALUES (${randomUUID()}, ${org}, ${project}, 'page', ${run}, 0, ${who}, 'email')`;
      await onCallTick();
      const [row] = await client`SELECT next_step_at <= now() AS due FROM on_call_runs WHERE id = ${run}`;
      expect(row!.due).toBe(true);
    }
  });

  it("does not claim a message for an incident acknowledged after the stale ones were dropped", async () => {
    await policy([user(people.you)]);
    const id = await incident();
    mockSend.mockRejectedValueOnce(new Error("down"));
    await onCallTick();
    await client`UPDATE sre_incidents SET acknowledged_at = now() WHERE id = ${id}`;
    await client`UPDATE on_call_deliveries SET retry_at = now() - interval '1 second'`;
    // Dropping stale messages fails: the claim must hold on its own.
    const execute = mockDatabase.execute.bind(mockDatabase);
    const { PgDialect } = jest.requireActual<typeof import("drizzle-orm/pg-core")>("drizzle-orm/pg-core");
    const spy = jest.spyOn(mockDatabase, "execute").mockImplementation(((query: never) => {
      if (new PgDialect().sqlToQuery(query).sql.includes("SET status = 'cancelled'")) throw new Error("no");
      return execute(query);
    }) as never);
    await onCallTick().catch(() => {});
    spy.mockRestore();
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it("moves on at once from an address that cannot get mail", async () => {
    await policy([user(people.you, 60), user(people.sam)]);
    const id = await incident();
    mockSend.mockResolvedValueOnce("failed");
    await onCallTick();
    await onCallTick();
    expect(await log(id)).toEqual(["page:0:you:failed", "page:1:sam:sent"]);
  });
});

describe("sending", () => {
  it("drops a page the sender found nobody needs, without calling it failed", async () => {
    await policy([user(people.you)]);
    const id = await incident();
    mockSend.mockResolvedValueOnce("cancelled");
    await onCallTick();
    expect(await log(id)).toEqual(["page:0:you:cancelled"]);
    expect((await notes(id)).map((n) => n.state)).toEqual(["paged"]);
  });

  it("starts the wait when the page is sent, not when it was queued", async () => {
    await policy([user(people.you, 5), user(people.sam)]);
    const id = await incident();
    mockSend.mockRejectedValueOnce(new Error("down"));
    await onCallTick();
    await client`UPDATE on_call_runs SET next_step_at = now() + interval '10 seconds'`;
    await client`UPDATE on_call_deliveries SET retry_at = now() - interval '1 second'`;
    await onCallTick();
    const [row] = await client`SELECT next_step_at > now() + interval '4 minutes' AS later FROM on_call_runs WHERE incident_id = ${id}`;
    expect(row!.later).toBe(true);
  });

  it("a late first page does not make the person it was passed to wait longer", async () => {
    await policy([user(people.you, 30), user(people.sam)]);
    const id = await incident();
    mockSend.mockRejectedValueOnce(new Error("down"));
    await onCallTick();
    await passRun({ organizationId: org, projectId: project, userId: people.you }, id, people.priya);
    await onCallTick();
    await client`UPDATE on_call_runs SET next_step_at = now() + interval '1 minute'`;
    await client`UPDATE on_call_deliveries SET retry_at = now() - interval '1 second' WHERE status = 'pending'`;
    await onCallTick();
    expect(await log(id)).toEqual(["page:0:you:sent", "page:0:priya:sent"]);
    const [row] = await client`SELECT next_step_at < now() + interval '2 minutes' AS soon FROM on_call_runs`;
    expect(row!.soon).toBe(true);
  });

  it("keeps Escalate now when the first page is still going out", async () => {
    await policy([user(people.you), user(people.sam)]);
    const id = await incident();
    mockSend.mockImplementationOnce(async () => {
      expect(await escalateRun({ organizationId: org, projectId: project, userId: people.you }, id, 1)).toBe(true);
      return "sent";
    });
    await onCallTick();
    await onCallTick();
    expect(sentTo()).toEqual(["you", "sam"]);
  });

  it("sends at most 5 at the same time, over all ticks", async () => {
    await client`INSERT INTO on_call_deliveries (id, organization_id, project_id, kind, user_id, method) SELECT uuidv7(), ${org}, ${project}, 'test', ${people.you}, 'email' FROM generate_series(1, 12)`;
    let now = 0;
    let most = 0;
    mockSend.mockImplementation(async () => {
      most = Math.max(most, (now += 1));
      // The first ones wait for a fifth, however slow the machine, and then long enough for a sixth to show up.
      for (const until = Date.now() + 10_000; most < 5 && Date.now() < until; ) await new Promise((resolve) => setTimeout(resolve, 5));
      await new Promise((resolve) => setTimeout(resolve, 100));
      now -= 1;
      return "sent";
    });
    await Promise.all([onCallTick(), onCallTick(), onCallTick()]);
    expect(mockSend).toHaveBeenCalledTimes(12);
    expect(most).toBe(5);
  });

  it("opens at most one transaction for each lane while nothing is due", async () => {
    const real = mockDatabase.transaction.bind(mockDatabase);
    let now = 0;
    let most = 0;
    const spy = jest.spyOn(mockDatabase, "transaction").mockImplementation((async (...args: Parameters<typeof real>) => {
      most = Math.max(most, (now += 1));
      try { return await real(...args); } finally { now -= 1; }
    }) as typeof real);
    try {
      await onCallTick();
    } finally {
      spy.mockRestore();
    }
    expect(mockSend).not.toHaveBeenCalled();
    expect(most).toBeLessThanOrEqual(2);
  });

  it("does not let many incidents in one organization hold up another", async () => {
    const other = randomUUID();
    const theirs = randomUUID();
    await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${other}, 'o2', ${other}, now())`;
    await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${theirs}, ${other}, 'p', ${theirs})`;
    await client`INSERT INTO on_call_deliveries (id, organization_id, project_id, kind, user_id, method, retry_at) SELECT uuidv7(), ${org}, ${project}, 'test', ${people.you}, 'email', now() - interval '1 minute' FROM generate_series(1, 30)`;
    await client`INSERT INTO on_call_deliveries (id, organization_id, project_id, kind, user_id, method) VALUES (${randomUUID()}, ${other}, ${theirs}, 'test', ${people.you}, 'email')`;
    mockSend.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve("sent"), 30)));
    await onCallTick();
    const turn = mockSend.mock.calls.findIndex(([d]) => (d as { organizationId: string }).organizationId === other);
    await client`DELETE FROM projects WHERE id = ${theirs}`;
    await client`DELETE FROM organization WHERE id = ${other}`;
    expect(mockSend).toHaveBeenCalledTimes(31);
    expect(turn).toBeLessThan(10);
  });

  it("moves on when the person paged is deleted before the page is sent", async () => {
    const temp = randomUUID();
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${temp}, 'temp', 'temp@example.test', true, now(), now())`;
    await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${temp}, 'org_admin', now())`;
    await policy([user(temp, 1440), user(people.sam)]);
    await incident();
    mockSend.mockRejectedValueOnce(new Error("down"));
    await onCallTick();
    await client`DELETE FROM "user" WHERE id = ${temp}`;
    await client`UPDATE on_call_deliveries SET retry_at = now() - interval '1 second'`;
    mockSend.mockImplementation(async (d: { userId: string | null }) => (d.userId ? "sent" : "failed"));
    await onCallTick();
    await onCallTick();
    expect(sentTo().at(-1)).toBe("sam");
  });

  it("emails the admins who can sign in, and needs only one database connection", async () => {
    await client`UPDATE member SET role = 'org_admin' WHERE user_id = ${people.priya} AND organization_id = ${org}`;
    await client`UPDATE "user" SET banned = true WHERE id = ${people.you}`;
    const single = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    const pool = mockDatabase;
    mockDatabase = drizzle(single);
    try {
      await policy([user(people.outsider)]);
      const id = await incident();
      await onCallTick();
      expect(await log(id)).toEqual(["page:0:outsider:nobody", "fallback:1:priya:sent"]);
    } finally {
      mockDatabase = pool;
      await single.end({ timeout: 5 });
      await client`UPDATE member SET role = 'project_editor' WHERE user_id = ${people.priya} AND organization_id = ${org}`;
    }
  });
});

describe("health", () => {
  it("does not count an old incident whose severity was raised a minute ago as behind", async () => {
    await policy([user(people.you)]);
    const id = await incident({ opened: "10 minutes" });
    expect(await onCallIsBehind()).toBe(true);
    await client`INSERT INTO sre_incident_timeline_events (id, incident_id, event_type, event_data, actor_type, created_at)
      VALUES (${randomUUID()}, ${id}, 'state_change', ${JSON.stringify({ state: "incident_updated", previous: { severity: "sev3" }, current: { severity: "sev1" } })}::text::jsonb, 'user', now() - interval '1 minute')`;
    expect(await onCallIsBehind()).toBe(false);
  });

  it("is behind when an incident, a page or a schedule waited too long, and fine otherwise", async () => {
    expect(await onCallIsBehind()).toBe(false);
    await policy([user(people.you)]);
    const id = await incident({ opened: "10 minutes" });
    expect(await onCallIsBehind()).toBe(true);
    await onCallTick();
    expect(await onCallIsBehind()).toBe(false);
    await client`UPDATE on_call_runs SET next_step_at = now() - interval '10 minutes'`;
    expect(await onCallIsBehind()).toBe(true);
    await client`UPDATE sre_incidents SET acknowledged_at = now() WHERE id = ${id}`;
    await onCallTick();
    expect(await onCallIsBehind()).toBe(false);
    await client`INSERT INTO on_call_schedules (id, organization_id, name, timezone, rotation, handoff_time, anchor_date, next_check_at) VALUES (${randomUUID()}, ${org}, 's', 'UTC', 'daily', '09:00', '2026-01-01', now() - interval '10 minutes')`;
    expect(await onCallIsBehind()).toBe(true);
    // Schedules belong to the organization, so deleting a project does not clear it.
    await client`UPDATE projects SET status = 'deleted' WHERE id = ${project}`;
    expect(await onCallIsBehind()).toBe(true);
    await client`DELETE FROM on_call_schedules`;
    expect(await onCallIsBehind()).toBe(false);
  });
});

describe("a person steps in", () => {
  it("escalates now, and a second click does not skip a step", async () => {
    await policy([user(people.you), user(people.sam), user(people.priya)]);
    const id = await incident();
    await onCallTick();
    const { position } = (await run(id))!;
    const scope = { organizationId: org, projectId: project, userId: people.you };
    expect(await Promise.all([escalateRun(scope, id, position), escalateRun(scope, id, position)])).toContain(true);
    await onCallTick();
    expect(await escalateRun(scope, id, position)).toBe(false);
    await onCallTick();
    expect(sentTo()).toEqual(["you", "sam"]);
  });

  it("still moves on when the page is passed right after someone chose to escalate", async () => {
    await policy([user(people.you), user(people.sam)]);
    const id = await incident();
    await onCallTick();
    const scope = { organizationId: org, projectId: project, userId: people.you };
    expect(await escalateRun(scope, id, 1)).toBe(true);
    expect(await passRun(scope, id, people.priya)).toBe(true);
    await onCallTick();
    expect(sentTo().sort()).toEqual(["priya", "sam", "you"]);
  });

  it("passes the page to someone, once, and restarts the wait", async () => {
    await policy([user(people.you), user(people.sam)]);
    const id = await incident();
    await onCallTick();
    const scope = { organizationId: org, projectId: project, userId: people.you };
    await waitOver();
    expect(await Promise.all([passRun(scope, id, people.priya), passRun(scope, id, people.priya)])).toEqual(expect.arrayContaining([true, "already"]));
    await onCallTick();
    expect(sentTo()).toEqual(["you", "priya"]);
    await waitOver();
    await onCallTick();
    expect(sentTo()).toEqual(["you", "priya", "sam"]);
  });

  it.each(["passRun", "escalateRun"])("%s is refused once the incident is acknowledged", async (which) => {
    await policy([user(people.you), user(people.sam)]);
    const id = await incident();
    await onCallTick();
    await client`UPDATE sre_incidents SET acknowledged_at = now() WHERE id = ${id}`;
    const scope = { organizationId: org, projectId: project, userId: people.you };
    expect(await (which === "passRun" ? passRun(scope, id, people.sam) : escalateRun(scope, id, 1))).toBe(false);
    expect((await notes(id)).map((n) => n.state)).toEqual(["paged"]);
  });

  describe("from a screen that is out of date", () => {
    const scope = { organizationId: org, projectId: project, userId: people.you };
    const pagesOf = async (id: string) => (await log(id)).filter((page) => page.includes("priya"));

    it("passes nothing on once paging is at a later step", async () => {
      await policy([user(people.you), user(people.sam)]);
      const id = await incident();
      await onCallTick();
      const { id: runId } = (await run(id))!;
      await waitOver();
      await onCallTick();
      const before = await run(id);
      expect(before).toMatchObject({ position: 2 });
      expect(await passRun(scope, id, people.priya, { runId, position: 1 })).toBe(false);
      expect(await run(id)).toEqual(before);
      expect(await pagesOf(id)).toEqual([]);
      expect(await passRun(scope, id, people.priya, { runId, position: 2 })).toBe(true);
      expect(await pagesOf(id)).toEqual(["page:1:priya:pending"]);
    });

    it("does nothing to the run of a newer outage at the same step", async () => {
      await policy([user(people.you), user(people.sam)]);
      const id = await incident({ opened: "1 minute" });
      await onCallTick();
      const { id: old } = (await run(id))!;
      await client`UPDATE sre_incidents SET reopened_at = now() WHERE id = ${id}`;
      await onCallTick();
      const now = await run(id);
      expect(now).toMatchObject({ position: 1, status: "paging" });
      expect(now!.id).not.toBe(old);
      expect(await escalateRun(scope, id, 1, old)).toBe(false);
      expect(await passRun(scope, id, people.priya, { runId: old, position: 1 })).toBe(false);
      expect(await run(id)).toEqual(now);
      expect(await escalateRun(scope, id, 1, now!.id)).toBe(true);
    });

    it("still passes on a run that started over and shows step 0", async () => {
      await policy([user(people.you), user(people.sam)]);
      const id = await incident();
      await onCallTick();
      await client`UPDATE on_call_runs SET position = 2, first_position = 2`;
      const { id: runId } = (await run(id))!;
      expect(await passRun(scope, id, people.priya, { runId, position: 2 })).toBe(false);
      expect(await passRun(scope, id, people.priya, { runId, position: 0 })).toBe(true);
    });

    it.each(["passRun", "escalateRun"])("%s waits for a step that is just being taken, and then does nothing", async (which) => {
      await policy([user(people.you), user(people.sam), user(people.you)]);
      const id = await incident();
      await onCallTick();
      const { id: runId } = (await run(id))!;
      let acting!: Promise<unknown>;
      await client.begin(async (tx) => {
        await tx`UPDATE on_call_runs SET position = 2, next_step_at = now() + interval '3 minutes'`;
        acting = which === "passRun" ? passRun(scope, id, people.priya, { runId, position: 1 }) : escalateRun(scope, id, 1, runId);
        for (let waiting = 0, i = 0; !waiting; i += 1) {
          if (i > 200) throw new Error("nothing waited");
          [{ waiting }] = await client<[{ waiting: number }]>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          await new Promise((done) => setTimeout(done, 20));
        }
      });
      expect(await acting).toBe(false);
      expect((await client`SELECT position, next_step_at BETWEEN now() + interval '2 minutes' AND now() + interval '3 minutes' AS waits FROM on_call_runs`)[0]).toEqual({ position: 2, waits: true });
      expect(await pagesOf(id)).toEqual([]);
      expect((await notes(id)).map((note) => note.state)).toEqual(["paged"]);
    });
  });

  it("refuses another project's incident and a person outside the project", async () => {
    await policy([user(people.you), user(people.sam)]);
    const id = await incident();
    await onCallTick();
    expect(await escalateRun({ organizationId: org, projectId: otherProject, userId: people.you }, id, 1)).toBe(false);
    expect(await passRun({ organizationId: org, projectId: otherProject, userId: people.you }, id, people.sam)).toBe(false);
    expect(await passRun({ organizationId: org, projectId: project, userId: people.you }, id, people.outsider)).toBe(false);
  });
});

describe("maintenance", () => {
  async function failing(id: string, covered: boolean, role = "trigger") {
    const monitor = randomUUID();
    const event = randomUUID();
    await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target, frequency_minutes, status) VALUES (${monitor}, ${org}, ${project}, 'm', 'http_request', 'https://example.test', 5, 'down')`;
    await client`INSERT INTO sre_alert_events (id, organization_id, project_id, source_type, source_id, severity, title, status, dedup_key, fingerprint_hash, fired_at) VALUES (${event}, ${org}, ${project}, 'monitor', ${monitor}, 'sev1', 't', 'firing', ${event}, ${event}, now())`;
    await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role) VALUES (${randomUUID()}, ${id}, ${event}, ${role})`;
    if (!covered) return monitor;
    const window = randomUUID();
    await client`INSERT INTO maintenance_windows (id, organization_id, project_id, title, scope, recurrence, timezone, local_start_time, duration_minutes, starts_on, occurrence_starts_at, occurrence_ends_at)
      VALUES (${window}, ${org}, ${project}, 'w', 'monitors', 'once', 'UTC', '00:00', 60, '2026-01-01', now() - interval '1 hour', now() + interval '1 hour')`;
    await client`INSERT INTO maintenance_window_targets (id, window_id, target_type, target_id) VALUES (${randomUUID()}, ${window}, 'monitor', ${monitor})`;
    return monitor;
  }

  it.each([true, false])("cancels an old admin retry even on its second attempt (maintenance active: %s)", async (active) => {
    await policy([user(people.outsider)]);
    const id = await incident();
    mockSend.mockRejectedValueOnce(new Error("mail server away"));
    await onCallTick();
    expect(await run(id)).toMatchObject({ status: "exhausted" });
    await failing(id, true);
    await waitOver();
    await onCallTick();
    if (!active) await client`DELETE FROM maintenance_windows`;
    await ageRun(id, "3 days");
    await client`UPDATE on_call_deliveries SET created_at = now() - interval '3 days', retry_at = now() WHERE status = 'pending'`;
    await onCallTick();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(await log(id)).toContain("fallback:1:you:cancelled");
  });

  it("still sends an old admin retry when the severity rose recently", async () => {
    await policy([user(people.outsider)]);
    const id = await incident();
    mockSend.mockRejectedValueOnce(new Error("mail server away"));
    await onCallTick();
    await raised(id, "sev2", "sev1", "1 hour");
    await client`UPDATE on_call_deliveries SET created_at = now() - interval '3 days', retry_at = now() WHERE status = 'pending'`;
    await onCallTick();
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(await log(id)).toContain("fallback:1:you:sent");
  });

  it("allows a first page when the hold check falls a minute past two days", async () => {
    await policy([user(people.you)]);
    const id = await incident();
    await failing(id, true);
    await onCallTick();
    await ageRun(id, "2 days 1 minute");
    await client`DELETE FROM maintenance_windows`;
    expect(await onCallIsBehind()).toBe(true);
    await onCallTick();
    expect(sentTo()).toEqual(["you"]);
  });

  it("retries a held first page a minute past two days, while the run may still page", async () => {
    await policy([user(people.you)]);
    const id = await incident();
    mockSend.mockRejectedValueOnce(new Error("mail server away"));
    await onCallTick();
    mockSend.mockClear();
    await ageRun(id, "2 days 1 minute");
    await client`UPDATE on_call_deliveries SET created_at = now() - interval '2 days 30 seconds', retry_at = now() WHERE status = 'pending'`;
    await onCallTick();
    expect(await log(id)).toContain("page:0:you:sent");
  });

  it("forgets the earlier hold when a handoff restarts a day-long wait", async () => {
    await policy([user(people.you, 1440), user(people.sam)]);
    const id = await incident();
    await onCallTick();
    await failing(id, true);
    await waitOver();
    await onCallTick();
    await ageRun(id, "47 hours");
    expect(await passRun({ organizationId: org, projectId: project, userId: people.you }, id, people.priya)).toBe(true);
    await onCallTick();
    await client`DELETE FROM maintenance_windows`;
    await ageRun(id, "71 hours");
    await onCallTick();
    expect(sentTo()).toEqual(["you", "priya", "sam"]);
  });

  it("stops a paused first page released after two days and leaves the incident open", async () => {
    await policy([user(people.you)]);
    const id = await incident();
    await failing(id, false);
    await client`UPDATE monitors SET status = 'paused'`;
    await onCallTick();
    await ageRun(id, "2 days 2 minutes");
    await client`UPDATE monitors SET status = 'down'`;
    // The timer still has to stop it, so a timer that hangs shows.
    expect(await onCallIsBehind()).toBe(true);
    await onCallTick();
    await onCallTick();
    expect(mockSend).not.toHaveBeenCalled();
    expect(await run(id)).toMatchObject({ status: "stopped", position: 0, ended_at: expect.anything() });
    expect(await log(id)).toEqual(["page:null:null:cancelled"]);
    expect((await notes(id)).map((n) => n.state)).toEqual(["paging_held", "hold_expired"]);
    expect((await client`SELECT status, acknowledged_at FROM sre_incidents WHERE id = ${id}`)[0]).toEqual({ status: "triggered", acknowledged_at: null });
    expect(await onCallIsBehind()).toBe(false);
  });

  describe("a severity raised after the hold expired", () => {
    const raise = async (id: string) => {
      await client`UPDATE sre_incidents SET severity = 'sev1' WHERE id = ${id}`;
      await raised(id, "sev2", "sev1", "0 seconds");
    };
    /** Paused for two and a half days, then on again: the run stops. */
    async function expired(before: (id: string) => Promise<unknown> = async () => {}) {
      await policy([user(people.you), user(people.sam)]);
      await client`UPDATE notification_policies SET escalation_policy_since = now() - interval '7 days'`;
      const id = await incident({ severity: "sev2" });
      await before(id);
      await failing(id, true);
      await waitOver();
      await onCallTick();
      await ageRun(id, "60 hours");
      await client`DELETE FROM maintenance_windows`;
      await waitOver();
      await onCallTick();
      expect(await run(id)).toMatchObject({ status: "stopped" });
      mockSend.mockClear();
      return id;
    }

    it("pages the first person once, also with two apps", async () => {
      const id = await expired();
      await onCallTick();
      expect(mockSend).not.toHaveBeenCalled();
      await raise(id);
      await Promise.all([onCallTick(), onCallTick()]);
      await onCallTick();
      expect(sentTo()).toEqual(["you"]);
      expect(await run(id)).toMatchObject({ status: "paging", ended_at: null });
      expect(await onCallIsBehind()).toBe(false);
      await waitOver();
      await onCallTick();
      expect(sentTo()).toEqual(["you", "sam"]);
    });

    it("begins with the first person when the hold came after their page", async () => {
      const id = await expired(() => onCallTick());
      await raise(id);
      await onCallTick();
      expect(sentTo()).toEqual(["you"]);
    });

    it("pages nobody when someone acknowledged it, or its severity does not page", async () => {
      const id = await expired();
      await raise(id);
      await client`UPDATE sre_incidents SET acknowledged_at = now(), acknowledged_by_user_id = ${people.you} WHERE id = ${id}`;
      await onCallTick();
      await client`UPDATE sre_incidents SET acknowledged_at = NULL, severity = 'sev3' WHERE id = ${id}`;
      await onCallTick();
      expect(mockSend).not.toHaveBeenCalled();
      expect(await run(id)).toMatchObject({ status: "stopped" });
    });

    it("leaves a run stopped that ended for another reason", async () => {
      await policy([user(people.you)]);
      const id = await incident({ severity: "sev2" });
      await onCallTick();
      await client`UPDATE sre_incidents SET renotify_stopped_at = now() WHERE id = ${id}`;
      await onCallTick();
      expect(await run(id)).toMatchObject({ status: "stopped" });
      mockSend.mockClear();
      await client`UPDATE sre_incidents SET renotify_stopped_at = NULL WHERE id = ${id}`;
      await raise(id);
      await onCallTick();
      expect(mockSend).not.toHaveBeenCalled();
      expect(await run(id)).toMatchObject({ status: "stopped" });
    });
  });

  it("cancels future retries and skips the admin fallback after a long maintenance hold", async () => {
    await policy([user(people.you)]);
    const id = await incident();
    mockSend.mockRejectedValueOnce(new Error("mail server away"));
    await onCallTick();
    mockSend.mockClear();
    await failing(id, true);
    await waitOver();
    await onCallTick();
    await ageRun(id, "3 weeks");
    await onCallTick();
    // Held, so nothing is late, and the message waits: a raised severity could still bring it back.
    expect(await log(id)).toEqual(["page:0:you:pending"]);
    await client`UPDATE on_call_deliveries SET retry_at = now() - interval '10 minutes'`;
    expect(await onCallIsBehind()).toBe(false);
    await client`UPDATE on_call_deliveries SET retry_at = now() + interval '1 hour'`;
    await client`UPDATE on_call_runs SET next_step_at = now()`;
    await client`DELETE FROM maintenance_windows`;
    await onCallTick();
    expect(mockSend).not.toHaveBeenCalled();
    expect(await run(id)).toMatchObject({ status: "stopped", position: 1 });
    expect(await log(id)).toEqual(["page:0:you:cancelled", "page:null:null:cancelled"]);
  });

  it("resumes the next step when maintenance ends just inside two days", async () => {
    await policy([user(people.you), user(people.sam, 1440), user(people.priya)]);
    const id = await incident();
    await onCallTick();
    await failing(id, true);
    await waitOver();
    await onCallTick();
    await ageRun(id, "47 hours");
    await client`DELETE FROM maintenance_windows`;
    await onCallTick();
    expect(sentTo()).toEqual(["you", "sam"]);
    await ageRun(id, "71 hours");
    await onCallTick();
    expect(sentTo()).toEqual(["you", "sam", "priya"]);
  });

  it("releases an old held page when severity rose recently", async () => {
    await policy([user(people.you)]);
    const id = await incident();
    await failing(id, true);
    await onCallTick();
    await ageRun(id, "3 weeks");
    await raised(id, "sev3", "sev1", "1 minute");
    await client`DELETE FROM maintenance_windows`;
    await onCallTick();
    expect(sentTo()).toEqual(["you"]);
  });

  it("continues an uninterrupted repeat after two day-long waits", async () => {
    await policy([user(people.you, 1440), user(people.sam, 1440)], 1);
    const id = await incident();
    await onCallTick();
    await waitOver();
    await onCallTick();
    await ageRun(id, "49 hours");
    expect(await onCallIsBehind()).toBe(true);
    await onCallTick();
    expect(sentTo()).toEqual(["you", "sam", "you"]);
    expect(await run(id)).toMatchObject({ status: "paging", position: 3 });
  });

  it("holds the page while every failing monitor is covered, and pages after it", async () => {
    await policy([user(people.you)]);
    const id = await incident();
    await failing(id, true);
    await onCallTick();
    expect(mockSend).not.toHaveBeenCalled();
    await client`DELETE FROM maintenance_windows`;
    await waitOver();
    await onCallTick();
    expect(sentTo()).toEqual(["you"]);
  });

  it("does not retry a page once maintenance has begun, and sends it afterwards", async () => {
    await policy([user(people.you)]);
    const id = await incident();
    await failing(id, false);
    mockSend.mockRejectedValueOnce(new Error("mail server away"));
    await onCallTick();
    mockSend.mockClear();
    await client`UPDATE monitors SET status = 'paused'`;
    const due = () => client`UPDATE on_call_deliveries SET retry_at = now() - interval '1 second' WHERE status = 'pending'`;
    await due();
    await onCallTick();
    expect(mockSend).not.toHaveBeenCalled();
    expect((await client`SELECT attempts, status FROM on_call_deliveries`)[0]).toMatchObject({ attempts: 1, status: "pending" });
    await client`UPDATE monitors SET status = 'down'`;
    await due();
    await onCallTick();
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it("holds the page while the check behind it is paused, and pages once it is on again", async () => {
    await policy([user(people.you)]);
    await failing(await incident(), false);
    await client`UPDATE monitors SET status = 'paused'`;
    await onCallTick();
    expect(mockSend).not.toHaveBeenCalled();
    await client`UPDATE monitors SET status = 'down'`;
    await waitOver();
    await onCallTick();
    expect(sentTo()).toEqual(["you"]);
  });

  it("pages for an incident a person declared, even when a monitor that joined it is covered", async () => {
    await policy([user(people.you)]);
    const id = await incident();
    await failing(id, true, "related");
    await onCallTick();
    expect(sentTo()).toEqual(["you"]);
  });

  it("still pages the policy's own first step after someone passed a held page on", async () => {
    await policy([user(people.sam)]);
    const id = await incident();
    await failing(id, true);
    await onCallTick();
    const scope = { organizationId: org, projectId: project, userId: people.you };
    // Nothing to move on from: the first step has not gone out.
    expect(await escalateRun(scope, id, 0)).toBe(false);
    expect(await passRun(scope, id, people.priya)).toBe(true);
    await onCallTick();
    expect(sentTo()).toEqual(["priya"]);
    await client`DELETE FROM maintenance_windows`;
    await waitOver();
    await onCallTick();
    expect(await log(id)).toEqual(["page:0:priya:sent", "page:0:sam:sent"]);
  });

  it("pages a person once when the held page was passed to the policy's own first person", async () => {
    await policy([user(people.sam), user(people.priya)]);
    const id = await incident();
    await failing(id, true);
    await onCallTick();
    expect(await passRun({ organizationId: org, projectId: project, userId: people.you }, id, people.sam)).toBe(true);
    await onCallTick();
    await client`DELETE FROM maintenance_windows`;
    await waitOver();
    await onCallTick();
    expect(await log(id)).toEqual(["page:0:sam:sent"]);
    expect(await run(id)).toMatchObject({ position: 1 });
  });

  it.each([
    ["paused", "UPDATE monitors SET status = 'paused' WHERE id = $1"],
    ["disabled", "UPDATE monitors SET enabled = false WHERE id = $1"],
    ["deleted", "DELETE FROM monitors WHERE id = $1"],
  ])("holds the page during maintenance when the only other check behind the incident is %s", async (_, switchOff) => {
    await policy([user(people.you)]);
    const id = await incident();
    await failing(id, true);
    await client.unsafe(switchOff, [await failing(id, false, "related")]);
    await onCallTick();
    expect(mockSend).not.toHaveBeenCalled();
    await client`DELETE FROM maintenance_windows`;
    await waitOver();
    await onCallTick();
    expect(sentTo()).toEqual(["you"]);
  });

  it("holds the page during maintenance when the only other check behind the incident is a deleted job", async () => {
    await policy([user(people.you)]);
    const id = await incident();
    await failing(id, true);
    const monitor = await failing(id, false, "related");
    await client`UPDATE sre_alert_events SET source_type = 'job', source_id = ${randomUUID()} WHERE source_id = ${monitor}`;
    await onCallTick();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("pages during maintenance when an alert from another tool is still firing", async () => {
    await policy([user(people.you)]);
    const id = await incident();
    await failing(id, true);
    const monitor = await failing(id, false, "related");
    await client`UPDATE sre_alert_events SET source_type = 'webhook', source_id = NULL WHERE source_id = ${monitor}`;
    await onCallTick();
    expect(sentTo()).toEqual(["you"]);
  });

  it("pages when one failing monitor is not covered", async () => {
    await policy([user(people.you)]);
    const id = await incident();
    await failing(id, true);
    await failing(id, false);
    await onCallTick();
    expect(sentTo()).toEqual(["you"]);
  });
});

describe("the project's own reminders", () => {
  it("wait while someone is being paged, and come back when paging ends or gets stuck", async () => {
    await policy([user(people.you, 60)]);
    await client`UPDATE notification_policies SET renotify_unacked_minutes = 5, escalate_after_minutes = 5, escalate_user_id = ${people.sam}`;
    const id = await incident({ opened: "20 minutes" });
    await onCallTick();
    await renotifyUnacknowledgedIncidents();
    expect(mockNotify).not.toHaveBeenCalled();
    // Paging that stopped moving must not silence the reminders.
    await client`UPDATE on_call_runs SET next_step_at = now() - interval '10 minutes'`;
    await renotifyUnacknowledgedIncidents();
    expect(mockNotify).toHaveBeenCalledTimes(2);
    expect(id).toBeTruthy();
  });

  it("does not send the project's one escalation step after on-call went through its own, but still reminds", async () => {
    await policy([user(people.sam)]);
    await client`UPDATE notification_policies SET renotify_unacked_minutes = 5, escalate_after_minutes = 5, escalate_user_id = ${people.priya}`;
    const id = await incident({ opened: "20 minutes" });
    await onCallTick();
    await waitOver();
    await onCallTick();
    expect(await run(id)).toMatchObject({ status: "exhausted" });
    await renotifyUnacknowledgedIncidents();
    expect(mockNotify).toHaveBeenCalledTimes(1);
    const [row] = await client`SELECT escalated_at, renotified_at FROM sre_incidents WHERE id = ${id}`;
    // The drizzle client makes postgres-js return timestamps as strings.
    expect(row).toMatchObject({ escalated_at: null });
    expect(new Date(row!.renotified_at).getTime()).toBeGreaterThan(Date.now() - 60_000);
  });
});

describe("shift notices", () => {
  /** A daily rotation that changed `hoursAgo` hours ago, to the first of `members`. `used` lists the projects whose policy pages it. */
  async function schedule(members: string[], hoursAgo = 1, used: string[] = [project]) {
    const id = randomUUID();
    const change = new Date(Date.now() - hoursAgo * 60 * MINUTE).toISOString();
    await client`INSERT INTO on_call_schedules (id, organization_id, name, timezone, rotation, handoff_time, anchor_date) VALUES (${id}, ${org}, ${id}, 'UTC', 'daily', ${change.slice(11, 16)}, ${change.slice(0, 10)})`;
    for (const [position, member] of members.entries()) await client`INSERT INTO on_call_schedule_members (id, schedule_id, user_id, position) VALUES (${randomUUID()}, ${id}, ${member}, ${position})`;
    for (const targetProject of used) {
      const policyId = randomUUID();
      await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps) VALUES (${policyId}, ${org}, ${targetProject}, ${policyId}, ${JSON.stringify([{ targetType: "schedule", targetId: id, waitMinutes: 5 }])}::text::jsonb)`;
      await client`INSERT INTO notification_policies (id, organization_id, project_id, escalation_policy_id, escalation_policy_since) VALUES (${randomUUID()}, ${org}, ${targetProject}, ${policyId}, now() - interval '1 hour')`;
    }
    return id;
  }
  const again = async () => { await client`UPDATE on_call_schedules SET next_check_at = now()`; await onCallTick(); };
  const told = () => mockSend.mock.calls.map(([d]) => `${(d as { kind: string }).kind}:${nameOf((d as { userId: string }).userId)}`).sort();

  it("tells the person once when their shift starts", async () => {
    const id = await schedule([people.sam]);
    await Promise.all([onCallTick(), onCallTick()]);
    await again();
    expect(told()).toEqual(["shift:sam"]);
    expect(mockSend.mock.calls[0]![0]).toMatchObject({ scheduleId: id });
    const [row] = await client`SELECT next_check_at > now() AS later FROM on_call_schedules`;
    expect(row!.later).toBe(true);
  });

  it("sends no notice while no policy uses the schedule, then one per shift even when two projects use it", async () => {
    const id = await schedule([people.sam], 1, []);
    await onCallTick();
    expect(told()).toEqual([]);
    expect(await client`SELECT 1 FROM on_call_deliveries WHERE schedule_id = ${id} AND kind = 'shift'`).toHaveLength(0);
    for (const targetProject of [project, otherProject]) {
      const policyId = randomUUID();
      await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps) VALUES (${policyId}, ${org}, ${targetProject}, ${policyId}, ${JSON.stringify([{ targetType: "schedule", targetId: id, waitMinutes: 5 }])}::text::jsonb)`;
      await client`INSERT INTO notification_policies (id, organization_id, project_id, escalation_policy_id, escalation_policy_since) VALUES (${randomUUID()}, ${org}, ${targetProject}, ${policyId}, now() - interval '1 hour')`;
    }
    await again();
    expect(told()).toEqual(["shift:sam"]);
    await again();
    expect(told()).toEqual(["shift:sam"]);
    expect(await client`SELECT 1 FROM on_call_deliveries WHERE schedule_id = ${id} AND kind = 'shift'`).toHaveLength(1);
  });

  it("tells the person the second project pages when it starts using the schedule mid-shift, once per shift", async () => {
    const id = await schedule([otherDev, people.sam], 1, [project]);
    await onCallTick();
    expect(told()).toEqual(["shift:sam"]);
    const policyId = randomUUID();
    await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps) VALUES (${policyId}, ${org}, ${otherProject}, ${policyId}, ${JSON.stringify([{ targetType: "schedule", targetId: id, waitMinutes: 5 }])}::text::jsonb)`;
    await client`INSERT INTO notification_policies (id, organization_id, project_id, escalation_policy_id, escalation_policy_since) VALUES (${randomUUID()}, ${org}, ${otherProject}, ${policyId}, now() - interval '1 hour')`;
    await again();
    const shifts = await client`SELECT user_id, project_id FROM on_call_deliveries WHERE schedule_id = ${id} AND kind = 'shift'`;
    expect(shifts).toHaveLength(2);
    expect(shifts.find((row) => row.user_id === otherDev)).toMatchObject({ project_id: otherProject });
    expect(shifts.find((row) => row.user_id === people.sam)).toMatchObject({ project_id: project });
    await again();
    expect(await client`SELECT 1 FROM on_call_deliveries WHERE schedule_id = ${id} AND kind = 'shift' AND user_id = ${otherDev}`).toHaveLength(1);
    expect(await client`SELECT 1 FROM on_call_deliveries WHERE schedule_id = ${id} AND kind = 'shift' AND user_id = ${people.sam}`).toHaveLength(1);
  });

  it("tells whoever a project pages instead of a person without access to it, and not again at the next handover when it is them anyway", async () => {
    const id = await schedule([otherDev, people.sam], 1, [project, otherProject]);
    const shifts = () => told().filter((notice) => notice.startsWith("shift:"));
    await onCallTick();
    await again();
    expect(shifts()).toEqual(["shift:otherDev", "shift:sam"]);
    const [sams] = await client`SELECT project_id FROM on_call_deliveries WHERE schedule_id = ${id} AND kind = 'shift' AND user_id = ${people.sam}`;
    expect(sams).toMatchObject({ project_id: project });
    // Sam had yesterday's turn too, and is the only one this project can page.
    await client`UPDATE on_call_deliveries SET created_at = created_at - interval '2 days' WHERE schedule_id = ${id}`;
    await again();
    expect(shifts()).toEqual(["shift:otherDev", "shift:sam"]);
  });

  it("tells the next person once, the day before", async () => {
    await schedule([people.sam, people.priya]);
    await onCallTick();
    await again();
    expect(told()).toEqual(["shift:sam", "upcoming:priya"]);
  });

  it("passes over someone who lost access", async () => {
    await client`UPDATE "user" SET banned = true WHERE id = ${people.sam}`;
    await schedule([people.sam, people.priya]);
    await onCallTick();
    expect(told()).toEqual(["shift:priya"]);
  });

  it("looks again when the first cover starts while nobody is on call", async () => {
    const id = await schedule([]);
    await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at) VALUES (${randomUUID()}, ${id}, ${people.sam}, now() + interval '10 minutes', now() + interval '30 minutes')`;
    await onCallTick();
    const [row] = await client`SELECT next_check_at < now() + interval '11 minutes' AS soon FROM on_call_schedules`;
    expect(row!.soon).toBe(true);
  });

  it("tells people who has the shift when cover is added and removed, but at most three times an hour", async () => {
    const id = await schedule([people.sam]);
    await onCallTick();
    for (let i = 0; i < 5; i += 1) {
      const cover = randomUUID();
      await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at, created_by_user_id) VALUES (${cover}, ${id}, ${people.priya}, now() - interval '1 minute', now() + interval '2 days', ${people.priya})`;
      await again();
      await client`DELETE FROM on_call_overrides WHERE id = ${cover}`;
      await again();
    }
    expect(told()).toEqual([...Array(3).fill("shift:priya"), ...Array(3).fill("shift:sam")]);
  });

  it.each([["cancelled", 1], ["sent", 2]])("tells the person again only when they really heard the shift was gone (%s)", async (status, times) => {
    const id = await schedule([people.sam]);
    await onCallTick();
    await client`INSERT INTO on_call_deliveries (id, organization_id, project_id, schedule_id, user_id, kind, method, status) SELECT gen_random_uuid(), organization_id, project_id, schedule_id, user_id, 'removed', method, ${status} FROM on_call_deliveries WHERE schedule_id = ${id} AND kind = 'shift' LIMIT 1`;
    await client`UPDATE on_call_schedules SET announced_user_id = NULL WHERE id = ${id}`;
    await again();
    expect(told()).toEqual(Array(times).fill("shift:sam"));
  });
});

// Last: nothing in this file runs again once the app is stopping.
it("takes no new page once the app is told to stop, and does not hang on a tick still working", async () => {
  await policy([user(people.you)]);
  await incident();
  startOnCallTimer();
  const stop = process.listeners("SIGTERM").at(-1) as () => void;
  stop();
  await onCallTick();
  expect(mockSend).not.toHaveBeenCalled();
  const tick = onCallTick();
  await stopOnCallTimer();
  await tick;
  expect(mockSend).not.toHaveBeenCalled();
});
