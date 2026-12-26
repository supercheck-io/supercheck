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

import type { PushMessage } from "@/lib/mobile/push-client";
import { passTo, sendTestPage, type OnCallActor } from "@/lib/on-call/manage";

import { onCallDeliveries } from "@/db/schema";

import { onCallTick } from "./engine";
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

async function incident(extra: { severity?: string; opened?: string } = {}) {
  const id = randomUUID();
  number += 1;
  await client`INSERT INTO sre_incidents (id, incident_number, organization_id, project_id, title, severity, status, created_at)
    VALUES (${id}, ${number}, ${org}, ${project}, 'Checkout is down', ${extra.severity ?? "sev1"}, 'triggered', now() - ${extra.opened ?? "1 second"}::interval)`;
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

  it("sends nothing and clears ring_at when the incident was reopened first", async () => {
    await addPhone(people.you);
    await policy([user(people.you)]);
    const id = await incident();
    await onCallTick();
    const oldRun = (await run(id)).id;
    await client`UPDATE sre_incidents SET acknowledged_at = now(), acknowledged_by_user_id = ${people.sam} WHERE id = ${id}`;
    await client`UPDATE sre_incidents SET acknowledged_at = NULL, reopened_at = now() WHERE id = ${id}`;
    await onCallTick();
    expect(quiet()).toEqual([]);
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
