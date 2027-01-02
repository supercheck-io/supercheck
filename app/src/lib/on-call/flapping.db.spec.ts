/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

let mockDatabase: ReturnType<typeof drizzle>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
// The real better-auth instance eagerly binds the DB at import time.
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
jest.mock("@react-email/render", () => {
  const { renderToStaticMarkup } = jest.requireActual("react-dom/server");
  return {
    plainTextSelectors: [],
    render: async (el: unknown, opts?: { plainText?: boolean }) =>
      opts?.plainText ? "plain: " + renderToStaticMarkup(el).replace(/<[^>]+>/g, " ") : renderToStaticMarkup(el),
  };
});
const mockMail = jest.fn();
jest.mock("@/lib/email-service", () => ({ EmailService: jest.fn(() => ({ sendEmail: (...args: unknown[]) => mockMail(...args) })) }));
const mockProvider = jest.fn();
jest.mock("@/lib/sre/incident-notifier", () => ({ ...jest.requireActual("@/lib/sre/incident-notifier"), sendToProvider: (...args: unknown[]) => mockProvider(...args) }));
const mockPush = jest.fn();
const mockReceipts = jest.fn();
jest.mock("@/lib/mobile/push-client", () => ({
  ...jest.requireActual("@/lib/mobile/push-client"),
  sendPushMessages: (...args: unknown[]) => mockPush(...args),
  getPushReceipts: (...args: unknown[]) => mockReceipts(...args),
}));
jest.mock("@/lib/mobile/enabled", () => ({ isMobileAppEnabled: () => true }));
import type { PushMessage } from "@/lib/mobile/push-client";
import { incidentPaging, pageLog, type OnCallActor } from "@/lib/on-call/manage";
import { acknowledgeIncident, applySourceRecovery, findOpenIncidentForSource, noteFailureReturned, reopenRecentlyAutoResolved, resolveIncident } from "@/lib/sre/incident-lifecycle";
import { deliverIncidentPush } from "@/lib/mobile/push-deliver";

import { onCallTick, passRun } from "./engine";
import { quietUntil, unstableText } from "./flapping";
import { ONE_PERSON_ROUNDS } from "./rotation";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `oncall_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

const org = randomUUID();
const project = randomUUID();
const people = { you: randomUUID(), sam: randomUUID(), priya: randomUUID(), outsider: randomUUID() };
const nameOf = (id: string | null) => Object.entries(people).find(([, value]) => value === id)?.[0] ?? id;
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
  client = postgres(url.toString(), { max: 10, onnotice: () => {} });
  mockDatabase = drizzle(client);
  await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, 'o', ${org}, now())`;
  await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${project}, ${org}, 'p', ${project})`;
  for (const [name, id] of Object.entries(people)) {
    const display = name[0]!.toUpperCase() + name.slice(1);
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${id}, ${display}, ${`${name}@example.test`}, true, now(), now())`;
  }
  for (const name of ["you", "sam"] as const) {
    await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${people[name]}, 'project_editor', now())`;
    await client`INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (${randomUUID()}, ${project}, ${people[name]}, 'project_editor', now())`;
  }
  // Priya is an org admin, so the fallback page reaches her.
  await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${people.priya}, 'org_admin', now())`;
  await client`INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (${randomUUID()}, ${project}, ${people.priya}, 'project_admin', now())`;
}, 120_000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

type Step = { targetType: "schedule" | "user" | "channel"; targetId: string; waitMinutes: number; next?: true };
const user = (id: string, waitMinutes = 5): Step => ({ targetType: "user", targetId: id, waitMinutes });

async function policy(steps: Step[], repeatCount = 0) {
  const id = randomUUID();
  await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps, repeat_count) VALUES (${id}, ${org}, ${project}, ${id}, ${JSON.stringify(steps)}::text::jsonb, ${repeatCount})`;
  await client`INSERT INTO notification_policies (id, organization_id, project_id, escalation_policy_id, escalation_policy_since) VALUES (${randomUUID()}, ${org}, ${project}, ${id}, now() - interval '1 hour')`;
  return id;
}

const scope = { organizationId: org, projectId: project };
const actor = (userId: string) => ({ ...scope, userId, source: "app" as const });
const reader: OnCallActor = { userId: people.you, organizationId: org, orgPendingDeletion: false, project: { id: project, userRole: "project_editor" } };

/** A check that fails and passes, through the same steps as its alerts. */
async function check(name = "Checkout") {
  const id = randomUUID();
  await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target, frequency_minutes, status) VALUES (${id}, ${org}, ${project}, ${name}, 'http_request', 'https://example.test', 1, 'up')`;
  const source = { ...scope, sourceType: "monitor" as const, sourceId: id };
  const event = randomUUID();
  await client`INSERT INTO sre_alert_events (id, organization_id, project_id, source_type, source_id, severity, title, status, dedup_key, fingerprint_hash, fired_at)
    VALUES (${event}, ${org}, ${project}, 'monitor', ${id}, 'sev1', ${`${name}: Monitor down`}, 'firing', ${`${project}:monitor:${id}:monitor_failure`}, ${event}, now())`;
  return {
    async fail(severity = "sev1"): Promise<string> {
      await client`UPDATE sre_alert_events SET status = 'firing', fired_at = now(), resolved_at = NULL WHERE id = ${event}`;
      return mockDatabase.transaction(async (tx) => {
        const again = await reopenRecentlyAutoResolved(tx as never, { ...source, firedAt: new Date() });
        if (again) {

          return again.incidentId;
        }
        const open = await findOpenIncidentForSource(tx as never, source);
        if (open) {
          await noteFailureReturned(tx as never, open.id, new Date());
          return open.id;
        }
        const incident = randomUUID();
        number += 1;
        await tx.execute(sql`INSERT INTO sre_incidents (id, incident_number, organization_id, project_id, title, severity, status, alert_count, last_alert_at, created_at)
          VALUES (${incident}, ${number}, ${org}, ${project}, ${`${name} is down`}, ${severity}, 'triggered', 1, now(), now())`);
        await tx.execute(sql`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role) VALUES (${randomUUID()}, ${incident}, ${event}, 'trigger')`);
        return incident;
      });
    },
    async recover() {
      return mockDatabase.transaction((tx) => applySourceRecovery(tx as never, { ...source, targetName: name, autoResolve: true, recoveredAt: new Date() }));
    },
  };
}
const acknowledge = async (id: string, by = people.you) => { expect(await acknowledgeIncident(actor(by) as never, id)).toMatchObject({ ok: true, changed: true }); };
const resolve = async (id: string, by = people.you) => { expect(await resolveIncident(actor(by) as never, id, "Fixed")).toMatchObject({ ok: true, changed: true }); };

