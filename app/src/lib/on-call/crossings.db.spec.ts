/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`). Paging together with maintenance windows, other apps and lost writes.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/utils/auth", () => ({ auth: {} }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/sentry-lazy", () => ({ reportProblem: jest.fn() }));
jest.mock("@/lib/queue", () => ({ getRedisConnection: jest.fn(async () => { throw new Error("no redis"); }), queueLogger: { error: jest.fn(), warn: jest.fn() } }));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkMaintenanceWriteRateLimit: jest.fn(async () => ({ allowed: true, remaining: 10 })) }));
jest.mock("@/lib/sre/incident-notifier", () => ({ notifyIncidentEvent: jest.fn().mockResolvedValue(true) }));
const mockSend = jest.fn();
jest.mock("./page-send", () => ({ sendDelivery: (...a: unknown[]) => mockSend(...a), ringAgain: jest.fn(), sendHandled: jest.fn() }));

import { advanceMaintenanceWindows, cancelMaintenanceWindow, createMaintenanceWindow, endMaintenanceWindow, extendMaintenanceWindow, updateMaintenanceWindow } from "@/lib/maintenance/windows";

import { escalateRun, onCallTick, passRun } from "./engine";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `crossings_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

const [org, project, monitor, otherMonitor] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const people = { you: randomUUID(), sam: randomUUID(), priya: randomUUID() };
const nameOf = (id: string | null) => Object.entries(people).find(([, value]) => value === id)?.[0] ?? id;
const actor = { userId: people.you, organizationId: org, orgPendingDeletion: false, project: { id: project, userRole: "project_admin" } };
const scope = { organizationId: org, projectId: project, userId: people.you };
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
  mockDatabase = drizzle(client, { schema });
  await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, 'o', ${org}, now())`;
  await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${project}, ${org}, 'p', ${project})`;
  for (const [name, id] of Object.entries(people)) {
    const admin = name === "you";
    await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${id}, ${name}, ${`${name}@example.test`}, true, now(), now())`;
    await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${org}, ${id}, ${admin ? "org_owner" : "project_editor"}, now())`;
    await client`INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (${randomUUID()}, ${project}, ${id}, ${admin ? "project_admin" : "project_editor"}, now())`;
  }
  for (const id of [monitor, otherMonitor]) await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target, frequency_minutes, status) VALUES (${id}, ${org}, ${project}, 'm', 'http_request', 'https://example.test', 5, 'down')`;
}, 120_000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

beforeEach(async () => {
  mockSend.mockReset().mockResolvedValue("sent");
  for (const table of ["on_call_deliveries", "on_call_runs", "sre_incidents", "notification_policies", "escalation_policies", "on_call_schedules", "maintenance_windows", "sre_alert_events"]) await client.unsafe(`DELETE FROM ${table}`);
});

type Step = { targetType: "user" | "schedule"; targetId: string; waitMinutes: number; next?: true };
const user = (id: string): Step => ({ targetType: "user", targetId: id, waitMinutes: 5 });
async function policy(steps: Step[], repeats = 0) {
  const id = randomUUID();
  await client`INSERT INTO escalation_policies (id, organization_id, project_id, name, steps, repeat_count) VALUES (${id}, ${org}, ${project}, ${id}, ${JSON.stringify(steps)}::text::jsonb, ${repeats})`;
  await client`INSERT INTO notification_policies (id, organization_id, project_id, escalation_policy_id, escalation_policy_since) VALUES (${randomUUID()}, ${org}, ${project}, ${id}, now() - interval '1 hour')`;
}
/** An incident that `monitor` opened. */
async function outage() {
  const [id, event] = [randomUUID(), randomUUID()];
  number += 1;
  await client`INSERT INTO sre_incidents (id, incident_number, organization_id, project_id, title, severity, status, created_at) VALUES (${id}, ${number}, ${org}, ${project}, 't', 'sev1', 'triggered', now() - interval '1 second')`;
  await client`INSERT INTO sre_alert_events (id, organization_id, project_id, source_type, source_id, severity, title, status, dedup_key, fingerprint_hash, fired_at) VALUES (${event}, ${org}, ${project}, 'monitor', ${monitor}, 'sev1', 't', 'firing', ${event}, ${event}, now())`;
  await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role) VALUES (${randomUUID()}, ${id}, ${event}, 'trigger')`;
  return id;
}
const log = async (id: string) =>
  (await client`SELECT d.position, d.user_id, d.kind, d.status FROM on_call_deliveries d JOIN on_call_runs r ON r.id = d.run_id WHERE r.incident_id = ${id} ORDER BY d.created_at, d.id`)
    .map((d) => `${d.kind}:${d.position}:${nameOf(d.user_id)}:${d.status}`);
