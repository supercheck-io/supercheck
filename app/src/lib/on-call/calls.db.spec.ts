/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`). The phone provider is a mocked fetch: any other address fails the test.
import { execFile } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { NextRequest } from "next/server";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

let mockDatabase: ReturnType<typeof drizzle>;
let mockCounted: (() => Promise<void>) | undefined;
jest.mock("./start-call", () => {
  const real = jest.requireActual("./start-call");
  return { ...real, placeCall: (request: { before?: (id: string) => Promise<void> }) => real.placeCall({ ...request, before: request.before && (async (id: string) => { await mockCounted?.(); await request.before!(id); }) }) };
});
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
let mockSession: { user: { id: string }; session: { token: string; userId: string } } | null = null;
jest.mock("@/utils/auth", () => ({ auth: { api: { getSession: async () => mockSession } } }));
jest.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));
jest.mock("@/lib/queue", () => ({ getRedisConnection: jest.fn(async () => { throw new Error("no redis"); }), queueLogger: { error: jest.fn(), warn: jest.fn() } }));
const mockReport = jest.fn();
jest.mock("@/lib/sentry-lazy", () => ({ reportProblem: (...args: unknown[]) => mockReport(...args) }));
const mockLogged: unknown[] = [];
jest.mock("@/lib/logger/index", () => { const log = (...args: unknown[]) => mockLogged.push(args); return { createLogger: () => ({ error: log, warn: log, info: log, debug: log }) }; });
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn().mockResolvedValue(undefined) }));
let mockPolar = false;
jest.mock("@/lib/feature-flags", () => ({ ...jest.requireActual("@/lib/feature-flags"), isPolarEnabled: () => mockPolar }));
jest.mock("@/lib/services/subscription-service", () => {
  class SubscriptionAccessDeniedError extends Error {}
  return { SubscriptionAccessDeniedError, subscriptionService: { blockUntilSubscribed: jest.fn().mockResolvedValue(undefined) } };
});
jest.mock("@/lib/sre/sre-rate-limiter", () => ({
  checkOnCallWriteRateLimit: jest.fn(async () => ({ allowed: true, remaining: 1 })),
  checkOnCallTestRateLimit: jest.fn(async () => ({ allowed: true, remaining: 1 })),
}));
jest.mock("@react-email/render", () => {
  const { renderToStaticMarkup } = jest.requireActual("react-dom/server");
  return { plainTextSelectors: [], render: async (el: unknown) => renderToStaticMarkup(el) };
});
const mockMail = jest.fn();
const mockMany = jest.fn();
jest.mock("@/lib/email-service", () => {
  const EmailService = Object.assign(jest.fn(() => ({ sendEmail: (...args: unknown[]) => mockMail(...args) })), { getInstance: () => ({ sendEmailToMultiple: (...args: unknown[]) => mockMany(...args) }) });
  return { EmailService };
});
const mockPush = jest.fn();
jest.mock("@/lib/mobile/push-client", () => ({ ...jest.requireActual("@/lib/mobile/push-client"), sendPushMessages: (...args: unknown[]) => mockPush(...args), getPushReceipts: jest.fn(async () => []) }));
jest.mock("@/lib/mobile/enabled", () => ({ isMobileAppEnabled: () => true }));

import { POST as reportCall } from "@/app/api/on-call/calls/[token]/route";
import { DELETE as removeNumber, GET as readNumber, POST as addNumber } from "@/app/api/me/call-number/route";
import { POST as testNumber } from "@/app/api/me/call-number/test/route";
import { acknowledgeIncident } from "@/lib/sre/incident-lifecycle";
import { encryptJson } from "@/lib/security/secret-crypto";
import { callSetup, incidentPaging, pageLog, passTo, sendTestPage, type OnCallActor } from "./manage";
import { escalateRun, onCallTick } from "./engine";
import { keyedHash } from "./start-call";

const APP_ROOT = path.resolve(__dirname, "../../..");
const PUBLIC_URL = "https://app.example.test";
const AUTH_TOKEN = "provider-secret-token";
const databaseName = `calls_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const org = randomUUID();
const project = randomUUID();
const people = { you: randomUUID(), sam: randomUUID(), priya: randomUUID(), outsider: randomUUID() };
const NUMBER = { you: "+4915112345678", sam: "+4915187654321", priya: "+4915100000001", outsider: "+4915100000002" };
let number = 0;

type Dialled = { to: string; twiml: string; url: string; sid: string };
let dialled: Dialled[] = [];
/** What the provider does with the next calls. */
let provider: ((call: Dialled) => Response | Promise<Response>) | null = null;
const realFetch = global.fetch;
const env = { ...process.env };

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
  await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${project}, ${org}, 'Shop', ${project})`;
  for (const [name, id] of Object.entries(people)) {
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${id}, ${name[0]!.toUpperCase() + name.slice(1)}, ${`${name}@example.test`}, true, now(), now())`;
  }
  for (const name of ["you", "sam", "priya"] as const) {
    await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${people[name]}, ${name === "priya" ? "org_admin" : "project_editor"}, now())`;
    await client`INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (${randomUUID()}, ${project}, ${people[name]}, 'project_editor', now())`;
  }
  await client`INSERT INTO plan_limits (id, plan, max_monitors, min_check_interval_minutes, playwright_minutes_included, k6_vu_minutes_included, ai_credits_included, running_capacity, queued_capacity, max_team_members, max_organizations, max_projects, max_status_pages, data_retention_days, max_on_call_calls)
    SELECT gen_random_uuid(), p, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, m FROM (VALUES ('plus', 10), ('pro', 100)) AS v(p, m) ON CONFLICT (plan) DO UPDATE SET max_on_call_calls = EXCLUDED.max_on_call_calls`;
}, 120_000);

afterAll(async () => {
  global.fetch = realFetch;
  process.env = env;
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

const phone = (name: keyof typeof people, verified = true) => client`INSERT INTO on_call_phone_numbers (user_id, number, last_digits, verified_at) VALUES (${people[name]}, ${JSON.stringify(encryptJson(NUMBER[name]))}::text::jsonb, ${NUMBER[name].slice(-2)}, ${verified ? new Date().toISOString() : null})`;

beforeEach(async () => {
  dialled = [];
  provider = null;
  mockLogged.length = 0;
  mockPolar = false;
  mockReport.mockReset();
  mockMail.mockReset().mockResolvedValue({ success: true });
  mockMany.mockReset().mockResolvedValue({ sentCount: 1, failedAddresses: [] });
  mockPush.mockReset().mockImplementation(async (messages: unknown[]) => messages.map(() => ({ ok: true, id: randomUUID() })));
  jest.spyOn(console, "warn").mockImplementation((...args) => { mockLogged.push(args); });
  jest.spyOn(console, "error").mockImplementation((...args) => { mockLogged.push(args); });
  Object.assign(process.env, { TWILIO_ACCOUNT_SID: "ACtest", TWILIO_AUTH_TOKEN: AUTH_TOKEN, TWILIO_FROM_NUMBER: "+15005550006", NEXT_PUBLIC_APP_URL: PUBLIC_URL, SECRET_ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef" });
  global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== "https://api.twilio.com/2010-04-01/Accounts/ACtest/Calls.json") throw new Error("unexpected request in a test");
    const form = init!.body as URLSearchParams;
    const call = { to: form.get("To")!, twiml: form.get("Twiml")!, url: form.get("StatusCallback")!, sid: `CA${randomUUID().replaceAll("-", "")}` };
    dialled.push(call);
    return provider ? provider(call) : Response.json({ sid: call.sid }, { status: 201 });
  }) as typeof fetch;
  // An acknowledgement in the test before may still be telling people about it, which can deadlock with this.
  const clear = () => client`TRUNCATE TABLE on_call_calls, on_call_phone_numbers, on_call_deliveries, on_call_runs, on_call_schedules, escalation_policies, notification_policies, sre_incidents, maintenance_windows, sre_alert_events, mobile_alerts, mobile_deliveries, mobile_devices, session CASCADE`;
  await clear().catch(clear);
  await client`UPDATE organization SET on_call_calls_used_notified_at = NULL, polar_customer_id = NULL, subscription_plan = NULL, subscription_status = 'none', subscription_ends_at = NULL WHERE id = ${org}`;
});
afterEach(() => {
  jest.restoreAllMocks();
  // Whatever happened, no number, code or secret was written anywhere.
  const written = JSON.stringify([mockLogged, mockReport.mock.calls], (_key, value) => (value instanceof Error ? `${value.name} ${value.message} ${value.stack}` : value));
  expect(written).not.toMatch(/\+49|1512345678|provider-secret|TwiML|<Say|api\/on-call\/calls\/[\w-]{43}/);
});

type Step = { targetType: "schedule" | "user" | "channel"; targetId: string; waitMinutes: number };
const step = (targetId: string, waitMinutes = 30): Step => ({ targetType: "user", targetId, waitMinutes });
async function policy(steps: Step[], { calls = true, repeat = 0 } = {}) {
  const id = randomUUID();
  await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps, repeat_count, call_unanswered) VALUES (${id}, ${org}, ${project}, ${id}, ${JSON.stringify(steps)}::text::jsonb, ${repeat}, ${calls})`;
  await client`INSERT INTO notification_policies (id, organization_id, project_id, escalation_policy_id, escalation_policy_since) VALUES (${randomUUID()}, ${org}, ${project}, ${id}, now() - interval '1 hour')`;
  return id;
}
async function incident({ severity = "sev1", title = "Checkout is down" } = {}) {
  const id = randomUUID();
  number += 1;
  await client`INSERT INTO sre_incidents (id, incident_number, organization_id, project_id, title, severity, status, created_at) VALUES (${id}, ${number}, ${org}, ${project}, ${title}, ${severity}, 'triggered', now() - interval '1 second')`;
  return id;
}
async function addPhone(userId: string) {
  const [session] = await client`INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at) VALUES (${randomUUID()}, ${randomUUID()}, ${userId}, now() + interval '90 days', now(), now()) RETURNING id`;
  await client`INSERT INTO mobile_devices (id, user_id, session_id, name, platform, push_token, critical_allowed) VALUES (${randomUUID()}, ${userId}, ${session!.id}, 'Phone', 'ios', ${`ExponentPushToken[${randomUUID().slice(0, 16)}]`}, false)`;
}
const pass = async (seconds: number) => {
  await client`UPDATE on_call_deliveries SET created_at = created_at - make_interval(secs => ${seconds}), sent_at = sent_at - make_interval(secs => ${seconds}), retry_at = retry_at - make_interval(secs => ${seconds}), ring_at = CASE WHEN ring_at < 'infinity' THEN ring_at - make_interval(secs => ${seconds}) ELSE ring_at END`;
  await client`UPDATE on_call_runs SET next_step_at = next_step_at - make_interval(secs => ${seconds})`;
  await client`UPDATE on_call_calls SET started_at = started_at - make_interval(secs => ${seconds}), ended_at = ended_at - make_interval(secs => ${seconds})`;
  await client`UPDATE sre_incident_timeline_events SET created_at = created_at - make_interval(secs => ${seconds})`;
};
const tickAfter = async (seconds: number) => { await pass(seconds); await onCallTick(); };
const calls = () => client`SELECT d.status, d.call_result, d.call_id, d.attempts, d.user_id, d.kind, d.run_id FROM on_call_deliveries d WHERE d.method = 'call' ORDER BY d.created_at, d.id`;
const state = async (id: string) => (await client`SELECT acknowledged_by_user_id AS by, acknowledged_at IS NOT NULL AS done FROM sre_incidents WHERE id = ${id}`)[0]!;
const actor = (userId: string, role = "project_editor"): OnCallActor => ({ userId, organizationId: org, orgPendingDeletion: false, project: { id: project, userRole: role } }) as OnCallActor;