/** Opens it again: a person does, or the check long after it passed. */
const reopen = (id: string, by: "user" | "system" = "user") => client.begin(async (tx) => {
  await tx`UPDATE sre_incidents SET status = 'triggered', resolved_at = NULL, acknowledged_at = NULL, acknowledged_by_user_id = NULL, reopened_at = now() WHERE id = ${id}`;
  await tx`INSERT INTO sre_incident_timeline_events (id, incident_id, event_type, event_data, actor_type) VALUES (${randomUUID()}, ${id}, 'state_change', '{"state":"reopened"}'::jsonb, ${by})`;
});

/** Lets this much time pass for everything that happened, then runs the timer. */
async function after(minutes: number) {
  for (const [table, columns] of Object.entries({
    sre_incidents: ["created_at", "reopened_at", "resolved_at", "acknowledged_at", "last_alert_at", "mitigated_at"], sre_incident_timeline_events: ["created_at"], sre_alert_events: ["fired_at", "resolved_at"],
    on_call_runs: ["opened_at", "created_at", "ended_at", "next_step_at"], on_call_deliveries: ["created_at", "sent_at", "retry_at", "ring_at"],
  })) await client.unsafe(`UPDATE ${table} SET ${columns.map((column) => `${column} = ${column} - interval '${minutes * 60} seconds'`).join(", ")}`);
  await onCallTick();
}

/** A signed-in phone with a push token, unless overridden. Returns the token. */
async function addPhone(userId: string, opts: { pushToken?: string | null; expiresAt?: Date; criticalAllowed?: boolean } = {}) {
  const expiresAt = (opts.expiresAt ?? new Date(Date.now() + 90 * 86_400_000)).toISOString();
  const [session] = await client`INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at)
    VALUES (${randomUUID()}, ${randomUUID()}, ${userId}, ${expiresAt}::timestamptz, now(), now()) RETURNING id`;
  const pushToken = opts.pushToken === null ? null : opts.pushToken ?? `ExponentPushToken[${randomUUID().slice(0, 16)}]`;
  await client`INSERT INTO mobile_devices (id, user_id, session_id, name, platform, push_token, critical_allowed)
    VALUES (${randomUUID()}, ${userId}, ${session.id}, 'Phone', 'ios', ${pushToken}, ${opts.criticalAllowed ?? false})`;
  return pushToken;
}

const run = async (id: string) => (await client`SELECT * FROM on_call_runs WHERE incident_id = ${id} ORDER BY opened_at DESC LIMIT 1`)[0];
const deliveries = async (id: string) =>
  (await client`SELECT d.position, d.user_id, d.method, d.kind, d.status, d.ring_at, d.retry_at, d.attempts FROM on_call_deliveries d JOIN on_call_runs r ON r.id = d.run_id WHERE r.incident_id = ${id} ORDER BY d.created_at, d.id`);
const log = async (id: string) => (await deliveries(id)).map((d) => `${d.kind}:${d.position}:${nameOf(d.user_id)}:${d.method}:${d.status}`);
const pushed = () => mockPush.mock.calls.flatMap(([messages]) => messages as PushMessage[]);
const rings = () => pushed().filter((message) => message.channelId === "page");
const quiet = () => pushed().filter((message) => message.channelId === "quiet");
beforeEach(async () => {
  let ticket = 0;
  mockPush.mockReset().mockImplementation(async (messages: PushMessage[]) => messages.map(() => ({ ok: true, id: `t${++ticket}` })));
  mockReceipts.mockReset();
  mockMail.mockReset().mockResolvedValue({ success: true });
  mockProvider.mockReset().mockResolvedValue(true);
  await client`TRUNCATE TABLE on_call_deliveries, on_call_runs, on_call_schedules, escalation_policies, notification_policies, sre_incidents,
    maintenance_windows, sre_alert_events, sre_incident_alerts, mobile_alerts, mobile_deliveries, mobile_devices, session CASCADE`;
  await client`UPDATE organization SET deletion_requested_at = NULL WHERE id = ${org}`;
  await client`UPDATE projects SET status = 'active' WHERE id = ${project}`;
  await client`UPDATE "user" SET banned = false, ban_expires = NULL`;
});