const run = async (id: string) => (await client`SELECT * FROM on_call_runs WHERE incident_id = ${id}`)[0];
const retryNow = () => client`UPDATE on_call_deliveries SET retry_at = now() - interval '1 second' WHERE status = 'pending'`;
/** The wait of the step is over, then the timer runs. */
async function next() {
  await client`UPDATE on_call_runs SET next_step_at = now() - interval '1 second' WHERE status = 'paging'`;
  await retryNow();
  await onCallTick();
}

describe("maintenance that changes during an outage", () => {
  // The day there is often another one than in UTC.
  const timezone = "Pacific/Kiritimati";
  /** The date and time in the window's zone, this many minutes from now. */
  const local = (minutes: number) => {
    const text = new Date(Math.floor(Date.now() / 60_000 + minutes) * 60_000).toLocaleString("sv-SE", { timeZone: timezone });
    return { startsOn: text.slice(0, 10), localStartTime: text.slice(11, 16) };
  };
  const window = async (startsIn: number, recurrence: "once" | "daily" = "once") => {
    const result = await createMaintenanceWindow(actor, { title: "Deploy", scope: "monitors", targets: { monitorIds: [monitor] }, recurrence, timezone, durationMinutes: 60, ...local(startsIn) }, "ui");
    if (!result.ok) throw new Error(result.error);
    return result.window.id;
  };
  const ok = (result: { ok: boolean }) => expect(result).toMatchObject({ ok: true });

  it("holds the next step once the window is moved to now, also after it is extended, and pages when it ends early", async () => {
    await policy([user(people.sam), user(people.priya)]);
    const id = await window(180);
    const incident = await outage();
    await onCallTick();
    expect(await log(incident)).toEqual(["page:0:sam:sent"]);
    ok(await updateMaintenanceWindow(actor, id, local(0)));
    await next();
    ok(await extendMaintenanceWindow(actor, id, { byMinutes: 30 }));
    await next();
    expect(await log(incident)).toEqual(["page:0:sam:sent"]);
    expect(await run(incident)).toMatchObject({ status: "paging", position: 1 });
    ok(await endMaintenanceWindow(actor, id));
    await next();
    expect(await log(incident)).toEqual(["page:0:sam:sent", "page:1:priya:sent"]);
  });

  it("holds each time the series comes back, and pages in between and after it", async () => {
    await policy([user(people.sam), user(people.priya)]);
    const id = await window(0, "daily");
    const incident = await outage();
    await onCallTick();
    expect(await log(incident)).toEqual([]);
    ok(await endMaintenanceWindow(actor, id));
    await next();
    expect(await log(incident)).toEqual(["page:0:sam:sent"]);
    // A day later for the window only.
    await client`UPDATE maintenance_windows SET occurrence_starts_at = occurrence_starts_at - interval '1 day', occurrence_ends_at = occurrence_ends_at - interval '1 day'`;
    await next();
    expect(await log(incident)).toEqual(["page:0:sam:sent"]);
    // It runs out, and the timer that moves the series on is late.
    await client`UPDATE maintenance_windows SET occurrence_starts_at = occurrence_starts_at - interval '90 minutes', occurrence_ends_at = occurrence_ends_at - interval '90 minutes', local_start_time = ${local(-90).localStartTime}`;
    await next();
    expect(await log(incident)).toEqual(["page:0:sam:sent", "page:1:priya:sent"]);
    await advanceMaintenanceWindows();
    await next();
    expect(await log(incident)).toEqual(["page:0:sam:sent", "page:1:priya:sent", "fallback:2:you:sent"]);
  });

  it.each([
    ["the series is cancelled", (id: string) => cancelMaintenanceWindow(actor, id)],
    ["the window is moved to another monitor", (id: string) => updateMaintenanceWindow(actor, id, { scope: "monitors", targets: { monitorIds: [otherMonitor] } })],
  ])("pages at once after %s", async (_, change) => {
    await policy([user(people.sam)]);
    const id = await window(0, "daily");
    const incident = await outage();
    await onCallTick();
    expect(await log(incident)).toEqual([]);
    ok(await change(id));
    await next();
    expect(await log(incident)).toEqual(["page:0:sam:sent"]);
  });
});