/** What the provider sends, signed as it does: over the address and the sorted form. */
function report(call: Pick<Dialled, "url">, fields: Record<string, string>, { signature, signedUrl = call.url, host = "http://10.0.0.7:3000", secret = AUTH_TOKEN }: { signature?: string | null; signedUrl?: string; host?: string; secret?: string } = {}) {
  const form = new URLSearchParams(fields);
  const signed = signature === undefined ? createHmac("sha1", secret).update(signedUrl + Object.keys(fields).sort().map((name) => name + fields[name]).join("")).digest("base64") : signature;
  const url = new URL(call.url);
  // The app sits behind a proxy, so the request it sees has another host.
  const request = new NextRequest(`${host}${url.pathname}${url.search}`, { method: "POST", body: form.toString(), headers: { "content-type": "application/x-www-form-urlencoded", ...(signed === null ? {} : { "x-twilio-signature": signed }) } });
  return reportCall(request, { params: Promise.resolve({ token: url.pathname.split("/").at(-1)! }) });
}
const press = async (call: Dialled, Digits: string) => (await report(call, { CallSid: call.sid, CallStatus: "in-progress", Digits })).text();
const ended = (call: Dialled, CallStatus = "completed") => report(call, { CallSid: call.sid, CallStatus, CallDuration: "12" });

/** One incident that was paged and called about. */
async function called(options?: { title?: string; severity?: string }) {
  await phone("you");
  await policy([step(people.you)]);
  const id = await incident(options);
  await onCallTick();
  await tickAfter(121);
  expect(dialled).toHaveLength(1);
  return { id, call: dialled[0]! };
}

/** Planned maintenance on the only check behind an incident. Returns what ends it. */
async function maintain(id: string) {
  const [monitor, event, window] = [randomUUID(), randomUUID(), randomUUID()];
  await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target, frequency_minutes, status) VALUES (${monitor}, ${org}, ${project}, 'm', 'http_request', 'https://example.test', 5, 'down')`;
  await client`INSERT INTO sre_alert_events (id, organization_id, project_id, source_type, source_id, severity, title, status, dedup_key, fingerprint_hash, fired_at) VALUES (${event}, ${org}, ${project}, 'monitor', ${monitor}, 'sev1', 't', 'firing', ${event}, ${event}, now())`;
  await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role) VALUES (${randomUUID()}, ${id}, ${event}, 'trigger')`;
  await client`INSERT INTO maintenance_windows (id, organization_id, project_id, title, scope, recurrence, timezone, local_start_time, duration_minutes, starts_on, occurrence_starts_at, occurrence_ends_at)
    VALUES (${window}, ${org}, ${project}, 'w', 'monitors', 'once', 'UTC', '00:00', 60, '2026-01-01', now() - interval '1 hour', now() + interval '1 hour')`;
  await client`INSERT INTO maintenance_window_targets (id, window_id, target_type, target_id) VALUES (${randomUUID()}, ${window}, 'monitor', ${monitor})`;
  return () => client`DELETE FROM maintenance_windows WHERE id = ${window}`;
}

