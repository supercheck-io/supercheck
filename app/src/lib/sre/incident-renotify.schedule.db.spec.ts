/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

let mockDatabase: ReturnType<typeof drizzle>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
// The per-org cap is never reached here (covered in incident-renotify.spec.ts).
jest.mock("@/lib/queue", () => ({ getRedisConnection: jest.fn(async () => ({ get: async () => null, incr: async () => 1, expire: async () => 1 })), queueLogger: { error: jest.fn(), warn: jest.fn() } }));
const notifyIncidentEvent = jest.fn();
jest.mock("@/lib/sre/incident-notifier", () => ({ notifyIncidentEvent: (...a: unknown[]) => notifyIncidentEvent(...a) }));
// Stored configs here are plain JSON; the real envelope decryption is covered in crypto.spec.ts.
jest.mock("@/lib/notification-providers/crypto", () => ({ decryptNotificationProviderConfig: (config: unknown) => config }));
// Lets a test hold chosen incidents; everything else uses the real maintenance query.
const mockHeldIds = new Set<string>();
jest.mock("./incident-maintenance", () => {
  const actual = jest.requireActual("./incident-maintenance");
  return { incidentHeldForMaintenance: (id: string, at: Date) => (mockHeldIds.has(id) ? Promise.resolve(true) : actual.incidentHeldForMaintenance(id, at)) };
});
const isAssignableUser = jest.fn();
jest.mock("./incident-lifecycle", () => ({ ...jest.requireActual("./incident-lifecycle"), isAssignableUser: (...a: unknown[]) => isAssignableUser(...a) }));