describe("several apps and lost writes", () => {
  const tickAll = () => Promise.all(Array.from({ length: 4 }, () => onCallTick()));

  it("takes every step once with four apps, people who escalate together and a page passed on", async () => {
    mockSend.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve("sent"), 20)));
    await policy([user(people.sam), user(people.priya)], 2);
    const incidents = [await outage(), await outage(), await outage()];
    await tickAll();
    for (let position = 1; position < 6; position += 1) {
      await Promise.all(incidents.map(async (id) => {
        const moved = await Promise.all([escalateRun(scope, id, position), escalateRun(scope, id, position), onCallTick(), onCallTick()]);
        expect(moved.filter((one) => one === true)).toHaveLength(1);
      }));
      await tickAll();
      for (const id of incidents) expect(await run(id)).toMatchObject({ status: "paging", position: position + 1 });
      if (position === 3) expect(await Promise.all(incidents.flatMap((id) => [passRun(scope, id, people.you), passRun(scope, id, people.you)]))).toEqual(expect.arrayContaining([true, "already"]));
    }
    await client`UPDATE on_call_runs SET next_step_at = now() - interval '1 second'`;
    await tickAll();
    const pages = ["sam", "priya", "sam", "priya", "sam", "priya"].map((name, position) => `page:${position}:${name}:sent`);
    for (const id of incidents) expect((await log(id)).filter((row) => row.startsWith("page")).sort()).toEqual([...pages, "page:3:you:sent"].sort());
    expect((await Promise.all(incidents.map(run))).map((one) => one!.status)).toEqual(["exhausted", "exhausted", "exhausted"]);
  });

  it("pages everyone in order whichever write is lost", async () => {
    await client`CREATE SEQUENCE writes`;
    await client`CREATE TABLE lost_write (n bigint)`;
    // A sequence does not go back with the transaction, so each write is lost once.
    await client`CREATE FUNCTION lose_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF nextval('writes') = (SELECT n FROM lost_write) THEN RAISE EXCEPTION 'connection lost'; END IF; RETURN NEW; END $$`;
    for (const table of ["on_call_deliveries", "on_call_runs", "sre_incident_timeline_events"]) await client.unsafe(`CREATE TRIGGER lose_write BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION lose_write()`);
    let lost = 0;
    try {
      for (let n = 1, total = 2; n < total; n += 1) {
        for (const table of ["on_call_deliveries", "on_call_runs", "sre_incidents", "notification_policies", "escalation_policies", "lost_write"]) await client.unsafe(`DELETE FROM ${table}`);
        await policy([user(people.sam), user(people.priya)]);
        const id = await outage();
        await client`SELECT setval('writes', 1, false)`;
        await client`INSERT INTO lost_write VALUES (${n})`;
        for (let step = 0; step < 3; step += 1) {
          // The lost write makes a tick fail; the next ones catch up before the wait is over.
          for (let i = 0; i < 3; i += 1) {
            await onCallTick().catch(() => { lost += 1; });
            await client`UPDATE on_call_deliveries SET retry_at = now() - interval '1 second' WHERE status = 'pending'`.catch(() => {});
          }
          if (step < 2) await client`UPDATE on_call_runs SET next_step_at = now() - interval '1 second' WHERE status = 'paging'`.catch(() => {});
        }
        for (let i = 0; i < 2; i += 1) { await client`UPDATE on_call_runs SET next_step_at = now() - interval '1 second' WHERE status = 'paging'`; await onCallTick(); }
        expect([n, ...(await log(id))]).toEqual([n, "page:0:sam:sent", "page:1:priya:sent", "fallback:2:you:sent"]);
        total = Number((await client`SELECT last_value FROM writes`)[0]!.last_value);
      }
    } finally {
      for (const table of ["on_call_deliveries", "on_call_runs", "sre_incident_timeline_events"]) await client.unsafe(`DROP TRIGGER lose_write ON ${table}`);
    }
    expect(lost).toBeGreaterThan(5);
  }, 120_000);
});