describe("calling someone who does not answer", () => {
  it("calls two minutes after the page went out, and not before", async () => {
    await phone("you");
    await addPhone(people.you);
    await policy([step(people.you)]);
    await incident();
    await onCallTick();
    await tickAfter(110);
    expect(dialled).toHaveLength(0);
    const nextStep = async () => Number((await client`SELECT round(extract(epoch FROM next_step_at) * 1000) AS at FROM on_call_runs`)[0]!.at);
    const before = [mockMail.mock.calls.length, await nextStep()];
    await tickAfter(15);
    expect(dialled).toHaveLength(1);
    expect(dialled[0]!.to).toBe(NUMBER.you);
    expect(dialled[0]!.url).toMatch(/^https:\/\/app\.example\.test\/api\/on-call\/calls\/[\w-]{43}$/);
    expect(await calls()).toMatchObject([{ status: "sent", call_result: null, call_id: dialled[0]!.sid }]);
    // Nothing else changed: no second email, and the step waits as long as before.
    expect(mockMail.mock.calls.length).toBe(before[0]);
    expect(await nextStep()).toBe(before[1]! - 15_000);
    await tickAfter(300);
    expect(dialled).toHaveLength(1);
  });

  it.each([
    ["the switch is off", async () => { await client`UPDATE escalation_policies SET call_unanswered = false`; }],
    ["the person has no verified number", async () => { await client`UPDATE on_call_phone_numbers SET verified_at = NULL`; }],
    ["the incident is not severe", async () => { await client`UPDATE sre_incidents SET severity = 'sev3'`; }],
    ["someone acknowledged", async () => { await client`UPDATE sre_incidents SET acknowledged_at = now(), acknowledged_by_user_id = ${people.sam}`; }],
    ["calls are not set up", async () => { delete process.env.TWILIO_FROM_NUMBER; }],
  ])("does not call when %s", async (_why, change) => {
    await phone("you");
    await policy([step(people.you)]);
    await incident();
    if (_why === "the switch is off") await change();
    await onCallTick();
    if (_why !== "the switch is off") await change();
    await tickAfter(125);
    expect(dialled).toHaveLength(0);
    expect(mockMail).toHaveBeenCalled();
  });

  describe("when the page itself could not be sent", () => {
    const refuseAll = () => {
      mockMail.mockRejectedValue(new Error("mail server away"));
      mockPush.mockRejectedValue(new Error("push service away"));
    };
    /** Every message to this person ended failed. */
    const giveUp = async (userId = people.you) => {
      for (let i = 0; i < 8; i += 1) {
        await client`UPDATE on_call_deliveries SET retry_at = now() WHERE status = 'pending' AND method <> 'call'`;
        await onCallTick();
      }
      expect(await client`SELECT DISTINCT status FROM on_call_deliveries WHERE user_id = ${userId} AND method <> 'call'`).toEqual([{ status: "failed" }]);
    };

    it("calls once, two minutes after the page was created, about every incident nobody could tell them about", async () => {
      await phone("you");
      await addPhone(people.you);
      await policy([step(people.you)]);
      refuseAll();
      for (const title of ["Checkout is down", "Login is slow"]) await incident({ title });
      await onCallTick();
      await giveUp();
      await tickAfter(110);
      expect(dialled).toHaveLength(0);
      await tickAfter(15);
      expect(dialled.map((call) => call.to)).toEqual([NUMBER.you]);
      expect(dialled[0]!.twiml).toContain("2 incidents need you now.");
      await ended(dialled[0]!, "no-answer");
      for (let i = 0; i < 4; i += 1) await tickAfter(125);
      expect(dialled).toHaveLength(1);
    });

    it("calls once about two incidents that only their failed email put together", async () => {
      await phone("you");
      await addPhone(people.you);
      await policy([step(people.you)]);
      refuseAll();
      for (const title of ["Checkout is down", "Login is slow"]) await incident({ title });
      await onCallTick();
      await giveUp();
      // As when the second one opened after the last try to reach the phone about the first.
      await client`UPDATE on_call_deliveries SET joined_id = NULL WHERE method = 'push'`;
      expect(await client`SELECT method FROM on_call_deliveries WHERE joined_id IS NOT NULL`).toEqual([{ method: "email" }]);
      await tickAfter(125);
      expect(dialled).toHaveLength(1);
      expect(dialled[0]!.twiml).toContain("2 incidents need you now.");
      await ended(dialled[0]!, "no-answer");
      for (let i = 0; i < 4; i += 1) await tickAfter(125);
      expect(dialled).toHaveLength(1);
      expect((await calls()).map((call) => call.status).sort()).toEqual(["cancelled", "sent"]);
    });

    it("calls someone who has no app, and the next person too when nobody can be told", async () => {
      await phone("you");
      await phone("sam");
      await policy([step(people.you), step(people.sam)]);
      refuseAll();
      await incident();
      await onCallTick();
      await giveUp();
      await giveUp(people.sam);
      await tickAfter(125);
      await tickAfter(125);
      expect(dialled.map((call) => call.to).sort()).toEqual([NUMBER.you, NUMBER.sam].sort());
    });

    it("waits while a message may still arrive, and then for an answer to it", async () => {
      await phone("you");
      await policy([step(people.you)]);
      mockMail.mockRejectedValue(new Error("mail server away"));
      await incident();
      await onCallTick();
      await client`UPDATE on_call_deliveries SET created_at = created_at - interval '5 minutes'`;
      await onCallTick();
      expect(dialled).toHaveLength(0);
      mockMail.mockResolvedValue({ success: true });
      await tickAfter(60);
      await tickAfter(110);
      expect(dialled).toHaveLength(0);
      await tickAfter(15);
      expect(dialled).toHaveLength(1);
    });

    it.each(["acknowledged", "passed on"])("calls nobody who %s it", async (how) => {
      await phone("you");
      await policy([step(people.you)]);
      refuseAll();
      const id = await incident();
      await onCallTick();
      await giveUp();
      if (how === "acknowledged") await client`UPDATE sre_incidents SET acknowledged_at = now(), acknowledged_by_user_id = ${people.you} WHERE id = ${id}`;
      else await client`INSERT INTO sre_incident_timeline_events (id, incident_id, event_type, event_data, actor_type, actor_user_id, created_at) VALUES (${randomUUID()}, ${id}, 'notification', ${JSON.stringify({ kind: "on_call", state: "passed", assigneeUserId: people.sam })}::text::jsonb, 'user', ${people.you}, now())`;
      await tickAfter(125);
      expect(dialled).toHaveLength(0);
    });
  });

  it("keeps the setting a run started with", async () => {
    await phone("you");
    const id = await policy([step(people.you)]);
    await incident();
    await onCallTick();
    await client`UPDATE escalation_policies SET call_unanswered = false WHERE id = ${id}`;
    await tickAfter(125);
    expect(dialled).toHaveLength(1);
  });

  it("calls about the new page, not the one of before, when paging starts again after an acknowledge", async () => {
    await phone("you");
    const id = await policy([step(people.you, 5)]);
    await client`UPDATE escalation_policies SET ask_again_minutes = 30 WHERE id = ${id}`;
    const incidentId = await incident();
    await onCallTick();
    await pass(60);
    await client`UPDATE sre_incidents SET acknowledged_at = now(), acknowledged_by_user_id = ${people.you} WHERE id = ${incidentId}`;
    const later = async (minutes: number) => {
      await client`UPDATE sre_incidents SET acknowledged_at = acknowledged_at - make_interval(mins => ${minutes})`;
      await client`UPDATE on_call_runs SET ask_at = ask_at - make_interval(mins => ${minutes}), asked_at = asked_at - make_interval(mins => ${minutes})`;
      await tickAfter(minutes * 60);
    };
    await later(31);
    await later(6);
    expect((await client`SELECT status, restarted_at IS NOT NULL AS again FROM on_call_runs`)[0]).toMatchObject({ status: "paging", again: true });
    await tickAfter(60);
    expect(dialled).toHaveLength(0);
    await tickAfter(65);
    expect(dialled).toHaveLength(1);
  });

  it("calls for a step that is over, after the last step too, but never the admins of the last message", async () => {
    await phone("you");
    await phone("priya");
    await policy([step(people.you, 1)]);
    await incident();
    await onCallTick();
    await tickAfter(61);
    expect((await client`SELECT status FROM on_call_runs`)[0]!.status).toBe("exhausted");
    await tickAfter(65);
    await tickAfter(180);
    expect(dialled.map((call) => call.to)).toEqual([NUMBER.you]);
  });

  it("does not call whoever passed the page on, but the person who got it", async () => {
    await phone("you");
    await phone("sam");
    await policy([step(people.you)]);
    const id = await incident();
    await onCallTick();
    await pass(60);
    expect((await passTo(actor(people.you), id, people.sam)).ok).toBe(true);
    await onCallTick();
    await tickAfter(125);
    expect(dialled.map((call) => call.to)).toEqual([NUMBER.sam]);
  });

  it("calls for the next step's person as well", async () => {
    await phone("you");
    await phone("sam");
    await policy([step(people.you), step(people.sam)]);
    const id = await incident();
    await onCallTick();
    await escalateRun({ organizationId: org, projectId: project, userId: people.priya }, id, 1);
    await onCallTick();
    await tickAfter(125);
    expect(dialled.map((call) => call.to).sort()).toEqual([NUMBER.you, NUMBER.sam].sort());
  });

  it("calls for other organizations while one is locked, and for that one once it is free", async () => {
    const [otherOrg, otherProject] = [randomUUID(), randomUUID()];
    await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${otherOrg}, 'Other', ${otherOrg}, now())`;
    await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${otherProject}, ${otherOrg}, 'Other', ${otherProject})`;
    await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${otherOrg}, ${people.outsider}, 'org_admin', now())`;
    await phone("you");
    await phone("outsider");
    const id = await policy([step(people.you)]);
    await incident();
    const [otherPolicy, otherIncident] = [randomUUID(), randomUUID()];
    await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps, repeat_count, call_unanswered) SELECT ${otherPolicy}, ${otherOrg}, ${otherProject}, 'o', ${JSON.stringify([step(people.outsider)])}::text::jsonb, 0, true FROM escalation_policies WHERE id = ${id}`;
    await client`INSERT INTO notification_policies (id, organization_id, project_id, escalation_policy_id, escalation_policy_since) VALUES (${randomUUID()}, ${otherOrg}, ${otherProject}, ${otherPolicy}, now() - interval '1 hour')`;
    await client`INSERT INTO sre_incidents (id, incident_number, organization_id, project_id, title, severity, status, created_at) VALUES (${otherIncident}, 1, ${otherOrg}, ${otherProject}, 'Other', 'sev1', 'triggered', now() - interval '1 second')`;
    await onCallTick();
    /** Runs ticks while the first organization is locked, as its deletion does. */
    const whileLocked = (work: () => Promise<unknown>) => client.begin(async (tx) => {
      await tx`SELECT 1 FROM organization WHERE id = ${org} FOR UPDATE`;
      expect(await Promise.race([work().then(() => "done"), new Promise((resolve) => setTimeout(resolve, 5_000, "waited for the lock"))])).toBe("done");
    });
    try {
      await pass(125);
      await whileLocked(onCallTick);
      expect(dialled.map((call) => call.to)).toEqual([NUMBER.outsider]);

      // Free for the moment it is written, and locked again before it is dialled.
      await client`INSERT INTO on_call_deliveries (id, organization_id, project_id, kind, run_id, position, user_id, method, joined_id) SELECT ${randomUUID()}, organization_id, project_id, 'page', run_id, position, user_id, 'call', id FROM on_call_deliveries WHERE user_id = ${people.you} AND method = 'email'`;
      await whileLocked(async () => { for (let i = 0; i < 7; i += 1) await tickAfter(16); });
      expect(dialled).toHaveLength(1);
      expect((await calls()).filter((call) => call.user_id === people.you)).toMatchObject([{ status: "pending", call_result: null, attempts: 0 }]);

      await tickAfter(16);
      expect(dialled.map((call) => call.to)).toEqual([NUMBER.outsider, NUMBER.you]);
    } finally {
      await client`DELETE FROM projects WHERE id = ${otherProject}`;
      await client`DELETE FROM organization WHERE id = ${otherOrg}`;
    }
  });

  it("dials once when two apps look at the same time", async () => {
    await phone("you");
    await policy([step(people.you)]);
    await incident();
    await onCallTick();
    await pass(125);
    await Promise.all([onCallTick(), onCallTick(), onCallTick()]);
    expect(dialled).toHaveLength(1);
  });

  it("makes one call for a group, names the worst and acknowledges all of it", async () => {
    await phone("you");
    await addPhone(people.you);
    await policy([step(people.you)]);
    const first = await incident({ severity: "sev2", title: "Search is slow" });
    const second = await incident({ severity: "sev1", title: "Checkout is down" });
    const third = await incident({ severity: "sev2", title: "Login is slow" });
    await onCallTick();
    await tickAfter(125);
    await tickAfter(125);
    expect(dialled).toHaveLength(1);
    expect(dialled[0]!.twiml).toContain("3 incidents need you now. The most severe is Checkout is down, severity 1, project Shop.");
    expect(await press(dialled[0]!, "1")).toContain("Acknowledged. You have it.");
    for (const id of [first, second, third]) expect(await state(id)).toEqual({ by: people.you, done: true });
  });

  it("does not call for a page that went out quietly", async () => {
    await phone("you");
    await addPhone(people.you);
    await policy([step(people.you)]);
    const first = await incident({ title: "First" });
    await onCallTick();
    await incident({ title: "Second" });
    await tickAfter(60);
    await client`UPDATE sre_incidents SET acknowledged_at = now(), acknowledged_by_user_id = ${people.sam} WHERE id = ${first}`;
    await tickAfter(125);
    expect(dialled).toHaveLength(0);
  });

  it("does not dial when someone acknowledges in the last moment", async () => {
    await phone("you");
    await policy([step(people.you)]);
    const id = await incident();
    await onCallTick();
    await pass(125);
    // After the call was written, before it is counted and dialled.
    await client.unsafe(`CREATE FUNCTION ack() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE sre_incidents SET acknowledged_at = now(), acknowledged_by_user_id = '${people.sam}' WHERE id = '${id}'; RETURN NEW; END $$`);
    await client.unsafe(`CREATE TRIGGER ack AFTER UPDATE ON on_call_deliveries FOR EACH ROW WHEN (NEW.method = 'call' AND NEW.attempts = 1 AND OLD.attempts = 0) EXECUTE FUNCTION ack()`);
    try {
      await onCallTick();
    } finally {
      await client.unsafe("DROP TRIGGER ack ON on_call_deliveries; DROP FUNCTION ack()");
    }
    expect(dialled).toHaveLength(0);
    expect(await calls()).toMatchObject([{ status: "cancelled", call_result: null }]);
    expect(await client`SELECT 1 FROM on_call_calls`).toHaveLength(0);
  });

  it("does not dial again a call the provider took, when the app stopped right after noting its id", async () => {
    await phone("you");
    await policy([step(people.you)]);
    await incident();
    await onCallTick();
    await pass(125);
    // Any write that needs a second one to say it was made never gets there.
    await client.unsafe("CREATE FUNCTION crash() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'crashed'; END $$");
    await client.unsafe("CREATE TRIGGER crash BEFORE UPDATE ON on_call_deliveries FOR EACH ROW WHEN (OLD.method = 'call' AND OLD.call_id IS NOT NULL AND NEW.status = 'sent') EXECUTE FUNCTION crash()");
    try {
      await onCallTick();
    } finally {
      await client.unsafe("DROP TRIGGER crash ON on_call_deliveries; DROP FUNCTION crash()");
    }
    await tickAfter(301);
    expect(dialled).toHaveLength(1);
    expect(await calls()).toMatchObject([{ status: "sent", call_id: dialled[0]!.sid }]);
  });

  it("still calls for a later step when the end of the first call is reported after that step paged", async () => {
    const { id, call } = await called();
    await client`UPDATE on_call_deliveries SET status = 'pending', call_id = NULL, sent_at = NULL, retry_at = now() + interval '150 seconds' WHERE method = 'call'`;
    await pass(20);
    await client`UPDATE escalation_policies SET repeat_count = 1`;
    await client`UPDATE on_call_runs SET repeat_count = 1`;
    await escalateRun({ organizationId: org, projectId: project, userId: people.priya }, id, 1);
    await onCallTick();
    await pass(20);
    await ended(call, "no-answer");
    await tickAfter(125);
    expect(dialled).toHaveLength(2);
  });

  it("waits until the longest possible call is over before it calls the same person again", async () => {
    await called();
    const limit = Number((jest.mocked(global.fetch).mock.calls[0]![1]!.body as URLSearchParams).get("TimeLimit")) + Number((jest.mocked(global.fetch).mock.calls[0]![1]!.body as URLSearchParams).get("Timeout"));
    await incident({ title: "Another" });
    await tickAfter(0);
    // The page of the second one is old enough for a call, the first call is as long as it can get.
    await client`UPDATE on_call_deliveries SET sent_at = now() - interval '125 seconds', joined_id = NULL WHERE method = 'email'`;
    await client`UPDATE on_call_calls SET started_at = now() - make_interval(secs => ${limit + 5})`;
    await onCallTick();
    expect(dialled).toHaveLength(1);
    await tickAfter(60);
    expect(dialled).toHaveLength(2);
  });

  /** Two incidents that both sounded, the more severe one second, so they are one group. */
  async function twoSounded() {
    await phone("you");
    await policy([step(people.you), step(people.sam)]);
    const first = await incident({ severity: "sev2", title: "Search is slow" });
    await onCallTick();
    const second = await incident({ severity: "sev1", title: "Checkout is down" });
    await onCallTick();
    return { first, second };
  }

  it("calls for an incident whose group has a worse one in maintenance, and leaves that one alone", async () => {
    const { first, second } = await twoSounded();
    const over = await maintain(second);
    await tickAfter(125);
    await tickAfter(15);
    expect(dialled).toHaveLength(1);
    expect(dialled[0]!.twiml).toContain("Search is slow");
    expect(dialled[0]!.twiml).not.toContain("incidents need you");
    expect(await press(dialled[0]!, "1")).toContain("Acknowledged. You have it.");
    expect((await state(first)).done).toBe(true);
    expect((await state(second)).done).toBe(false);
    await ended(dialled[0]!);
    // It was not part of that call, so it gets its own.
    await over();
    await tickAfter(15);
    expect(dialled).toHaveLength(2);
    expect(dialled[1]!.twiml).toContain("Checkout is down");
  });

  it("calls about the other one when maintenance starts after the call was written", async () => {
    const { second } = await twoSounded();
    provider = () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); };
    await tickAfter(125);
    await maintain(second);
    provider = null;
    dialled = [];
    await tickAfter(20);
    await tickAfter(15);
    expect(dialled).toHaveLength(1);
    expect(dialled[0]!.twiml).toContain("Search is slow");
  });

  it.each(["before", "after"])("does not call for an old page when long maintenance that began %s the call was written ends, and the next step pages and calls as usual", async (when) => {
    await phone("you");
    await phone("sam");
    await policy([step(people.you), step(people.sam)]);
    const id = await incident();
    await onCallTick();
    if (when === "after") {
      provider = () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); };
      await tickAfter(125);
      provider = null;
      dialled = [];
    }
    const over = await maintain(id);
    for (let i = 0; i < 4; i += 1) await tickAfter(1200);
    await over();
    await tickAfter(61);
    expect(dialled).toHaveLength(0);
    expect(mockMail.mock.calls.map(([mail]) => mail.to)).toEqual(["you@example.test", "sam@example.test"]);
    await tickAfter(125);
    expect(dialled.map((call) => call.to)).toEqual([NUMBER.sam]);
  });

  it("tells the admins after long maintenance when nobody else is left to page, without a call for the old page", async () => {
    await phone("you");
    await policy([step(people.you)]);
    const id = await incident();
    await onCallTick();
    const over = await maintain(id);
    for (let i = 0; i < 4; i += 1) await tickAfter(1200);
    expect(mockMail).toHaveBeenCalledTimes(1);
    await over();
    await tickAfter(61);
    await onCallTick();
    expect(dialled).toHaveLength(0);
    const told = await client`SELECT user_id, status FROM on_call_deliveries WHERE kind = 'fallback'`;
    expect(told.length).toBeGreaterThan(0);
    expect(told.every((row) => row.user_id && row.status === "sent")).toBe(true);
  });

  it("does not make a call that was left waiting for hours", async () => {
    await phone("you");
    await policy([step(people.you, 1000)]);
    await incident();
    await onCallTick();
    provider = () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); };
    await tickAfter(125);
    provider = null;
    dialled = [];
    await tickAfter(7200);
    await tickAfter(15);
    expect(dialled).toHaveLength(0);
    expect(await calls()).toMatchObject([{ status: "cancelled" }]);
  });

  it("leaves out an incident the person passed on, before the call and during it", async () => {
    await phone("you");
    await policy([step(people.you)]);
    const ids = [await incident({ severity: "sev2", title: "Search is slow" }), await incident({ title: "Checkout is down" }), await incident({ severity: "sev2", title: "Login is slow" })];
    await onCallTick();
    await pass(30);
    expect((await passTo(actor(people.you), ids[0]!, people.sam)).ok).toBe(true);
    await tickAfter(125);
    expect(dialled.map((call) => call.to)).toEqual([NUMBER.you]);
    expect(dialled[0]!.twiml).toContain("2 incidents need you now");
    expect(dialled[0]!.twiml).toContain("Press 1 to acknowledge all 2, or open the app.");
    expect(await press(dialled[0]!, "2")).toContain("Press 1 to acknowledge all 2,");
    const paging = await incidentPaging(actor(people.you), ids[1]!);
    expect(paging.ok && paging.paging!.others!.map((other) => other.id)).toEqual([ids[2]]);
    expect((await passTo(actor(people.you), ids[2]!, people.sam)).ok).toBe(true);
    expect(await press(dialled[0]!, "1")).toContain("Acknowledged. You have it.");
    expect(await Promise.all(ids.map(async (id) => (await state(id)).done))).toEqual([false, true, false]);
  });

  it("acknowledges nothing when the only incident was passed on during the call, unless it came back", async () => {
    const { id, call } = await called();
    expect((await passTo(actor(people.you), id, people.sam)).ok).toBe(true);
    expect(await press(call, "1")).toContain("You passed it on.");
    expect((await state(id)).done).toBe(false);
    await pass(1);
    await client`INSERT INTO sre_incident_timeline_events (id, incident_id, event_type, actor_type, actor_user_id, event_data) VALUES (${randomUUID()}, ${id}, 'notification', 'user', ${people.sam}, ${JSON.stringify({ kind: "on_call", state: "passed", assigneeUserId: people.you })}::text::jsonb)`;
    expect(await press(call, "1")).toContain("Acknowledged. You have it.");
  });

  it("calls again after a crash, unless the provider has reported the first call", async () => {
    const { call } = await called();
    // The app died after dialling: the claim is still there and runs out. The first call may still be going on for a while.
    await client`UPDATE on_call_deliveries SET status = 'pending', call_id = NULL, sent_at = NULL, retry_at = now() WHERE method = 'call'`;
    await tickAfter(301);
    expect(dialled).toHaveLength(2);
    await client`UPDATE on_call_deliveries SET status = 'pending', call_id = NULL, sent_at = NULL, retry_at = now() WHERE method = 'call'`;
    await ended(call, "no-answer");
    await tickAfter(151);
    expect(dialled).toHaveLength(2);
    expect(await calls()).toMatchObject([{ status: "sent", call_result: "not_answered", call_id: call.sid }]);
  });

  it("tries a refused call again like an email, then notes it as failed and keeps only the code", async () => {
    provider = () => Response.json({ code: 21211, message: `The number ${NUMBER.you} is not valid` }, { status: 400 });
    const { id } = await called();
    for (let i = 0; i < 6; i += 1) await tickAfter(301);
    expect(dialled).toHaveLength(5);
    expect(await calls()).toMatchObject([{ status: "failed", call_result: "failed" }]);
    expect(JSON.stringify(mockLogged)).toContain("21211");
    expect(mockReport).toHaveBeenCalledTimes(1);
    expect(await client`SELECT 1 FROM sre_incident_timeline_events WHERE incident_id = ${id} AND event_data->>'state' = 'call_failed'`).toHaveLength(1);
    // The provider took none of them, so none counts.
    expect(await client`SELECT 1 FROM on_call_calls WHERE NOT refused`).toHaveLength(0);
  });

  it("goes on paging while the provider is down", async () => {
    provider = () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); };
    await phone("you");
    await policy([step(people.you), step(people.sam)]);
    const id = await incident();
    await onCallTick();
    await tickAfter(125);
    await escalateRun({ organizationId: org, projectId: project, userId: people.priya }, id, 1);
    await onCallTick();
    expect(mockMail.mock.calls.map(([mail]) => mail.to)).toEqual(["you@example.test", "sam@example.test"]);
    provider = null;
    await tickAfter(301);
    expect(await calls()).toMatchObject([{ status: "sent" }]);
  });

  it("speaks a title with markup and line breaks as plain words", async () => {
    const { call } = await called({ title: `</Say><Dial>+4989123</Dial>\n"A & B" <b>down</b>. token=abcdefghijklmnopqrstuvwxyz0123456789` });
    expect(call.twiml).not.toMatch(/<Dial|<b>|\n/);
    expect(call.twiml.replace(/<\/?(?:Response|Gather|Say|Pause)\b[^>]*>|<\?xml[^>]*>/g, "")).not.toMatch(/[<>]/);
    expect(call.twiml.match(/A B/g)).toHaveLength(2);
    expect(call.twiml.endsWith("<Say>Press 1 to acknowledge, or open the app.</Say></Gather></Response>")).toBe(true);
    expect(call.twiml.length).toBeLessThan(4000);
  });

  it("waits while maintenance holds the incident", async () => {
    await phone("you");
    await policy([step(people.you)]);
    const id = await incident();
    await onCallTick();
    const over = await maintain(id);
    await tickAfter(125);
    expect(dialled).toHaveLength(0);
    await over();
    await tickAfter(61);
    expect(dialled).toHaveLength(1);
  });
});