describe("a check that keeps failing and passing", () => {
  it("does not page again for an acknowledged incident: it stays open when its check passes", async () => {
    await addPhone(people.you);
    await policy([user(people.you), user(people.sam)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await acknowledge(id);
    for (let i = 0; i < 3; i += 1) {
      await web.recover();
      await after(1);
      expect(await web.fail()).toBe(id);
      await after(1);
    }
    expect(rings()).toHaveLength(1);
    expect(await log(id)).toEqual(["page:0:you:email:sent", "page:0:you:push:sent"]);
  });

  it("opens a new incident when a person resolved the last one", async () => {
    await policy([user(people.you)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await acknowledge(id);
    await resolve(id);
    await after(1);
    expect(await web.fail()).not.toBe(id);
  });

  it("reaches the next person when nobody acknowledges", async () => {
    await addPhone(people.you);
    const sam = await addPhone(people.sam);
    await policy([user(people.you), user(people.sam)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    for (let i = 0; i < 4; i += 1) {
      await after(1);
      await web.recover();
      await after(1);
      expect(await web.fail()).toBe(id);
      await onCallTick();
    }
    // The first person rings once a minute for the five minutes of their step, as without the reopens, then only the next one does.
    const who = rings().map((message) => (message.to === sam ? "sam" : "you"));
    expect(who.slice(0, 5)).toEqual(Array(5).fill("you"));
    expect(who.length).toBeGreaterThan(5);
    expect(who.slice(5).every((name) => name === "sam")).toBe(true);
    expect(await run(id)).toMatchObject({ status: "paging", position: 2 });
  });

  /** Turns change in half a day, so not during a test. */
  async function turns(...members: string[]) {
    const id = randomUUID();
    const half = new Date(Date.now() + 12 * 60 * MINUTE);
    await client`INSERT INTO on_call_schedules (id, organization_id, name, timezone, rotation, handoff_time, anchor_date) VALUES (${id}, ${org}, ${id}, 'UTC', 'daily', ${half.toISOString().slice(11, 16)}, ${new Date(half.getTime() - 86_400_000).toISOString().slice(0, 10)})`;
    for (const [position, member] of members.entries()) await client`INSERT INTO on_call_schedule_members (id, schedule_id, user_id, position) VALUES (${randomUUID()}, ${id}, ${member}, ${position})`;
    return { onCall: { targetType: "schedule", targetId: id, waitMinutes: 5 } as Step, next: { targetType: "schedule", targetId: id, waitMinutes: 5, next: true } as Step };
  }
  const emails = async (id: string) => (await deliveries(id)).filter((d) => d.method === "email").map((d) => `${d.kind}:${d.position}:${nameOf(d.user_id)}:${d.status}`);

  it("pages the next person in turn again, not whoever is on call", async () => {
    const { onCall, next } = await turns(people.you, people.sam);
    await policy([onCall, next], 1);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await after(5);
    expect(await emails(id)).toEqual(["page:0:you:sent", "page:1:sam:sent"]);
    for (let i = 0; i < 2; i += 1) {
      await web.recover();
      await after(1);
      expect(await web.fail()).toBe(id);
      await after(1);
    }
    expect(await emails(id)).toEqual(["page:0:you:sent", "page:1:sam:sent", "page:1:sam:sent", "page:1:sam:sent"]);
    // The next round starts with whoever is on call.
    await after(2);
    expect((await emails(id)).at(-1)).toBe("page:2:you:sent");
  });

  it.each([[0], [1]])("goes on paging the one person on call after a round, also when it failed again since (%i repeats)", async (repeats) => {
    const { onCall, next } = await turns(people.you);
    await policy([onCall, next, user(people.sam)], repeats);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await after(5);
    await web.recover();
    await after(1);
    expect(await web.fail()).toBe(id);
    await after(1);
    expect(await emails(id)).toEqual(["page:0:you:sent", "page:1:null:nobody", "page:2:sam:sent", "page:2:sam:sent"]);
    await after(4);
    expect((await emails(id)).slice(4).sort()).toEqual(["fallback:null:priya:sent", "page:3:you:sent"]);
  });

  it("does not start the count of pages again when the wait of the one person on call ended while the check passed", async () => {
    const { onCall, next } = await turns(people.you);
    await policy([onCall, next, user(people.sam)], 0);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await after(5);
    await web.recover();
    await after(6);
    expect(await web.fail()).toBe(id);
    await onCallTick();
    expect((await emails(id)).slice(3).sort()).toEqual(["fallback:null:priya:sent", "page:3:you:sent"]);
  });

  it.each([
    ["the last step reaches nobody", async () => [user(people.you), user(people.outsider)], 0, 1],
    ["a step finds no next person", async () => { const { onCall, next } = await turns(people.you, people.sam); return [onCall, next, next]; }, 1, 2],
    ["the one person on call had the last round", async () => { const { onCall, next } = await turns(people.you); return [onCall, next]; }, 0, ONE_PERSON_ROUNDS],
  ] as [string, () => Promise<Step[]>, number, number][])("tells the admins and starts again when %s and the last wait ended while the check passed", async (_, steps, repeats, pages) => {
    await policy(await steps(), repeats);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    for (let i = 1; i < pages; i += 1) await after(5);
    expect(await run(id)).toMatchObject({ status: "paging" });
    await after(1);
    await web.recover();
    await after(6);
    mockMail.mockClear();
    expect(await web.fail()).toBe(id);
    await onCallTick();
    expect(await run(id)).toMatchObject({ status: "paging", position: 1 });
    expect(mockMail.mock.calls.map(([mail]) => mail.to).sort()).toEqual(["priya@example.test", "you@example.test"]);
  });

  it("keeps the deadline of the step, and says how often it failed", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 5), user(people.sam, 5)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await after(3);
    await web.recover();
    await onCallTick();
    await web.fail();
    await onCallTick();
    expect(rings()).toHaveLength(3);
    expect(rings().at(-1)!.body).toContain("The check is unstable: it failed 2 times in the last hour.");
    expect(mockMail.mock.calls.at(-1)![0].html).toContain("it failed 2 times in the last hour");
    const [row] = await client`SELECT next_step_at < now() + interval '2 minutes 5 seconds' AS kept, next_step_at > now() + interval '1 minute 30 seconds' AS later FROM on_call_runs WHERE status = 'paging'`;
    expect(row).toEqual({ kept: true, later: true });
    await after(2.1);
    expect(await log(id)).toContain("page:1:sam:email:sent");
    const result = await pageLog(reader);
    expect(result.ok && result.pages.map((page) => page.note)).toEqual(["Failing again", "Failing again", "Failing again", undefined, undefined]);
  });

  it("pages the admins on time when one step is all there is", async () => {
    await policy([user(people.sam, 5)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await after(3);
    await web.recover();
    await after(1);
    await web.fail();
    await onCallTick();
    await after(1.1);
    expect((await log(id)).some((row) => row.startsWith("fallback:1:priya"))).toBe(true);
    // Everyone was asked: the next outage starts from the top.
    await web.recover();
    await after(1);
    await web.fail();
    await onCallTick();
    expect(await run(id)).toMatchObject({ position: 1, status: "paging" });
  });

  it("rings the first person again when every step was over long before it failed again", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 5)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await after(1);
    await web.recover();
    await after(19);
    mockPush.mockClear();
    expect(await web.fail()).toBe(id);
    await onCallTick();
    expect(rings()).toHaveLength(1);
    expect(await run(id)).toMatchObject({ status: "paging", position: 1 });
  });

  it("starts at the first step when the policy changed, or the last run is long over", async () => {
    const id = await policy([user(people.you, 1), user(people.sam, 30)]);
    const web = await check();
    const first = await web.fail();
    await onCallTick();
    await after(1.1);
    expect(await run(first)).toMatchObject({ position: 2 });
    await web.recover();
    await onCallTick();
    await client`UPDATE escalation_policies SET steps = ${JSON.stringify([user(people.priya, 1), user(people.sam, 30)])}::text::jsonb WHERE id = ${id}`;
    await web.fail();
    await onCallTick();
    expect((await log(first)).at(-1)).toBe("page:0:priya:email:sent");
    await after(1.1);
    expect(await run(first)).toMatchObject({ position: 2 });
    await web.recover();
    await onCallTick();
    await after(31);
    await reopen(first, "system");
    await onCallTick();
    expect((await log(first)).at(-1)).toBe("page:0:priya:email:sent");
  });

  it("tells the admins and rings again each time the last wait ended while the check passed", async () => {
    await addPhone(people.sam);
    await policy([user(people.sam, 5)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    for (const gap of [0.4, 25]) {
      mockPush.mockClear();
      await after(4.8);
      await web.recover();
      await onCallTick();
      await after(gap);
      expect(await web.fail()).toBe(id);
      mockPush.mockClear();
      await onCallTick();
      const rows = await client`SELECT kind, user_id FROM on_call_deliveries WHERE run_id = ${(await run(id))!.id} AND method = 'email' ORDER BY kind`;
      expect(rows.map((row) => `${row.kind}:${nameOf(row.user_id)}`)).toEqual(["fallback:priya", "page:sam"]);
      expect(rings()).toHaveLength(1);
      expect(await run(id)).toMatchObject({ status: "paging", position: 1 });
      const paging = await incidentPaging(reader, id);
      expect(paging.ok && paging.paging!.pagedNow!.person!.id).toBe(people.sam);
    }
    // The early message to the admins does not end the policy: the wait goes on over the next reopen, then they are told again.
    await after(3);
    await web.recover();
    await onCallTick();
    await web.fail();
    await onCallTick();
    await after(2.1);
    expect(await run(id)).toMatchObject({ status: "exhausted" });
  });

  it("rings the first person once when they are the only project admin too", async () => {
    await addPhone(people.priya);
    await policy([user(people.priya, 5)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await after(4.8);
    await web.recover();
    await after(0.4);
    await web.fail();
    await onCallTick();
    expect((await log(id)).slice(2).sort()).toEqual(["page:0:priya:email:sent", "page:0:priya:push:sent"]);
    const stats = await pageLog(reader);
    expect(stats.ok && stats.stats.people[0]!.pages).toBe(2);
  });

  it("tells the admins once when nobody can be rung again", async () => {
    await policy([user(people.sam, 5)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await after(4.8);
    await web.recover();
    await after(0.4);
    await client`UPDATE "user" SET banned = true WHERE id = ${people.sam}`;
    await web.fail();
    await onCallTick();
    expect((await log(id)).slice(1)).toEqual(["page:0:sam:email:nobody", "fallback:1:priya:email:sent"]);
    expect(await run(id)).toMatchObject({ status: "exhausted" });
  });

  it("says so when the admins could not be told, and keeps the wait of the first step", async () => {
    await policy([user(people.sam, 5)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await after(4.8);
    await web.recover();
    await after(0.4);
    await web.fail();
    mockMail.mockImplementation(async (mail: { to: string }) => ({ success: true, skipped: mail.to === "priya@example.test" }));
    await onCallTick();
    expect((await log(id)).slice(1).sort()).toEqual(["fallback:null:priya:email:failed", "page:0:sam:email:sent"]);
    expect(await client`SELECT 1 FROM sre_incident_timeline_events WHERE incident_id = ${id} AND event_data->>'state' = 'failed' AND event_data->>'assigneeUserId' = ${people.priya}`).toHaveLength(1);
    expect(new Date((await run(id))!.next_step_at).getTime()).toBeGreaterThan(Date.now() + 4 * MINUTE);
  });

  it("takes the last step again, not the first, when its page never went out in time", async () => {
    await policy([user(people.you, 1), user(people.sam, 1)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    mockMail.mockResolvedValue({ success: false, error: "offline" });
    await after(1.1);
    await web.recover();
    await onCallTick();
    await after(2);
    mockMail.mockResolvedValue({ success: true });
    await web.fail();
    await onCallTick();
    expect((await log(id)).at(-1)).toBe("page:1:sam:email:sent");
  });

  it("keeps the deadline when an app died before it could page again", async () => {
    await policy([user(people.you, 5), user(people.sam)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await after(3);
    await web.recover();
    await onCallTick();
    await web.fail();
    await expect(onCallTick(() => { throw new Error("died"); })).rejects.toThrow("died");
    await web.recover();
    await onCallTick();
    await web.fail();
    await onCallTick();
    expect(await log(id)).toEqual(["page:0:you:email:sent", "page:0:you:email:cancelled", "page:0:you:email:sent"]);
    await after(2.1);
    expect(await log(id)).toContain("page:1:sam:email:sent");
  });

  it("starts at the first step when a person opens it again", async () => {
    await policy([user(people.you, 1), user(people.sam, 30)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await after(1.1);
    await web.recover();
    await onCallTick();
    await reopen(id);
    await onCallTick();
    expect(await log(id)).toEqual(["page:0:you:email:sent", "page:1:sam:email:sent", "page:0:you:email:sent"]);
  });

  it("pages without the count when it takes too long", async () => {
    const web = await check();
    const id = await web.fail();
    let free: () => void = () => {};
    const locked = client.begin(async (tx) => { await tx`LOCK TABLE sre_alert_events IN ACCESS EXCLUSIVE MODE`; await new Promise<void>((done) => { free = done; }); });
    await new Promise((done) => setTimeout(done, 200));
    const slow = Symbol("slow");
    const result = await Promise.race([unstableText([id]), new Promise((done) => setTimeout(() => done(slow), 4_000))]);
    free();
    await locked;
    expect(result).toEqual(new Map());
  });

  it("takes a step again when its page never went out", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 60), user(people.sam)]);
    mockPush.mockRejectedValue(new Error("offline"));
    mockMail.mockResolvedValue({ success: false, error: "offline" });
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await web.recover();
    await onCallTick();
    mockPush.mockReset().mockImplementation(async (messages: PushMessage[]) => messages.map(() => ({ ok: true, id: "t" })));
    mockMail.mockReset().mockResolvedValue({ success: true });
    await web.fail();
    await onCallTick();
    expect(rings()).toHaveLength(1);
    expect(await run(id)).toMatchObject({ position: 1 });
  });

  it("stays with the person the page was passed to", async () => {
    await policy([user(people.you, 30), user(people.sam)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await passRun({ ...scope, userId: people.you }, id, people.priya);
    await onCallTick();
    await web.recover();
    await onCallTick();
    await web.fail();
    await onCallTick();
    expect(await log(id)).toEqual(["page:0:you:email:sent", "page:0:priya:email:sent", "page:0:priya:email:sent"]);
    await web.recover();
    await onCallTick();
    await web.fail();
    await onCallTick();
    expect((await log(id)).slice(3)).toEqual(["page:0:priya:email:sent"]);
  });

  it("moves on when the person who was paged can no longer be", async () => {
    await policy([user(people.sam, 30), user(people.you)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await web.recover();
    await onCallTick();
    await client`UPDATE "user" SET banned = true WHERE id = ${people.sam}`;
    await web.fail();
    await onCallTick();
    expect(await log(id)).toEqual(["page:0:sam:email:sent", "page:1:you:email:sent"]);
  });

  it("starts again when the person of the last step can no longer be paged while it waits", async () => {
    await policy([user(people.you), user(people.sam, 30)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await after(5);
    await web.recover();
    await client`UPDATE "user" SET banned = true WHERE id = ${people.sam}`;
    await after(1);
    mockMail.mockClear();
    expect(await web.fail()).toBe(id);
    await onCallTick();
    expect(await run(id)).toMatchObject({ status: "paging", position: 1 });
    expect(mockMail.mock.calls.map(([mail]) => mail.to).sort()).toEqual(["priya@example.test", "you@example.test"]);
  });

  it("tells an admin who is paged first only once when it starts again", async () => {
    await policy([user(people.priya), user(people.sam, 30)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await after(5);
    await web.recover();
    await client`UPDATE "user" SET banned = true WHERE id = ${people.sam}`;
    await after(1);
    mockMail.mockClear();
    await web.fail();
    await onCallTick();
    expect(await run(id)).toMatchObject({ status: "paging", position: 1 });
    expect(mockMail.mock.calls.map(([mail]) => mail.to)).toEqual(["priya@example.test"]);
  });

  it("rings once for several checks that fail again together", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    const checks = [await check("A"), await check("B"), await check("C")];
    for (const one of checks) await one.fail();
    await onCallTick();
    for (const one of checks) await one.recover();
    await after(1);
    for (const one of checks) await one.fail();
    mockPush.mockClear();
    await onCallTick();
    expect(rings()).toHaveLength(1);
    expect(rings()[0]!.title).toBe("A is down, and 2 more");
  });

  it("posts to a channel again and keeps its deadline", async () => {
    const channel = randomUUID();
    await client`INSERT INTO notification_providers (id, organization_id, project_id, name, type, config) VALUES (${channel}, ${org}, ${project}, 'c', 'slack', '{}'::jsonb)`;
    await policy([{ targetType: "channel", targetId: channel, waitMinutes: 5 }, user(people.sam)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await after(3);
    await web.recover();
    await onCallTick();
    await web.fail();
    await onCallTick();
    expect(mockProvider).toHaveBeenCalledTimes(2);
    expect(mockProvider.mock.calls[1]![1].body).toContain("it failed 2 times in the last hour");
    await after(2.1);
    expect(await log(id)).toContain("page:1:sam:email:sent");
  });
});

describe("failing again soon after someone acknowledged and resolved it", () => {
  /** One outage that `by` was paged for, acknowledged and resolved. */
  const handled = async (web: Awaited<ReturnType<typeof check>>, by = people.you, severity = "sev1") => {
    const id = await web.fail(severity);
    await onCallTick();
    await acknowledge(id, by);
    await resolve(id, by);
    await web.recover();
    await after(1);
    return id;
  };
  const state = async (id: string) => { const result = await incidentPaging(reader, id); return result.ok ? result.paging! : undefined; };
  const failAgain = async (web: Awaited<ReturnType<typeof check>>, severity = "sev1") => { const id = await web.fail(severity); await onCallTick(); return id; };

  it("does not ring five times for five failures in 20 minutes", async () => {
    await addPhone(people.you);
    await policy([user(people.you), user(people.sam)]);
    const web = await check();
    for (let i = 0; i < 5; i += 1) {
      const id = await failAgain(web);
      await acknowledge(id);
      await after(1);
      await resolve(id);
      await web.recover();
      await after(3);
    }
    // At 0:00 and, once ten minutes are over, at 12:00.
    expect(rings()).toHaveLength(2);
    expect((await client`SELECT 1 FROM on_call_deliveries WHERE user_id = ${people.sam}`)).toHaveLength(0);
    expect(quiet().filter((message) => message.body.startsWith("Failing again in"))).toHaveLength(3);
  });

  it("tells them once, says why, and rings when it is still open after ten minutes", async () => {
    await addPhone(people.you);
    await policy([user(people.you), user(people.sam)]);
    const web = await check();
    await handled(web);
    mockPush.mockClear();
    mockMail.mockClear();
    const id = await web.fail();
    await Promise.all([onCallTick(), onCallTick()]);
    expect(rings()).toHaveLength(0);
    expect(quiet().map((message) => message.body)).toEqual([`Failing again in p. SEV1, #${number}. The check is unstable: it failed 2 times in the last hour.`]);
    expect(quiet()[0]!.sound).toBeUndefined();
    expect(mockMail.mock.calls.map(([mail]) => mail.subject)).toEqual([`[Supercheck] Incident #${number} is failing again`]);
    expect(mockMail.mock.calls[0]![0].html).toContain("it failed 2 times in the last hour");
    const paging = (await state(id))!;
    expect(paging).toMatchObject({ position: 0, pagedNow: { quiet: true, person: { id: people.you } }, next: { name: "You" } });
    expect(paging.next!.at.getTime()).toBeGreaterThan(Date.now() + 8 * MINUTE);
    const before = await pageLog(reader);
    expect(before.ok && [before.pages[0]!.note, before.stats.people[0]!.pages]).toEqual(["Failing again, told without an alarm", 1]);
    expect(await client`SELECT 1 FROM sre_incident_timeline_events WHERE event_data->>'state' = 'paging_held'`).toHaveLength(0);
    for (let i = 0; i < 4; i += 1) await after(2);
    expect(rings()).toHaveLength(0);
    expect(quiet()).toHaveLength(1);
    await after(1.1);
    expect(rings()).toHaveLength(1);
    // An update that arrives late must not take the place of the alarm.
    expect(rings()[0]!.tag).not.toBe(quiet()[0]!.tag);
    // And it goes on like any other.
    await after(5.1);
    expect(await log(id)).toContain("page:1:sam:email:sent");
  });

  it("stays quiet too when they were also called: a call has no severity to compare with", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const web = await check();
    await handled(web);
    await client`INSERT INTO on_call_deliveries (id, organization_id, project_id, kind, run_id, position, user_id, method, status, created_at, sent_at, joined_id)
      SELECT gen_random_uuid(), organization_id, project_id, 'page', run_id, position, user_id, 'call', 'sent', now(), now(), id FROM on_call_deliveries WHERE method = 'push' AND kind = 'page'`;
    await failAgain(web);
    expect(rings()).toHaveLength(1);
    expect(quiet().filter((message) => message.body.startsWith("Failing again in"))).toHaveLength(1);
  });

  it("stays quiet when it passes and fails once more without an answer", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const web = await check();
    await handled(web);
    const id = await failAgain(web);
    await web.recover();
    await after(2);
    expect(quiet().at(-1)!.body).toBe("Resolved");
    expect(await failAgain(web)).toBe(id);
    expect(rings()).toHaveLength(1);
    expect(quiet().filter((message) => message.body.startsWith("Failing again in"))).toHaveLength(2);
    await after(8);
    expect(rings()).toHaveLength(2);
  });

  it("rings at once when it is more severe than before, also later", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const web = await check();
    await handled(web, people.you, "sev2");
    const id = await failAgain(web, "sev2");
    expect(rings()).toHaveLength(1);
    await client`UPDATE sre_incidents SET severity = 'sev1' WHERE id = ${id}`;
    await after(0.25);
    expect(rings()).toHaveLength(2);
    await acknowledge(id);
    await resolve(id);
    await web.recover();
    const other = await check("Other");
    await handled(other, people.you, "sev2");
    const count = rings().length;
    await failAgain(other, "sev1");
    expect(rings()).toHaveLength(count + 1);
  });

  it("rings whoever is on call after a hand-over, at once", async () => {
    await addPhone(people.you);
    const sam = await addPhone(people.sam);
    const schedule = randomUUID();
    await client`INSERT INTO on_call_schedules (id, organization_id, name, timezone, rotation, handoff_time, anchor_date, next_check_at) VALUES (${schedule}, ${org}, 's', 'UTC', 'weekly', '09:00', '2026-01-05', now() + interval '1 day')`;
    await client`INSERT INTO on_call_schedule_members (id, schedule_id, user_id, position) VALUES (${randomUUID()}, ${schedule}, ${people.you}, 0)`;
    await policy([{ targetType: "schedule", targetId: schedule, waitMinutes: 5 }]);
    const web = await check();
    await handled(web);
    await failAgain(web);
    expect(rings()).toHaveLength(1);
    await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at) VALUES (${randomUUID()}, ${schedule}, ${people.sam}, now() - interval '1 hour', now() + interval '1 day')`;
    await after(0.25);
    expect(rings().map((message) => message.to === sam)).toEqual([false, true]);
  });

  it("rings the first person when someone else acknowledged", async () => {
    await policy([user(people.you), user(people.sam)]);
    const web = await check();
    await handled(web, people.sam);
    const id = await failAgain(web);
    expect(await log(id)).toEqual(["page:0:you:email:sent"]);
  });

  it.each(["the push service is away", "the phone is gone", "mail is down"])("rings when the update cannot be sent: %s", async (why) => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const web = await check();
    await handled(web);
    if (why === "the push service is away") mockPush.mockRejectedValueOnce(new Error("offline"));
    if (why === "the phone is gone") mockPush.mockImplementationOnce(async (messages: PushMessage[]) => messages.map(() => ({ ok: false, gone: true })));
    if (why === "mail is down") mockMail.mockResolvedValueOnce({ success: false, error: "offline" });
    const id = await failAgain(web);
    await onCallTick();
    expect(await run(id)).toMatchObject({ position: 1 });
    expect(await log(id)).toContain("page:0:you:email:sent");
    if (why !== "the phone is gone") expect(rings()).toHaveLength(2);
  });

  it("rings when an app died with the update, and the late one stays away", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const web = await check();
    await handled(web);
    let finish: () => void = () => {};
    mockMail.mockImplementationOnce(() => new Promise((done) => { finish = () => done({ success: true }); }));
    const id = await web.fail();
    const dead = onCallTick();
    await new Promise((done) => setTimeout(done, 500));
    await after(1.1);
    expect(rings()).toHaveLength(2);
    expect(await log(id)).toContain("page:null:you:email:cancelled");
    finish();
    await dead;
    expect(await run(id)).toMatchObject({ position: 1 });
  });

  it("does not send an update that is late after the alarm", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const web = await check();
    await handled(web);
    mockPush.mockClear();
    await web.fail();
    let free: () => void = () => {};
    const locked = client.begin(async (tx) => { await tx`LOCK TABLE mobile_alerts IN ACCESS EXCLUSIVE MODE`; await new Promise<void>((done) => { free = done; }); });
    await new Promise((done) => setTimeout(done, 200));
    const late = onCallTick();
    await new Promise((done) => setTimeout(done, 700));
    const alarm = after(1.1);
    await new Promise((done) => setTimeout(done, 700));
    free();
    await Promise.all([locked, late, alarm]);
    expect(pushed().map((message) => message.channelId)).toEqual(["page"]);
  });

  it("clears both the update and the alarm once someone has it", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 60)]);
    const web = await check();
    await handled(web);
    mockPush.mockClear();
    const id = await failAgain(web);
    await after(10);
    const shown = new Set(pushed().map((message) => message.tag));
    expect(shown.size).toBe(2);
    mockPush.mockClear();
    await acknowledge(id, people.sam);
    await after(1);
    expect(pushed().map((message) => [message.tag, message.body]).sort()).toEqual([...shown].map((tag) => [tag, "Sam has it"]).sort());
  });

  it("rings when a person opens it again", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const web = await check();
    const id = await handled(web);
    await reopen(id);
    await onCallTick();
    expect(rings()).toHaveLength(2);
    expect(await log(id)).not.toContain("page:null:you:email:sent");
  });

  it("stops being quiet on time, also in a transaction that began before", async () => {
    await policy([user(people.you)]);
    const web = await check();
    await handled(web);
    const id = await failAgain(web);
    await client`UPDATE on_call_deliveries SET sent_at = now() - interval '9 minutes 59 seconds' WHERE position = 0`;
    const { id: runId } = (await run(id))!;
    await mockDatabase.transaction(async (tx) => {
      expect(await quietUntil(runId, people.you, tx as never)).not.toBeNull();
      await new Promise((done) => setTimeout(done, 1_100));
      expect(await quietUntil(runId, people.you, tx as never)).toBeNull();
    });
  });

  it("goes on after the step that was really reached when it is passed on", async () => {
    const schedule = randomUUID();
    await client`INSERT INTO on_call_schedules (id, organization_id, name, timezone, rotation, handoff_time, anchor_date, next_check_at) VALUES (${schedule}, ${org}, 'empty', 'UTC', 'weekly', '09:00', '2026-01-05', now() + interval '1 day')`;
    await policy([{ targetType: "schedule", targetId: schedule, waitMinutes: 1 }, user(people.you, 7), user(people.priya)]);
    const web = await check();
    await handled(web);
    const id = await failAgain(web);
    expect(await log(id)).toEqual(["page:null:you:email:sent"]);
    expect(await passRun({ ...scope, userId: people.you }, id, people.sam)).toBe(true);
    await onCallTick();
    expect(await run(id)).toMatchObject({ position: 2 });
    await after(6.5);
    expect(await log(id)).toEqual(["page:null:you:email:sent", "page:1:sam:email:sent"]);
    await after(0.6);
    expect((await log(id)).at(-1)).toBe("page:2:priya:email:sent");
  });

  it("pages the person it is passed to like any other: again each minute, then the next step", async () => {
    await addPhone(people.you);
    const sam = await addPhone(people.sam);
    await policy([user(people.you, 5), user(people.priya)]);
    const web = await check();
    await handled(web);
    const id = await failAgain(web);
    expect(await passRun({ ...scope, userId: people.you }, id, people.sam)).toBe(true);
    await onCallTick();
    await after(1);
    expect(rings().map((message) => message.to === sam)).toEqual([false, true, true]);
    await after(4.1);
    expect(await log(id)).toEqual(["page:null:you:email:sent", "page:null:you:push:sent", "page:0:sam:email:sent", "page:0:sam:push:sent", "page:1:priya:email:sent"]);
  });

  it("does not sound the team's normal alert on the phone that was told quietly", async () => {
    const you = await addPhone(people.you);
    const sam = await addPhone(people.sam);
    await policy([user(people.you)]);
    const web = await check();
    await handled(web);
    const id = await failAgain(web);
    mockPush.mockClear();
    await deliverIncidentPush({ ...scope, incidentId: id, event: "created", eventId: randomUUID() } as never);
    expect(pushed().map((message) => message.to)).toEqual([sam]);
    expect(you).not.toBe(sam);
  });

  it("rings for another check, and for the same one ten minutes later", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const web = await check();
    await handled(web);
    await failAgain(await check("Other"));
    expect(rings()).toHaveLength(2);
    await after(10);
    const count = rings().length;
    await web.fail();
    await onCallTick();
    expect(rings().length).toBeGreaterThan(count);
    expect(await client`SELECT 1 FROM on_call_deliveries WHERE position IS NULL`).toHaveLength(0);
  });
});
