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
import { acknowledgeIncident, addIncidentUpdate, applySourceRecovery, findOpenIncidentForSource, noteFailureReturned, reopenRecentlyAutoResolved, resolveIncident } from "@/lib/sre/incident-lifecycle";
import * as schema from "@/db/schema";
import { getMobileOnCall } from "@/lib/mobile/on-call";
import { encryptJson } from "@/lib/security/secret-crypto";
import { editIncident } from "@/lib/sre/incident-edit";
import { deliverIncidentPush } from "@/lib/mobile/push-deliver";

import { onCallTick, passRun } from "./engine";
import { askNext } from "./still-working";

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
  mockDatabase = drizzle(client, { schema }) as never;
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

type Step = { targetType: "schedule" | "user" | "channel"; targetId: string; waitMinutes: number };
const user = (id: string, waitMinutes = 5): Step => ({ targetType: "user", targetId: id, waitMinutes });

async function policy(steps: Step[], askAgain: number | null = 60, repeatCount = 0) {
  const id = randomUUID();
  await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps, repeat_count, ask_again_minutes) VALUES (${id}, ${org}, ${project}, ${id}, ${JSON.stringify(steps)}::text::jsonb, ${repeatCount}, ${askAgain})`;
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
    id, event,
    async fail(severity = "sev1"): Promise<string> {
      await client`UPDATE sre_alert_events SET status = 'firing', fired_at = now(), resolved_at = NULL WHERE id = ${event}`;
      return mockDatabase.transaction(async (tx) => {
        const again = await reopenRecentlyAutoResolved(tx as never, { ...source, firedAt: new Date() });
        if (again) {

          return again.incidentId;
        }
        const open = await findOpenIncidentForSource(tx as never, source);
        if (open) {
          await noteFailureReturned(tx as never, open.id, new Date(), source);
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
    async recover(at = new Date(), autoResolve = true) {
      return mockDatabase.transaction((tx) => applySourceRecovery(tx as never, { ...source, targetName: name, autoResolve, recoveredAt: at }));
    },
  };
}
const acknowledge = async (id: string, by = people.you) => { expect(await acknowledgeIncident(actor(by) as never, id)).toMatchObject({ ok: true, changed: true }); };
const resolve = async (id: string, by = people.you) => { expect(await resolveIncident(actor(by) as never, id, "Fixed")).toMatchObject({ ok: true, changed: true }); };

/** Lets this much time pass for everything that happened. */
async function shift(minutes: number) {
  for (const [table, columns] of Object.entries({
    sre_incidents: ["created_at", "reopened_at", "resolved_at", "acknowledged_at", "last_alert_at", "mitigated_at"], sre_incident_timeline_events: ["created_at"], sre_alert_events: ["fired_at", "resolved_at"],
    on_call_runs: ["opened_at", "created_at", "ended_at", "next_step_at", "ask_at", "asked_at", "restarted_at"], sre_investigation_runs: ["created_at"], on_call_deliveries: ["created_at", "sent_at", "retry_at", "ring_at"], on_call_calls: ["started_at", "ended_at"],
  })) await client.unsafe(`UPDATE ${table} SET ${columns.map((column) => `${column} = ${column} - interval '${minutes * 60} seconds'`).join(", ")}`);
  await client.unsafe(`UPDATE sre_incident_timeline_events SET event_data = jsonb_set(event_data, '{recoveredAt}', to_jsonb((event_data->>'recoveredAt')::timestamptz - interval '${minutes * 60} seconds')) WHERE event_data ? 'recoveredAt'`);
}
const after = async (minutes: number) => { await shift(minutes); await onCallTick(); };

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
  (await client`SELECT d.id, d.position, d.user_id, d.method, d.kind, d.status, d.ring_at, d.retry_at, d.attempts FROM on_call_deliveries d JOIN on_call_runs r ON r.id = d.run_id WHERE r.incident_id = ${id} ORDER BY d.created_at, d.id`);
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

const mails = () => mockMail.mock.calls.map(([mail]) => mail as { to: string; subject: string; html: string });
const clear = () => { mockMail.mockClear(); mockPush.mockClear(); };
const taken = async (id: string) => (await client`SELECT acknowledged_at FROM sre_incidents WHERE id = ${id}`)[0]!.acknowledged_at !== null;

const states = async (id: string) => (await client`SELECT event_data->>'state' AS state FROM sre_incident_timeline_events WHERE incident_id = ${id} ORDER BY created_at, id`).map((row) => row.state as string);
/** An incident that was acknowledged an hour ago and is being asked about now. */
async function asked() {
  const id = await (await check()).fail();
  await onCallTick();
  await acknowledge(id);
  await onCallTick();
  await after(60);
  return id;
}

describe("an acknowledged incident that stays open", () => {
  it("sends nothing more when the setting is off", async () => {
    await addPhone(people.you);
    await policy([user(people.you), user(people.sam)], null);
    const id = await (await check()).fail();
    await onCallTick();
    await acknowledge(id);
    await onCallTick();
    clear();
    for (let hour = 0; hour < 48; hour += 1) await after(60);
    expect([mails(), pushed()]).toEqual([[], []]);
  });

  it("asks the person who acknowledged once, by email and phone", async () => {
    await addPhone(people.you);
    await policy([user(people.you), user(people.sam)]);
    const id = await (await check()).fail();
    await onCallTick();
    await acknowledge(id);
    await onCallTick();
    clear();
    await after(59);
    expect([mails(), pushed()]).toEqual([[], []]);
    await after(1);
    expect(mails().map((mail) => mail.to)).toEqual(["you@example.test"]);
    expect(mails()[0]!.subject).toContain("Still working on");
    expect(rings()).toHaveLength(1);
    for (let i = 0; i < 4; i += 1) await after(1);
    expect(mails()).toHaveLength(1);
    expect(rings()).toHaveLength(1);
  });

  it("takes a late acknowledge as \"Still on it\" only from the person who has it, until it asks", async () => {
    await policy([user(people.you), user(people.sam)]);
    const id = await (await check()).fail();
    await onCallTick();
    await acknowledge(id);
    await onCallTick();
    await after(50);
    const late = await acknowledgeIncident(actor(people.sam) as never, id);
    expect(await states(id)).not.toContain("still_on_it");
    expect(late).toMatchObject({ ok: true, changed: false, acknowledgedBy: "You" });
    expect(late).not.toHaveProperty("stillOnIt");
    // So the question still comes an hour after the acknowledge.
    clear();
    await after(11);
    expect(mails().map((mail) => mail.to)).toEqual(["you@example.test"]);
    const own = await acknowledgeIncident(actor(people.you) as never, id);
    expect(own).toMatchObject({ ok: true, changed: false, stillOnIt: true });
    expect(own).not.toHaveProperty("acknowledgedBy");
  });

  it("waits another hour after \"Still on it\", from anyone, and tells the phone", async () => {
    await addPhone(people.you);
    await policy([user(people.you), user(people.sam)]);
    const id = await asked();
    expect(await acknowledgeIncident(actor(people.sam) as never, id)).toMatchObject({ ok: true, changed: false, stillOnIt: true });
    // A second click is the same answer.
    expect(await acknowledgeIncident(actor(people.sam) as never, id)).not.toHaveProperty("stillOnIt");
    clear();
    await after(0.25);
    expect(quiet().map((message) => message.body)).toEqual(["You have it"]);
    for (let i = 0; i < 11; i += 1) await after(5);
    expect([mails(), rings(), await taken(id)]).toEqual([[], [], true]);
    await after(5);
    expect([mails().map((mail) => mail.to), rings().length]).toEqual([["you@example.test"], 1]);
    expect(await states(id)).toEqual(["paged", "acknowledged", "asked", "still_on_it", "asked"]);
  });

  it("shows who is asked and what happens next, in the paging card, the page log and the app", async () => {
    await policy([user(people.you), user(people.sam)]);
    const id = await asked();
    const card = async () => { const result = await incidentPaging(reader, id); if (!result.ok) throw new Error(result.error); return result.paging!; };
    const waiting = async (person: string) => (await getMobileOnCall(person)).waiting.map((row) => [row.id, row.asked]);
    const question = await card();
    expect(question).toMatchObject({ status: "acknowledged", question: { person: { id: people.you, name: "You" } }, next: { type: "user", name: "You" } });
    const wait = new Date(question.next!.at).getTime() - Date.now();
    expect(wait).toBeGreaterThan(4 * MINUTE);
    expect(wait).toBeLessThanOrEqual(5 * MINUTE);
    expect([await waiting(people.you), await waiting(people.sam)]).toEqual([[[id, true]], []]);
    const logged = await pageLog(reader);
    expect(logged.ok && logged.pages.map((page) => page.kind).sort()).toEqual(["page", "question"]);

    // Answered: gone at once, before the timer runs.
    await acknowledgeIncident(actor(people.you) as never, id);
    const answered = await card();
    expect([answered.next, "question" in answered, await waiting(people.you)]).toEqual([null, false, []]);

    await onCallTick();
    await after(60);
    await after(5.1);
    const again = await card();
    expect(again).toMatchObject({ status: "paging", pagedNow: { person: { id: people.you } }, next: { name: "Sam" } });
    expect(again).not.toHaveProperty("question");
    expect(again.pages[0]).toMatchObject({ step: 1, note: "Paging again: it was acknowledged, but nobody answered" });
    expect(await waiting(people.you)).toEqual([[id, false]]);
    await acknowledge(id);
    await onCallTick();
    expect([(await card()).next, await waiting(people.you)]).toEqual([null, []]);
  });

  it("says that the person who acknowledged can no longer be paged, when that is why paging starts again", async () => {
    const phone = await addPhone(people.sam);
    await policy([user(people.you), user(people.sam)]);
    const id = await asked();
    clear();
    await client`UPDATE "user" SET banned = true WHERE id = ${people.you}`;
    await after(0.25);
    const text = "It was acknowledged, but that person can no longer be paged for this project.";
    expect(mails().map((mail) => [mail.to, mail.html.includes(text), mail.html.includes("nobody answered")])).toEqual([["sam@example.test", true, false]]);
    expect(rings().map((message) => [message.to, message.body.includes(text)])).toEqual([[phone, true]]);
    const card = await incidentPaging(reader, id);
    expect(card.ok && card.paging!.pages.find((page) => page.person?.id === people.sam)).toMatchObject({ note: "Paging again: whoever acknowledged it can no longer be paged for this project" });
    await client`UPDATE "user" SET banned = false WHERE id = ${people.you}`;
  });

  it("pages again from the first step when nobody answers", async () => {
    const [phone] = [await addPhone(people.you), await addPhone(people.sam)];
    await policy([user(people.you), user(people.sam, 10)]);
    const id = await asked();
    clear();
    await after(4.9);
    expect([mails(), rings(), await taken(id)]).toEqual([[], [], true]);
    await after(0.2);
    expect(await taken(id)).toBe(false);
    expect((await client`SELECT assignee_user_id FROM sre_incidents WHERE id = ${id}`)[0]!.assignee_user_id).toBeNull();
    expect(mails().map((mail) => mail.to)).toEqual(["you@example.test"]);
    expect(mails()[0]!.html).toContain("It was acknowledged, but nobody answered");
    expect(rings().map((message) => [message.to, message.body.includes("nobody answered")])).toEqual([[phone, true]]);
    expect(quiet().map((message) => message.body)).toEqual(["Paging starts again"]);
    await after(1);
    expect(rings()).toHaveLength(2);
    await after(4.2);
    expect(mails().map((mail) => mail.to)).toEqual(["you@example.test", "sam@example.test"]);
    expect(await states(id)).toEqual(["paged", "acknowledged", "asked", "paging_again", "paged", "paged"]);
    await acknowledge(id, people.sam);
    expect((await client`SELECT assignee_user_id FROM sre_incidents WHERE id = ${id}`)[0]!.assignee_user_id).toBe(people.sam);
    clear();
    await after(1);
    expect([mails(), rings()]).toEqual([[], []]);
    await after(59);
    expect(mails().map((mail) => mail.to)).toEqual(["sam@example.test"]);
  });

  it("goes through every round the same way, with one person in it and the admins at its end", async () => {
    await policy([user(people.priya)], 30);
    const id = await (await check()).fail();
    await onCallTick();
    await after(5.1);
    expect((await run(id))!.status).toBe("exhausted");
    for (let round = 1; round <= 3; round += 1) {
      await acknowledge(id, people.priya);
      clear();
      await after(30);
      expect(mails().map((mail) => mail.subject)).toEqual([expect.stringContaining("Still working on")]);
      clear();
      await after(5.1);
      expect(mails().map((mail) => mail.to)).toEqual(["priya@example.test"]);
      expect((await run(id))!.status).toBe("paging");
      clear();
      await after(5.1);
      expect(mails()).toHaveLength(1);
      expect((await run(id))!.status).toBe("exhausted");
    }
  });

  it("asks nothing while the check passes, and goes on when it fails again", async () => {
    await policy([user(people.you)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await acknowledge(id);
    await web.recover();
    clear();
    for (let i = 0; i < 5; i += 1) await after(5);
    expect(mails()).toEqual([]);
    await web.fail();
    await after(35);
    expect(mails()).toHaveLength(1);
    clear();
    // Passes while it waits for an answer.
    await web.recover();
    for (let i = 0; i < 10; i += 1) await after(5);
    expect([mails(), await taken(id)]).toEqual([[], true]);
  });

  it.each(["maintenance", "paused"])("asks nothing during %s, and asks once it is over", async (kind) => {
    await policy([user(people.you)]);
    const id = await asked();
    clear();
    const hold = async (on: boolean) => {
      if (kind === "paused") return void (await client`UPDATE monitors SET status = ${on ? "paused" : "down"}`);
      if (!on) return void (await client`DELETE FROM maintenance_windows`);
      await client`INSERT INTO maintenance_windows (id, organization_id, project_id, title, scope, recurrence, timezone, local_start_time, duration_minutes, starts_on, occurrence_starts_at, occurrence_ends_at)
        VALUES (${randomUUID()}, ${org}, ${project}, 'w', 'project', 'once', 'UTC', '00:00', 600, '2026-01-01', now() - interval '1 minute', now() + interval '10 hours')`;
    };
    await hold(true);
    for (let i = 0; i < 6; i += 1) await after(20);
    expect([mails(), await taken(id)]).toEqual([[], true]);
    await hold(false);
    await after(1);
    expect(mails().map((mail) => mail.subject)).toEqual([expect.stringContaining("Still working on")]);
    await after(5.1);
    expect(await taken(id)).toBe(false);
  });

  it("counts what the person who acknowledged does, and not what others do", async () => {
    await policy([user(people.you)]);
    const id = await (await check()).fail();
    await onCallTick();
    await acknowledge(id);
    await after(50);
    expect(await addIncidentUpdate(actor(people.sam) as never, id, "Any news?")).toMatchObject({ ok: true });
    clear();
    await after(10);
    expect(mails()).toHaveLength(1);
    // A note is an answer too.
    expect(await addIncidentUpdate(actor(people.you) as never, id, "Rolling back")).toMatchObject({ ok: true });
    clear();
    for (let i = 0; i < 11; i += 1) await after(5);
    expect(mails()).toEqual([]);
    await client`INSERT INTO sre_investigation_runs (id, organization_id, project_id, incident_id, agent_type, model_id, origin, created_by_user_id, status) VALUES (${randomUUID()}, ${org}, ${project}, ${id}, 'investigation', 'm', 'manual', ${people.you}, 'completed')`;
    await after(55);
    expect(mails()).toEqual([]);
    await after(5);
    expect(mails()).toHaveLength(1);
    expect(await taken(id)).toBe(true);
  });

  it.each(["left", "may only view now", "was deleted"])("pages at once when the person who acknowledged %s", async (how) => {
    const gone = randomUUID();
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${gone}, 'Gone', ${`${gone}@example.test`}, true, now(), now())`;
    await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${gone}, 'org_admin', now())`;
    await policy([user(people.sam)]);
    const id = await (await check()).fail();
    await onCallTick();
    await acknowledge(id, gone);
    await onCallTick();
    await client.unsafe(how === "left" ? `DELETE FROM member WHERE user_id = '${gone}'` : how === "may only view now" ? `UPDATE member SET role = 'project_viewer' WHERE user_id = '${gone}'` : `DELETE FROM "user" WHERE id = '${gone}'`);
    clear();
    await after(59);
    expect(mails()).toEqual([]);
    await after(1);
    expect(mails().map((mail) => [mail.to, mail.subject.includes("Still working")])).toEqual([["sam@example.test", false]]);
    await client`DELETE FROM "user" WHERE id = ${gone}`;
  });

  it("never pages after an answer that was saved while it was about to start again", async () => {
    await policy([user(people.you)]);
    const id = await asked();
    clear();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const has = new Promise<void>((resolve) => { locked = resolve; });
    const note = client.begin(async (tx) => {
      await tx`INSERT INTO sre_incident_timeline_events (id, incident_id, event_type, actor_type, actor_user_id, event_data) VALUES (${randomUUID()}, ${id}, 'comment', 'user', ${people.you}, '{"text":"on it"}')`;
      locked();
      await held;
    });
    await has;
    await client`UPDATE on_call_runs SET asked_at = now() - interval '6 minutes', ask_at = now() - interval '1 minute'`;
    await client`UPDATE on_call_deliveries SET sent_at = now() - interval '6 minutes'`;
    const tick = onCallTick();
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await Promise.all([note, tick]);
    expect([mails(), await taken(id)]).toEqual([[], true]);
  });

  it("takes an answer that comes with the restart as an acknowledge", async () => {
    await policy([user(people.you)]);
    for (let i = 0; i < 8; i += 1) {
      const id = await asked();
      await client`UPDATE on_call_runs SET asked_at = asked_at - interval '6 minutes' WHERE incident_id = ${id}`;
      await client`UPDATE on_call_deliveries SET sent_at = sent_at - interval '6 minutes'`;
      clear();
      const [answer] = await Promise.all([acknowledgeIncident(actor(people.you) as never, id), onCallTick()]);
      expect(answer).toMatchObject({ ok: true });
      expect(await taken(id)).toBe(true);
      clear();
      await onCallTick();
      await after(1);
      expect(mails()).toEqual([]);
      await resolve(id);
    }
  });

  it("asks and pages once with several apps", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const id = await (await check()).fail();
    await onCallTick();
    await acknowledge(id);
    await onCallTick();
    clear();
    const all = async () => { await Promise.all([onCallTick(), onCallTick(), onCallTick()]); };
    await shift(60);
    await all();
    expect([mails().length, rings().length]).toEqual([1, 1]);
    clear();
    await shift(5.1);
    await all();
    expect([mails().length, rings().length]).toEqual([1, 1]);
    expect(await states(id)).toEqual(["paged", "acknowledged", "asked", "paging_again", "paged"]);
  });

  it("starts again after a crash right after the question, and when the mail server is away", async () => {
    await policy([user(people.you)]);
    const id = await (await check()).fail();
    await onCallTick();
    await acknowledge(id);
    mockMail.mockRejectedValue(new Error("away"));
    await after(60);
    // The app died while it sent: the claim is all that is left.
    await client`UPDATE on_call_deliveries SET retry_at = now() + interval '150 seconds' WHERE status = 'pending'`;
    mockMail.mockReset().mockResolvedValue({ success: true });
    await after(5.1);
    // It never went out, so it goes out now, with the whole wait.
    expect(mails().map((mail) => mail.subject)).toEqual([expect.stringContaining("Still working")]);
    clear();
    await after(5.1);
    expect(mails().map((mail) => mail.subject)).toEqual([expect.not.stringContaining("Still working")]);
    expect(await taken(id)).toBe(false);
  });

  it("asks once about incidents acknowledged together, and pages again for those without an answer", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const ids: string[] = [];
    for (const name of ["Checkout", "Search", "Login"]) ids.push(await (await check(name)).fail());
    await onCallTick();
    for (const [i, id] of ids.entries()) {
      if (i) await shift(0.4);
      await acknowledge(id);
    }
    await onCallTick();
    clear();
    await after(59.5);
    expect(rings()).toHaveLength(1);
    expect(rings()[0]!.title).toContain("and 2 more");
    expect(mails()).toHaveLength(1);
    for (const name of ["Checkout", "Search", "Login"]) expect(mails()[0]!.html).toContain(name);
    clear();
    await after(2);
    expect([mails(), rings()]).toEqual([[], []]);
    await acknowledgeIncident(actor(people.you) as never, ids[0]!);
    await after(0.25);
    // Two still wait for an answer, so the question stays on the phone.
    expect(pushed()).toEqual([]);
    await after(3);
    expect(await Promise.all(ids.map(taken))).toEqual([true, false, false]);
    expect([mails().length, rings().length]).toEqual([1, 1]);
    expect(mails()[0]!.subject).toContain("2 incidents need someone now");
  });

  it("asks about an incident reported by hand, and one acknowledged before the timer saw it", async () => {
    await policy([user(people.you)]);
    const id = randomUUID();
    number += 1;
    await client`INSERT INTO sre_incidents (id, incident_number, organization_id, project_id, title, severity, status, created_by_user_id, created_at) VALUES (${id}, ${number}, ${org}, ${project}, 'Reported', 'sev1', 'triggered', ${people.sam}, now())`;
    await acknowledge(id);
    await onCallTick();
    expect(mails()).toEqual([]);
    await after(60);
    expect(mails().map((mail) => mail.subject)).toEqual([expect.stringContaining("Still working on")]);
    await after(5.1);
    expect(await taken(id)).toBe(false);
    clear();
    await resolve(id);
    for (let i = 0; i < 3; i += 1) await after(60);
    expect(mails()).toEqual([]);
  });

  it("keeps the setting the run began with", async () => {
    const id = await policy([user(people.you)]);
    const incident = await (await check()).fail();
    await onCallTick();
    await acknowledge(incident);
    await client`UPDATE escalation_policies SET ask_again_minutes = NULL WHERE id = ${id}`;
    const later = await (await check("Search")).fail();
    await onCallTick();
    await acknowledge(later);
    clear();
    await after(60);
    expect(mails()).toHaveLength(1);
    expect(mails()[0]!.html).toContain("Checkout");
  });

  it("starts again after a hold on an incident that is days old", async () => {
    await policy([user(people.you)]);
    const id = await asked();
    await client`UPDATE sre_incidents SET created_at = created_at - interval '5 days'`;
    await client`UPDATE on_call_runs SET opened_at = opened_at - interval '5 days'`;
    await after(5.1);
    await client`UPDATE on_call_deliveries SET status = 'cancelled' WHERE position IS NOT NULL`;
    // Held before its first step.
    await client`UPDATE on_call_runs SET position = first_position, next_step_at = now()`;
    await client`UPDATE monitors SET status = 'paused'`;
    await onCallTick();
    await client`UPDATE monitors SET status = 'down'`;
    clear();
    await after(1.1);
    expect(mails().map((mail) => mail.to)).toEqual(["you@example.test"]);
    expect((await run(id))!.status).toBe("paging");
  });

  it("asks nothing once paging is off, or the severity no longer pages", async () => {
    await policy([user(people.you)]);
    const id = await (await check()).fail();
    await onCallTick();
    await acknowledge(id);
    clear();
    await client`UPDATE organization SET deletion_requested_at = now() WHERE id = ${org}`;
    await after(60);
    await client`UPDATE organization SET deletion_requested_at = NULL WHERE id = ${org}`;
    await client`UPDATE sre_incidents SET severity = 'sev4', renotify_stopped_at = now()`;
    await after(15);
    expect(mails()).toEqual([]);
  });

  it.each(["before the question", "while it waits for an answer"])("never pages again once a person lowered the severity %s, also to one that pages", async (when) => {
    await policy([user(people.you)]);
    const id = await (await check()).fail();
    await onCallTick();
    await acknowledge(id);
    if (when !== "before the question") await after(60);
    clear();
    expect(await editIncident(actor(people.you) as never, { id, severity: "sev2" })).toMatchObject({ success: true });
    // An hour later the change itself is no longer a sign of life.
    for (let i = 0; i < 40; i += 1) await after(5);
    expect([mails(), await taken(id)]).toEqual([[], true]);
    expect((await client`SELECT renotify_stopped_at FROM sre_incidents WHERE id = ${id}`)[0]!.renotify_stopped_at).not.toBeNull();
    const shown = await incidentPaging(reader, id);
    expect(shown.ok && shown.paging).not.toHaveProperty("question");
  });

  it("gives the whole wait after a question that went out late", async () => {
    await policy([user(people.you, 1)]);
    const id = await (await check()).fail();
    await onCallTick();
    await acknowledge(id);
    mockMail.mockRejectedValue(new Error("away"));
    await after(60);
    await after(0.8);
    expect(await taken(id)).toBe(true);
    mockMail.mockReset().mockResolvedValue({ success: true });
    await after(1);
    expect(mails().map((mail) => mail.subject)).toEqual([expect.stringContaining("Still working on")]);
    const shown = await incidentPaging(reader, id);
    expect(shown.ok && Math.round((shown.paging!.next!.at.getTime() - Date.now()) / 1000)).toBeGreaterThan(55);
    await after(0.9);
    expect(await taken(id)).toBe(true);
    await after(0.2);
    expect(await taken(id)).toBe(false);
  });

  it("starts again when the question can never be delivered", async () => {
    await policy([user(people.you, 1)]);
    const id = await (await check()).fail();
    await onCallTick();
    await acknowledge(id);
    mockMail.mockRejectedValue(new Error("away"));
    for (let i = 0; i < 4; i += 1) await after(i ? 1 : 60);
    expect(await taken(id)).toBe(true);
    await after(1.1);
    expect(await taken(id)).toBe(false);
  });

  it("keeps a question apart from the alarm that follows, and clears it when paging starts again", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const [first, second] = [await (await check("Checkout")).fail(), await (await check("Search")).fail()];
    await onCallTick();
    await acknowledge(first);
    await acknowledge(second);
    await onCallTick();
    clear();
    await after(60);
    const question = rings()[0]!.tag;
    expect(question).not.toBe(`incident-${(await run(first))!.id}`);
    await acknowledgeIncident(actor(people.you) as never, second);
    clear();
    await after(5.1);
    expect([await taken(first), await taken(second)]).toEqual([false, true]);
    expect(rings()).toHaveLength(1);
    expect(quiet().map((message) => [message.tag, message.body])).toEqual([[question, "Paging starts again"]]);
    expect(rings()[0]!.tag).not.toBe(question);
  });

  it("never takes an old answer for a new outage", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    const page = rings()[0]!;
    await acknowledge(id);
    await onCallTick();
    clear();
    await after(60);
    const question = rings()[0]!;
    expect([page.data.runId, question.data.runId]).toEqual([(await run(id))!.id, (await run(id))!.id]);
    await client`UPDATE sre_incidents SET acknowledged_at = NULL, acknowledged_by_user_id = NULL, reopened_at = now() WHERE id = ${id}`;
    await onCallTick();
    expect(await acknowledgeIncident(actor(people.you) as never, id, question.data.runId)).toMatchObject({ ok: false, code: "conflict" });
    expect(await taken(id)).toBe(false);
  });

  it("lists the question only for the person who is asked now", async () => {
    await policy([user(people.you), user(people.sam)]);
    const id = await asked();
    await after(5.1);
    await acknowledge(id, people.sam);
    await onCallTick();
    await after(60);
    expect((await getMobileOnCall(people.sam)).waiting.map((row) => [row.id, row.asked])).toEqual([[id, true]]);
    expect((await getMobileOnCall(people.you)).waiting).toEqual([]);
  });

  it("begins with the first step when the check passes and fails again before a restart took one", async () => {
    await policy([user(people.you), user(people.sam)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await acknowledge(id);
    await after(60);
    await client`UPDATE on_call_runs SET ask_at = now() WHERE incident_id = ${id}`;
    await shift(5.1);
    // Held between the restart and its first step.
    const paused = (await askNext([])) && (await client`UPDATE monitors SET status = 'paused'`);
    expect(paused).toBeTruthy();
    await onCallTick();
    expect(await run(id)).toMatchObject({ status: "paging" });
    expect((await run(id))!.position).toBe((await run(id))!.first_position);
    await client`UPDATE monitors SET status = 'down'`;
    expect(await web.recover()).toMatchObject({ resolved: [{ id }] });
    await onCallTick();
    clear();
    expect(await web.fail()).toBe(id);
    await onCallTick();
    expect(mails().map((mail) => mail.to)).toEqual(["you@example.test"]);
  });

  it("tells the admins when the last wait after a restart ends while the check passes", async () => {
    await policy([user(people.you)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await acknowledge(id);
    await after(60);
    await after(5.1);
    expect(await web.recover()).toMatchObject({ resolved: [{ id }] });
    await onCallTick();
    clear();
    await shift(5.1);
    expect(await web.fail()).toBe(id);
    await onCallTick();
    expect(mails().map((mail) => mail.to).sort()).toEqual(["priya@example.test", "you@example.test"]);
  });

  it("goes on where it was when the check passes and fails again after a restart", async () => {
    await policy([user(people.you), user(people.sam), user(people.priya)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await acknowledge(id);
    await after(60);
    await after(5.1);
    await after(5.1);
    expect(await web.recover()).toMatchObject({ resolved: [{ id }] });
    await onCallTick();
    clear();
    await web.fail();
    await after(1);
    expect(mails().map((mail) => mail.to)).toEqual(["sam@example.test"]);
    await after(4.1);
    expect(mails().map((mail) => mail.to)).toEqual(["sam@example.test", "priya@example.test"]);
  });
});

const failsBeforeItsAlertIsRead = (monitor: string, minutesAgo = 0) => client`UPDATE monitors SET status = 'down', last_status_change_at = now() - make_interval(mins => ${minutesAgo}) WHERE id = ${monitor}`;

describe("a new outage on an incident someone acknowledged long ago", () => {
  /** Failed, acknowledged and passing again. */
  async function recovered(askAgain: number | null) {
    await policy([user(people.you), user(people.sam)], askAgain);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await acknowledge(id);
    await onCallTick();
    await web.recover();
    return { web, id };
  }

  it.each([["off", null], ["one hour", 60]] as const)("pages whoever is on call now, with asking again %s", async (_name, askAgain) => {
    const { web, id } = await recovered(askAgain);
    for (let hour = 0; hour < 10; hour += 1) await after(60);
    await client`UPDATE escalation_policies SET steps = ${JSON.stringify([user(people.sam)])}::text::jsonb`;
    clear();
    expect(await web.fail()).toBe(id);
    await onCallTick();
    expect(mails().map((mail) => mail.to)).toEqual(["sam@example.test"]);
    expect(await taken(id)).toBe(false);
    expect((await client`SELECT assignee_user_id FROM sre_incidents WHERE id = ${id}`)[0]!.assignee_user_id).toBeNull();
    expect((await client`SELECT event_data->>'comment' AS text FROM sre_incident_timeline_events WHERE incident_id = ${id} AND event_data->>'state' = 'failure_returned'`)[0]!.text).toContain("new outage");
    // The same failure reported again changes nothing.
    await acknowledge(id, people.sam);
    await web.fail();
    await onCallTick();
    expect([mails().length, await taken(id)]).toEqual([1, true]);
  });

  it.each([["off", null], ["one hour", 60]] as const)("stays quiet after 25 minutes and pages after 31, with asking again %s", async (_name, askAgain) => {
    const { web, id } = await recovered(askAgain);
    await after(25);
    clear();
    await web.fail();
    await onCallTick();
    expect([mails(), await taken(id)]).toEqual([[], true]);
    await web.recover();
    await after(31);
    clear();
    await web.fail();
    await onCallTick();
    expect([mails().map((mail) => mail.to), await taken(id)]).toEqual([["you@example.test"], false]);
  });

  describe.each([["off", null], ["one hour", 60]] as const)("that nobody acknowledged, with asking again %s", (_name, askAgain) => {
    /** Everyone was paged and nobody answered. The check then passed for this long, and automatic resolving is off. */
    async function unanswered(minutes: number) {
      await policy([user(people.you)], askAgain);
      const web = await check();
      const id = await web.fail();
      await onCallTick();
      await after(6);
      expect((await run(id))!.status).toBe("exhausted");
      await web.recover(new Date(), false);
      await client`UPDATE escalation_policies SET steps = ${JSON.stringify([user(people.sam)])}::text::jsonb`;
      await after(minutes);
      clear();
      await web.fail();
      await onCallTick();
      return { web, id };
    }

    it("pages whoever is on call now when paging had ended, once", async () => {
      const { web, id } = await unanswered(31);
      expect([mails().map((mail) => mail.to), (await run(id))!.status]).toEqual([["sam@example.test"], "paging"]);
      await web.recover(new Date(), false);
      await web.fail();
      await onCallTick();
      expect(mails()).toHaveLength(1);
    });

    it("pages nobody for an outage that began within half an hour, when a repeat of its alert is read first", async () => {
      await policy([user(people.you)], askAgain);
      const web = await check();
      const id = await web.fail();
      await onCallTick();
      await after(6);
      await web.recover(new Date(), false);
      await after(35);
      clear();
      await failsBeforeItsAlertIsRead(web.id, 25);
      await web.fail();
      await onCallTick();
      expect([mails(), (await run(id))!.status]).toEqual([[], "exhausted"]);
    });

    it("pages whoever is on call now, once, when the recovery is read after the next failure", async () => {
      await policy([user(people.you)], askAgain);
      const web = await check();
      const id = await web.fail();
      await onCallTick();
      await after(6);
      expect((await run(id))!.status).toBe("exhausted");
      await after(41);
      clear();
      await failsBeforeItsAlertIsRead(web.id);
      await web.fail();
      await onCallTick();
      const recoveredAt = new Date(Date.now() - 40 * 60_000);
      for (let i = 0; i < 2; i += 1) {
        await web.recover(recoveredAt, false);
        await onCallTick();
        expect(mails()).toHaveLength(1);
      }
    });

    it("stays quiet when the check fails again within half an hour", async () => {
      const { id } = await unanswered(25);
      expect([mails(), (await run(id))!.status]).toEqual([[], "exhausted"]);
    });

    it("does not start again while paging still runs", async () => {
      await policy([user(people.you, 120), user(people.sam)], askAgain);
      const web = await check();
      const id = await web.fail();
      await onCallTick();
      await web.recover(new Date(), false);
      await after(40);
      clear();
      await web.fail();
      await onCallTick();
      expect([mails(), await client`SELECT status FROM on_call_runs WHERE incident_id = ${id}`]).toEqual([[], [{ status: "paging" }]]);
    });
  });

  it("stays quiet when the check fails again within minutes, and up to half an hour", async () => {
    const { web, id } = await recovered(null);
    for (const minutes of [3, 29]) {
      await after(minutes);
      clear();
      await web.fail();
      await onCallTick();
      expect([mails(), await taken(id)]).toEqual([[], true]);
      await web.recover();
    }
  });

  it("is no new outage when the check had failed again after minutes and a repeat of its alert is read first", async () => {
    const { web, id } = await recovered(null);
    await after(35);
    clear();
    await failsBeforeItsAlertIsRead(web.id, 25);
    await web.fail();
    await onCallTick();
    expect([mails(), await taken(id)]).toEqual([[], true]);
  });

  describe("when the recovery is read after the next failure", () => {
    /** Failed and acknowledged; then this check recovered, and failed again this many minutes later. Only the second failure was read, `read`: or not even that. */
    async function late(minutesWell: number, read = true) {
      await policy([user(people.you), user(people.sam)], null);
      const web = await check();
      const id = await web.fail();
      await onCallTick();
      await acknowledge(id);
      await onCallTick();
      await after(minutesWell + 10);
      clear();
      const recoveredAt = () => new Date(Date.now() - (minutesWell + shifted) * 60_000);
      let shifted = 0;
      await client`UPDATE monitors SET status = 'down', last_status_change_at = now() WHERE id = ${web.id}`;
      if (read) await web.fail();
      else await client`INSERT INTO alert_history (id, project_id, monitor_id, type, message, target, target_type, provider, status, sent_at, observed_at) VALUES (${randomUUID()}, ${project}, ${web.id}, 'monitor_failure', 'm', 'Checkout', 'monitor', 'email', 'sent', now(), now())`;
      await onCallTick();
      expect([mails(), await taken(id)]).toEqual([[], true]);
      const pass = async (minutes: number) => { shifted += minutes; await after(minutes); await client`UPDATE monitors SET last_status_change_at = last_status_change_at - make_interval(mins => ${minutes})`; await client`UPDATE alert_history SET observed_at = observed_at - make_interval(mins => ${minutes})`; };
      return { web, id, recoveredAt, pass };
    }

    it.each([["was read", true], ["was not read yet", false]] as const)("pages whoever is on call now after 40 minutes, when that failure %s", async (_name, read) => {
      const { web, id, recoveredAt, pass } = await late(40, read);
      await pass(2);
      await web.recover(recoveredAt());
      if (!read) await web.fail();
      await onCallTick();
      expect([mails().map((mail) => mail.to), await taken(id)]).toEqual([["you@example.test"], false]);
      // The same recovery reported again changes nothing.
      await acknowledge(id);
      await web.recover(recoveredAt());
      await onCallTick();
      expect([mails().length, await taken(id)]).toEqual([1, true]);
    });

    it("notes no recovery while another check of the incident failed all along", async () => {
      const { web, id, recoveredAt } = await late(40);
      const api = await check("API");
      await client`UPDATE sre_alert_events SET fired_at = now() - interval '2 hours' WHERE id = ${api.event}`;
      await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role) VALUES (${randomUUID()}, ${id}, ${api.event}, 'trigger')`;
      await web.recover(recoveredAt());
      await onCallTick();
      expect([mails(), await taken(id)]).toEqual([[], true]);
      expect(await client`SELECT event_data->>'state' AS state FROM sre_incident_timeline_events WHERE incident_id = ${id} AND event_data->>'state' IN ('recovered', 'failure_returned')`).toEqual([]);
    });

    it("pages when an earlier short failure was only read after this recovery", async () => {
      const { web, id, recoveredAt } = await late(40);
      const note = (state: string, ago: number, recovered?: number) => client`INSERT INTO sre_incident_timeline_events (id, incident_id, event_type, actor_type, event_data, created_at)
        VALUES (${randomUUID()}, ${id}, 'state_change', 'system', ${JSON.stringify({ state, ...(recovered ? { recoveredAt: new Date(Date.now() - recovered * 60_000).toISOString() } : {}) })}::text::jsonb, now() - make_interval(mins => ${ago}))`;
      // Well 50 minutes ago, failed 45 minutes ago (read 39 minutes ago), well again 40 minutes ago: that one is read now.
      await note("recovered", 49, 50);
      await note("failure_returned", 39);
      await web.recover(recoveredAt());
      await onCallTick();
      expect([mails().map((mail) => mail.to), await taken(id)]).toEqual([["you@example.test"], false]);
    });

    it("changes nothing after 25 minutes", async () => {
      const { web, id, recoveredAt } = await late(25);
      await web.recover(recoveredAt());
      await onCallTick();
      expect([mails(), await taken(id)]).toEqual([[], true]);
    });

    it("keeps an acknowledgement that came after the second failure, also when it was reported again since", async () => {
      const { web, id, recoveredAt, pass } = await late(40);
      await pass(5);
      await client`UPDATE sre_incidents SET acknowledged_at = now() WHERE id = ${id}`;
      await pass(5);
      await web.fail();
      await web.recover(recoveredAt());
      await onCallTick();
      expect([mails(), await taken(id)]).toEqual([[], true]);
    });
  });

  it("rings although this person was paged minutes ago", async () => {
    await addPhone(people.you);
    const { web, id } = await recovered(null);
    await after(31);
    await client`UPDATE on_call_deliveries SET sent_at = now() - interval '4 minutes'`;
    clear();
    await web.fail();
    await onCallTick();
    expect([mails().length, rings().length, await taken(id)]).toEqual([1, 1, false]);
  });

  it("keeps an assignee who is not the one that acknowledged", async () => {
    const { web, id } = await recovered(null);
    await client`UPDATE sre_incidents SET assignee_user_id = ${people.priya} WHERE id = ${id}`;
    await after(31);
    await web.fail();
    expect((await client`SELECT assignee_user_id, acknowledged_at FROM sre_incidents WHERE id = ${id}`)[0]).toEqual({ assignee_user_id: people.priya, acknowledged_at: null });
  });

  it("ends a question that was still open", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 1440)]);
    const web = await check();
    const id = await web.fail();
    await onCallTick();
    await acknowledge(id);
    await after(60);
    await web.recover();
    // No timer ran since the check passed, so the question is still on the phone.
    await shift(31);
    const question = pushed().find((message) => message.body.includes("Still working"))!;
    clear();
    await web.fail();
    await onCallTick();
    expect(rings()).toHaveLength(1);
    expect(quiet().map((message) => message.tag)).toEqual([question.tag]);
    const shown = await incidentPaging(reader, id);
    expect(shown.ok && shown.paging).toMatchObject({ status: "paging", pagedNow: { person: { id: people.you } } });
    expect(shown.ok && shown.paging).not.toHaveProperty("question");
  });

  /** Two checks in one acknowledged incident; both pass again. */
  async function two() {
    await policy([user(people.you)], null);
    const [web, search] = [await check(), await check("Search")];
    const id = await web.fail();
    await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role) VALUES (${randomUUID()}, ${id}, ${search.event}, 'trigger')`;
    await onCallTick();
    await acknowledge(id);
    return { web, search, id };
  }

  it.each([["the first", 0], ["the second", 1]])("pages once when both checks of an incident fail together, whichever alert is read first: %s", async (_name, order) => {
    const { web, search, id } = await two();
    await web.recover();
    await search.recover();
    await after(31);
    clear();
    for (const one of [web, search]) await failsBeforeItsAlertIsRead(one.id);
    for (const one of order ? [search, web] : [web, search]) expect(await one.fail()).toBe(id);
    await onCallTick();
    expect([mails().map((mail) => mail.to), await taken(id)]).toEqual([["you@example.test"], false]);
  });

  it("is no new outage when another check has been failing since minutes after the recovery", async () => {
    const { web, search, id } = await two();
    await web.recover();
    await search.recover();
    await after(40);
    clear();
    await failsBeforeItsAlertIsRead(search.id, 30);
    await web.fail();
    await onCallTick();
    expect([mails(), await taken(id)]).toEqual([[], true]);
  });

  it("counts from the moment the last check passed, also when the recovery of the first is read late", async () => {
    const { web, search, id } = await two();
    await after(60);
    clear();
    await client`UPDATE monitors SET status = 'up', last_status_change_at = now() - interval '5 minutes' WHERE id = ${search.id}`;
    await web.recover(new Date(Date.now() - 45 * 60_000));
    expect(await states(id)).toContain("recovered");
    await web.fail();
    await onCallTick();
    expect([mails(), await taken(id)]).toEqual([[], true]);
  });

  it("is no new outage while another check of the incident never recovered", async () => {
    const { web, id } = await recovered(null);
    const [other, event] = [randomUUID(), randomUUID()];
    await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target, frequency_minutes, status) VALUES (${other}, ${org}, ${project}, 'Search', 'http_request', 'https://example.test', 1, 'down')`;
    await client`INSERT INTO sre_alert_events (id, organization_id, project_id, source_type, source_id, severity, title, status, dedup_key, fingerprint_hash, fired_at)
      VALUES (${event}, ${org}, ${project}, 'monitor', ${other}, 'sev1', 'Search: Monitor down', 'firing', ${`${project}:monitor:${other}:monitor_failure`}, ${event}, now())`;
    await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role) VALUES (${randomUUID()}, ${id}, ${event}, 'related')`;
    await after(600);
    clear();
    await web.fail();
    await onCallTick();
    expect([mails(), await taken(id)]).toEqual([[], true]);
  });
});

describe("calls, a check that fails again and again, and the question, on one incident", () => {
  const env = { ...process.env };
  const realFetch = global.fetch;
  const NUMBER = { you: "+4915112345678", sam: "+4915187654321" };
  let dialled: string[] = [];
  beforeEach(async () => {
    dialled = [];
    Object.assign(process.env, { TWILIO_ACCOUNT_SID: "ACtest", TWILIO_AUTH_TOKEN: "test", TWILIO_FROM_NUMBER: "+15005550006", NEXT_PUBLIC_APP_URL: "https://app.example.test", SECRET_ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef" });
    global.fetch = jest.fn(async (_url: unknown, init?: RequestInit) => {
      dialled.push((init!.body as URLSearchParams).get("To")!);
      return Response.json({ sid: `CA${randomUUID().replaceAll("-", "")}` }, { status: 201 });
    }) as never;
    await client`DELETE FROM on_call_phone_numbers`;
    for (const name of ["you", "sam"] as const) await client`INSERT INTO on_call_phone_numbers (user_id, number, last_digits, verified_at) VALUES (${people[name]}, ${JSON.stringify(encryptJson(NUMBER[name]))}::text::jsonb, '00', now())`;
  });
  afterEach(async () => {
    process.env = { ...env };
    global.fetch = realFetch;
    await client`DELETE FROM on_call_phone_numbers`;
  });

  it("rings, mails and calls each person exactly as often as the rules say, and loses no page", async () => {
    const phones = { [(await addPhone(people.you))!]: "you", [(await addPhone(people.sam))!]: "sam" };
    await policy([user(people.you), user(people.sam)]);
    await client`UPDATE escalation_policies SET call_unanswered = true`;
    /** What each of these minutes brought, after what happened just before the first. */
    const minutes = async (count: number, first = 1) => {
      const log: string[] = [];
      for (let i = 0; i < count; i += 1) {
        clear();
        dialled = [];
        await after(i ? 1 : first);
        log.push([
          ...rings().map((message) => `${message.body.includes("Still working") ? "ask" : "ring"} ${phones[message.to as string]}`),
          ...mails().map((mail) => `mail ${mail.to.split("@")[0]}`), ...dialled.map((to) => `call ${to === NUMBER.you ? "you" : "sam"}`),
        ].sort().join(", "));
      }
      return log;
    };
    const web = await check();

    // Down. The call comes after two minutes, and the phone rings once a minute.
    const id = await web.fail();
    expect(await minutes(4, 0)).toEqual(["mail you, ring you", "ring you", "call you, ring you", "ring you"]);
    await acknowledge(id);

    // It passes and fails for 24 minutes: whoever has it is left alone.
    for (let i = 0; i < 6; i += 1) {
      await web.recover();
      expect(await minutes(2)).toEqual(["", ""]);
      expect(await web.fail()).toBe(id);
      expect(await minutes(2)).toEqual(["", ""]);
    }

    // Asked after an hour. A question is not a page, so nobody is called about it.
    expect(await minutes(5, 36)).toEqual(["ask you, mail you", "", "", "", ""]);

    // No answer: every step again, each with its own call.
    expect(await minutes(9)).toEqual(["mail you, ring you", "ring you", "call you, ring you", "ring you", "ring you", "mail sam, ring sam", "ring sam", "call sam, ring sam", "ring sam"]);
    await acknowledge(id, people.sam);
    await web.recover();
    expect(await minutes(4)).toEqual(["", "", "", ""]);

    // It passed for longer than half an hour, so the next failure is a new outage, for whoever is on call.
    expect(await minutes(1, 31)).toEqual([""]);
    expect(await web.fail()).toBe(id);
    expect(await minutes(11, 0)).toEqual(["mail you, ring you", "ring you", "call you, ring you", "ring you", "ring you", "mail sam, ring sam", "ring sam", "call sam, ring sam", "ring sam", "ring sam", "mail priya"]);
    // Nobody is left to page, and nobody is told twice.
    expect(await minutes(5)).toEqual(["", "", "", "", ""]);
    expect((await run(id))!.status).toBe("exhausted");
  });
});
