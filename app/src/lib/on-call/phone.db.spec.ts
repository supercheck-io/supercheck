/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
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
/** Runs once, after a push was claimed and before it is sent. */
let mockAfterClaim: (() => Promise<unknown>) | undefined;
jest.mock("./page-group", () => {
  const actual = jest.requireActual("./page-group");
  return { ...actual, openPages: async (page: { method: string }, ...rest: unknown[]) => {
    const run = page.method === "push" ? mockAfterClaim : undefined;
    if (run) { mockAfterClaim = undefined; await run(); }
    return actual.openPages(page, ...rest);
  } };
});

import type { PushMessage } from "@/lib/mobile/push-client";
import { incidentPaging, pageLog, passTo, sendTestPage, type OnCallActor } from "@/lib/on-call/manage";
import { getMobileOnCall } from "@/lib/mobile/on-call";
import { acknowledgeIncident } from "@/lib/sre/incident-lifecycle";

import { onCallDeliveries } from "@/db/schema";

import { escalateRun, onCallTick, passRun } from "./engine";
import { sendDelivery } from "./page-send";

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

type Step = { targetType: "schedule" | "user" | "channel"; targetId: string; waitMinutes: number };
const user = (id: string, waitMinutes = 5): Step => ({ targetType: "user", targetId: id, waitMinutes });