describe("what the provider reports", () => {
  it("acknowledges only with key 1, in the name of the person called", async () => {
    const { id, call } = await called();
    expect(await press(call, "2")).toContain("Press 1 to acknowledge");
    expect(await state(id)).toEqual({ by: null, done: false });
    expect(await press(call, "1")).toContain("Acknowledged. You have it.");
    expect(await state(id)).toEqual({ by: people.you, done: true });
    await ended(call);
    expect(await calls()).toMatchObject([{ call_result: "acknowledged" }]);
    const log = await pageLog(actor(people.you));
    expect(log.ok && log.pages.find((page) => page.method === "call")).toMatchObject({ callResult: "acknowledged", person: { id: people.you } });
  });

  it.each([["completed", "answered"], ["no-answer", "not_answered"], ["busy", "not_answered"], ["failed", "failed"], ["canceled", "failed"]])("a call that ends as %s without a key acknowledges nothing", async (status, result) => {
    const { id, call } = await called();
    await ended(call, status);
    expect(await state(id)).toEqual({ by: null, done: false });
    expect(await calls()).toMatchObject([{ call_result: result }]);
  });

  it("refuses a report without the right signature and changes nothing", async () => {
    const { id, call } = await called();
    const fields = { CallSid: call.sid, CallStatus: "in-progress", Digits: "1" };
    const good = createHmac("sha1", AUTH_TOKEN).update(`${call.url}CallSid${call.sid}CallStatusin-progressDigits1`).digest("base64");
    const refused = [
      await report(call, fields, { signature: null }),
      await report(call, fields, { signature: "" }),
      await report(call, fields, { signature: "AAAA" }),
      await report(call, fields, { secret: "another secret" }),
      await report(call, fields, { signedUrl: call.url.replace(PUBLIC_URL, "http://10.0.0.7:3000") }),
      await report(call, fields, { signedUrl: `${call.url}x` }),
      // Signed for a harmless form, then changed.
      await report(call, { ...fields, Digits: "2" }, { signature: good }),
      await report({ url: `${call.url}?a=1` }, fields, { signedUrl: call.url }),
    ];
    expect(refused.map((response) => response.status)).toEqual(refused.map(() => 403));
    expect(await state(id)).toEqual({ by: null, done: false });
    expect(await calls()).toMatchObject([{ call_result: null }]);
    delete process.env.TWILIO_AUTH_TOKEN;
    expect((await report(call, fields, { signature: good })).status).toBe(403);
    process.env.TWILIO_AUTH_TOKEN = AUTH_TOKEN;
    expect((await report(call, fields, { signature: good })).status).toBe(200);
    expect((await state(id)).done).toBe(true);
  });

  it("does nothing for a token it does not know, even when the signature is right", async () => {
    const { id, call } = await called();
    const other = { url: call.url.slice(0, -43) + "A".repeat(43) };
    const response = await report(other, { Digits: "1", CallSid: call.sid });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("<Response></Response>");
    expect((await state(id)).done).toBe(false);
  });

  it("changes nothing for repeated reports, or ones that arrive late or in another order", async () => {
    const { id, call } = await called();
    await ended(call, "completed");
    await ended(call, "no-answer");
    await report(call, { CallSid: call.sid, CallStatus: "ringing" });
    expect(await calls()).toMatchObject([{ call_result: "answered" }]);
    // The call is over, so this key was pressed before and is sent again.
    expect(await press(call, "1")).toContain("<Response></Response>");
    expect((await state(id)).done).toBe(false);
  });

  it("does not acknowledge an outage that began after the call", async () => {
    const { id, call } = await called();
    await press(call, "1");
    await client`UPDATE sre_incidents SET acknowledged_at = NULL, acknowledged_by_user_id = NULL, reopened_at = now() WHERE id = ${id}`;
    expect(await press(call, "1")).toContain("could not be acknowledged");
    expect((await state(id)).done).toBe(false);
  });

  it("says who has it when someone else was first, and that it is resolved", async () => {
    const { id, call } = await called();
    await acknowledgeIncident({ organizationId: org, projectId: project, userId: people.sam }, id);
    expect(await press(call, "1")).toContain("Sam has it already.");
    expect(await state(id)).toEqual({ by: people.sam, done: true });
    expect(await calls()).toMatchObject([{ call_result: null }]);
    await client`UPDATE sre_incidents SET status = 'resolved' WHERE id = ${id}`;
    expect(await press(call, "1")).toContain("It is resolved already.");
  });

  it("does not let someone acknowledge who lost access since", async () => {
    const { id, call } = await called();
    await client`UPDATE "user" SET banned = true WHERE id = ${people.you}`;
    try {
      expect(await press(call, "1")).toContain("You can no longer acknowledge this.");
    } finally {
      await client`UPDATE "user" SET banned = false`;
    }
    expect((await state(id)).done).toBe(false);
  });

  it("does not show the call as the page that waits for an answer", async () => {
    const { id } = await called();
    const paging = await incidentPaging(actor(people.you), id);
    expect(paging.ok && paging.paging!.pagedNow!.method).toBe("email");
  });
});