import { renotifyUnacknowledgedIncidents, resetHeldIncidentsForTest } from "./incident-renotify";
import { saveNotificationPolicy } from "./notification-policy";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `renotify_sched_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const org = randomUUID();
const project = randomUUID();
const otherOrg = randomUUID();
const otherProject = randomUUID();
const T0 = new Date(Date.now() - 24 * 60 * 60_000);
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
let number = 1;

async function incident(options: { project?: string; org?: string; openedAt?: Date; reminded?: { count: number; at: Date | null } } = {}) {
  const id = randomUUID();
  await client`INSERT INTO sre_incidents (incident_number, id, organization_id, project_id, title, severity, status, created_at, renotify_count, renotified_at)
    VALUES (${number++}, ${id}, ${options.org ?? org}, ${options.project ?? project}, 't', 'sev2', 'triggered', ${(options.openedAt ?? T0).toISOString()},
      ${options.reminded?.count ?? 0}, ${options.reminded?.at?.toISOString() ?? null})`;
  return id;
}

async function policy(values: { first?: number | null; repeat?: number | null; max?: number; escalate?: number | null; channel?: string | null; user?: string | null }, target = project, targetOrg = org) {
  await client`DELETE FROM notification_policies WHERE project_id = ${target}`;
  await client`INSERT INTO notification_policies (organization_id, project_id, renotify_unacked_minutes, renotify_repeat_minutes, renotify_max, escalate_after_minutes, escalate_channel_id, escalate_user_id)
    VALUES (${targetOrg}, ${target}, ${values.first ?? null}, ${values.repeat ?? null}, ${values.max ?? 3}, ${values.escalate ?? null}, ${values.channel ?? null}, ${values.user ?? null})`;
}

const row = async (id: string) => (await client`SELECT renotify_count, renotified_at, escalated_at, renotify_stopped_at FROM sre_incidents WHERE id = ${id}`)[0];
const sends = (event: string) => notifyIncidentEvent.mock.calls.filter(([input]) => (input as { event: string }).event === event);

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
  // Fixtures skip foreign keys; set per connection, since the pool (two concurrent ticks) uses several.
  client = postgres(url.toString(), { max: 4, onnotice: () => {}, connection: { session_replication_role: "replica" } });
  mockDatabase = drizzle(client);
  for (const [o, p] of [[org, project], [otherOrg, otherProject]]) {
    await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${o}, 'o', ${o}, ${new Date().toISOString()})`;
    await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${p}, ${o}, 'p', ${p})`;
  }
});

beforeEach(async () => {
  await client`DELETE FROM sre_incident_timeline_events`;
  await client`DELETE FROM sre_incidents`;
  await client`DELETE FROM notification_providers`;
  await client`UPDATE organization SET deletion_requested_at = NULL`;
  mockHeldIds.clear();
  resetHeldIncidentsForTest();
  notifyIncidentEvent.mockReset().mockResolvedValue(true);
  isAssignableUser.mockReset().mockResolvedValue(true);
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

it("A1: with N=15, M=60, K=3 reminds at 15, 75 and 135 minutes, then stops", async () => {
  await policy({ first: 15, repeat: 60, max: 3 });
  const id = await incident();
  const tick = async (minute: number) => renotifyUnacknowledgedIncidents(at(minute));
  expect(await tick(14)).toBe(0);
  expect(await tick(15)).toBe(1);
  expect(await tick(16)).toBe(0);
  expect(await tick(74)).toBe(0);
  expect(await tick(75)).toBe(1);
  expect(await tick(135)).toBe(1);
  expect(await tick(400)).toBe(0);
  expect((await row(id)).renotify_count).toBe(3);
  // Each reminder has its own number and dedupe window.
  expect(sends("unacknowledged").map(([input]) => input)).toEqual([
    expect.objectContaining({ reminder: { n: 1, of: 3 }, dedupeDiscriminator: `renotify:${at(15).getTime()}` }),
    expect.objectContaining({ reminder: { n: 2, of: 3 }, dedupeDiscriminator: `renotify:${at(75).getTime()}` }),
    expect.objectContaining({ reminder: { n: 3, of: 3 }, dedupeDiscriminator: `renotify:${at(135).getTime()}` }),
  ]);
});

it("A1: an incident reminded before the migration (backfilled count 1) or claimed by an old replica is not reminded twice", async () => {
  await policy({ first: 15, repeat: null });
  const backfilled = await incident({ reminded: { count: 1, at: at(15) } });
  // An old replica sets renotified_at only.
  const oldReplica = await incident({ reminded: { count: 0, at: at(15) } });
  expect(await renotifyUnacknowledgedIncidents(at(200))).toBe(0);
  expect((await row(backfilled)).renotify_count).toBe(1);
  expect((await row(oldReplica)).renotify_count).toBe(0);
});

it("A2: without a repeat interval it reminds exactly once", async () => {
  await policy({ first: 15, repeat: null, max: 5 });
  const id = await incident();
  expect(await renotifyUnacknowledgedIncidents(at(15))).toBe(1);
  expect(await renotifyUnacknowledgedIncidents(at(300))).toBe(0);
  expect((await row(id)).renotify_count).toBe(1);
  // Labelled "1 of 1", not the stored default max.
  expect(sends("unacknowledged")[0][0]).toEqual(expect.objectContaining({ reminder: { n: 1, of: 1 } }));
});

it("rollout: an incident reopened by an older replica (count kept, renotified_at cleared) is reminded again from 1", async () => {
  await policy({ first: 15, repeat: 60, max: 3 });
  const id = await incident({ reminded: { count: 3, at: null } });
  expect(await renotifyUnacknowledgedIncidents(at(15))).toBe(1);
  expect((await row(id)).renotify_count).toBe(1);
  expect(await renotifyUnacknowledgedIncidents(at(75))).toBe(1);
  expect((await row(id)).renotify_count).toBe(2);
});

it("rollout: a first reminder sent by an older replica (no count) still gets its repeats", async () => {
  await policy({ first: 15, repeat: 60, max: 3 });
  const id = await incident({ reminded: { count: 0, at: at(15) } });
  expect(await renotifyUnacknowledgedIncidents(at(75))).toBe(1);
  expect((await row(id)).renotify_count).toBe(2);
});

it("held claims do not use the tick's budget: 60 held incidents cannot starve another org's reminder or an escalation", async () => {
  const otherChannel = randomUUID();
  await client`INSERT INTO notification_providers (id, organization_id, project_id, name, type, config, is_enabled) VALUES (${otherChannel}, ${otherOrg}, ${otherProject}, 'ops', 'slack', ${JSON.stringify({ webhookUrl: "https://hooks.slack.com/x" })}::jsonb, true)`;
  await policy({ first: 15 });
  await policy({ first: 15, escalate: 15, channel: otherChannel }, otherProject, otherOrg);
  for (let i = 0; i < 60; i++) mockHeldIds.add(await incident({ openedAt: at(-60) }));
  const other = await incident({ org: otherOrg, project: otherProject });
  expect(await renotifyUnacknowledgedIncidents(at(30))).toBe(2);
  expect(sends("unacknowledged").map(([input]) => (input as { incidentId: string }).incidentId)).toEqual([other]);
  expect(sends("escalated")).toEqual([[expect.objectContaining({ incidentId: other })]]);
});

it("A3: acknowledge, resolve and a lowered severity stop further reminders", async () => {
  await policy({ first: 15, repeat: 60, max: 3 });
  const [acked, resolved, stopped] = [await incident(), await incident(), await incident()];
  expect(await renotifyUnacknowledgedIncidents(at(15))).toBe(3);
  await client`UPDATE sre_incidents SET acknowledged_at = ${at(20).toISOString()} WHERE id = ${acked}`;
  await client`UPDATE sre_incidents SET status = 'resolved' WHERE id = ${resolved}`;
  await client`UPDATE sre_incidents SET renotify_stopped_at = ${at(20).toISOString()} WHERE id = ${stopped}`;
  expect(await renotifyUnacknowledgedIncidents(at(75))).toBe(0);
});

it("A5: two concurrent ticks claim each reminder once", async () => {
  await policy({ first: 15 });
  const created = await Promise.all(Array.from({ length: 8 }, () => incident()));
  notifyIncidentEvent.mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return true;
  });
  const [a, b] = await Promise.all([renotifyUnacknowledgedIncidents(at(20)), renotifyUnacknowledgedIncidents(at(20))]);
  expect(a + b).toBe(8);
  const ids = sends("unacknowledged").map(([input]) => (input as { incidentId: string }).incidentId);
  expect(new Set(ids).size).toBe(8);
  expect(ids).toHaveLength(8);
  expect(created.every((id) => ids.includes(id))).toBe(true);
});

it("A6: a failed send gives the reminder back to its previous count and time", async () => {
  await policy({ first: 15, repeat: 60, max: 3 });
  const id = await incident();
  await renotifyUnacknowledgedIncidents(at(15));
  const before = await row(id);
  notifyIncidentEvent.mockResolvedValueOnce(false);
  const stats = { failed: 0 };
  expect(await renotifyUnacknowledgedIncidents(at(75), stats)).toBe(1);
  expect(stats.failed).toBe(1);
  const after = await row(id);
  expect(after.renotify_count).toBe(1);
  expect(new Date(after.renotified_at).getTime()).toBe(new Date(before.renotified_at).getTime());
  // Not before its 2-minute backoff, then retried.
  expect(await renotifyUnacknowledgedIncidents(at(76))).toBe(0);
  expect(await renotifyUnacknowledgedIncidents(at(77))).toBe(1);
  expect((await row(id)).renotify_count).toBe(2);
});

it("A6: a reopen during the send is not overwritten by the release", async () => {
  await policy({ first: 15 });
  const id = await incident();
  notifyIncidentEvent.mockImplementationOnce(async () => {
    await client`UPDATE sre_incidents SET renotify_count = 0, renotified_at = NULL, renotify_failures = 0, renotify_retry_at = NULL, reopened_at = ${at(18).toISOString()} WHERE id = ${id}`;
    return false;
  });
  await renotifyUnacknowledgedIncidents(at(20));
  const after = await row(id);
  expect(after.renotify_count).toBe(0);
  expect(after.renotified_at).toBeNull();
  // The failure belongs to the closed period: the new one is not held back by its backoff.
  expect(await renotifyUnacknowledgedIncidents(at(33))).toBe(1);
});

it("skips incidents of organizations pending deletion", async () => {
  await policy({ first: 15, escalate: 15, user: randomUUID() });
  await incident();
  await client`UPDATE organization SET deletion_requested_at = now() WHERE id = ${org}`;
  expect(await renotifyUnacknowledgedIncidents(at(60))).toBe(0);
  expect(notifyIncidentEvent).not.toHaveBeenCalled();
});

it.each([{ first: 15 }, { escalate: 15, user: "00000000-0000-4000-8000-000000000009" }])("sends nothing for a deleted project, and starts again once it is restored: %j", async (values) => {
  await policy(values);
  await incident();
  await client`UPDATE projects SET status = 'deleted' WHERE id = ${project}`;
  try {
    expect(await renotifyUnacknowledgedIncidents(at(60))).toBe(0);
  } finally {
    await client`UPDATE projects SET status = 'active' WHERE id = ${project}`;
  }
  expect(await renotifyUnacknowledgedIncidents(at(60))).toBe(1);
});

it("A7: a scheduled maintenance holds the send without using a reminder", async () => {
  await policy({ first: 15 });
  const id = await incident();
  const [monitor, component, statusPage, maintenanceId, alertEvent] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target, status) VALUES (${monitor}, ${org}, ${project}, 'M', 'http_request', 'https://example.com', 'down')`;
  await client`INSERT INTO sre_alert_events (id, organization_id, project_id, fingerprint_hash, source_type, source_id, title, fired_at)
    VALUES (${alertEvent}, ${org}, ${project}, ${randomUUID().replaceAll("-", "")}, 'monitor', ${monitor}, 'down', ${T0.toISOString()})`;
  // Ids come from the app (uuidv7 in drizzle), so these tables have no database default.
  await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role, alert_title, alert_severity, alert_fired_at)
    VALUES (${randomUUID()}, ${id}, ${alertEvent}, 'trigger', 'down', 'sev2', ${T0.toISOString()})`;
  await client`INSERT INTO status_page_component_monitors (component_id, monitor_id) VALUES (${component}, ${monitor})`;
  await client`INSERT INTO incidents (id, status_page_id, name, status, impact, scheduled_for, scheduled_until)
    VALUES (${maintenanceId}, ${statusPage}, 'm', 'scheduled', 'none', ${at(0).toISOString()}, ${at(60).toISOString()})`;
  await client`INSERT INTO incident_components (id, incident_id, component_id, old_status, new_status) VALUES (${randomUUID()}, ${maintenanceId}, ${component}, 'operational', 'under_maintenance')`;

  // Held: nothing sent, nothing counted, no reminder used.
  expect(await renotifyUnacknowledgedIncidents(at(20))).toBe(0);
  expect(notifyIncidentEvent).not.toHaveBeenCalled();
  expect((await row(id)).renotify_count).toBe(0);
  // After the window the reminder goes out.
  expect(await renotifyUnacknowledgedIncidents(at(61))).toBe(1);
  expect(sends("unacknowledged")).toHaveLength(1);
  expect((await row(id)).renotify_count).toBe(1);
});

describe("A9: escalation", () => {
  it("escalates once to the channel after E minutes and stops on acknowledge", async () => {
    const channel = randomUUID();
    await client`INSERT INTO notification_providers (id, organization_id, project_id, name, type, config, is_enabled) VALUES (${channel}, ${org}, ${project}, 'ops', 'slack', ${JSON.stringify({ webhookUrl: "https://hooks.slack.com/x" })}::jsonb, true)`;
    await policy({ escalate: 30, channel });
    const [id, acked] = [await incident(), await incident()];
    await client`UPDATE sre_incidents SET acknowledged_at = ${at(5).toISOString()} WHERE id = ${acked}`;
    expect(await renotifyUnacknowledgedIncidents(at(29))).toBe(0);
    expect(await renotifyUnacknowledgedIncidents(at(30))).toBe(1);
    expect(sends("escalated")).toEqual([[expect.objectContaining({ incidentId: id, targets: { providerIds: [channel] } })]]);
    expect(await renotifyUnacknowledgedIncidents(at(120))).toBe(0);
    expect((await row(acked)).escalated_at).toBeNull();
  });

  it("emails a member target, re-checked at send time; a removed member is terminal and noted once", async () => {
    const member = randomUUID();
    await policy({ escalate: 30, user: member });
    const [kept, removed] = [await incident(), await incident()];
    isAssignableUser.mockImplementation(async () => true);
    await renotifyUnacknowledgedIncidents(at(30));
    expect(sends("escalated")).toHaveLength(2);
    expect(sends("escalated")[0][0]).toEqual(expect.objectContaining({ targets: { userIds: [member] } }));

    notifyIncidentEvent.mockClear();
    const late = await incident({ openedAt: at(10) });
    isAssignableUser.mockResolvedValue(false);
    // A removed target is terminal: noted, not sent, so no send attempt is counted.
    expect(await renotifyUnacknowledgedIncidents(at(41))).toBe(0);
    expect(notifyIncidentEvent).not.toHaveBeenCalled();
    const events = await client`SELECT event_data FROM sre_incident_timeline_events WHERE incident_id = ${late}`;
    expect(events).toEqual([{ event_data: expect.objectContaining({ kind: "escalation", reached: 0 }) }]);
    expect((await row(late)).escalated_at).not.toBeNull();
    expect(await renotifyUnacknowledgedIncidents(at(90))).toBe(0);
    expect([kept, removed]).toHaveLength(2);
  });

  it("does not escalate to a deleted channel, a paging preset, or a channel of another project", async () => {
    const preset = randomUUID();
    const foreign = randomUUID();
    await client`INSERT INTO notification_providers (id, organization_id, project_id, name, type, config, is_enabled) VALUES (${preset}, ${org}, ${project}, 'pd', 'webhook', ${JSON.stringify({ url: "https://events.pagerduty.com/v2/enqueue", preset: "pagerduty" })}::jsonb, true)`;
    await client`INSERT INTO notification_providers (id, organization_id, project_id, name, type, config, is_enabled) VALUES (${foreign}, ${otherOrg}, ${otherProject}, 'x', 'slack', ${JSON.stringify({ webhookUrl: "https://hooks.slack.com/x" })}::jsonb, true)`;
    for (const target of [preset, foreign, null]) {
      await client`DELETE FROM sre_incident_timeline_events`;
      await client`DELETE FROM sre_incidents`;
      await policy({ escalate: 30, channel: target });
      const id = await incident();
      expect(await renotifyUnacknowledgedIncidents(at(30))).toBe(0);
      expect(notifyIncidentEvent).not.toHaveBeenCalled();
      const events = await client`SELECT event_data FROM sre_incident_timeline_events WHERE incident_id = ${id}`;
      expect(events).toEqual([{ event_data: expect.objectContaining({ kind: "escalation", reached: 0 }) }]);
    }
  });

  it("a transient send failure releases the escalation for a later tick", async () => {
    const channel = randomUUID();
    await client`INSERT INTO notification_providers (id, organization_id, project_id, name, type, config, is_enabled) VALUES (${channel}, ${org}, ${project}, 'ops', 'slack', ${JSON.stringify({ webhookUrl: "https://hooks.slack.com/x" })}::jsonb, true)`;
    await policy({ escalate: 30, channel });
    const id = await incident();
    notifyIncidentEvent.mockResolvedValueOnce(false);
    await renotifyUnacknowledgedIncidents(at(30));
    expect((await row(id)).escalated_at).toBeNull();
    // Waits out the 2-minute backoff.
    await renotifyUnacknowledgedIncidents(at(31));
    expect((await row(id)).escalated_at).toBeNull();
    await renotifyUnacknowledgedIncidents(at(32));
    expect((await row(id)).escalated_at).not.toBeNull();
    expect(sends("escalated")).toHaveLength(2);
  });
});

describe("checks that are switched off", () => {
  async function check(kind: "monitor" | "job", incidentId: string, role = "trigger") {
    const id = randomUUID();
    if (kind === "monitor") await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target, status) VALUES (${id}, ${org}, ${project}, 'M', 'http_request', 'https://example.com', 'down')`;
    else await client`INSERT INTO jobs (id, organization_id, project_id, name) VALUES (${id}, ${org}, ${project}, 'J')`;
    await linkAlert(incidentId, kind, id, role);
    return id;
  }
  async function linkAlert(incidentId: string, sourceType: string, sourceId: string | null, role = "trigger") {
    const alertId = randomUUID();
    await client`INSERT INTO sre_alert_events (id, organization_id, project_id, fingerprint_hash, source_type, source_id, title, fired_at) VALUES (${alertId}, ${org}, ${project}, ${alertId}, ${sourceType}, ${sourceId}, 'down', ${T0.toISOString()})`;
    await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role) VALUES (${randomUUID()}, ${incidentId}, ${alertId}, ${role})`;
  }
  const remindAndEscalate = async () => policy({ first: 15, repeat: 60, max: 3, escalate: 15, user: randomUUID() });

  it.each([
    ["paused", "monitor", "status = 'paused'", "status = 'down'"],
    ["disabled", "monitor", "enabled = false", "enabled = true"],
    ["being deleted", "monitor", "deleting_at = now()", "deleting_at = NULL"],
    ["being deleted", "job", "deleting_at = now()", "deleting_at = NULL"],
  ] as const)("waits while its only check is %s (%s), and goes on once it is active again", async (_name, kind, off, on) => {
    await remindAndEscalate();
    const id = await incident();
    const checkId = await check(kind, id);
    await client.unsafe(`UPDATE ${kind}s SET ${off} WHERE id = '${checkId}'`);
    expect(await renotifyUnacknowledgedIncidents(at(15))).toBe(0);
    expect(await row(id)).toMatchObject({ renotify_count: 0, renotified_at: null, escalated_at: null });

    await client.unsafe(`UPDATE ${kind}s SET ${on} WHERE id = '${checkId}'`);
    expect(await renotifyUnacknowledgedIncidents(at(21))).toBe(2);
  });

  it("reminds while one of its checks is still active", async () => {
    await remindAndEscalate();
    const id = await incident();
    await client`UPDATE monitors SET status = 'paused' WHERE id = ${await check("monitor", id)}`;
    await check("monitor", id, "related");
    expect(await renotifyUnacknowledgedIncidents(at(15))).toBe(2);
  });

  it("keeps reminding about an incident a person declared, whatever happened to the checks that joined it", async () => {
    await remindAndEscalate();
    const id = await incident();
    await client`UPDATE monitors SET status = 'paused' WHERE id = ${await check("monitor", id, "related")}`;
    expect(await renotifyUnacknowledgedIncidents(at(15))).toBe(2);
  });

  it("keeps reminding about an incident opened by a webhook alert", async () => {
    await remindAndEscalate();
    await linkAlert(await incident(), "webhook", null);
    expect(await renotifyUnacknowledgedIncidents(at(15))).toBe(2);
  });
});

describe("a send that never finishes", () => {
  /** The replica dies mid-send: its tick never settles, so nothing after the send runs. */
  async function dieDuringSend(minute: number) {
    const before = notifyIncidentEvent.mock.calls.length;
    notifyIncidentEvent.mockImplementationOnce(() => new Promise(() => {}));
    void renotifyUnacknowledgedIncidents(at(minute));
    while (notifyIncidentEvent.mock.calls.length === before) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const keys = () => notifyIncidentEvent.mock.calls.map(([input]) => (input as { dedupeDiscriminator: string }).dedupeDiscriminator);

  it("escalates again once the claim runs out, and not before (the first replica may only be slow)", async () => {
    await policy({ escalate: 30, user: randomUUID() });
    const id = await incident();
    await dieDuringSend(30);
    expect((await row(id)).escalated_at).toBeNull();
    expect(await renotifyUnacknowledgedIncidents(at(33))).toBe(0);
    expect(await renotifyUnacknowledgedIncidents(at(36))).toBe(1);
    expect((await row(id)).escalated_at).not.toBeNull();
    expect(await renotifyUnacknowledgedIncidents(at(90))).toBe(0);
    // A key of its own, or the notifier's 10 minute dedupe would swallow the second attempt.
    expect(new Set(keys()).size).toBe(2);
  });

  it("sends the same reminder again, with its own number, and continues the schedule", async () => {
    await policy({ first: 15, repeat: 60, max: 3 });
    const id = await incident();
    await dieDuringSend(15);
    expect((await row(id)).renotify_count).toBe(0);
    expect(await renotifyUnacknowledgedIncidents(at(18))).toBe(0);
    expect(await renotifyUnacknowledgedIncidents(at(21))).toBe(1);
    expect(sends("unacknowledged").map(([input]) => (input as { reminder: unknown }).reminder)).toEqual([{ n: 1, of: 3 }, { n: 1, of: 3 }]);
    expect(new Set(keys()).size).toBe(2);
    expect((await row(id)).renotify_count).toBe(1);
    expect(await renotifyUnacknowledgedIncidents(at(81))).toBe(1);
    expect((await row(id)).renotify_count).toBe(2);
  });

  it("gives up after five attempts that never finished, and says so on the timeline", async () => {
    await policy({ escalate: 30, user: randomUUID() });
    const id = await incident();
    for (let attempt = 0; attempt < 5; attempt++) await dieDuringSend(30 + attempt * 6);
    await renotifyUnacknowledgedIncidents(at(60));
    expect(sends("escalated")).toHaveLength(5);
    expect((await row(id)).escalated_at).not.toBeNull();
    const [note] = await client`SELECT event_data FROM sre_incident_timeline_events WHERE incident_id = ${id}`;
    expect(note.event_data).toMatchObject({ kind: "escalation", failed: true, attempts: 5, reached: 0 });
  });

  it.each([
    ["given up", true, { failed: true, attempts: 5 }],
    ["without a usable target", false, { reached: 0 }],
  ])("an escalation %s is not used up until the timeline says so", async (_name, usable, expected) => {
    await policy({ escalate: 30, user: randomUUID() });
    const id = await incident();
    if (usable) for (let attempt = 0; attempt < 5; attempt++) await dieDuringSend(30 + attempt * 6);
    isAssignableUser.mockResolvedValue(usable);
    await client`ALTER TABLE sre_incident_timeline_events ADD CONSTRAINT no_notes CHECK (event_type <> 'notification') NOT VALID`;
    try {
      await renotifyUnacknowledgedIncidents(at(60));
    } finally {
      await client`ALTER TABLE sre_incident_timeline_events DROP CONSTRAINT no_notes`;
    }
    expect((await row(id)).escalated_at).toBeNull();
    await renotifyUnacknowledgedIncidents(at(66));
    expect((await row(id)).escalated_at).not.toBeNull();
    const notes = await client`SELECT event_data FROM sre_incident_timeline_events WHERE incident_id = ${id}`;
    expect(notes).toHaveLength(1);
    expect(notes[0].event_data).toMatchObject({ kind: "escalation", ...expected });
  });

  it.each([
    ["escalation", { escalate: 15 }, "escalated_at"],
    ["reminder", { first: 15 }, "renotified_at"],
  ] as const)("a slow %s that succeeds after its claim ran out still counts, so it is not repeated for ever", async (_kind, schedule, column) => {
    await policy({ ...schedule, user: randomUUID() });
    const id = await incident();
    const finish = await slowSend(15);
    // A second replica takes over and is slow too.
    await dieDuringSend(21);
    await finish(true);
    expect((await row(id))[column]).not.toBeNull();
    expect(await renotifyUnacknowledgedIncidents(at(40))).toBe(0);
    expect(notifyIncidentEvent).toHaveBeenCalledTimes(2);
  });

  /** Starts a tick whose one send stays open; returns how to finish it. */
  async function slowSend(minute: number) {
    const before = notifyIncidentEvent.mock.calls.length;
    let finish: (sent: boolean) => void = () => undefined;
    notifyIncidentEvent.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const tick = renotifyUnacknowledgedIncidents(at(minute));
    while (notifyIncidentEvent.mock.calls.length === before) await new Promise((resolve) => setTimeout(resolve, 5));
    return async (sent: boolean) => {
      finish(sent);
      await tick;
    };
  }

  it("a slow failure does not free a claim that another replica holds by now", async () => {
    await policy({ escalate: 30, user: randomUUID() });
    await incident();
    const first = await slowSend(30);
    const second = await slowSend(36);
    await first(false);
    // Still held by the second replica: its page must not go out a second time.
    expect(await renotifyUnacknowledgedIncidents(at(39))).toBe(0);
    await second(true);
    expect(sends("escalated")).toHaveLength(2);
  });

  it("a very late success of one reminder does not undo the next one", async () => {
    await policy({ first: 15, repeat: 5, max: 3 });
    const id = await incident();
    const first = await slowSend(15);
    await renotifyUnacknowledgedIncidents(at(21));
    await renotifyUnacknowledgedIncidents(at(27));
    expect((await row(id)).renotify_count).toBe(2);
    await first(true);
    expect((await row(id)).renotify_count).toBe(2);
  });

  it("leaves the claim to run out when the outcome cannot be saved, and goes on with the other incidents", async () => {
    await policy({ escalate: 30, user: randomUUID() });
    const [first, second] = [await incident(), await incident({ openedAt: at(1) })];
    const update = jest.spyOn(mockDatabase, "transaction").mockImplementationOnce(() => { throw new Error("connection lost"); });
    expect(await renotifyUnacknowledgedIncidents(at(31))).toBe(2);
    update.mockRestore();
    expect((await row(first)).escalated_at).toBeNull();
    expect((await row(second)).escalated_at).not.toBeNull();
    expect(await renotifyUnacknowledgedIncidents(at(37))).toBe(1);
    expect((await row(first)).escalated_at).not.toBeNull();
  });
});

it("a reopen during a successful send is not marked as already paged", async () => {
  await policy({ first: 15, escalate: 15, user: randomUUID() });
  const id = await incident();
  notifyIncidentEvent.mockImplementation(async () => {
    await client`UPDATE sre_incidents SET renotify_count = 0, renotified_at = NULL, renotify_retry_at = NULL, escalated_at = NULL, escalate_retry_at = NULL, reopened_at = ${at(18).toISOString()} WHERE id = ${id}`;
    return true;
  });
  await renotifyUnacknowledgedIncidents(at(20));
  expect(await row(id)).toMatchObject({ escalated_at: null, renotified_at: null, renotify_count: 0 });
  notifyIncidentEvent.mockReset().mockResolvedValue(true);
  // The new open period pages on its own schedule.
  expect(await renotifyUnacknowledgedIncidents(at(33))).toBe(2);
});

it("rollout: an escalation claimed by an older replica is not sent again", async () => {
  await policy({ escalate: 30, user: randomUUID() });
  const id = await incident();
  await client`UPDATE sre_incidents SET escalated_at = ${at(30).toISOString()} WHERE id = ${id}`;
  expect(await renotifyUnacknowledgedIncidents(at(60))).toBe(0);
});

it("takes turns between organizations, so one with many open incidents does not delay another's escalation", async () => {
  await policy({ escalate: 30, user: randomUUID() });
  await policy({ escalate: 30, user: randomUUID() }, otherProject, otherOrg);
  for (let i = 0; i < 4; i++) await incident({ openedAt: at(i) });
  await incident({ org: otherOrg, project: otherProject, openedAt: at(10) });
  await incident({ org: otherOrg, project: otherProject, openedAt: at(11) });
  await renotifyUnacknowledgedIncidents(at(60));
  expect(sends("escalated").map(([input]) => ((input as { organizationId: string }).organizationId === org ? "a" : "b")).join("")).toBe("ababaa");
});

it.each([
  ["escalations", { escalate: 30 }],
  ["reminders", { first: 30 }],
] as const)("sends every due page when the table grew since it was last analyzed (%s)", async (_kind, schedule) => {
  await policy({ ...schedule, user: randomUUID() });
  await client`DELETE FROM sre_incidents`;
  await incident();
  // Planned for one row, a claim could take every due incident and send only the first.
  await client`ANALYZE sre_incidents`;
  for (let i = 0; i < 6; i++) await incident({ openedAt: at(i) });
  expect(await renotifyUnacknowledgedIncidents(at(60))).toBe(7);
  expect(new Set(notifyIncidentEvent.mock.calls.map(([input]) => (input as { incidentId: string }).incidentId)).size).toBe(7);
});

it("switching escalation on does not send the incidents that were already overdue, only the ones that become due later", async () => {
  await client`DELETE FROM notification_policies`;
  const from = Date.now();
  const inMinutes = (minutes: number) => new Date(from + minutes * 60_000);
  const old = [await incident({ openedAt: inMinutes(-600) }), await incident({ openedAt: inMinutes(-31) })];
  const recent = await incident({ openedAt: inMinutes(-10) });
  const elsewhere = await incident({ org: otherOrg, project: otherProject, openedAt: inMinutes(-600) });
  const save = (minutes: number | null) =>
    saveNotificationPolicy({ organizationId: org, projectId: project }, {
      channelIds: [], emailServiceOwnersOnSev12: false, autoInvestigateOnOpen: false, renotifyUnackedMinutes: null, renotifyRepeatMinutes: null, renotifyMax: 3,
      escalateAfterMinutes: minutes, escalateChannelId: null, escalateUserId: minutes === null ? null : member,
    });
  const member = randomUUID();
  const sent = () => sends("escalated").map(([input]) => (input as { incidentId: string }).incidentId);

  await expect(save(30)).resolves.toEqual({ success: true });
  await renotifyUnacknowledgedIncidents(inMinutes(1));
  expect(sent()).toEqual([]);
  for (const id of old) expect((await row(id)).escalated_at).not.toBeNull();
  expect((await row(elsewhere)).escalated_at).toBeNull();
  await renotifyUnacknowledgedIncidents(inMinutes(21));
  expect(sent()).toEqual([recent]);

  // A shorter time while it is on: open incidents follow it.
  const waiting = await incident({ openedAt: inMinutes(-20) });
  await save(15);
  await renotifyUnacknowledgedIncidents(inMinutes(1));
  expect(sent()).toEqual([recent, waiting]);
});

describe("two saves of the policy at once", () => {
  const member = randomUUID();
  const settings = { channelIds: [], emailServiceOwnersOnSev12: false, autoInvestigateOnOpen: false, renotifyUnackedMinutes: null, renotifyRepeatMinutes: null, renotifyMax: 3 };
  /** Saves `input` while another save, which does `first`, holds the policy. */
  async function saveDuring(first: (tx: postgres.TransactionSql) => Promise<unknown>, input: object) {
    let saving: ReturnType<typeof saveNotificationPolicy>;
    await client.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`notification-policy:${project}`}))`;
      await first(tx);
      saving = saveNotificationPolicy({ organizationId: org, projectId: project }, input);
      for (let tries = 0; tries < 100; tries += 1) {
        const [{ waiting }] = await client`SELECT count(*)::int AS waiting FROM pg_locks WHERE NOT granted AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = ${databaseName})` as unknown as [{ waiting: number }];
        if (waiting) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error("The second save did not wait for the first");
    });
    expect(await saving!).toEqual({ success: true });
  }
  it("gives every save a newer version, also when the stored one is from a clock that is ahead", async () => {
    const scope = { organizationId: org, projectId: project.toUpperCase() };
    expect(await saveNotificationPolicy(scope, { ...settings, escalateAfterMinutes: null, escalateChannelId: null, escalateUserId: null })).toEqual({ success: true });
    const [{ read }] = await client`UPDATE notification_policies SET updated_at = now() + interval '1 minute' WHERE project_id = ${project} RETURNING updated_at AS read` as unknown as [{ read: string }];
    const save = () => saveNotificationPolicy(scope, { ...settings, escalateAfterMinutes: null, escalateChannelId: null, escalateUserId: null }, new Date(read).toISOString());
    expect(await save()).toEqual({ success: true });
    expect(await client`SELECT updated_at > ${read}::timestamptz AS newer FROM notification_policies WHERE project_id = ${project}`).toEqual([{ newer: true }]);
    expect(await save()).toMatchObject({ conflict: true });
  });

  const overdue = () => incident({ openedAt: new Date(Date.now() - 20 * 60_000) });

  it("sends an incident that is only overdue by the second one's shorter time, on a project without a policy too", async () => {
    await client`DELETE FROM notification_policies`;
    const id = await overdue();
    await saveDuring((tx) => tx`INSERT INTO notification_policies (organization_id, project_id, escalate_after_minutes, escalate_user_id) VALUES (${org}, ${project}, 30, ${member})`,
      { ...settings, escalateAfterMinutes: 15, escalateChannelId: null, escalateUserId: member });
    expect((await row(id)).escalated_at).toBeNull();
  });

  it("marks nothing as escalated when an older app saves without the escalation just as it is switched off", async () => {
    await policy({ escalate: 15, user: member });
    const id = await overdue();
    await saveDuring((tx) => tx`UPDATE notification_policies SET escalate_after_minutes = NULL, escalate_user_id = NULL WHERE project_id = ${project}`, settings);
    expect((await row(id)).escalated_at).toBeNull();
  });
});

it("an escalation that becomes due during a long tick goes out before the remaining reminders", async () => {
  await policy({ first: 15 });
  await policy({ escalate: 30, user: randomUUID() }, otherProject, otherOrg);
  // Real clock here: what is due is judged at each claim, not when the tick began.
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  await incident({ openedAt: minutesAgo(22) });
  await incident({ openedAt: minutesAgo(21) });
  await incident({ openedAt: minutesAgo(20) });
  const late = await incident({ org: otherOrg, project: otherProject, openedAt: minutesAgo(10) });
  notifyIncidentEvent.mockImplementationOnce(async () => {
    await client`UPDATE sre_incidents SET created_at = ${minutesAgo(30).toISOString()} WHERE id = ${late}`;
    return true;
  });
  await renotifyUnacknowledgedIncidents();
  expect(notifyIncidentEvent.mock.calls.map(([input]) => (input as { event: string }).event)).toEqual(["unacknowledged", "escalated", "unacknowledged", "unacknowledged"]);
});