async function policy(steps: Step[], repeatCount = 0) {
  const id = randomUUID();
  await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps, repeat_count) VALUES (${id}, ${org}, ${project}, ${id}, ${JSON.stringify(steps)}::text::jsonb, ${repeatCount})`;
  await client`INSERT INTO notification_policies (id, organization_id, project_id, escalation_policy_id, escalation_policy_since) VALUES (${randomUUID()}, ${org}, ${project}, ${id}, now() - interval '1 hour')`;
  return id;
}

async function incident(extra: { severity?: string; opened?: string; title?: string; service?: string; projectId?: string } = {}) {
  const id = randomUUID();
  number += 1;
  await client`INSERT INTO sre_incidents (id, incident_number, organization_id, project_id, title, severity, status, primary_service_id, created_at)
    VALUES (${id}, ${number}, ${org}, ${extra.projectId ?? project}, ${extra.title ?? "Checkout is down"}, ${extra.severity ?? "sev1"}, 'triggered', ${extra.service ?? null}, now() - ${extra.opened ?? "1 second"}::interval)`;
  return id;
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
const waitOver = async () => {
  await client`UPDATE on_call_runs SET next_step_at = now() - interval '1 second' WHERE status = 'paging'`;
  await client`UPDATE on_call_deliveries SET retry_at = now() - interval '1 second' WHERE status = 'pending'`;
};
const pushed = () => mockPush.mock.calls.flatMap(([messages]) => messages as PushMessage[]);
const rings = () => pushed().filter((message) => message.channelId === "page");
const quiet = () => pushed().filter((message) => message.channelId === "quiet");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean | Promise<boolean>, timeout = 3000) {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > timeout) throw new Error("timed out waiting");
    await sleep(10);
  }
}

beforeEach(async () => {
  let ticket = 0;
  mockAfterClaim = undefined;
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

describe("one outage pages a person once", () => {
  const you: OnCallActor = { userId: people.you, organizationId: org, orgPendingDeletion: false, project: { id: project, userRole: "project_editor" } };
  const acknowledge = (id: string, by = people.you) => client`UPDATE sre_incidents SET acknowledged_at = now(), acknowledged_by_user_id = ${by} WHERE id = ${id}`;
  /** Lets this much time pass for everything that was sent or waits. */
  const pass = async (seconds: number) => {
    await client`UPDATE on_call_deliveries SET sent_at = sent_at - make_interval(secs => ${seconds}), retry_at = retry_at - make_interval(secs => ${seconds}),
      ring_at = CASE WHEN ring_at < 'infinity' THEN ring_at - make_interval(secs => ${seconds}) ELSE ring_at END`;
    await client`UPDATE on_call_runs SET next_step_at = next_step_at - make_interval(secs => ${seconds})`;
  };
  const tickAfter = async (seconds: number) => { await pass(seconds); await onCallTick(); };
  const titles = (messages: PushMessage[]) => messages.map((message) => message.title);
  const mails = () => mockMail.mock.calls.map(([message]) => message as { subject: string; html: string; text: string; to: string });
  const pushRows = () => client`SELECT i.title, d.id, d.status, d.joined_id, d.run_id FROM on_call_deliveries d JOIN on_call_runs r ON r.id = d.run_id JOIN sre_incidents i ON i.id = r.incident_id WHERE d.method = 'push' ORDER BY i.incident_number`;

  /** Puts the only failing monitor of this incident in maintenance. */
  const cover = async (covered: string) => {
    const [monitor, event, window] = [randomUUID(), randomUUID(), randomUUID()];
    await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target, frequency_minutes, status) VALUES (${monitor}, ${org}, ${project}, 'm', 'http_request', 'https://example.test', 5, 'down')`;
    await client`INSERT INTO sre_alert_events (id, organization_id, project_id, source_type, source_id, severity, title, status, dedup_key, fingerprint_hash, fired_at) VALUES (${event}, ${org}, ${project}, 'monitor', ${monitor}, 'sev1', 't', 'firing', ${event}, ${event}, now())`;
    await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role) VALUES (${randomUUID()}, ${covered}, ${event}, 'trigger')`;
    await client`INSERT INTO maintenance_windows (id, organization_id, project_id, title, scope, recurrence, timezone, local_start_time, duration_minutes, starts_on, occurrence_starts_at, occurrence_ends_at)
      VALUES (${window}, ${org}, ${project}, 'w', 'monitors', 'once', 'UTC', '00:00', 60, '2026-01-01', now() - interval '1 hour', now() + interval '1 hour')`;
    await client`INSERT INTO maintenance_window_targets (id, window_id, target_type, target_id) VALUES (${randomUUID()}, ${window}, 'monitor', ${monitor})`;
  };

  it("rings each phone once for ten incidents and two apps, and then shows all ten", async () => {
    await addPhone(people.you);
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    for (let i = 0; i < 10; i += 1) await incident({ title: `Check ${i}` });
    await Promise.all([onCallTick(), onCallTick()]);
    expect(rings()).toHaveLength(2);
    expect(await client`SELECT 1 FROM on_call_runs WHERE status = 'paging'`).toHaveLength(10);
    await tickAfter(31);
    expect(rings()).toHaveLength(2);
    expect(pushed().at(-1)).toMatchObject({ title: "Check 0, and 9 more", data: { kind: "on_call" } });
    expect(pushed().at(-1)!.categoryId).toBeUndefined();
    const rows = await pushRows();
    expect(rows.every((row) => row.status === "sent")).toBe(true);
    expect(rows.filter((row) => row.joined_id === null)).toHaveLength(1);
    // Once a minute for all of them, not once each.
    await tickAfter(51);
    expect(titles(rings())).toHaveLength(4);
    expect(rings().at(-1)!.title).toBe("Check 0, and 9 more");
    expect(new Set(pushed().map((message) => message.tag)).size).toBe(1);
  });

  it("adds a later incident quietly, but never while the alarm still sounds", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    await incident({ title: "First" });
    await onCallTick();
    await incident({ title: "Second" });
    await tickAfter(10);
    expect(titles(pushed())).toEqual(["First"]);
    await tickAfter(21);
    expect(titles(quiet())).toEqual(["First, and 1 more"]);
    expect(rings()).toHaveLength(1);
    // It rings with the group's next ring, not a minute after it joined.
    await tickAfter(20);
    expect(titles(rings())).toEqual(["First", "First, and 1 more"]);
  });

  it("sounds at once for a more severe incident, on the same notification", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    await incident({ severity: "sev2", title: "Slow" });
    await onCallTick();
    await incident({ severity: "sev1", title: "Down" });
    await tickAfter(5);
    expect(titles(rings())).toEqual(["Slow", "Down, and 1 more"]);
    expect(rings()[0]!.tag).toBe(rings()[1]!.tag);
    // The older page rings with it from here, not on its own a few seconds later.
    await tickAfter(46);
    expect(rings()).toHaveLength(2);
    await incident({ severity: "sev2", title: "Also slow" });
    await onCallTick();
    expect(titles(rings()).at(-1)).toBe("Down, and 2 more");
    const log = await pageLog(you);
    const joined = log.ok && log.pages.filter((page) => page.method === "push").map((page) => [page.incident!.title, page.joinedIncidentNumber]);
    expect(Object.fromEntries(joined as [string, number][])).toEqual({ Slow: undefined, Down: undefined, "Also slow": number - 1 });
  });

  it("sounds at 0:00 and 3:30 for incidents at 0:00, 1:50 and 3:30", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 60)]);
    const loud = () => client`SELECT 1 FROM on_call_deliveries WHERE method = 'push' AND joined_id IS NULL AND status = 'sent'`;
    await incident({ title: "A" });
    await onCallTick();
    // The group's own rings, about once a minute.
    await tickAfter(55);
    await incident({ title: "B" });
    await tickAfter(55);
    expect(await loud()).toHaveLength(1);
    await tickAfter(50);
    await incident({ title: "C" });
    mockPush.mockClear();
    await tickAfter(50);
    expect(await loud()).toHaveLength(2);
    expect(rings().find((message) => message.title === "C")).toBeTruthy();
  });

  it.each(["the one that rang", "one that joined"])("keeps ringing for the rest when %s is acknowledged, and says so only for the last", async (which) => {
    await addPhone(people.you);
    await policy([user(people.you, 30), user(people.sam)]);
    const first = await incident({ title: "First" });
    const second = await incident({ title: "Second" });
    await onCallTick();
    expect(titles(rings())).toEqual(["First, and 1 more"]);
    const [done, left, title] = which === "the one that rang" ? [first, second, "Second"] : [second, first, "First"];
    await acknowledge(done);
    // Not while the alarm sounds: a quiet message would end it for the one that is left.
    await tickAfter(5);
    expect(quiet()).toEqual([]);
    await tickAfter(26);
    expect(quiet()).toEqual([expect.objectContaining({ title, tag: rings()[0]!.tag, categoryId: "incident", data: expect.objectContaining({ targetId: left }) })]);
    await tickAfter(20);
    expect(titles(rings())).toEqual(["First, and 1 more", title]);
    // Its own steps go on.
    await client`UPDATE on_call_runs SET next_step_at = now() - interval '1 second' WHERE status = 'paging'`;
    await onCallTick();
    expect(await log(left)).toContain("page:1:sam:email:sent");
    expect((await log(done)).some((row) => row.includes("sam"))).toBe(false);
    await acknowledge(left);
    await onCallTick();
    expect(quiet().at(-1)).toMatchObject({ title, body: "You have it", tag: rings()[0]!.tag });
  });

  it("says once that everything is handled when all are acknowledged together", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    const ids = [await incident(), await incident(), await incident()];
    await onCallTick();
    for (const id of ids) await acknowledge(id);
    await Promise.all([onCallTick(), onCallTick()]);
    expect(quiet().map((message) => message.body)).toEqual(["You have it"]);
    await tickAfter(60);
    expect(rings()).toHaveLength(1);
  });

  it("keeps people, projects and services with their own policy apart", async () => {
    await addPhone(people.you);
    const samToken = await addPhone(people.sam);
    await policy([user(people.you, 30)]);
    const own = randomUUID();
    const service = randomUUID();
    await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps) VALUES (${own}, ${org}, ${project}, 'own', ${JSON.stringify([user(people.sam, 30)])}::text::jsonb)`;
    await client`INSERT INTO sre_services (id, organization_id, project_id, name, escalation_policy_id, escalation_policy_since) VALUES (${service}, ${org}, ${project}, 's', ${own}, now() - interval '1 hour')`;
    await incident({ title: "Yours" });
    await incident({ title: "Sam's", service });
    await incident({ title: "Sam's too", service });
    await onCallTick();
    expect(rings()).toHaveLength(2);
    expect(rings().find((message) => message.to === samToken)!.title).toBe("Sam's, and 1 more");
  });

  it("groups the next step too, and lets a repeated step sound again", async () => {
    const youToken = await addPhone(people.you);
    const samToken = await addPhone(people.sam);
    await policy([user(people.you, 1), user(people.sam, 1)], 1);
    await incident();
    await incident();
    await onCallTick();
    await waitOver();
    await onCallTick();
    await waitOver();
    await onCallTick();
    expect(rings().map((message) => message.to)).toEqual([youToken, samToken, youToken]);
    expect(rings().every((message) => message.title.endsWith("and 1 more"))).toBe(true);
  });

  it("lets Escalate now page the same person again at once", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30), user(people.you, 30)]);
    const id = await incident();
    await onCallTick();
    expect(await escalateRun({ organizationId: org, projectId: project, userId: people.sam }, id, 1)).toBe(true);
    await onCallTick();
    expect(rings()).toHaveLength(2);
    expect(mockMail).toHaveBeenCalledTimes(2);
  });

  it("sounds for a page that someone passes on, whatever rang before", async () => {
    await addPhone(people.you);
    const samToken = await addPhone(people.sam);
    const own = randomUUID();
    const service = randomUUID();
    await policy([user(people.you, 30)]);
    await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps) VALUES (${own}, ${org}, ${project}, 'own', ${JSON.stringify([user(people.sam, 30)])}::text::jsonb)`;
    await client`INSERT INTO sre_services (id, organization_id, project_id, name, escalation_policy_id, escalation_policy_since) VALUES (${service}, ${org}, ${project}, 's', ${own}, now() - interval '1 hour')`;
    await incident({ title: "Sam's", service });
    const id = await incident({ title: "Passed" });
    await onCallTick();
    expect(await passTo(you, id, people.sam)).toMatchObject({ ok: true });
    mockPush.mockClear();
    mockMail.mockClear();
    await onCallTick();
    expect(rings()).toEqual([expect.objectContaining({ to: samToken, title: "Passed" })]);
    expect(mails()).toHaveLength(1);
  });

  it("goes back to retry together when the send fails, and then sounds once", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    await incident();
    await incident();
    mockPush.mockRejectedValueOnce(new Error("push service offline"));
    await onCallTick();
    expect(await client`SELECT status, attempts FROM on_call_deliveries WHERE method = 'push'`).toEqual([{ status: "pending", attempts: 1 }, { status: "pending", attempts: 1 }]);
    mockPush.mockClear();
    await tickAfter(16);
    expect(titles(rings())).toEqual(["Checkout is down, and 1 more"]);
  });

  it("waits for a page that is still going out, and sounds as soon as that one fails", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    await incident({ title: "First" });
    let fail!: () => void;
    mockPush.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error("offline")); }));
    const first = onCallTick();
    await until(() => mockPush.mock.calls.length === 1);
    await incident({ title: "Second" });
    await onCallTick();
    expect(mockPush).toHaveBeenCalledTimes(1);
    fail();
    await first;
    expect(mockPush).toHaveBeenCalledTimes(2);
    expect(pushed().at(-1)).toMatchObject({ title: "Second", channelId: "page" });
    await tickAfter(20);
    await tickAfter(20);
    expect(pushed().at(-1)!.title).toBe("First, and 1 more");
  });

  it("does not wait longer than 20 seconds, nor for a less severe page", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    await incident({ title: "Stuck", severity: "sev2" });
    let release!: () => void;
    mockPush.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve([{ ok: true, id: "t0" }]); }));
    const first = onCallTick();
    await until(() => mockPush.mock.calls.length === 1);
    await incident({ title: "Worse", severity: "sev1" });
    await onCallTick();
    expect(pushed().at(-1)).toMatchObject({ title: "Worse", channelId: "page" });
    await client`UPDATE sre_incidents SET acknowledged_at = now() WHERE title = 'Worse'`;
    await incident({ title: "Waits", severity: "sev2" });
    await onCallTick();
    expect(titles(rings())).toEqual(["Stuck", "Worse"]);
    await tickAfter(21);
    expect(titles(rings())).toEqual(["Stuck", "Worse", "Waits"]);
    release();
    await first;
  });

  it("rings for all of them once the service is back, also after the last retry", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 60)]);
    await incident();
    await incident();
    mockPush.mockRejectedValue(new Error("push service offline"));
    for (let i = 0; i < 5; i += 1) {
      await client`UPDATE on_call_deliveries SET retry_at = now() - interval '1 second' WHERE status = 'pending'`;
      await onCallTick();
    }
    expect((await pushRows()).map((row) => row.status)).toEqual(["failed", "failed"]);
    mockPush.mockReset().mockImplementation(async (messages: PushMessage[]) => messages.map(() => ({ ok: true, id: randomUUID() })));
    await tickAfter(51);
    expect(titles(rings())).toEqual(["Checkout is down, and 1 more"]);
  });

  it("still tells about the rest when the leading one was acknowledged after the claim", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    const lead = await incident({ title: "Lead" });
    await incident({ title: "Rest" });
    mockPush.mockRejectedValueOnce(new Error("offline"));
    await onCallTick();
    const pages = await mockDatabase.select().from(onCallDeliveries).where(eq(onCallDeliveries.method, "push")).orderBy(onCallDeliveries.createdAt);
    await acknowledge(lead);
    const batch = { pages };
    mockPush.mockClear();
    expect(await sendDelivery(pages[0]!, batch)).toBe("sent");
    expect(titles(rings())).toEqual(["Rest"]);
    expect(batch.pages).toHaveLength(1);
  });

  it("keeps ringing for the rest when the leading one was passed on during the send", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    const lead = await incident({ title: "Lead" });
    await incident({ title: "Rest" });
    mockPush.mockImplementationOnce(async (messages: PushMessage[]) => {
      expect(await passTo(you, lead, people.sam)).toMatchObject({ ok: true });
      return messages.map(() => ({ ok: true, id: "t0" }));
    });
    await onCallTick();
    await tickAfter(51);
    expect(titles(rings())).toEqual(["Lead, and 1 more", "Rest"]);
  });

  it("does not let a page that never arrived silence the next one, and still rings for its group", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    await incident({ title: "Lost" });
    await incident({ title: "Lost too" });
    await onCallTick();
    // What a failed receipt does.
    await client`UPDATE on_call_deliveries SET status = 'failed' WHERE method = 'push'`;
    await incident({ title: "Next" });
    await tickAfter(20);
    expect(titles(rings())).toEqual(["Lost, and 1 more", "Next"]);
    await tickAfter(31);
    expect(titles(rings()).at(-1)).toBe("Lost, and 1 more");
  });

  it("leaves an incident in maintenance out of the ring, and rings for the others", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    const covered = await incident({ title: "Covered" });
    await incident({ title: "Real" });
    await onCallTick();
    await cover(covered);
    await tickAfter(51);
    expect(titles(rings())).toEqual(["Covered, and 1 more", "Real"]);
  });

  it("keeps a joined page that maintenance holds quiet after the two minutes too, and pages once it is over", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    const first = await incident({ title: "First" });
    await onCallTick();
    const second = await incident({ title: "Second" });
    await tickAfter(5);
    await cover(second);
    await tickAfter(26);
    await acknowledge(first);
    await tickAfter(61);
    await tickAfter(61);
    expect(titles(pushed()).filter((title) => title.includes("Second"))).toEqual([]);
    await client`DELETE FROM maintenance_windows`;
    await tickAfter(61);
    expect(titles(rings()).at(-1)).toBe("Second");
  });

  it("pages again when an incident is passed away and back while the others are being sent", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    const back = await incident({ title: "Back" });
    await incident({ title: "Other" });
    mockAfterClaim = () => passTo(you, back, people.sam);
    mockPush.mockImplementationOnce(async (messages: PushMessage[]) => {
      expect(await passTo({ ...you, userId: people.sam }, back, people.you)).toMatchObject({ ok: true });
      return messages.map(() => ({ ok: true, id: "t0" }));
    });
    await onCallTick();
    await tickAfter(1);
    expect(titles(rings())).toEqual(["Other", "Back"]);
    expect(await log(back)).toContain("page:0:you:push:sent");
  });

  it.each(["fails", "is held by maintenance", "is acknowledged"])("still rings for the group when the page that was to do it %s", async (why) => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    await incident({ title: "First" });
    await onCallTick();
    const second = await incident({ title: "Second" });
    await tickAfter(5);
    if (why === "fails") mockPush.mockRejectedValueOnce(new Error("offline"));
    else if (why === "is acknowledged") mockAfterClaim = () => acknowledge(second);
    else await cover(second);
    await tickAfter(41);
    await tickAfter(5);
    expect(titles(rings()).at(-1)).toBe("First");
    expect(rings().length).toBeGreaterThan(1);
  });

  it("sounds after all when what it joined is acknowledged before it goes out", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    const first = await incident({ title: "First" });
    await onCallTick();
    await incident({ title: "Second" });
    await tickAfter(5);
    mockAfterClaim = () => acknowledge(first);
    await tickAfter(26);
    expect(titles(rings())).toEqual(["First", "Second"]);
  });

  it("keeps the first page of a one-minute step when the app dies before it is sent", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 1), user(people.sam, 1)]);
    const id = await incident();
    let wake!: () => void;
    mockAfterClaim = () => new Promise<void>((resolve) => { wake = resolve; });
    const dead = onCallTick();
    await until(async () => mockAfterClaim === undefined && (await log(id)).includes("page:0:you:email:sent"));
    await tickAfter(75);
    await tickAfter(80);
    expect(rings()).toHaveLength(1);
    expect(await log(id)).toContain("page:0:you:push:sent");
    await tickAfter(16);
    expect(await log(id)).toContain("page:1:sam:email:sent");
    await acknowledge(id);
    wake();
    await dead;
  });

  it("does not let a page whose app died wait again and again for newer ones", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    const id = await incident({ title: "Died" });
    const wake: (() => void)[] = [];
    mockAfterClaim = () => new Promise<void>((resolve) => { wake.push(resolve); });
    const dead = onCallTick();
    await until(async () => mockAfterClaim === undefined && (await log(id)).includes("page:0:you:email:sent"));
    await pass(145);
    await incident({ title: "Newer" });
    mockAfterClaim = () => new Promise<void>((resolve) => { wake.push(resolve); });
    const slow = onCallTick();
    await until(() => mockAfterClaim === undefined);
    await sleep(200);
    await tickAfter(8);
    expect(titles(rings())).toEqual(["Died"]);
    for (const go of wake) go();
    await Promise.all([dead, slow]);
  });

  it("moves on to the next person when the first page cannot go out for three minutes", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 1), user(people.sam, 1)]);
    const id = await incident();
    let wake!: () => void;
    mockAfterClaim = () => new Promise<void>((resolve) => { wake = resolve; });
    const stuck = onCallTick();
    await until(async () => mockAfterClaim === undefined && (await log(id)).includes("page:0:you:email:sent"));
    await client`UPDATE on_call_deliveries SET retry_at = now() + interval '1 hour'`;
    await client`UPDATE on_call_runs SET next_step_at = now() - interval '181 seconds'`;
    await onCallTick();
    expect(await log(id)).toContain("page:1:sam:email:sent");
    await acknowledge(id);
    wake();
    await stuck;
  });

  it("does not ring in maintenance for a page that was waiting to join", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    const first = await incident({ title: "First" });
    await onCallTick();
    const second = await incident({ title: "Second" });
    await tickAfter(5);
    await cover(second);
    await acknowledge(first);
    await tickAfter(31);
    expect(titles(rings())).toEqual(["First"]);
  });

  it("does not list an incident that was opened again since", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    const one = await incident({ title: "One" });
    const two = await incident({ title: "Two" });
    await onCallTick();
    await client`UPDATE sre_incidents SET reopened_at = now() WHERE id = ${two}`;
    const result = await incidentPaging(you, one);
    expect(result.ok && result.paging!.others).toBeUndefined();
  });

  it("keeps the notification of a reopened incident apart from that of its old group", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    const first = await incident({ title: "First" });
    const second = await incident({ title: "Second" });
    await onCallTick();
    const old = rings()[0]!.tag;
    await tickAfter(130);
    await client`UPDATE sre_incidents SET reopened_at = now() WHERE id = ${first}`;
    mockPush.mockClear();
    await tickAfter(31);
    const again = rings().find((message) => message.title === "First")!;
    expect(again.tag).not.toBe(old);
    await acknowledge(second);
    await tickAfter(31);
    expect(quiet().filter((message) => message.title === "Second").at(-1)).toMatchObject({ body: "You have it", tag: old });
  });

  it("sends a page that was passed away and back after its claim only once", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    const id = await incident({ title: "Back" });
    mockAfterClaim = async () => {
      expect(await passTo(you, id, people.sam)).toMatchObject({ ok: true });
      expect(await passTo({ ...you, userId: people.sam }, id, people.you)).toMatchObject({ ok: true });
    };
    await onCallTick();
    await tickAfter(1);
    expect(titles(rings())).toEqual(["Back"]);
  });

  it("sounds for an incident that opens again within the two minutes", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    await incident({ title: "First" });
    const second = await incident({ title: "Second" });
    await onCallTick();
    await client`UPDATE sre_incidents SET reopened_at = now() WHERE id = ${second}`;
    await tickAfter(31);
    expect(titles(rings())).toEqual(["First, and 1 more", "Second"]);
  });

  it("does not lose the group's ring when the app dies while it sends a page that came just before it", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    await incident({ title: "First" });
    await onCallTick();
    await incident({ title: "Second" });
    await pass(46);
    let wake: (() => void) | undefined;
    let done = false;
    mockAfterClaim = () => new Promise<void>((resolve) => { wake = resolve; });
    const dead = onCallTick().then(() => { done = true; });
    await until(() => done || mockAfterClaim === undefined);
    mockAfterClaim = undefined;
    // The other senders of that tick end first, or the next tick finds none free.
    await sleep(200);
    await tickAfter(21);
    expect(rings()).toHaveLength(2);
    wake?.();
    await dead;
  });

  it("sounds for a joined page whose severity was raised after its claim", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    await incident({ title: "First", severity: "sev2" });
    await onCallTick();
    const second = await incident({ title: "Second", severity: "sev2" });
    await tickAfter(5);
    mockAfterClaim = () => client`UPDATE sre_incidents SET severity = 'sev1' WHERE id = ${second}`;
    await tickAfter(26);
    expect(titles(rings())).toEqual(["First", "Second, and 1 more"]);
    expect(quiet()).toEqual([]);
    // Still one notification, and one ring a minute.
    await tickAfter(51);
    expect(titles(rings())).toEqual(["First", "Second, and 1 more", "Second, and 1 more"]);
    expect(new Set(rings().map((message) => message.tag)).size).toBe(1);
  });

  it("does not stay quiet for an incident that maintenance holds now, nor shows it", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    const first = await incident({ title: "First" });
    await onCallTick();
    await incident({ title: "Second" });
    await tickAfter(5);
    await cover(first);
    await tickAfter(26);
    expect(titles(pushed())).toEqual(["First", "Second"]);
    expect(quiet()).toEqual([]);
  });

  it("does not list incidents that went together only by another method", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    const ids = [];
    for (const title of ["One", "Two", "Three"]) ids.push(await incident({ title }));
    await onCallTick();
    const alone = (id: string, method: string) => client`UPDATE on_call_deliveries d SET joined_id = NULL FROM on_call_runs r WHERE r.id = d.run_id AND r.incident_id = ${id} AND d.method = ${method}`;
    await alone(ids[1]!, "push");
    await alone(ids[2]!, "email");
    const result = await incidentPaging(you, ids[1]!);
    expect(result.ok && result.paging!.others!.map((row) => row.title)).toEqual(["One"]);
  });

  it("does not list an incident that went together only before paging began again", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    const one = await incident({ title: "One" });
    const two = await incident({ title: "Two" });
    await onCallTick();
    const others = async () => { const result = await incidentPaging(you, one); return result.ok && (result.paging!.others ?? []).map((row) => row.title); };
    expect(await others()).toEqual(["Two"]);
    // What a restart leaves: the old pages stay, and the new round starts at a later position. By now it pages someone else.
    await client`UPDATE on_call_deliveries SET ring_at = NULL WHERE run_id IN (SELECT id FROM on_call_runs WHERE incident_id = ${two})`;
    await client`UPDATE on_call_runs SET position = 3, first_position = 2, restarted_at = now() WHERE incident_id = ${two}`;
    expect(await others()).toEqual([]);
  });

  it("does not list an incident from before the first one of the group paged again on its own", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    const one = await incident({ title: "One" });
    const two = await incident({ title: "Two" });
    await onCallTick();
    // The first one starts again, much later, and pages the same person.
    await tickAfter(10);
    await client`UPDATE on_call_deliveries SET ring_at = NULL WHERE run_id IN (SELECT id FROM on_call_runs WHERE incident_id = ${one})`;
    await client`UPDATE on_call_runs SET position = 2, first_position = 2, next_step_at = now(), restarted_at = now() WHERE incident_id = ${one}`;
    await onCallTick();
    expect((await deliveries(one)).some((row) => row.position === 2 && row.status === "sent")).toBe(true);
    for (const id of [one, two]) {
      const result = await incidentPaging(you, id);
      expect(result.ok && (result.paging!.others ?? [])).toEqual([]);
    }
    // Another one joins the new round, then the first starts once more: the two belong to different rounds.
    const three = await incident({ title: "Three" });
    await onCallTick();
    const [joined] = await client`SELECT f.position FROM on_call_deliveries d JOIN on_call_runs r ON r.id = d.run_id JOIN on_call_deliveries f ON f.id = d.joined_id JOIN on_call_runs fr ON fr.id = f.run_id WHERE r.incident_id = ${three} AND fr.incident_id = ${one}`;
    expect(joined).toEqual({ position: 2 });
    await client`UPDATE on_call_runs SET position = 4, first_position = 4 WHERE incident_id = ${one}`;
    for (const id of [two, three]) {
      const result = await incidentPaging(you, id);
      expect(result.ok && (result.paging!.others ?? [])).toEqual([]);
    }
  });

  it("acknowledges only the outage that was on screen, not one that opened since", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    const one = await incident({ title: "One" });
    const two = await incident({ title: "Two" });
    await onCallTick();
    const result = await incidentPaging(you, one);
    const [other] = result.ok ? result.paging!.others! : [];
    expect((await getMobileOnCall(people.you)).waiting.find((row) => row.id === two)?.runId).toBe(other!.runId);
    const actor = { organizationId: org, projectId: project, userId: people.you };
    await client`UPDATE sre_incidents SET reopened_at = now() WHERE id = ${two}`;
    expect(await acknowledgeIncident(actor, two, other!.runId)).toMatchObject({ ok: false, code: "conflict" });
    expect(await client`SELECT 1 FROM sre_incidents WHERE id = ${two} AND acknowledged_at IS NULL`).toHaveLength(1);
    await onCallTick();
    const now = await incidentPaging(you, two);
    expect(now.ok).toBe(true);
    const [{ id: current }] = await client`SELECT id FROM on_call_runs WHERE incident_id = ${two} ORDER BY opened_at DESC LIMIT 1` as unknown as [{ id: string }];
    expect(await acknowledgeIncident(actor, two, current)).toMatchObject({ ok: true, changed: true });
    // Acknowledged by someone else meanwhile: nothing to do, whatever was on screen.
    expect(await acknowledgeIncident(actor, two, other!.runId)).toMatchObject({ ok: true, changed: false });
  });

  it("acknowledges only the opening that was on screen, also for someone who was not paged", async () => {
    const id = await incident({ title: "One" });
    const actor = { organizationId: org, projectId: project, userId: people.you };
    // Stored with microseconds, shown with milliseconds.
    await client`UPDATE sre_incidents SET created_at = '2026-01-01 10:00:00.123456+00' WHERE id = ${id}`;
    await client`UPDATE sre_incidents SET reopened_at = '2026-01-02 10:00:00.654321+00' WHERE id = ${id}`;
    expect(await acknowledgeIncident(actor, id, undefined, "2026-01-01T10:00:00.123Z")).toMatchObject({ ok: false, code: "conflict" });
    expect(await acknowledgeIncident(actor, id, undefined, "2026-01-02T10:00:00.654Z")).toMatchObject({ ok: true, changed: true });
  });

  it("does not answer \"Still working on this?\" for a newer opening than the one on screen", async () => {
    await policy([user(people.you, 30)]);
    const id = await incident({ title: "One" });
    await onCallTick();
    const actor = { organizationId: org, projectId: project, userId: people.you };
    await client`UPDATE on_call_runs SET ask_again_minutes = 60 WHERE incident_id = ${id}`;
    await client`UPDATE sre_incidents SET acknowledged_at = now() - interval '1 hour', acknowledged_by_user_id = ${people.you} WHERE id = ${id}`;
    const [{ opened }] = await client`SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS opened FROM sre_incidents WHERE id = ${id}` as unknown as [{ opened: string }];
    expect(await acknowledgeIncident(actor, id, undefined, "2026-01-01T10:00:00.123Z")).not.toHaveProperty("stillOnIt");
    expect(await acknowledgeIncident(actor, id, undefined, opened)).toMatchObject({ ok: true, stillOnIt: true });
  });

  it("does not cut off an alarm that began after the claim", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    await incident({ title: "First" });
    await onCallTick();
    await incident({ title: "Second" });
    // Another app rings the group while this one is slow.
    mockAfterClaim = () => client`UPDATE on_call_deliveries SET ring_at = now() + interval '50 seconds' WHERE method = 'push' AND status = 'sent'`;
    await tickAfter(35);
    expect(titles(rings())).toEqual(["First", "First, and 1 more"]);
    expect(quiet()).toEqual([]);
  });

  it("emails at once when the step of the earlier email is over", async () => {
    await policy([user(people.you, 1), user(people.sam, 30)]);
    await incident({ title: "First" });
    await onCallTick();
    await incident({ title: "Second" });
    await tickAfter(65);
    expect(mails().filter(({ html }) => html.includes("Second"))).toHaveLength(1);
  });

  it("sends an email that joined before a one-minute step ends", async () => {
    await policy([user(people.you, 1), user(people.sam, 30)]);
    await incident({ title: "First" });
    await onCallTick();
    for (const title of ["Second", "Third"]) await incident({ title });
    await tickAfter(10);
    expect(mails()).toHaveLength(1);
    await tickAfter(32);
    expect(mails()).toHaveLength(2);
    expect(mails()[1]!.html).toMatch(/Second[\s\S]*Third/);
  });

  it("sends an email that joined before its own shorter step ends", async () => {
    const [own, service] = [randomUUID(), randomUUID()];
    await policy([user(people.you, 30)]);
    await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps) VALUES (${own}, ${org}, ${project}, 'own', ${JSON.stringify([user(people.you, 1), user(people.sam, 30)])}::text::jsonb)`;
    await client`INSERT INTO sre_services (id, organization_id, project_id, name, escalation_policy_id, escalation_policy_since) VALUES (${service}, ${org}, ${project}, 's', ${own}, now() - interval '1 hour')`;
    await incident({ title: "First" });
    await onCallTick();
    await incident({ title: "Second", service });
    await tickAfter(5);
    expect(mails()).toHaveLength(1);
    await tickAfter(42);
    expect(mails().map(({ html }) => html.includes("Second"))).toEqual([false, true]);
  });

  it.each(["the earlier one is acknowledged", "someone escalates it"])("sends an email that joined as soon as %s", async (why) => {
    await policy([user(people.you, 30), user(people.sam, 30)]);
    const first = await incident({ title: "First" });
    await onCallTick();
    const second = await incident({ title: "Second" });
    await tickAfter(5);
    expect(mails()).toHaveLength(1);
    const address = (await client`SELECT email FROM "user" WHERE id = ${people.you}`)[0]!.email;
    if (why.includes("acknowledged")) await acknowledge(first);
    else expect(await escalateRun({ organizationId: org, projectId: project, userId: people.you }, second, 1)).toBe(true);
    await onCallTick();
    expect(mails().filter(({ to, html }) => to === address && html.includes("Second"))).toHaveLength(1);
  });

  it("remembers the severity a page sounded for when it was raised after its claim", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    await incident({ title: "First", severity: "sev2" });
    await onCallTick();
    const second = await incident({ title: "Second", severity: "sev2" });
    await tickAfter(5);
    mockAfterClaim = () => client`UPDATE sre_incidents SET severity = 'sev1' WHERE id = ${second}`;
    await tickAfter(26);
    expect(rings()).toHaveLength(2);
    const result = await pageLog(you);
    expect(result.ok && result.pages.find((page) => page.method === "push" && page.incident!.id === second)!.joinedIncidentNumber).toBeUndefined();
    await incident({ title: "Third", severity: "sev1" });
    await tickAfter(31);
    expect(rings()).toHaveLength(2);
    expect(titles(quiet())).toEqual(["Second, and 2 more"]);
  });

  it.each(["opened again", "went to its next step"])("handles a more severe incident of the group that %s", async (why) => {
    await addPhone(people.you);
    await policy([user(people.you, 30), user(people.you, 30)]);
    await incident({ title: "First", severity: "sev2" });
    const second = await incident({ title: "Second", severity: "sev2" });
    await onCallTick();
    const reopened = why === "opened again";
    await client`UPDATE sre_incidents SET severity = 'sev1', reopened_at = CASE WHEN ${reopened} THEN now() ELSE reopened_at END WHERE id = ${second}`;
    if (!reopened) expect(await escalateRun({ organizationId: org, projectId: project, userId: people.you }, second, 1)).toBe(true);
    await onCallTick();
    expect(rings()).toHaveLength(2);
    expect(rings()[1]!.title).toMatch(/^Second/);
    // A new outage gets its own notification; a later step stays on the one of its group.
    expect(rings()[1]!.tag === rings()[0]!.tag).toBe(!reopened);
  });

  it("sends the first email at once and the later ones as one list, without the acknowledged ones", async () => {
    await policy([user(people.you, 30)]);
    await incident({ title: "First", severity: "sev2" });
    await onCallTick();
    await incident({ title: "Second", severity: "sev2" });
    const gone = await incident({ title: "Gone", severity: "sev2" });
    await incident({ title: "Third", severity: "sev2" });
    await tickAfter(10);
    expect(mails()).toHaveLength(1);
    await incident({ title: "Worse", severity: "sev1" });
    await onCallTick();
    expect(mails()).toHaveLength(2);
    expect(mails()[1]!.html).toContain("Worse");
    await acknowledge(gone);
    await tickAfter(111);
    expect(mails()).toHaveLength(3);
    expect(mails()[2]!.subject).toContain("2 more incidents need someone now");
    expect(mails()[2]!.html).toMatch(/\[SEV2\] Second[\s\S]*\[SEV2\] Third/);
    expect(mails()[2]!.html).not.toMatch(/Gone|First|Worse/);
    await tickAfter(300);
    expect(mails()).toHaveLength(3);
  });

  it("puts each incident's runbook link under it in the one list", async () => {
    await policy([user(people.you, 30)]);
    const link = async (id: string, name: string) => {
      const [monitor, event] = [randomUUID(), randomUUID()];
      await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target, frequency_minutes, status, alert_config) VALUES (${monitor}, ${org}, ${project}, ${name}, 'http_request', 'https://example.test', 5, 'down', ${JSON.stringify({ enabled: true, runbookUrl: `https://wiki.example.test/${name}` })}::text::jsonb)`;
      await client`INSERT INTO sre_alert_events (id, organization_id, project_id, source_type, source_id, severity, title, status, dedup_key, fingerprint_hash, fired_at) VALUES (${event}, ${org}, ${project}, 'monitor', ${monitor}, 'sev2', 't', 'firing', ${event}, ${event}, now())`;
      await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role) VALUES (${randomUUID()}, ${id}, ${event}, 'trigger')`;
    };
    const first = await incident({ title: "First", severity: "sev2" });
    await link(first, "one");
    const second = await incident({ title: "Second", severity: "sev2" });
    await link(second, "two");
    await link(second, "three");
    await onCallTick();
    expect(mails()).toHaveLength(1);
    const { html, text } = mails()[0]!;
    expect(html).toMatch(/First[\s\S]*href="https:\/\/wiki\.example\.test\/one"[\s\S]*Second[\s\S]*\/two"[\s\S]*\/three"/);
    expect(text).toMatch(/First\s+Open runbook\s[\s\S]*Second\s+Open runbook: two\s+Open runbook: three/);
  });

  it("tells a channel about every incident", async () => {
    const channel = randomUUID();
    await client`INSERT INTO notification_providers (id, organization_id, project_id, name, type, config) VALUES (${channel}, ${org}, ${project}, 'c', 'slack', ${JSON.stringify({ webhookUrl: "https://hooks.slack.com/x" })}::text::jsonb)`;
    await policy([{ targetType: "channel", targetId: channel, waitMinutes: 5 }]);
    for (let i = 0; i < 10; i += 1) await incident();
    await onCallTick();
    expect(mockProvider).toHaveBeenCalledTimes(10);
  });

  it("lists the others of the group only for the person paged, and acknowledges only what is in the project", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    const other = randomUUID();
    await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${other}, ${org}, 'p2', ${other})`;
    const ids = [await incident({ title: "One" }), await incident({ title: "Two" })];
    const foreign = await incident({ projectId: other });
    await onCallTick();
    expect(await incidentPaging(you, ids[0]!)).toMatchObject({ paging: { others: [{ id: ids[1], title: "Two" }] } });
    const sam = await incidentPaging({ ...you, userId: people.sam }, ids[0]!);
    expect(sam.ok && sam.paging!.others).toBeUndefined();
    const results = [];
    for (const id of [...ids, foreign]) results.push((await acknowledgeIncident({ organizationId: org, projectId: project, userId: people.you }, id)).ok);
    expect(results).toEqual([true, true, false]);
    expect(await client`SELECT 1 FROM sre_incidents WHERE id = ${foreign} AND acknowledged_at IS NULL`).toHaveLength(1);
    await client`DELETE FROM projects WHERE id = ${other}`;
  });
});

describe("someone without the app", () => {
  const mailed = (name: string) => mockMail.mock.calls.map(([message]) => message as { subject: string; html: string; to: string }).filter((message) => message.to === `${name}@example.test`);
  /** One email went out, and this incident waits to go out with the next. */
  async function waiting() {
    await policy([user(people.you, 30)]);
    const first = await incident({ title: "Search", severity: "sev2" });
    await onCallTick();
    const second = await incident({ title: "Login", severity: "sev2" });
    await onCallTick();
    expect(mailed("you").map((message) => message.html.includes("Search"))).toEqual([true]);
    mockMail.mockClear();
    return { first, second };
  }

  it("gets the waiting email on the next tick once its incident is more severe", async () => {
    const { second } = await waiting();
    await onCallTick();
    expect(mailed("you")).toEqual([]);
    await client`UPDATE sre_incidents SET severity = 'sev1' WHERE id = ${second}`;
    await onCallTick();
    expect(mailed("you").map((message) => message.html.includes("Login"))).toEqual([true]);
    await onCallTick();
    expect(mailed("you")).toHaveLength(1);
  });

  it("gets the waiting email on the next tick once the page it waits for was passed on, and the next one at once", async () => {
    const { first } = await waiting();
    expect(await passRun({ organizationId: org, projectId: project, userId: people.you }, first, people.sam)).toBe(true);
    await onCallTick();
    expect(mailed("you").map((message) => message.html.includes("Login"))).toEqual([true]);
    await client`UPDATE on_call_deliveries SET sent_at = sent_at - interval '3 minutes' WHERE run_id = (SELECT id FROM on_call_runs WHERE incident_id <> ${first})`;
    mockMail.mockClear();
    await incident({ title: "Reports", severity: "sev2" });
    await onCallTick();
    expect(mailed("you").map((message) => message.html.includes("Reports"))).toEqual([true]);
  });
});

describe("telling the project admins", () => {
  const mailed = () => mockMail.mock.calls.map(([message]) => message as { subject: string; html: string; to: string }).filter((message) => message.to === "priya@example.test");
  const acknowledge = (id: string) => client`UPDATE sre_incidents SET acknowledged_at = now(), acknowledged_by_user_id = ${people.you} WHERE id = ${id}`;
  const pass = (seconds: number) => client`UPDATE on_call_deliveries SET sent_at = sent_at - make_interval(secs => ${seconds}), retry_at = retry_at - make_interval(secs => ${seconds})`;
  const clear = () => { mockMail.mockClear(); mockPush.mockClear(); };
  /** An incident nobody answered: its last wait ends on the next tick. */
  async function unanswered(title: string, severity = "sev2") {
    const id = await incident({ title, severity });
    await onCallTick();
    await client`UPDATE on_call_runs SET next_step_at = now() - interval '1 second' WHERE incident_id = ${id}`;
    clear();
    return id;
  }

  it("looks once for each sender while one of many incidents still waits, not once for each answered one", async () => {
    await addPhone(people.priya);
    await policy([user(people.you)]);
    const ids: string[] = [];
    for (let i = 0; i < 10; i += 1) ids.push(await incident());
    await onCallTick();
    await waitOver();
    await onCallTick();
    await client`UPDATE sre_incidents SET acknowledged_at = now() WHERE id = ANY(${ids.slice(1)}::uuid[])`;
    clear();
    let looks = 0;
    mockDatabase = drizzle(client, { logger: { logQuery: (query) => { if (query.includes("One question, or one message")) looks += 1; } } });
    try { await onCallTick(); } finally { mockDatabase = drizzle(client); }
    expect(looks).toBeGreaterThan(0);
    // Ten senders, and one person whose phone shows it.
    expect(looks).toBeLessThanOrEqual(10);
    expect(quiet()).toEqual([]);
    await client`UPDATE sre_incidents SET acknowledged_at = now() WHERE id = ${ids[0]!}`;
    await onCallTick();
    expect(quiet()).toHaveLength(1);
  });

  it("sends each one alarm and one email about ten incidents, also with two apps", async () => {
    await addPhone(people.priya);
    await policy([user(people.you)]);
    for (let i = 0; i < 10; i += 1) await incident({ title: `Check ${i}` });
    await onCallTick();
    clear();
    await waitOver();
    await Promise.all([onCallTick(), onCallTick()]);
    expect(rings().map((message) => [message.title, message.body.startsWith("Nobody has acknowledged")])).toEqual([["Check 0, and 9 more", true]]);
    expect(mailed().map((message) => message.subject)).toEqual([expect.stringContaining("10 incidents need someone now")]);
    for (let i = 0; i < 10; i += 1) expect(mailed()[0]!.html).toContain(`Check ${i}`);
    expect(mailed()[0]!.html).not.toContain("keeps paging");
    expect(await client`SELECT DISTINCT status, count(*)::int AS n FROM on_call_deliveries WHERE kind = 'fallback' GROUP BY status`).toEqual([{ status: "sent", n: 20 }]);
    clear();
    await pass(60);
    await onCallTick();
    expect([pushed(), mailed()]).toEqual([[], []]);
  });

  it("adds one that follows soon without another alarm, and sounds again for a more severe one", async () => {
    await addPhone(people.priya);
    await policy([user(people.you)]);
    await unanswered("Search");
    await onCallTick();
    const [first] = rings();
    expect(first!.title).toBe("Search");
    await unanswered("Login");
    await onCallTick();
    // The alarm still sounds: a quiet message on the same notification would cut it off. The email waits for others.
    expect(pushed()).toEqual([]);
    expect(mailed()).toEqual([]);
    clear();
    await pass(31);
    await onCallTick();
    expect(rings()).toEqual([]);
    expect(quiet().map((message) => [message.title, message.tag])).toEqual([["Search, and 1 more", first!.tag]]);
    await unanswered("Checkout", "sev1");
    await onCallTick();
    expect(rings().map((message) => [message.title, message.tag])).toEqual([["Checkout, and 2 more", first!.tag]]);
    await pass(121);
    await unanswered("Reports");
    await onCallTick();
    expect(rings()).toHaveLength(1);
  });

  it("sounds when the one before was answered, and leaves out what was answered", async () => {
    await addPhone(people.priya);
    await policy([user(people.you)]);
    const first = await unanswered("Search");
    await onCallTick();
    await acknowledge(first);
    await unanswered("Login");
    await onCallTick();
    expect(rings().map((message) => message.title)).toEqual(["Login"]);
  });

  it.each(["1 minute", "3 days"])("keeps the notification until every incident of it has an answer, also after %s", async (age) => {
    await addPhone(people.priya);
    await policy([user(people.you)]);
    const ids = [await incident({ title: "Search" }), await incident({ title: "Login" })];
    await onCallTick();
    await waitOver();
    await onCallTick();
    const [alarm] = rings();
    expect(alarm!.title).toBe("Search, and 1 more");
    clear();
    await client`UPDATE on_call_deliveries SET created_at = created_at - ${age}::interval, sent_at = sent_at - ${age}::interval`;
    await acknowledge(ids[0]!);
    await onCallTick();
    expect(pushed().filter((message) => message.tag === alarm!.tag)).toEqual([]);
    await acknowledge(ids[1]!);
    await onCallTick();
    expect(quiet().filter((message) => message.tag === alarm!.tag)).toHaveLength(1);
  });

  it("does not read everything an admin was ever sent to find the alarm that sounds", async () => {
    await addPhone(people.priya);
    await policy([user(people.you)]);
    const old = await unanswered("Old");
    await onCallTick();
    await acknowledge(old);
    await onCallTick();
    await client`INSERT INTO on_call_deliveries (id, organization_id, project_id, kind, run_id, user_id, method, status, severity, sent_at, created_at)
      SELECT uuidv7(), r.organization_id, r.project_id, 'fallback', r.id, ${people.priya}, 'push', 'sent', 'sev2', now() - interval '3 days', now() - interval '3 days' FROM on_call_runs r, generate_series(1, 10000)`;
    await client`ANALYZE`;
    await unanswered("Search");
    const statements: { query: string; params: unknown[] }[] = [];
    mockDatabase = drizzle(client, { logger: { logQuery: (query, params) => statements.push({ query, params }) } });
    try { await onCallTick(); } finally { mockDatabase = drizzle(client); }
    const [looked] = statements.filter(({ query }) => query.includes("AS alarm") && query.includes("LIMIT 1") && query.includes("'fallback'"));
    const [{ limit }] = await client`SELECT current_setting('jit_above_cost')::float AS limit` as unknown as [{ limit: number }];
    // The person's lock is held meanwhile, see the test about alerts nobody has to answer.
    const [plan] = await client.unsafe(`EXPLAIN (FORMAT JSON) ${looked!.query}`, looked!.params as never[]);
    expect(plan!["QUERY PLAN"][0].Plan["Total Cost"]).toBeLessThan(limit / 10);
  });

  describe("ten incidents whose waits end one after the other", () => {
    /** One every ten seconds. `severe`: the sixth is more severe. */
    async function oneByOne(severe = false) {
      await addPhone(people.priya);
      await policy([user(people.you)]);
      const ids: string[] = [];
      for (let i = 0; i < 10; i += 1) ids.push(await incident({ title: `Check ${i}`, severity: severe && i === 5 ? "sev1" : "sev2" }));
      await onCallTick();
      clear();
      const sent: string[][] = [];
      for (const [i, id] of ids.entries()) {
        if (i) await pass(10);
        await client`UPDATE on_call_runs SET next_step_at = now() - interval '1 second' WHERE incident_id = ${id}`;
        await onCallTick();
        sent.push(mailed().slice(sent.flat().length).map((message) => ids.map((_, n) => n).filter((n) => message.html.includes(`Check ${n}`)).join(",")));
      }
      return { ids, sent };
    }

    it("send each admin one alarm, one email at once and one with the rest", async () => {
      const { sent } = await oneByOne();
      expect(sent).toEqual([["0"], ...Array.from({ length: 9 }, () => [])]);
      await pass(31);
      await onCallTick();
      expect(rings()).toHaveLength(1);
      expect(mailed()).toHaveLength(2);
      expect(mailed()[1]!.subject).toContain("9 incidents need someone now");
      for (let i = 1; i < 10; i += 1) expect(mailed()[1]!.html).toContain(`Check ${i}`);
      await pass(300);
      await onCallTick();
      expect([rings().length, mailed().length]).toEqual([1, 2]);
    });

    it("send a more severe one at once, with those that waited", async () => {
      const { sent } = await oneByOne(true);
      expect(sent).toEqual([["0"], [], [], [], [], ["1,2,3,4,5"], [], [], [], []]);
      await pass(121);
      await onCallTick();
      expect(mailed()).toHaveLength(3);
    });

    it("send nothing about one that was acknowledged while its email waited", async () => {
      const { ids } = await oneByOne();
      for (const id of ids.slice(1)) await acknowledge(id);
      await pass(121);
      await onCallTick();
      expect(mailed()).toHaveLength(1);
    });
  });

  it("waits for an email another app is sending now, unless it is about something more severe", async () => {
    await policy([user(people.you)]);
    await unanswered("Search");
    let go = () => {};
    const sending = new Promise<void>((resolve) => { go = resolve; });
    mockMail.mockImplementationOnce(async () => { await sending; return { success: true }; });
    const first = onCallTick();
    await until(() => mailed().length === 1);
    for (const [title, severity] of [["Login", "sev2"], ["Checkout", "sev1"]] as const) {
      const id = await incident({ title, severity });
      await onCallTick();
      await client`UPDATE on_call_runs SET next_step_at = now() - interval '1 second' WHERE incident_id = ${id}`;
      mockMail.mockClear();
      await onCallTick();
      expect(mailed().map((message) => message.html.includes(title))).toEqual(severity === "sev1" ? [true] : []);
    }
    go();
    await first;
  });

  it("sends no quiet update while another app tries a more severe alarm again", async () => {
    await addPhone(people.priya);
    await policy([user(people.you)]);
    await unanswered("Search");
    await onCallTick();
    await pass(40);
    const end = async (title: string, severity: string) => {
      const id = await incident({ title, severity });
      await onCallTick();
      await client`UPDATE on_call_runs SET next_step_at = now() - interval '1 second' WHERE incident_id = ${id}`;
    };
    await end("Checkout", "sev1");
    mockPush.mockImplementationOnce(async () => { throw new Error("away"); });
    await onCallTick();
    await client`UPDATE on_call_deliveries SET retry_at = now() WHERE status = 'pending' AND method = 'push'`;
    clear();
    let go = () => {};
    const sending = new Promise<void>((resolve) => { go = resolve; });
    mockPush.mockImplementationOnce(async (messages: PushMessage[]) => { await sending; return messages.map(() => ({ ok: true, id: randomUUID() })); });
    const again = onCallTick();
    await until(() => rings().some((message) => message.title.startsWith("Checkout")));
    clear();
    await end("Login", "sev2");
    await onCallTick();
    expect(pushed().filter((message) => message.to && message.title.includes("Search"))).toEqual([]);
    go();
    await again;
    await pass(31);
    clear();
    await onCallTick();
    expect(quiet().map((message) => message.title)).toEqual(["Checkout, and 2 more"]);
  });

  it("sounds for a new incident while an alarm that failed many times only waits to be tried again", async () => {
    await addPhone(people.priya);
    await policy([user(people.you)]);
    await unanswered("Search");
    mockPush.mockImplementationOnce(async () => { throw new Error("away"); });
    await client`UPDATE on_call_runs SET next_step_at = now()`;
    await onCallTick();
    for (let i = 0; i < 6; i += 1) {
      await client`UPDATE on_call_deliveries SET retry_at = now() WHERE status = 'pending' AND method = 'push'`;
      mockPush.mockImplementationOnce(async () => { throw new Error("away"); });
      await onCallTick();
    }
    await unanswered("Login");
    await onCallTick();
    expect(rings().map((message) => message.title)).toEqual(["Login"]);
  });

  describe("an admin email that waits for one being sent now", () => {
    /** The first email is being sent, and a second incident ran out of steps. `end` lets the first one finish. */
    async function waiting() {
      await policy([user(people.you)]);
      const first = await unanswered("Search");
      let end = (_result: { success: boolean } | Error) => {};
      const result = new Promise<{ success: boolean }>((resolve, reject) => { end = (value) => (value instanceof Error ? reject(value) : resolve(value)); });
      mockMail.mockImplementationOnce(() => result);
      const sending = onCallTick();
      await until(() => mailed().length === 1);
      const second = await incident({ title: "Login", severity: "sev2" });
      await onCallTick();
      await client`UPDATE on_call_runs SET next_step_at = now() - interval '1 second' WHERE incident_id = ${second}`;
      clear();
      await onCallTick();
      expect(mailed()).toEqual([]);
      return { first, finish: async (value: { success: boolean } | Error) => { end(value); await sending; } };
    }
    const to = (title: string) => mockMail.mock.calls.map(([message]) => message as { html: string; to: string }).filter((message) => message.html.includes(title)).map((message) => message.to).sort();
    const states = async () => (await client`SELECT i.title, d.status, u.name FROM on_call_deliveries d JOIN on_call_runs r ON r.id = d.run_id JOIN sre_incidents i ON i.id = r.incident_id JOIN "user" u ON u.id = d.user_id WHERE d.kind = 'fallback' AND d.method = 'email' ORDER BY i.title, u.name`).map((row) => `${row.title}:${row.name}:${row.status}`);

    it("goes out on the next tick when that one failed, which is then tried again", async () => {
      const { finish } = await waiting();
      await finish({ success: false });
      await onCallTick();
      expect(mailed().map((message) => [message.html.includes("Login"), message.html.includes("Search")])).toEqual([[true, false]]);
      expect(await states()).toEqual(["Login:Priya:sent", "Search:Priya:pending"]);
      await pass(121);
      await onCallTick();
      expect(await states()).toEqual(["Login:Priya:sent", "Search:Priya:sent"]);
      expect(mailed()).toHaveLength(2);
    });

    it.each(["failed", "cancelled"])("goes out on the next tick when that one has %s for good", async (status) => {
      const { first, finish } = await waiting();
      if (status === "cancelled") await acknowledge(first);
      await client`UPDATE on_call_deliveries SET status = ${status} WHERE kind = 'fallback' AND method = 'email' AND attempts = 1`;
      await onCallTick();
      expect(mailed().map((message) => [message.html.includes("Login"), message.html.includes("Search")])).toEqual([[true, false]]);
      await finish({ success: true });
      expect(await states()).toEqual(["Login:Priya:sent", `Search:Priya:${status}`]);
    });

    it("goes out when the app that sent that one died", async () => {
      const { finish } = await waiting();
      await pass(140);
      await onCallTick();
      expect(mailed().map((message) => message.html.includes("Login"))).toEqual([true]);
      await finish({ success: true });
    });

    it.each(["was banned", "is no admin any more", "left the organization"])("goes to the other admin when this one %s", async (why) => {
      await client`UPDATE member SET role = 'org_admin' WHERE user_id = ${people.sam}`;
      const elsewhere = randomUUID();
      await client`INSERT INTO organization (id, name, created_at) VALUES (${elsewhere}, 'Elsewhere', now())`;
      try {
        await policy([user(people.you)]);
        await unanswered("Search");
        await onCallTick();
        expect(to("Search")).toEqual(["priya@example.test", "sam@example.test"]);
        const second = await unanswered("Login");
        await onCallTick();
        expect([to("Login"), (await states()).slice(0, 2)]).toEqual([[], ["Login:Priya:pending", "Login:Sam:pending"]]);
        if (why === "was banned") await client`UPDATE "user" SET banned = true WHERE id = ${people.priya}`;
        else {
          await client`UPDATE member SET role = 'project_viewer', organization_id = ${why.startsWith("left") ? elsewhere : org} WHERE user_id = ${people.priya}`;
          await client`UPDATE project_members SET role = 'project_viewer' WHERE user_id = ${people.priya}`;
        }
        await pass(121);
        await onCallTick();
        expect(to("Login")).toEqual(["sam@example.test"]);
        expect(await states()).toEqual(["Login:Priya:failed", "Login:Sam:sent", "Search:Priya:sent", "Search:Sam:sent"]);
        expect((await run(second))!.status).toBe("exhausted");
      } finally {
        await client`UPDATE member SET role = 'project_editor' WHERE user_id = ${people.sam}`;
        await client`UPDATE "user" SET banned = false WHERE id = ${people.priya}`;
        await client`UPDATE member SET role = 'org_admin', organization_id = ${org} WHERE user_id = ${people.priya}`;
        await client`UPDATE project_members SET role = 'project_admin' WHERE user_id = ${people.priya}`;
      }
    });
  });

  it("stays when an ordinary page to the same admin is handled", async () => {
    await addPhone(people.priya);
    await policy([user(people.you)]);
    const ids = [await incident({ title: "Search" }), await incident({ title: "Login" })];
    await onCallTick();
    expect(await passRun({ organizationId: org, projectId: project, userId: people.you }, ids[0]!, people.priya)).toBe(true);
    await onCallTick();
    const page = rings().find((message) => message.title === "Search")!;
    await waitOver();
    clear();
    await onCallTick();
    const [alarm] = rings();
    expect(alarm!.title).toBe("Search, and 1 more");
    clear();
    await acknowledge(ids[0]!);
    await onCallTick();
    // Only the page is replaced: the alarm is the last thing that says nobody has the other one.
    expect(quiet().map((message) => message.tag)).toContain(page.tag);
    expect(pushed().filter((message) => message.tag === alarm!.tag)).toEqual([]);
    await acknowledge(ids[1]!);
    await onCallTick();
    expect(quiet().filter((message) => message.tag === alarm!.tag)).toHaveLength(1);
  });

  it("tries all of them again when the mail server is away", async () => {
    await policy([user(people.you)]);
    for (const title of ["Search", "Login"]) await incident({ title });
    await onCallTick();
    await waitOver();
    mockMail.mockReset().mockRejectedValue(new Error("away"));
    await onCallTick();
    mockMail.mockReset().mockResolvedValue({ success: true });
    await pass(16);
    await onCallTick();
    expect(mailed()).toHaveLength(1);
    for (const title of ["Search", "Login"]) expect(mailed()[0]!.html).toContain(title);
  });
});

describe("phone paging", () => {
  it.each([
    ["has a phone", async () => { await addPhone(people.you); }, ["page:0:you:email:sent", "page:0:you:push:sent"]],
    ["has no phone", async () => {}, ["page:0:you:email:sent"]],
    ["has a signed-out phone", async () => {
      await addPhone(people.you);
      await client`DELETE FROM session WHERE user_id = ${people.you}`;
    }, ["page:0:you:email:sent"]],
    ["has an expired session", async () => { await addPhone(people.you, { expiresAt: new Date(Date.now() - 60_000) }); }, ["page:0:you:email:sent"]],
    ["has a phone without a token", async () => { await addPhone(people.you, { pushToken: null }); }, ["page:0:you:email:sent"]],
  ])("a page goes by email and phone only when the person %s", async (_, arrange, expected) => {
    await arrange();
    await policy([user(people.you)]);
    const id = await incident();
    await onCallTick();
    expect(await log(id)).toEqual(expected);
    expect(mockMail).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenCalledTimes(expected.some((row) => row.includes(":push:")) ? 1 : 0);
  });

  it("rings the phone again about 50 seconds later, and only one of two workers rings it", async () => {
    const token = await addPhone(people.you);
    await policy([user(people.you)]);
    const id = await incident();
    await onCallTick();
    const page = (await deliveries(id)).find((row) => row.method === "push")!;
    const ringAt = new Date(page.ring_at as Date).getTime() - Date.now();
    expect(ringAt).toBeGreaterThan(40_000);
    expect(ringAt).toBeLessThan(60_000);
    expect(rings()).toHaveLength(1);

    await client`UPDATE on_call_deliveries SET ring_at = now() - interval '1 second'`;
    mockPush.mockImplementation(async (messages: PushMessage[]) => {
      await sleep(20);
      return messages.map(() => ({ ok: true, id: randomUUID() }));
    });
    await Promise.all([onCallTick(), onCallTick()]);
    expect(rings().map((message) => message.to)).toEqual([token, token]);
    const ringing = (await deliveries(id)).find((row) => row.method === "push")!;
    expect(new Date(ringing.ring_at as Date).getTime()).toBeGreaterThan(Date.now() + 40_000);
  });

  it("stops ringing when acknowledged between two rings", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const id = await incident();
    await onCallTick();
    await client`UPDATE on_call_deliveries SET ring_at = now() - interval '1 second'`;
    await client`UPDATE sre_incidents SET acknowledged_at = now(), acknowledged_by_user_id = ${people.sam} WHERE id = ${id}`;
    await onCallTick();
    expect(rings()).toHaveLength(1);
  });

  it("stops ringing once the step moved on", async () => {
    await addPhone(people.you);
    await policy([user(people.you), user(people.sam)]);
    const id = await incident();
    await onCallTick();
    await client`UPDATE on_call_deliveries SET ring_at = now() - interval '1 second'`;
    await client`UPDATE on_call_runs SET position = position + 1 WHERE incident_id = ${id}`;
    await onCallTick();
    expect(rings()).toHaveLength(1);
  });

  it("stops ringing once the run ended", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const id = await incident();
    await onCallTick();
    await client`UPDATE on_call_deliveries SET ring_at = now() - interval '1 second'`;
    await client`UPDATE on_call_runs SET status = 'stopped', ended_at = now() WHERE incident_id = ${id}`;
    await onCallTick();
    expect(rings()).toHaveLength(1);
  });

  it("stops ringing while the incident is in maintenance", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const id = await incident();
    const monitor = randomUUID();
    const event = randomUUID();
    await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target, frequency_minutes, status) VALUES (${monitor}, ${org}, ${project}, 'm', 'http_request', 'https://example.test', 5, 'down')`;
    await client`INSERT INTO sre_alert_events (id, organization_id, project_id, source_type, source_id, severity, title, status, dedup_key, fingerprint_hash, fired_at) VALUES (${event}, ${org}, ${project}, 'monitor', ${monitor}, 'sev1', 't', 'firing', ${event}, ${event}, now())`;
    await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role) VALUES (${randomUUID()}, ${id}, ${event}, 'trigger')`;
    await onCallTick();
    const window = randomUUID();
    await client`INSERT INTO maintenance_windows (id, organization_id, project_id, title, scope, recurrence, timezone, local_start_time, duration_minutes, starts_on, occurrence_starts_at, occurrence_ends_at)
      VALUES (${window}, ${org}, ${project}, 'w', 'monitors', 'once', 'UTC', '00:00', 60, '2026-01-01', now() - interval '1 hour', now() + interval '1 hour')`;
    await client`INSERT INTO maintenance_window_targets (id, window_id, target_type, target_id) VALUES (${randomUUID()}, ${window}, 'monitor', ${monitor})`;
    await client`UPDATE on_call_deliveries SET ring_at = now() - interval '1 second'`;
    await onCallTick();
    expect(rings()).toHaveLength(1);
    expect(mockPush).toHaveBeenCalledTimes(1);
  });

  it("stops ringing once the step's wait passed", async () => {
    await addPhone(people.you);
    await policy([user(people.you), user(people.sam)]);
    const id = await incident();
    await onCallTick();
    await client`UPDATE on_call_deliveries SET ring_at = now() - interval '1 second'`;
    await client`UPDATE on_call_runs SET next_step_at = now() - interval '1 second' WHERE incident_id = ${id}`;
    await onCallTick();
    expect(rings()).toHaveLength(1);
    expect((await run(id)).position).toBe(2);
    expect(await log(id)).toEqual(["page:0:you:email:sent", "page:0:you:push:sent", "page:1:sam:email:sent"]);
  });
});

it("does not keep a person's other pages waiting while it looks for alerts nobody has to answer", async () => {
  await addPhone(people.you);
  await policy([user(people.you)]);
  const ids: string[] = [];
  for (let i = 0; i < 40; i += 1) ids.push(await incident());
  await onCallTick();
  await client`INSERT INTO on_call_deliveries (id, organization_id, project_id, kind, run_id, user_id, method, status, sent_at, ring_at)
    SELECT uuidv7(), r.organization_id, r.project_id, 'fallback', r.id, ${people.you}, m, 'sent', now(), CASE WHEN m = 'push' THEN 'infinity'::timestamptz END FROM on_call_runs r, unnest(ARRAY['push', 'email']) m, generate_series(1, 15)`;
  await client`ANALYZE`;
  await client`UPDATE sre_incidents SET acknowledged_at = now() WHERE id = ${ids[0]!}`;
  const statements: { query: string; params: unknown[] }[] = [];
  mockDatabase = drizzle(client, { logger: { logQuery: (query, params) => statements.push({ query, params }) } });
  try { await onCallTick(); } finally { mockDatabase = drizzle(client); }
  const looked = statements.filter(({ query }) => query.startsWith('update "on_call_deliveries" set "ring_at"') && query.includes("One question, or one message"));
  expect(looked.length).toBeGreaterThan(0);
  const [{ limit }] = await client`SELECT current_setting('jit_above_cost')::float AS limit` as unknown as [{ limit: number }];
  for (const { query, params } of looked) {
    // Above this Postgres first compiles the statement, for seconds, while it holds the lock every page to this person needs.
    const [plan] = await client.unsafe(`EXPLAIN (FORMAT JSON) ${query}`, params as never[]);
    expect(plan!["QUERY PLAN"][0].Plan["Total Cost"]).toBeLessThan(limit);
  }
}, 60_000);

describe("telling the phones who has it", () => {
  it("sends one quiet message to each paged person after an acknowledgement, also with two workers", async () => {
    const youToken = await addPhone(people.you);
    const samToken = await addPhone(people.sam);
    await policy([user(people.you), user(people.sam)]);
    const id = await incident();
    await onCallTick();
    await waitOver();
    await onCallTick();
    await client`UPDATE sre_incidents SET acknowledged_at = now(), acknowledged_by_user_id = ${people.sam} WHERE id = ${id}`;
    await Promise.all([onCallTick(), onCallTick()]);
    const messages = quiet();
    expect(messages).toHaveLength(2);
    const byToken = new Map(messages.map((message) => [message.to, message.body]));
    expect(byToken.get(samToken!)).toBe("You have it");
    expect(byToken.get(youToken!)).toBe("Sam has it");
    expect(messages.every((message) => message.interruptionLevel === "passive")).toBe(true);
    await onCallTick();
    expect(quiet()).toHaveLength(2);
  });

  it("also tells the paged person once when the run was exhausted first", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const id = await incident();
    await onCallTick();
    await waitOver();
    await onCallTick();
    expect((await run(id)).status).toBe("exhausted");
    await client`UPDATE sre_incidents SET acknowledged_at = now(), acknowledged_by_user_id = ${people.you} WHERE id = ${id}`;
    await onCallTick();
    expect(quiet().map((message) => message.body)).toEqual(["You have it"]);
    await onCallTick();
    expect(quiet()).toHaveLength(1);
  });

  it("also tells the admins of the fallback page", async () => {
    const priyaToken = await addPhone(people.priya);
    await policy([user(people.you)]);
    const id = await incident();
    await onCallTick();
    await waitOver();
    await onCallTick();
    expect((await run(id)).status).toBe("exhausted");
    await client`UPDATE sre_incidents SET acknowledged_at = now(), acknowledged_by_user_id = ${people.sam} WHERE id = ${id}`;
    await onCallTick();
    expect(quiet()).toEqual([expect.objectContaining({ to: priyaToken, body: "Sam has it", channelId: "quiet" })]);
  });

  it("quietly replaces the old notification when the incident was reopened first", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const id = await incident();
    await onCallTick();
    const oldRun = (await run(id)).id;
    await client`UPDATE sre_incidents SET acknowledged_at = now(), acknowledged_by_user_id = ${people.sam} WHERE id = ${id}`;
    await client`UPDATE sre_incidents SET acknowledged_at = NULL, reopened_at = now() WHERE id = ${id}`;
    await onCallTick();
    expect(quiet()).toEqual([expect.objectContaining({ tag: `incident-${oldRun}`, body: "This one is over. It opened again since" })]);
    expect(rings().at(-1)!.tag).toBe(`incident-${(await run(id)).id}`);
    const old = await client`SELECT ring_at FROM on_call_deliveries WHERE run_id = ${oldRun}`;
    expect(old.length).toBeGreaterThan(0);
    expect(old.every((row) => row.ring_at === null)).toBe(true);
  });
});

describe("sending on its own lanes", () => {
  it("rings a phone even while the mail transport never answers", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    await incident();
    let release!: () => void;
    mockMail.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ success: true }); }));
    const first = onCallTick();
    await until(async () => pushed().length === 1 && Boolean((await client`SELECT 1 FROM on_call_deliveries WHERE method = 'push' AND status = 'sent'`)[0]));
    expect(rings()).toHaveLength(1);
    await sleep(50);
    await client`UPDATE on_call_deliveries SET ring_at = now() - interval '1 second' WHERE method = 'push' AND status = 'sent'`;
    const second = onCallTick();
    await until(() => pushed().length === 2);
    expect(rings()).toHaveLength(2);
    release();
    await Promise.all([first, second]);
  });

  it("retries a push the service could not take, still emails, and keeps the first wait", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 15)]);
    const id = await incident();
    mockPush.mockRejectedValueOnce(new Error("push service offline"));
    await onCallTick();
    const rows = await deliveries(id);
    expect(rows.find((row) => row.method === "email")).toMatchObject({ status: "sent" });
    expect(rows.find((row) => row.method === "push")).toMatchObject({ status: "pending", attempts: 1 });
    expect(mockMail).toHaveBeenCalledTimes(1);
    const firstWait = new Date((await run(id)).next_step_at as Date).getTime();
    expect(firstWait).toBeGreaterThan(Date.now() + 10 * MINUTE);

    await sleep(20);
    await client`UPDATE on_call_deliveries SET retry_at = now() - interval '1 second' WHERE status = 'pending'`;
    await onCallTick();
    expect((await deliveries(id)).find((row) => row.method === "push")).toMatchObject({ status: "sent" });
    expect(new Date((await run(id)).next_step_at as Date).getTime()).toBeLessThanOrEqual(firstWait);
  });

  it("rings the phone once the push service is back, also after the last retry", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 30)]);
    const id = await incident();
    mockPush.mockRejectedValue(new Error("push service offline"));
    for (let i = 0; i < 5; i += 1) {
      await client`UPDATE on_call_deliveries SET retry_at = now() - interval '1 second' WHERE status = 'pending'`;
      await onCallTick();
    }
    expect((await deliveries(id)).find((row) => row.method === "push")).toMatchObject({ status: "failed", ring_at: expect.any(String) });
    mockPush.mockReset().mockResolvedValue([{ ok: true, id: "t" }]);
    await client`UPDATE on_call_deliveries SET ring_at = now() - interval '1 second' WHERE method = 'push'`;
    await onCallTick();
    expect(rings()).toHaveLength(1);
  });

  it("drops a push that never went out once the next person's step runs", async () => {
    await addPhone(people.you);
    await policy([user(people.you), user(people.sam)]);
    const id = await incident();
    mockPush.mockRejectedValue(new Error("push service offline"));
    await onCallTick();
    // The step waits for one retry.
    await waitOver();
    await onCallTick();
    expect(await log(id)).not.toContain("page:1:sam:email:sent");
    mockPush.mockReset().mockResolvedValue([{ ok: true, id: "t" }]);
    await waitOver();
    await onCallTick();
    expect(rings()).toEqual([]);
    expect(await log(id)).toEqual(expect.arrayContaining(["page:0:you:push:cancelled", "page:1:sam:email:sent"]));
  });

  it("tells the phone again when someone acknowledged during a slow ring", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const id = await incident();
    await onCallTick();
    await client`UPDATE on_call_deliveries SET ring_at = now() - interval '1 second' WHERE method = 'push'`;
    mockPush.mockImplementationOnce(async () => {
      await client`UPDATE sre_incidents SET acknowledged_at = now(), acknowledged_by_user_id = ${people.sam} WHERE id = ${id}`;
      await client`UPDATE on_call_deliveries SET ring_at = NULL`;
      return [{ ok: true, id: "t" }];
    });
    await onCallTick();
    expect(pushed().map((message) => message.channelId)).toEqual(["page", "page", "quiet"]);
  });

  it("marks a phone that is gone failed, still emails, and does not make the run jump ahead", async () => {
    await addPhone(people.you);
    await policy([user(people.you, 15), user(people.sam)]);
    const id = await incident();
    mockPush.mockResolvedValueOnce([{ ok: false, code: "DeviceNotRegistered", gone: true }]);
    await onCallTick();
    const rows = await deliveries(id);
    expect(rows.find((row) => row.method === "push")).toMatchObject({ status: "failed" });
    expect(rows.find((row) => row.method === "email")).toMatchObject({ status: "sent" });
    expect(await log(id)).toEqual(["page:0:you:email:sent", "page:0:you:push:failed"]);
    expect((await run(id)).position).toBe(1);
    expect(new Date((await run(id)).next_step_at as Date).getTime()).toBeGreaterThan(Date.now() + 10 * MINUTE);
    const [device] = await client`SELECT push_token FROM mobile_devices WHERE user_id = ${people.you}`;
    expect(device!.push_token).toBeNull();
  });
});

describe("passing the page on", () => {
  it("pages the new person by email and phone, and later tells the one who passed who has it", async () => {
    const youToken = await addPhone(people.you);
    const samToken = await addPhone(people.sam);
    await policy([user(people.you), user(people.sam)]);
    const id = await incident();
    await onCallTick();
    const actor: OnCallActor = { userId: people.you, organizationId: org, orgPendingDeletion: false, project: { id: project, userRole: "project_editor" } };
    await waitOver();
    expect(await passTo(actor, id, people.sam)).toMatchObject({ ok: true });
    await onCallTick();
    const rows = await deliveries(id);
    expect(rows.filter((row) => row.user_id === people.sam).map((row) => `${row.method}:${row.status}`).sort()).toEqual(["email:sent", "push:sent"]);
    const [parked] = await client`SELECT ring_at = 'infinity'::timestamptz AS parked FROM on_call_deliveries WHERE run_id = ${(await run(id)).id} AND user_id = ${people.you} AND method = 'push'`;
    expect(parked!.parked).toBe(true);
    expect(rings().map((message) => message.to)).toEqual([youToken, samToken]);

    await client`UPDATE sre_incidents SET acknowledged_at = now(), acknowledged_by_user_id = ${people.sam} WHERE id = ${id}`;
    await onCallTick();
    expect(quiet()).toEqual(expect.arrayContaining([
      expect.objectContaining({ to: youToken, body: "Sam has it" }),
      expect.objectContaining({ to: samToken, body: "You have it" }),
    ]));
  });
});

it("keeps a phone's page while a hold lasts past two days, and clears it once the page is stopped", async () => {
  await addPhone(people.you);
  await policy([user(people.you), user(people.sam)]);
  const id = await incident();
  await onCallTick();
  const [monitor, event] = [randomUUID(), randomUUID()];
  await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target, frequency_minutes, status) VALUES (${monitor}, ${org}, ${project}, 'm', 'http_request', 'https://example.test', 5, 'paused')`;
  await client`INSERT INTO sre_alert_events (id, organization_id, project_id, source_type, source_id, severity, title, status, dedup_key, fingerprint_hash, fired_at) VALUES (${event}, ${org}, ${project}, 'monitor', ${monitor}, 'sev1', 't', 'firing', ${event}, ${event}, now())`;
  await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role) VALUES (${randomUUID()}, ${id}, ${event}, 'trigger')`;
  await waitOver();
  await onCallTick();
  await client`UPDATE sre_incidents SET created_at = now() - interval '3 days' WHERE id = ${id}`;
  await client`UPDATE on_call_runs SET opened_at = (SELECT created_at FROM sre_incidents WHERE id = ${id}) WHERE incident_id = ${id}`;
  await onCallTick();
  expect(quiet()).toHaveLength(0);
  expect((await deliveries(id)).find((row) => row.method === "push")!.ring_at).not.toBeNull();

  await client`UPDATE monitors SET status = 'down' WHERE id = ${monitor}`;
  await waitOver();
  await onCallTick();
  expect((await run(id)).status).toBe("stopped");
  expect(quiet()).toHaveLength(1);
});

describe("passing on and back", () => {
  const actor = (userId: string): OnCallActor => ({ userId, organizationId: org, orgPendingDeletion: false, project: { id: project, userRole: "project_editor" } });

  it("drops a first push that is still being retried when its person passes the page on", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const id = await incident();
    mockPush.mockRejectedValueOnce(new Error("push service offline"));
    await onCallTick();
    expect(await passTo(actor(people.you), id, people.sam)).toMatchObject({ ok: true });
    await client`UPDATE on_call_deliveries SET retry_at = now() - interval '1 second' WHERE status = 'pending'`;
    mockPush.mockClear();
    await onCallTick();
    expect(rings()).toEqual([]);
  });

  it("rings the person who gets the page back, even days after their first push was dropped", async () => {
    const token = await addPhone(people.you);
    await policy([user(people.you, 1440)]);
    const id = await incident();
    mockPush.mockRejectedValueOnce(new Error("push service offline"));
    await onCallTick();
    expect(await passTo(actor(people.you), id, people.sam)).toMatchObject({ ok: true });
    await client`UPDATE on_call_deliveries SET created_at = now() - interval '3 days' WHERE method = 'push'`;
    mockPush.mockClear();
    expect(await passTo(actor(people.sam), id, people.you)).toMatchObject({ ok: true });
    await onCallTick();
    expect(rings().map((message) => message.to)).toEqual([token]);
  });

  it("starts a first push again when the page comes back before it ever went out", async () => {
    const token = await addPhone(people.you);
    await policy([user(people.you)]);
    const id = await incident();
    mockPush.mockRejectedValueOnce(new Error("push service offline"));
    await onCallTick();
    expect(await passTo(actor(people.you), id, people.sam)).toMatchObject({ ok: true });
    expect(await passTo(actor(people.sam), id, people.you)).toMatchObject({ ok: true });
    mockPush.mockClear();
    await onCallTick();
    expect(rings().map((message) => message.to)).toEqual([token]);
  });

  it("does not ring for a page that was passed on after it was claimed", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const id = await incident();
    mockPush.mockRejectedValueOnce(new Error("push service offline"));
    await onCallTick();
    mockPush.mockClear();
    const [page] = await mockDatabase.select().from(onCallDeliveries).where(eq(onCallDeliveries.method, "push"));
    expect(await passTo(actor(people.you), id, people.sam)).toMatchObject({ ok: true });
    expect(await sendDelivery(page!)).toBe("cancelled");
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("rings the first person again when the page is passed back", async () => {
    const youToken = await addPhone(people.you);
    await addPhone(people.sam);
    await policy([user(people.you)]);
    const id = await incident();
    await onCallTick();
    expect(await passTo(actor(people.you), id, people.sam)).toMatchObject({ ok: true });
    await onCallTick();
    mockPush.mockClear();
    expect(await passTo(actor(people.sam), id, people.you)).toMatchObject({ ok: true });
    await onCallTick();
    expect(rings().map((message) => message.to)).toEqual([youToken]);
    expect(await passTo(actor(people.sam), id, people.you)).toMatchObject({ code: "conflict" });
  });
});

describe("shift notices and tests", () => {
  async function schedule(memberIds: string[]) {
    const id = randomUUID();
    const today = new Date().toISOString().slice(0, 10);
    await client`INSERT INTO on_call_schedules (id, organization_id, name, timezone, rotation, handoff_time, anchor_date)
      VALUES (${id}, ${org}, ${id}, 'UTC', 'daily', '00:00', ${today})`;
    for (const [position, userId] of memberIds.entries()) {
      await client`INSERT INTO on_call_schedule_members (id, schedule_id, user_id, position) VALUES (${randomUUID()}, ${id}, ${userId}, ${position})`;
    }
    await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps, repeat_count)
      VALUES (${randomUUID()}, ${org}, ${project}, ${id}, ${JSON.stringify([{ targetType: "schedule", targetId: id, waitMinutes: 5 }])}::text::jsonb, 0)`;
    return id;
  }

  it("gives planned shifts separate notification ids and ordinary shifts the same id", async () => {
    await addPhone(people.sam);
    const id = await schedule([people.sam]);
    const plannedIds = [randomUUID(), randomUUID()];
    const now = Date.now();
    const notices = await mockDatabase.insert(onCallDeliveries).values([
      ...plannedIds.map((id, i) => ({ id, kind: "upcoming" as const, shiftStartsAt: new Date(now + (i + 1) * 86_400_000) })),
      { kind: "shift" as const },
      { kind: "shift" as const },
    ].map((notice) => ({ ...notice, organizationId: org, projectId: project, scheduleId: id, userId: people.sam, method: "push" as const }))).returning();
    for (const notice of notices) expect(await sendDelivery(notice)).toBe("sent");
    const notificationIds = [...plannedIds, id, id].map((id) => `on-call-${id}`);
    expect(pushed().map(({ collapseId }) => collapseId)).toEqual(notificationIds);
    expect(pushed().map(({ tag }) => tag)).toEqual(notificationIds);
  });

  it("gives a loud notice when someone else gave the person cover, even after a notice within the hour", async () => {
    await addPhone(people.sam);
    const id = await schedule([people.sam]);
    await client`INSERT INTO on_call_deliveries (id, organization_id, project_id, kind, schedule_id, user_id, method, status, created_at)
      VALUES (${randomUUID()}, ${org}, ${project}, 'shift', ${id}, ${people.sam}, 'email', 'sent', now() - interval '10 minutes')`;
    await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at, created_by_user_id, created_at)
      VALUES (${randomUUID()}, ${id}, ${people.sam}, now() - interval '1 minute', now() + interval '2 hours', ${people.you}, now())`;
    await onCallTick();
    expect(pushed()).toEqual([expect.objectContaining({ channelId: "urgent", title: "You are on call now" })]);
    const shifts = await client`SELECT 1 FROM on_call_deliveries WHERE schedule_id = ${id} AND kind = 'shift' AND method = 'push'`;
    expect(shifts).toHaveLength(1);
  });

  it.each([
    ["their own cover", async (id: string) => {
      await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at, created_by_user_id)
        VALUES (${randomUUID()}, ${id}, ${people.sam}, now() - interval '1 minute', now() + interval '2 hours', ${people.sam})`;
    }],
    ["a normal shift start", async () => {}],
  ])("gives a normal notice for %s", async (_, arrange) => {
    await addPhone(people.sam);
    const id = await schedule([people.sam]);
    await arrange(id);
    await onCallTick();
    expect(pushed()).toEqual([expect.objectContaining({ channelId: "alerts", title: "You are on call now" })]);
  });

  it("announces a shift loudly at most three times an hour, however often it is handed over", async () => {
    await addPhone(people.sam);
    const id = await schedule([people.you]);
    for (let i = 0; i < 5; i += 1) {
      const cover = randomUUID();
      await client`INSERT INTO on_call_overrides (id, schedule_id, user_id, starts_at, ends_at, created_by_user_id)
        VALUES (${cover}, ${id}, ${people.sam}, now() - interval '1 minute', now() + interval '2 days', ${people.you})`;
      await client`UPDATE on_call_schedules SET next_check_at = now()`;
      await onCallTick();
      await client`DELETE FROM on_call_overrides WHERE id = ${cover}`;
      await client`UPDATE on_call_schedules SET next_check_at = now()`;
      await onCallTick();
    }
    expect(await client`SELECT 1 FROM on_call_deliveries WHERE user_id = ${people.sam} AND kind = 'shift' AND method = 'push'`).toHaveLength(3);
  });

  it("sendTestPage rings phones on the page channel", async () => {
    await addPhone(people.you);
    const id = await policy([user(people.you)]);
    const actor: OnCallActor = { userId: people.priya, organizationId: org, orgPendingDeletion: false, project: { id: project, userRole: "project_admin" } };
    expect(await sendTestPage(actor, id)).toMatchObject({ ok: true });
    await onCallTick();
    expect(pushed()).toEqual([expect.objectContaining({ channelId: "page", sound: "page_alarm.wav" })]);
  });
});