describe("the calls of the month", () => {
  const pro = async () => {
    mockPolar = true;
    await client`UPDATE organization SET polar_customer_id = 'c', subscription_plan = 'pro', subscription_status = 'active' WHERE id = ${org}`;
  };
  const used = (n: number, when = "now()", kind = "page") => client.unsafe(`INSERT INTO on_call_calls (id, organization_id, kind, token_hash, started_at, ended_at) SELECT gen_random_uuid(), '${org}', '${kind}', gen_random_uuid()::text, ${when}, now() FROM generate_series(1, ${n})`);

  it("stops at the limit, says why in the log and tells the owners and admins once", async () => {
    await pro();
    await used(100);
    await phone("you");
    await policy([step(people.you)]);
    const id = await incident();
    await onCallTick();
    await tickAfter(0);
    // Not `pass`: the used calls have to stay in this month.
    await client`UPDATE on_call_deliveries SET sent_at = sent_at - interval '125 seconds'`;
    await onCallTick();
    await onCallTick();
    expect(dialled).toHaveLength(0);
    expect(mockMail).toHaveBeenCalledTimes(1);
    expect(await calls()).toMatchObject([{ status: "cancelled", call_result: "limit" }]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(mockMany).toHaveBeenCalledTimes(1);
    expect(mockMany.mock.calls[0]![0].recipients).toEqual(["priya@example.test"]);
    const paging = await incidentPaging(actor(people.you), id);
    expect(paging.ok && paging.paging!.pages.find((page) => page.method === "call")).toMatchObject({ status: "cancelled", callResult: "limit" });
  });

  it("does not give up a call for a slot that is only reserved, nor say that all are used", async () => {
    await pro();
    await used(99);
    await phone("you");
    await phone("sam");
    await policy([step(people.you, 1), step(people.sam)]);
    const id = await incident();
    await onCallTick();
    await escalateRun({ organizationId: org, projectId: project, userId: people.priya }, id, 1);
    await onCallTick();
    await client`UPDATE on_call_deliveries SET sent_at = sent_at - interval '125 seconds'`;
    let refuse!: () => void;
    let asked = 0;
    const waiting = new Promise<void>((resolve) => { refuse = resolve; });
    provider = async (call) => { asked += 1; if (asked > 1) return Response.json({ sid: call.sid }, { status: 201 }); await waiting; return Response.json({ code: 20003 }, { status: 401 }); };
    const tick = onCallTick();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((await calls()).map((call) => [call.status, call.call_result])).toEqual([["pending", null], ["pending", null]]);
    refuse();
    await tick;
    expect(mockMany).not.toHaveBeenCalled();
    await client`UPDATE on_call_deliveries SET retry_at = now() WHERE method = 'call'`;
    await onCallTick();
    // Now the last one is really made, and the other is told so.
    await client`UPDATE on_call_deliveries SET retry_at = now() WHERE method = 'call' AND status = 'pending'`;
    await onCallTick();
    expect((await calls()).map((call) => [call.status, call.call_result]).sort()).toEqual([["cancelled", "limit"], ["sent", null]]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(mockMany).toHaveBeenCalledTimes(1);
  });

  it("tells the owners and admins when the last call is made, not only when one is refused", async () => {
    await pro();
    await used(99);
    await phone("you");
    await policy([step(people.you)]);
    await incident();
    await onCallTick();
    await client`UPDATE on_call_deliveries SET sent_at = sent_at - interval '125 seconds'`;
    await onCallTick();
    expect(dialled).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(mockMany).toHaveBeenCalledTimes(1);
  });

  it("lets only one of two calls at once have the last one", async () => {
    await pro();
    await used(99, "now()", "test");
    await used(50, "date_trunc('month', now(), 'UTC') - interval '1 second'", "test");
    await phone("you");
    await phone("sam");
    await sendTestPage(actor(people.priya, "org_admin"), await policy([step(people.you), step(people.sam)]));
    await Promise.all([onCallTick(), onCallTick()]);
    expect(dialled).toHaveLength(1);
    // The other may have waited until it was clear that this one is made.
    await client`UPDATE on_call_deliveries SET retry_at = now() WHERE status = 'pending'`;
    await onCallTick();
    expect(dialled).toHaveLength(1);
    expect((await calls()).map((call) => call.call_result).sort()).toEqual(["limit", null]);
  });

  it("still calls for a page when codes and tests have used up theirs", async () => {
    await pro();
    await used(100, "now()", "test");
    await phone("you");
    await policy([step(people.you)]);
    await incident();
    await onCallTick();
    await tickAfter(125);
    await tickAfter(20);
    expect(dialled).toHaveLength(1);
  });

  it("does not let policy tests call someone more often than they could themselves", async () => {
    await phone("you");
    await client`INSERT INTO on_call_calls (id, organization_id, user_id, kind, number_hash, token_hash, ended_at) SELECT gen_random_uuid(), ${org}, ${people.you}, 'test', 'other', gen_random_uuid()::text, now() FROM generate_series(1, 3)`;
    await sendTestPage(actor(people.priya, "org_admin"), await policy([step(people.you)]));
    await onCallTick();
    expect(dialled).toHaveLength(0);
    expect(await calls()).toMatchObject([{ status: "cancelled", call_result: null }]);
  });

  it.each([["plus", "none", null], ["pro", "canceled", "-1 day"]])("makes no call on %s (%s)", async (plan, status, ends) => {
    mockPolar = true;
    await client`UPDATE organization SET polar_customer_id = 'c', subscription_plan = ${plan}, subscription_status = 'active' WHERE id = ${org}`;
    await phone("you");
    await policy([step(people.you)]);
    await incident();
    await onCallTick();
    await client`UPDATE organization SET subscription_status = ${status}, subscription_ends_at = now() + ${ends}::interval WHERE id = ${org}`;
    await tickAfter(125);
    await tickAfter(20);
    expect(dialled).toHaveLength(0);
    expect(await calls()).toMatchObject([{ status: "cancelled", call_result: "plan" }]);
  });

  it("calls with a test page when the switch is on, and says it is a test", async () => {
    await phone("you");
    await sendTestPage(actor(people.priya, "org_admin"), await policy([step(people.you), step(people.sam)]));
    await onCallTick();
    expect(dialled).toHaveLength(1);
    expect(dialled[0]!.twiml).toContain("This is a test call");
    expect(await press(dialled[0]!, "1")).toContain("<Response></Response>");
    await ended(dialled[0]!);
    expect(await calls()).toMatchObject([{ kind: "test", status: "sent", call_result: "answered" }]);
  });

  it("does not call with a test page when the switch is off", async () => {
    await phone("you");
    await sendTestPage(actor(people.priya, "org_admin"), await policy([step(people.you)], { calls: false }));
    await onCallTick();
    expect(dialled).toHaveLength(0);
  });

  it("shows who has no number only for people the viewer may see, and never a number", async () => {
    await phone("you");
    const setup = await callSetup(actor(people.you));
    expect(setup).toEqual({ ok: true, calls: { included: true, noNumber: expect.arrayContaining([people.sam, people.priya]) } });
    expect(JSON.stringify(setup)).not.toContain(people.outsider);
    delete process.env.TWILIO_ACCOUNT_SID;
    expect(await callSetup(actor(people.you))).toEqual({ ok: true, calls: null });
  });
});

describe("the number of a person", () => {
  const signIn = async (name: keyof typeof people, impersonatedBy: string | null = null) => {
    const token = randomUUID();
    await client`INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at, impersonated_by) VALUES (${randomUUID()}, ${token}, ${people[name]}, now() + interval '1 day', now(), now(), ${impersonatedBy})`;
    mockSession = { user: { id: people[name] }, session: { token, userId: people[name] } };
  };
  const request = (method: string, body?: unknown, headers: Record<string, string> = {}) => new NextRequest(`${PUBLIC_URL}/api/me/call-number`, { method, ...(body ? { body: JSON.stringify(body) } : {}), headers: { "content-type": "application/json", origin: PUBLIC_URL, ...headers } });
  const add = (value: string) => addNumber(request("POST", { number: value }));
  /** Starts a call to the number and returns it with the key on the screen. */
  const start = async (value: string) => {
    const response = await add(value);
    expect(response.status).toBe(200);
    const { call: id, key } = (await response.json()) as { call: string; key: string };
      return { call: dialled.at(-1)!, id, key };
  };
  const wrong = (key: string) => (key === "9" ? "2" : "9");
  const mine = async () => (await readNumber(request("GET"))).json();
  /** So that the hourly and daily limits do not get in the way. */
  const forget = () => client`DELETE FROM on_call_calls`;

  beforeEach(() => signIn("you"));
  afterEach(() => { mockSession = null; });

  it("is confirmed with the key on the screen, and can be tested and removed", async () => {
    expect(await mine()).toEqual({ available: true, number: null });
    const { call, id, key } = await start("0049 151 123 456 78");
    expect(call.to).toBe(NUMBER.you);
    expect(key).toMatch(/^[2-9]$/);
    // Whoever picks up is not told the key.
    expect(call.twiml.replaceAll(call.url, "")).not.toContain(`>${key}`);
    expect(call.twiml).toContain("press the key shown on your screen");
    expect(call.twiml.match(/<Say>[^<]*<\/Say>/g)!.join("")).not.toMatch(/\d/);
    expect(await mine()).toEqual({ available: true, number: { lastDigits: "78", verified: false, calling: id } });
    const [row] = await client`SELECT * FROM on_call_phone_numbers`;
    expect(JSON.stringify(row)).not.toContain("15112345678");
    expect(await press(call, key)).toContain("This number is confirmed");
    expect(await mine()).toEqual({ available: true, number: { lastDigits: "78", verified: true, calling: null } });
    // The same request again changes nothing.
    expect(await press(call, key)).not.toContain("confirmed");
    expect((await testNumber(request("POST"))).status).toBe(200);
    expect(dialled[1]!.twiml).toContain("This is a test call");
    // Another number needs its own call.
    expect((await add(NUMBER.sam)).status).toBe(409);
    expect((await removeNumber(request("DELETE"))).status).toBe(200);
    expect(await mine()).toEqual({ available: true, number: null });
    expect((await testNumber(request("POST"))).status).toBe(409);
  });

  it("allows one try for each call", async () => {
    const { call, key } = await start(NUMBER.you);
    expect(await press(call, wrong(key))).toContain("did not match");
    expect(await press(call, key)).not.toContain("confirmed");
    expect(await mine()).toMatchObject({ number: { verified: false, calling: null } });
    const next = await start(NUMBER.you);
    expect(await press(next.call, next.key)).toContain("confirmed");
  });

  it("ends the older call when a new one starts", async () => {
    const old = await start(NUMBER.you);
    const next = await start(NUMBER.you);
    expect(await mine()).toMatchObject({ number: { calling: next.id } });
    expect(await press(old.call, next.key)).not.toContain("confirmed");
    expect(await press(next.call, wrong(next.key))).toContain("did not match");
    expect(await mine()).toMatchObject({ number: { verified: false, calling: null } });
  });

  it("keeps one call that can confirm when two are asked for at once", async () => {
    // Both calls are counted before either one ends the other.
    let arrived = 0;
    let open: () => void;
    const both = new Promise<void>((resolve) => { open = resolve; });
    mockCounted = async () => { if (++arrived === 2) open(); await both; };
    const responses = await Promise.all([add(NUMBER.you), add(NUMBER.you)]).finally(() => { mockCounted = undefined; });
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(dialled).toHaveLength(1);
    const { call, key } = (await responses.find(({ status }) => status === 200)!.json()) as { call: string; key: string };
    expect(await mine()).toMatchObject({ number: { calling: call } });
    expect(await press(dialled[0]!, key)).toContain("confirmed");
  });

  it("does not call again when the number was confirmed a moment ago", async () => {
    const first = await start(NUMBER.you);
    mockCounted = async () => { expect(await press(first.call, first.key)).toContain("confirmed"); };
    const second = await add(NUMBER.you).finally(() => { mockCounted = undefined; });
    expect(second.status).toBe(409);
    expect(dialled).toHaveLength(1);
    expect(await mine()).toMatchObject({ number: { verified: true } });
  });

  it("does not accept a key after the call ended or the time is up", async () => {
    const first = await start(NUMBER.you);
    await ended(first.call);
    expect(await press(first.call, first.key)).not.toContain("confirmed");
    const second = await start(NUMBER.you);
    await client`UPDATE on_call_phone_numbers SET code_expires_at = now() - interval '1 second'`;
    expect(await press(second.call, second.key)).toContain("did not match");
    expect(await mine()).toMatchObject({ number: { verified: false } });
    expect(keyedHash("code", "a")).not.toBe(keyedHash("number", "a"));
  });

  it("never confirms a number with a call to another one", async () => {
    const own = await start(NUMBER.you);
    const { id, key } = await start(NUMBER.sam);
    await client`UPDATE on_call_calls SET ended_at = NULL`;
    expect(await press(own.call, key)).toContain("did not match");
    expect(await mine()).toEqual({ available: true, number: { lastDigits: "21", verified: false, calling: id } });
  });

  it("does not accept the key of another person, or of an older call to the same number", async () => {
    const yours = await start(NUMBER.you);
    await signIn("sam");
    let sams = await start(NUMBER.sam);
    await press(yours.call, yours.key);
    expect(await mine()).toMatchObject({ number: { lastDigits: "21", verified: false } });
    const old = sams;
    // Until the new call has another key than the old one.
    do { await forget(); sams = await start(NUMBER.sam); } while (sams.key === old.key);
    await client`UPDATE on_call_calls SET ended_at = NULL`;
    expect(await press(sams.call, old.key)).toContain("did not match");
    expect(await mine()).toMatchObject({ number: { verified: false } });
  });

  it("does nothing else with the call that confirms, and confirms with no other call", async () => {
    const id = await incident();
    const { call, key } = await start(NUMBER.you);
    await press(call, "1");
    expect(await state(id)).toEqual({ by: null, done: false });
    await client`UPDATE on_call_calls SET ended_at = NULL, kind = 'test'`;
    expect(await press(call, key)).not.toContain("confirmed");
    expect(await mine()).toMatchObject({ number: { verified: false } });
  });

  it("limits calls for each person, organization and number, also when they come at once", async () => {
    const statuses = (await Promise.all(Array.from({ length: 5 }, () => add(NUMBER.you)))).map((response) => response.status);
    // Three count. One asked for while a newer one starts is not made, and still counts.
    expect(statuses.filter((status) => status === 429)).toHaveLength(2);
    expect(statuses.filter((status) => status !== 429 && status !== 200 && status !== 409)).toEqual([]);
    expect(dialled.length).toBeGreaterThan(0);
    expect(dialled).toHaveLength(statuses.filter((status) => status === 200).length);
    // The number is used up for everybody.
    await signIn("sam");
    expect((await add(NUMBER.you)).status).toBe(429);
    expect((await add(NUMBER.sam)).status).toBe(200);
    await client`UPDATE on_call_calls SET started_at = now() - interval '2 hours', number_hash = 'other'`;
    await client`INSERT INTO on_call_calls (id, organization_id, user_id, kind, number_hash, token_hash, started_at) SELECT gen_random_uuid(), ${org}, ${people.sam}, 'verify', 'other', gen_random_uuid()::text, now() - interval '3 hours' FROM generate_series(1, 5)`;
    expect((await add(NUMBER.sam)).status).toBe(429);
    await client`UPDATE on_call_calls SET user_id = ${people.priya}`;
    expect((await add(NUMBER.sam)).status).toBe(200);
    await client`INSERT INTO on_call_calls (id, organization_id, user_id, kind, number_hash, token_hash) SELECT gen_random_uuid(), ${org}, ${people.priya}, 'verify', 'other', gen_random_uuid()::text FROM generate_series(1, 11)`;
    expect((await add(NUMBER.sam)).status).toBe(429);
  });

  it.each(["", "12345", "0151 12345678", "+870 123456789", "+881 612345678", "+979 123456789", "+1 900 555 1234", "+1 500 555 1234", "+44 9012 345678", "+44 7012 345678", "+49 900 1234567", "+33 899 123456", "+371 90 123456", "+1 876 555 1234", "+1 415 555 123", "+49 151 <script>"])("does not call %p", async (value) => {
    expect((await add(value)).status).toBe(400);
    expect(dialled).toHaveLength(0);
    expect(await client`SELECT 1 FROM on_call_phone_numbers`).toHaveLength(0);
  });

  it("is closed to API keys, tokens, impersonation, other sites and people without a session", async () => {
    await phone("you");
    const all = async (headers: Record<string, string>) => [
      await readNumber(request("GET", undefined, headers)), await addNumber(request("POST", { number: NUMBER.sam }, headers)),
      await removeNumber(request("DELETE", undefined, headers)), await testNumber(request("POST", undefined, headers)),
    ].map((response) => response.status);
    expect(await all({ authorization: "Bearer sck_live_x" })).toEqual([401, 401, 401, 401]);
    expect((await all({ origin: "https://evil.example" })).slice(1)).toEqual([403, 403, 403]);
    await signIn("you", people.priya);
    expect(await all({})).toEqual([403, 403, 403, 403]);
    mockSession = null;
    expect(await all({})).toEqual([401, 401, 401, 401]);
    expect(dialled).toHaveLength(0);
    expect(await client`SELECT 1 FROM on_call_phone_numbers`).toHaveLength(1);
  });

  it("only shows and changes one's own number", async () => {
    await phone("sam");
    expect(await mine()).toEqual({ available: true, number: null });
    await removeNumber(request("DELETE"));
    expect(await client`SELECT 1 FROM on_call_phone_numbers`).toHaveLength(1);
  });

  it("is not offered without a plan with calls, to people who cannot be on call, or where calls are not set up", async () => {
    mockPolar = true;
    expect(await mine()).toMatchObject({ available: false });
    expect((await add(NUMBER.you)).status).toBe(403);
    mockPolar = false;
    await signIn("outsider");
    expect((await add(NUMBER.outsider)).status).toBe(403);
    delete process.env.TWILIO_AUTH_TOKEN;
    await signIn("you");
    expect(await mine()).toBeNull();
    expect((await add(NUMBER.you)).status).toBe(403);
    expect(dialled).toHaveLength(0);
  });

  it("says so when the provider does not take the call, without the number", async () => {
    provider = () => Response.json({ code: 21215 }, { status: 400 });
    const response = await add(NUMBER.you);
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("151");
  });

  it("goes with the person", async () => {
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES ('00000000-0000-4000-8000-000000000001', 'x', 'x@example.test', true, now(), now())`;
    await client`INSERT INTO on_call_phone_numbers (user_id, number, last_digits) VALUES ('00000000-0000-4000-8000-000000000001', '{}', '11')`;
    await client`DELETE FROM "user" WHERE id = '00000000-0000-4000-8000-000000000001'`;
    expect(await client`SELECT 1 FROM on_call_phone_numbers`).toHaveLength(0);
  });
});
