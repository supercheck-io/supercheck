/** @jest-environment node */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { and, eq, gt, ne, sql } from "drizzle-orm";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
// The real better-auth instance eagerly binds the DB at import time.
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
jest.mock("@/lib/session", () => ({}));
let mockAppEnabled = true;
jest.mock("@/lib/mobile/enabled", () => ({ isMobileAppEnabled: () => mockAppEnabled }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: async () => undefined }));
jest.mock("@/lib/sre/incident-notifier", () => ({ ...jest.requireActual("@/lib/sre/incident-notifier"), notifyIncidentEvent: async () => undefined }));
jest.mock("@/lib/user-avatar", () => ({ pruneAvatars: jest.fn() }));
const mockReport = jest.fn();
jest.mock("@/lib/report-failure", () => ({ loadReport: async (url: string | null) => (url ? mockReport(url) : null) }));
const mockSession = jest.fn();
jest.mock("@/lib/session-cache", () => ({ getCachedAuthSession: () => mockSession() }));
const mockSend = jest.fn();
const mockReceipts = jest.fn();
jest.mock("@/lib/mobile/push-client", () => ({
  ...jest.requireActual("@/lib/mobile/push-client"),
  sendPushMessages: (...args: unknown[]) => mockSend(...args),
  getPushReceipts: (...args: unknown[]) => mockReceipts(...args),
}));

import { PATCH as saveDevice } from "@/app/api/mobile/device/route";
import { GET as home } from "@/app/api/mobile/home/route";
import type { AuthContext } from "@/lib/auth-context";
import { deleteUserAccount, soleOwnedOrganization } from "@/lib/deletion/user-account";
import { loadRotation } from "@/lib/on-call/load-rotation";
import { onCallAt } from "@/lib/on-call/rotation";
import { addIncidentUpdate, acknowledgeIncident, resolveIncident } from "@/lib/sre/incident-lifecycle";
import { watchShifts } from "@/lib/on-call/shift-changes";
import { RUN_CANCELLATION_MARKER, WORKER_INTERRUPTED_ERROR } from "@/lib/run-cancellation-marker";
import { listDevices, requireMobileDevice, revokeDevice, updateDevice } from "./device";
import { getMobileCheck } from "./check";
import { getMobileHome } from "./home-screen";
import { getMobileIncident } from "./incident";
import { projectOfLink } from "./open";
import type { PushMessage } from "./push-client";
import { pushTokenHash } from "./push-client";
import { checkReceipts, deliverIncidentPush, sendTestPush } from "./push-deliver";
import { sweepMobileAlerts } from "./push-sweep";
import { getMobileRun } from "./run";
import { createMobileCode, exchangeMobileCode } from "./sign-in";

const execFileAsync = promisify(execFile);
const dbName = `mobile_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

type Org = { id: string; projectId: string };
let org: Org;
let other: Org;
let owner: string;
let viewer: string;
let outsider: string;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${dbName}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${dbName}`;
  const appRoot = path.resolve(__dirname, "../../..");
  await execFileAsync(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 10, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

async function addOrg(name: string): Promise<Org> {
  const [row] = await mockDatabase.insert(schema.organization).values({ name, createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: row.id, name: `${name} project` }).returning();
  return { id: row.id, projectId: project.id };
}

async function addUser(name: string, organizationId: string, role: "org_owner" | "project_viewer") {
  const [row] = await mockDatabase.insert(schema.user).values({ name, email: `${randomUUID()}@example.com` }).returning();
  await mockDatabase.insert(schema.member).values({ organizationId, userId: row.id, role, createdAt: new Date() });
  return row.id;
}

async function addSession(userId: string, values: Partial<typeof schema.session.$inferInsert> = {}) {
  const [row] = await mockDatabase
    .insert(schema.session)
    .values({ userId, token: randomUUID(), expiresAt: new Date(Date.now() + 3_600_000), createdAt: new Date(), updatedAt: new Date(), ...values })
    .returning();
  return row;
}

async function addPhone(userId: string, values: Partial<typeof schema.mobileDevices.$inferInsert> = {}) {
  const session = await addSession(userId, { expiresAt: new Date(Date.now() + 90 * 86_400_000) });
  const [device] = await mockDatabase
    .insert(schema.mobileDevices)
    .values({ userId, sessionId: session.id, name: "Phone", platform: "ios", pushToken: `ExponentPushToken[${randomBytes(11).toString("hex")}]`, ...values })
    .returning();
  return { device, session };
}

beforeEach(async () => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  await client`TRUNCATE organization, "user", verification CASCADE`;
  org = await addOrg("Shop");
  other = await addOrg("Other");
  owner = await addUser("Owner", org.id, "org_owner");
  viewer = await addUser("Viewer", org.id, "project_viewer");
  // A viewer sees a project only when assigned to it.
  await mockDatabase.insert(schema.projectMembers).values({ userId: viewer, projectId: org.projectId, role: "project_viewer" });
  outsider = await addUser("Outsider", other.id, "org_owner");
  let ticket = 0;
  mockSend.mockReset().mockImplementation(async (messages: PushMessage[]) => messages.map(() => ({ ok: true, id: `t${++ticket}` })));
  mockReceipts.mockReset();
  mockSession.mockReset();
  mockReport.mockReset().mockResolvedValue(null);
});

afterEach(() => jest.restoreAllMocks());

const sentTo = () => mockSend.mock.calls.flatMap(([messages]) => messages as PushMessage[]);
const contextFor = (scope: Org, userId = owner, userRole = "org_owner") =>
  ({ userId, organizationId: scope.id, orgPendingDeletion: false, isCliAuth: false, project: { id: scope.projectId, name: "p", organizationId: scope.id, isDefault: true, userRole } }) as AuthContext;

describe("sign-in", () => {
  const verifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(verifier).digest("base64url");
  const device = { name: "Pixel", platform: "android" as const };
  const exchange = (code: string, codeVerifier = verifier, now?: Date) => exchangeMobileCode({ code, codeVerifier, device, ipAddress: null, userAgent: null, now });

  it("gives the phone its own 90-day session, once", async () => {
    const signedInAt = new Date(Date.now() - 86_400_000);
    const browser = await addSession(owner, { createdAt: signedInAt, activeProjectId: org.projectId });
    const code = await createMobileCode({ sessionId: browser.id, codeChallenge });
    const stored = await mockDatabase.select().from(schema.verification);
    expect(JSON.stringify(stored)).not.toContain(code);

    const [first, second] = await Promise.all([exchange(code), exchange(code)]);
    const created = (first ?? second)!;
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(created.userId).toBe(owner);
    const [phoneSession] = await mockDatabase.select().from(schema.session).where(eq(schema.session.token, created.token));
    expect(phoneSession.id).not.toBe(browser.id);
    expect(phoneSession.activeProjectId).toBe(org.projectId);
    // An old browser sign-in must not become a fresh one on the phone.
    expect(phoneSession.createdAt.getTime()).toBe(signedInAt.getTime());
    expect(Math.round((phoneSession.expiresAt.getTime() - Date.now()) / 86_400_000)).toBe(90);
  });

  it("refuses a wrong secret and spends the code on it", async () => {
    const code = await createMobileCode({ sessionId: (await addSession(owner)).id, codeChallenge });
    expect(await exchange(code, "x".repeat(43))).toBeNull();
    expect(await exchange(code)).toBeNull();
    expect(await mockDatabase.select().from(schema.mobileDevices)).toHaveLength(0);
  });

  it("refuses an expired code, a signed-out or impersonated browser, and a banned person", async () => {
    const late = await createMobileCode({ sessionId: (await addSession(owner)).id, codeChallenge });
    expect(await exchange(late, verifier, new Date(Date.now() + 3 * 60_000))).toBeNull();

    const gone = await addSession(owner);
    const goneCode = await createMobileCode({ sessionId: gone.id, codeChallenge });
    await mockDatabase.delete(schema.session).where(eq(schema.session.id, gone.id));
    expect(await exchange(goneCode)).toBeNull();

    const impersonated = await addSession(owner, { impersonatedBy: outsider });
    expect(await exchange(await createMobileCode({ sessionId: impersonated.id, codeChallenge }))).toBeNull();

    const bannedCode = await createMobileCode({ sessionId: (await addSession(owner)).id, codeChallenge });
    await mockDatabase.update(schema.user).set({ banned: true }).where(eq(schema.user.id, owner));
    expect(await exchange(bannedCode)).toBeNull();
  });

  it("does not leave a phone signed in when every session is ended at the same moment", async () => {
    const code = await createMobileCode({ sessionId: (await addSession(owner)).id, codeChallenge });
    const waiting = async (count: number) => {
      for (let i = 0; i < 100; i++) {
        const [{ n }] = await client`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (n >= count) return;
        await new Promise((done) => setTimeout(done, 20));
      }
      throw new Error("nothing waited");
    };
    let signIn!: Promise<unknown>;
    let signOut!: Promise<unknown>;
    // Holding the person's row stops the sign-in after it checked the browser's session and before it adds its own.
    await client.begin(async (tx) => {
      await tx`SELECT 1 FROM "user" WHERE id = ${owner} FOR UPDATE`;
      signIn = exchange(code);
      await waiting(1);
      signOut = mockDatabase.update(schema.session).set({ expiresAt: new Date(0) }).where(eq(schema.session.userId, owner)).execute();
      await waiting(2);
    });
    await signOut;
    expect(await signIn).toBeNull();
    const live = await mockDatabase.select().from(schema.session).where(gt(schema.session.expiresAt, new Date()));
    expect(live).toEqual([]);
    expect(await mockDatabase.select().from(schema.mobileDevices)).toEqual([]);
  });
});

describe("devices", () => {
  it("accepts only a phone's session", async () => {
    mockSession.mockResolvedValue(null);
    expect(await requireMobileDevice()).toMatchObject({ status: 401 });
    const browser = await addSession(owner);
    mockSession.mockResolvedValue({ user: { id: owner, name: "Owner", email: "o@example.com" }, session: { token: browser.token } });
    expect(await requireMobileDevice()).toMatchObject({ status: 403 });
    const phone = await addPhone(owner);
    mockSession.mockResolvedValue({ user: { id: owner, name: "Owner", email: "o@example.com" }, session: { token: phone.session.token } });
    expect(await requireMobileDevice()).toMatchObject({ device: { id: phone.device.id }, user: { id: owner } });

    // Turned off on this server since: the phone is signed out, so it cannot look connected while nothing rings it.
    mockAppEnabled = false;
    try {
      // Home asks all the time, so a phone left open finds out too.
      expect((await home()).status).toBe(401);
    } finally {
      mockAppEnabled = true;
    }
    expect(await listDevices(owner)).toEqual([]);
  });

  it("moves a push token to the phone that registers it last and keeps that phone signed in", async () => {
    const old = await addPhone(viewer);
    const current = await addPhone(owner, { pushToken: null });
    const saved = await updateDevice(current.device, { pushToken: old.device.pushToken, projectLevels: { [org.projectId]: "high" } });
    expect(saved).toMatchObject({ pushToken: old.device.pushToken, projectLevels: { [org.projectId]: "high" } });
    const [previous] = await mockDatabase.select().from(schema.mobileDevices).where(eq(schema.mobileDevices.id, old.device.id));
    expect(previous.pushToken).toBeNull();
    const [session] = await mockDatabase.select().from(schema.session).where(eq(schema.session.id, current.session.id));
    expect(session.expiresAt.getTime()).toBeGreaterThan(Date.now() + 89 * 86_400_000);
  });

  // The app sends the push token and the time zone of the phone in one request, and only that request keeps it signed in.
  it.each([["Europe/Berlin", "Europe/Berlin"], ["GMT+05:30", "+05:30"], ["Asia/Hanoi", "Asia/Tokyo"], ["", "Asia/Tokyo"]])("connects a phone whose time zone is %j, also when this server does not know that name", async (timezone, stored) => {
    const phone = await addPhone(owner, { pushToken: null, timezone: "Asia/Tokyo" });
    mockSession.mockResolvedValue({ user: { id: owner, name: "Owner", email: "o@example.com" }, session: { token: phone.session.token } });
    const pushToken = `ExponentPushToken[${randomBytes(11).toString("hex")}]`;
    await saveDevice(new Request("https://app.example/api/mobile/device", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pushToken, timezone, criticalAllowed: false }) }));
    const [saved] = await mockDatabase.select().from(schema.mobileDevices).where(eq(schema.mobileDevices.id, phone.device.id));
    expect(saved).toMatchObject({ pushToken, timezone: stored });
  });

  it("lists and signs out only the person's own phones, never showing the token", async () => {
    const mine = await addPhone(owner);
    const theirs = await addPhone(viewer);
    const listed = await listDevices(owner);
    expect(listed.map((row) => row.id)).toEqual([mine.device.id]);
    expect(JSON.stringify(listed)).not.toContain("PushToken[");
    expect(await revokeDevice(owner, theirs.device.id)).toBe(false);
    expect(await revokeDevice(owner, mine.device.id)).toBe(true);
    expect(await mockDatabase.select().from(schema.mobileDevices)).toHaveLength(1);
    expect(await mockDatabase.select().from(schema.session).where(eq(schema.session.id, mine.session.id))).toHaveLength(0);
  });

  it("does not bring back a session that ended while the app was saving its settings", async () => {
    const phone = await addPhone(owner);
    await mockDatabase.update(schema.session).set({ expiresAt: new Date(0) }).where(eq(schema.session.id, phone.session.id));
    expect(await updateDevice(phone.device, { projectLevels: {} })).toBeNull();
    const [session] = await mockDatabase.select().from(schema.session).where(eq(schema.session.id, phone.session.id));
    expect(session!.expiresAt.getTime()).toBe(0);
  });
});

async function addIncident(values: Partial<typeof schema.sreIncidents.$inferInsert> = {}) {
  const [row] = await mockDatabase
    .insert(schema.sreIncidents)
    .values({ organizationId: org.id, projectId: org.projectId, incidentNumber: 1, title: "Checkout is down", severity: "sev2", ...values })
    .returning();
  return row;
}

async function addOnCallPolicy(targetUserId = owner) {
  const [policy] = await mockDatabase.insert(schema.escalationPolicies).values({
    organizationId: org.id, projectId: org.projectId, name: randomUUID(), repeatCount: 0,
    steps: [{ targetType: "user", targetId: targetUserId, waitMinutes: 5 }],
  }).returning();
  await mockDatabase.insert(schema.notificationPolicies).values({
    organizationId: org.id, projectId: org.projectId, escalationPolicyId: policy.id, escalationPolicySince: new Date(Date.now() - 3_600_000),
  });
  return policy;
}

async function addOnCallRun(incident: typeof schema.sreIncidents.$inferSelect, pagedUserId: string) {
  const runId = randomUUID();
  await client`INSERT INTO on_call_runs (id, organization_id, project_id, incident_id, opened_at, steps, repeat_count, status, position, next_step_at)
    SELECT ${runId}, ${org.id}, ${org.projectId}, id, coalesce(reopened_at, created_at),
      ${JSON.stringify([{ targetType: "user", targetId: pagedUserId, waitMinutes: 5 }])}::text::jsonb, 0, 'paging', 1, now() + interval '5 minutes'
    FROM sre_incidents WHERE id = ${incident.id}`;
  await mockDatabase.insert(schema.onCallDeliveries).values({
    organizationId: org.id, projectId: org.projectId, kind: "page", runId, position: 0, userId: pagedUserId, method: "push", status: "sent",
    sentAt: new Date(), ringAt: new Date(Date.now() + 50_000),
  });
  return runId;
}

describe("incident alerts", () => {
  const push = (incidentId: string, event: string, extra = {}) => ({ eventId: randomUUID(), incidentId, organizationId: org.id, projectId: org.projectId, event, ...extra });

  it("lets the incident screen and the notification answer only the opening they show", async () => {
    await addPhone(owner);
    const incident = await addIncident();
    const actor = { organizationId: org.id, projectId: org.projectId, userId: owner };
    const shown = async () => (await getMobileIncident(contextFor(org), incident.id))!.incident.openingAt.toISOString();
    await deliverIncidentPush(push(incident.id, "created"));
    const first = sentTo()[0]!.data.opening;
    expect(first).toBe(await shown());

    await client`UPDATE sre_incidents SET reopened_at = now() WHERE id = ${incident.id}`;
    expect(await acknowledgeIncident(actor, incident.id, undefined, first)).toMatchObject({ ok: false, code: "conflict" });
    await deliverIncidentPush(push(incident.id, "reopened"));
    const second = sentTo()[1]!.data.opening;
    expect(second).toBe(await shown());
    expect(await acknowledgeIncident(actor, incident.id, undefined, second)).toMatchObject({ ok: true, changed: true });
  });

  it("closes only the outage the resolve form was opened for", async () => {
    const incident = await addIncident();
    const actor = { organizationId: org.id, projectId: org.projectId, userId: owner };
    const shown = async () => (await getMobileIncident(contextFor(org), incident.id))!.incident.openingAt.toISOString();
    const read = async () => (await client`SELECT status, resolution_summary FROM sre_incidents WHERE id = ${incident.id}`)[0];
    const first = await shown();
    await client`UPDATE sre_incidents SET reopened_at = now() WHERE id = ${incident.id}`;
    expect(await resolveIncident(actor, incident.id, "Rolled back", first)).toEqual({ ok: false, code: "conflict", error: "This incident opened again. Refresh to see it" });
    expect(await read()).toEqual({ status: "triggered", resolution_summary: null });

    // Reopened at the same moment: the resolve waits for that and then sees it.
    const second = await shown();
    let resolving!: Promise<unknown>;
    await client.begin(async (tx) => {
      await tx`UPDATE sre_incidents SET reopened_at = clock_timestamp() + interval '1 second' WHERE id = ${incident.id}`;
      resolving = resolveIncident(actor, incident.id, "Rolled back", second);
      for (let waiting = 0, i = 0; !waiting; i += 1) {
        if (i > 200) throw new Error("nothing waited");
        [{ waiting }] = await client<[{ waiting: number }]>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        await new Promise((done) => setTimeout(done, 20));
      }
    });
    expect(await resolving).toMatchObject({ ok: false, code: "conflict" });
    expect(await read()).toEqual({ status: "triggered", resolution_summary: null });
    expect(await client`SELECT 1 FROM sre_incident_timeline_events WHERE incident_id = ${incident.id}`).toHaveLength(0);

    expect(await resolveIncident(actor, incident.id, "Rolled back", await shown())).toMatchObject({ ok: true, changed: true });
    // Someone was faster: as before, that is no failure.
    expect(await resolveIncident(actor, incident.id, "Again", first)).toMatchObject({ ok: true, changed: false });
    expect(await read()).toEqual({ status: "resolved", resolution_summary: "Rolled back" });
  });

  it("offers Acknowledge only to people who may", async () => {
    const mine = await addPhone(owner);
    const theirs = await addPhone(viewer);
    await deliverIncidentPush(push((await addIncident()).id, "created"));
    const buttons = new Map(sentTo().map((message) => [message.to, message.categoryId]));
    expect(buttons).toEqual(new Map([[mine.device.pushToken, "incident"], [theirs.device.pushToken, undefined]]));
  });

  it("reaches members of the project only, once, however often it is retried", async () => {
    const phone = await addPhone(owner);
    await addPhone(viewer);
    await addPhone(outsider);
    const incident = await addIncident();
    const sent = await deliverIncidentPush(push(incident.id, "created"));
    expect(sent).toHaveLength(2);
    expect(sentTo().find((message) => message.to === phone.device.pushToken)).toMatchObject({ title: "Checkout is down", body: "New incident in Shop project. SEV2, #1", categoryId: "incident", data: { kind: "incident", targetId: incident.id } });
    expect(await deliverIncidentPush(push(incident.id, "created"))).toEqual([]);
    expect(mockSend).toHaveBeenCalledTimes(1);
    const alerts = await mockDatabase.select().from(schema.mobileAlerts);
    expect(alerts.map((row) => row.userId).sort()).toEqual([owner, viewer].sort());
    const [device] = await mockDatabase.select().from(schema.mobileDevices).where(eq(schema.mobileDevices.id, phone.device.id));
    expect(device.lastPushAt).not.toBeNull();
  });

  it("claims each phone once across overlapping deliveries", async () => {
    await addPhone(owner);
    const event = push((await addIncident()).id, "created");
    let entered!: () => void;
    const sending = new Promise<void>(resolve => { entered = resolve; });
    let finish!: () => void;
    mockSend.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve([{ ok: true, id: "first" }]);
      entered();
    }));
    const first = deliverIncidentPush(event);
    await sending;
    try {
      expect(await deliverIncidentPush(event)).toEqual([]);
      expect(mockSend).toHaveBeenCalledTimes(1);
    } finally {
      finish();
      await first;
    }
  });

  it("retries the second phone and checks the first receipt after partial failure", async () => {
    await addPhone(owner);
    await addPhone(owner);
    const event = push((await addIncident()).id, "created");
    mockSend.mockResolvedValueOnce([{ ok: true, id: "first" }, { ok: false, code: "Unreachable", gone: false }]);
    await expect(deliverIncidentPush(event)).rejects.toThrow("not reached");
    expect(await deliverIncidentPush(event)).toHaveLength(1);
    expect(sentTo()[2].to).toBe(sentTo()[1].to);
    mockReceipts.mockResolvedValue(new Map([["first", { ok: false, gone: true }], ["t1", { ok: true }]]));
    await sweepMobileAlerts(new Date(Date.now() + 16 * 60_000));
    expect(mockReceipts).toHaveBeenCalledWith(expect.arrayContaining(["first", "t1"]));
    expect((await mockDatabase.select().from(schema.mobileDevices)).map(d => d.pushToken)).toEqual(expect.arrayContaining([null, sentTo()[1].to]));
  });

  it("persists a full accepted batch before the next request fails", async () => {
    const { session: first } = await addPhone(owner);
    const sessions = await mockDatabase.insert(schema.session).values(Array.from({ length: 100 }, () => ({
      userId: owner, token: randomUUID(), expiresAt: first.expiresAt, createdAt: new Date(), updatedAt: new Date(),
    }))).returning();
    await mockDatabase.insert(schema.mobileDevices).values(sessions.map(session => ({
      userId: owner, sessionId: session.id, platform: "ios" as const, name: "Phone", pushToken: `ExponentPushToken[${randomUUID()}]`,
    })));
    const event = push((await addIncident()).id, "created");
    mockSend.mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => ({ ok: true, id: `ticket-${i}` })))
      .mockRejectedValueOnce(new Error("offline"));
    await expect(deliverIncidentPush(event)).rejects.toThrow("offline");
    const deliveries = await mockDatabase.select().from(schema.mobileDeliveries);
    expect(deliveries.filter(row => row.ticketId)).toHaveLength(100);
    await sweepMobileAlerts();
    expect(sentTo()).toHaveLength(102);
    expect(sentTo()[101].to).toBe(sentTo()[100].to);
  });

  it("reclaims an expired page lease only for its target", async () => {
    await addPhone(owner);
    await addPhone(viewer);
    const incident = await addIncident();
    const page = push(incident.id, "escalated", { escalatedToUserIds: [owner], eventId: "opened:1" });
    await deliverIncidentPush(page, new Date(), true);
    await mockDatabase.update(schema.mobileDeliveries).set({ claim: randomUUID(), leaseUntil: new Date(Date.now() - 1_000) });
    expect(mockSend).not.toHaveBeenCalled();
    await sweepMobileAlerts();
    expect(sentTo()).toHaveLength(1);
    expect(sentTo()[0].channelId).toBe("page");
  });

  it("recovers a missed creation from the timeline once", async () => {
    await addPhone(owner);
    const incident = await addIncident();
    await mockDatabase.insert(schema.sreIncidentTimelineEvents).values({
      incidentId: incident.id, eventType: "state_change", eventData: { state: "manual_incident_created" }, actorUserId: viewer,
    });
    const later = new Date(Date.now() + 30 * 60_000);
    await sweepMobileAlerts(later);
    await sweepMobileAlerts(later);
    expect(sentTo()).toHaveLength(1);
    expect(sentTo()[0].data.targetId).toBe(incident.id);
  });

  it("sends the other alerts of a sweep when one of them always fails", async () => {
    const bad = (await addPhone(owner)).device.pushToken;
    const good = (await addPhone(outsider)).device.pushToken;
    const soon = await addPhone(outsider);
    await mockDatabase.update(schema.session).set({ expiresAt: new Date(Date.now() + 2 * 86_400_000) }).where(eq(schema.session.id, soon.session.id));
    await mockDatabase.update(schema.mobileDevices).set({ projectLevels: { [other.projectId]: "off" } }).where(eq(schema.mobileDevices.id, soon.device.id));
    const opened = async (incident: { id: string }) => mockDatabase.insert(schema.sreIncidentTimelineEvents).values({
      incidentId: incident.id, eventType: "state_change", eventData: { state: "manual_incident_created" }, createdAt: new Date(Date.now() - 5 * 60_000),
    });
    await opened(await addIncident());
    await opened(await addIncident({ organizationId: other.id, projectId: other.projectId }));
    mockSend.mockImplementation(async (messages: PushMessage[]) => {
      if (messages.some((message) => message.to === bad)) throw new Error("Expo push send failed: 400");
      return messages.map((_, i) => ({ ok: true, id: `t${i}` }));
    });
    // The sweep still reports the failure.
    await expect(sweepMobileAlerts()).rejects.toThrow("400");
    const reached = sentTo().filter((message) => message.to !== bad).map((message) => [message.to, message.data.kind]);
    expect(reached.sort()).toEqual([[good, "incident"], [soon.device.pushToken, "notice"]].sort());
  });

  it("does not ring a phone that has just signed in for an incident of yesterday", async () => {
    await addPhone(owner);
    const incident = await addIncident();
    await mockDatabase.insert(schema.sreIncidentTimelineEvents).values({ incidentId: incident.id, eventType: "state_change", eventData: { state: "manual_incident_created" }, actorUserId: viewer });
    await sweepMobileAlerts(new Date(Date.now() + 24 * 60 * 60_000));
    expect(sentTo()).toEqual([]);
  });

  it("drops stopped pages, stale roles and previous open periods", async () => {
    await addPhone(owner);
    const incident = await addIncident({ assigneeUserId: viewer, commanderUserId: viewer });
    await deliverIncidentPush(push(incident.id, "assigned", { assigneeUserId: owner }));
    await deliverIncidentPush(push(incident.id, "commander_set", { commanderUserId: owner }));
    await mockDatabase.update(schema.sreIncidents).set({ renotifyStoppedAt: new Date() });
    await deliverIncidentPush(push(incident.id, "escalated", { escalatedToUserIds: [owner] }));
    await mockDatabase.update(schema.sreIncidents).set({ renotifyStoppedAt: null, reopenedAt: new Date() });
    await deliverIncidentPush(push(incident.id, "created"));
    await deliverIncidentPush(push(incident.id, "escalated", { eventId: "opened:1", escalatedToUserIds: [owner] }));
    await mockDatabase.update(schema.sreIncidents).set({ acknowledgedAt: new Date(), assigneeUserId: owner });
    await deliverIncidentPush(push(incident.id, "assigned", { assigneeUserId: owner }));
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("tries again when the push service was unreachable", async () => {
    await addPhone(owner);
    const incident = await addIncident();
    mockSend.mockRejectedValueOnce(new Error("offline"));
    const event = push(incident.id, "created");
    await expect(deliverIncidentPush(event)).rejects.toThrow("offline");
    expect(await deliverIncidentPush(event)).toHaveLength(1);
    expect(await mockDatabase.select().from(schema.mobileAlerts)).toHaveLength(1);
  });

  it("tries again only for the people the push service was not told about", async () => {
    await addPhone(owner);
    await addPhone(viewer);
    const event = push((await addIncident()).id, "created");
    mockSend.mockResolvedValueOnce([{ ok: true, id: "first" }, { ok: false, code: "Unreachable", gone: false }]);
    await expect(deliverIncidentPush(event)).rejects.toThrow("not reached");
    expect(await deliverIncidentPush(event)).toHaveLength(1);
    expect(sentTo()[2].to).toBe(sentTo()[1].to);
  });

  it("does not reach a phone that was signed out, expired, or whose person was removed", async () => {
    const signedOut = await addPhone(owner);
    await mockDatabase.delete(schema.session).where(eq(schema.session.id, signedOut.session.id));
    const expired = await addPhone(owner);
    await mockDatabase.update(schema.session).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.session.id, expired.session.id));
    await addPhone(viewer);
    await mockDatabase.delete(schema.member).where(eq(schema.member.userId, viewer));
    expect(await deliverIncidentPush(push((await addIncident()).id, "created"))).toEqual([]);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("does not ring for someone suspended between a failed send and the next try", async () => {
    await addPhone(owner);
    const stays = await addPhone(viewer);
    const event = push((await addIncident()).id, "created");
    mockSend.mockRejectedValueOnce(new Error("offline"));
    await expect(deliverIncidentPush(event)).rejects.toThrow("offline");
    await mockDatabase.update(schema.user).set({ banned: true }).where(eq(schema.user.id, owner));
    expect(await deliverIncidentPush(event)).toHaveLength(1);
    await sweepMobileAlerts();
    expect(sentTo().slice(2).map((message) => message.to)).toEqual([stays.device.pushToken]);
  });

  it("lists without ringing once somebody has the incident, and when it is resolved", async () => {
    await addPhone(owner);
    const incident = await addIncident({ acknowledgedAt: new Date() });
    await deliverIncidentPush(push(incident.id, "created"));
    await deliverIncidentPush(push(incident.id, "resolved"));
    expect(mockSend).not.toHaveBeenCalled();
    expect(await mockDatabase.select().from(schema.mobileAlerts)).toHaveLength(2);
  });

  it("rings once for a page that is sent again, and again for the next one", async () => {
    await addPhone(owner);
    const incident = await addIncident();
    const page = (eventId: string) => deliverIncidentPush({ ...push(incident.id, "escalated", { escalatedToUserIds: [owner] }), eventId });
    await page("opened:1");
    await page("opened:1");
    expect(mockSend).toHaveBeenCalledTimes(1);
    await mockDatabase.update(schema.sreIncidents).set({ reopenedAt: new Date("2026-11-14T09:00:00.123Z") });
    await page("2026-11-14 09:00:00.123456+00:1");
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  it("tells only the new assignee, and never the person who did it", async () => {
    await addPhone(owner);
    const phone = await addPhone(viewer);
    const incident = await addIncident({ assigneeUserId: viewer });
    await deliverIncidentPush(push(incident.id, "assigned", { assigneeUserId: viewer, actorUserId: owner }));
    expect(sentTo().map((message) => message.to)).toEqual([phone.device.pushToken]);
    await mockDatabase.update(schema.sreIncidents).set({ assigneeUserId: owner });
    await deliverIncidentPush(push(incident.id, "assigned", { assigneeUserId: owner, actorUserId: owner }));
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it("rings for a raised severity, also on phones that got the milder alert", async () => {
    const all = await addPhone(owner);
    const important = await addPhone(viewer, { projectLevels: { [org.projectId]: "high" } });
    const incident = await addIncident({ severity: "sev3" });
    await deliverIncidentPush(push(incident.id, "created"));
    expect(sentTo()).toHaveLength(1);
    await mockDatabase.update(schema.sreIncidents).set({ severity: "sev1" }).where(eq(schema.sreIncidents.id, incident.id));
    await deliverIncidentPush(push(incident.id, "severity_changed"));
    expect(sentTo().slice(1).map((message) => message.to).sort()).toEqual([all.device.pushToken, important.device.pushToken].sort());
  });

  it("rings for a raised severity on a phone that got the milder alert during quiet hours", async () => {
    const phone = await addPhone(owner, { quietHours: true, quietStart: 0, quietEnd: 0, breakThrough: true });
    const incident = await addIncident({ severity: "sev3" });
    await deliverIncidentPush(push(incident.id, "created"));
    expect(sentTo()).toEqual([expect.objectContaining({ to: phone.device.pushToken, channelId: "quiet" })]);
    await mockDatabase.update(schema.sreIncidents).set({ severity: "sev1" }).where(eq(schema.sreIncidents.id, incident.id));
    await deliverIncidentPush(push(incident.id, "severity_changed"));
    expect(sentTo()[1]).toMatchObject({ to: phone.device.pushToken, channelId: "urgent" });
    // SEV1 and SEV2 sound the same, so another raise is not news.
    await deliverIncidentPush(push(incident.id, "severity_changed"));
    expect(sentTo()).toHaveLength(2);
  });

  it("rings for a raised severity of a new outage, even when the last one had already been that severe", async () => {
    await addPhone(owner);
    const incident = await addIncident({ severity: "sev1" });
    const set = (values: Partial<typeof schema.sreIncidents.$inferInsert>) => mockDatabase.update(schema.sreIncidents).set(values).where(eq(schema.sreIncidents.id, incident.id));
    await deliverIncidentPush(push(incident.id, "created"));
    // Told at SEV1 in this outage already.
    await deliverIncidentPush(push(incident.id, "severity_changed"));
    expect(sentTo()).toHaveLength(1);

    await set({ severity: "sev3", status: "resolved" });
    await set({ status: "triggered", reopenedAt: new Date() });
    await deliverIncidentPush(push(incident.id, "reopened"));
    await set({ severity: "sev1" });
    await deliverIncidentPush(push(incident.id, "severity_changed"));
    expect(sentTo().slice(1).map((message) => message.body)).toEqual([expect.stringContaining("Failing again"), expect.stringContaining("Severity raised")]);
    await deliverIncidentPush(push(incident.id, "severity_changed"));
    expect(sentTo()).toHaveLength(3);

    // Reopened as SEV1: the reopening said so.
    await set({ reopenedAt: new Date() });
    await deliverIncidentPush(push(incident.id, "reopened"));
    await deliverIncidentPush(push(incident.id, "severity_changed"));
    expect(sentTo()).toHaveLength(4);
  });

  it("does not let a reminder replace the alarm on the phone it was just escalated to", async () => {
    const paged = await addPhone(owner);
    const other = await addPhone(viewer);
    const incident = await addIncident();
    await deliverIncidentPush(push(incident.id, "escalated", { escalatedToUserIds: [owner] }));
    expect(sentTo()).toEqual([expect.objectContaining({ to: paged.device.pushToken, channelId: "page" })]);
    await deliverIncidentPush(push(incident.id, "unacknowledged"));
    expect(sentTo().slice(1).map((message) => message.to)).toEqual([other.device.pushToken]);
    await deliverIncidentPush(push(incident.id, "unacknowledged"), new Date(Date.now() + 5 * 60_000));
    expect(sentTo().slice(2).map((message) => message.to).sort()).toEqual([paged.device.pushToken, other.device.pushToken].sort());
  });

  it("keeps other members on the alerts channel while on-call pages them, even for SEV1", async () => {
    await addPhone(owner);
    const viewerPhone = await addPhone(viewer);
    const incident = await addIncident({ severity: "sev1" });
    await addOnCallRun(incident, owner);
    await deliverIncidentPush(push(incident.id, "created"));
    expect(sentTo()).toEqual([expect.objectContaining({ to: viewerPhone.device.pushToken, channelId: "alerts" })]);
  });

  it("keeps other members on the alerts channel when on-call is about to page, even for SEV1", async () => {
    await addPhone(owner);
    await addPhone(viewer);
    const incident = await addIncident({ severity: "sev1" });
    await addOnCallPolicy();
    await deliverIncidentPush(push(incident.id, "created"));
    expect(sentTo()).toHaveLength(2);
    expect(sentTo().every((message) => message.channelId === "alerts")).toBe(true);
  });

  it("keeps SEV1 urgent when on-call is not paging", async () => {
    await addPhone(owner);
    const incident = await addIncident({ severity: "sev1" });
    await deliverIncidentPush(push(incident.id, "created"));
    expect(sentTo()).toEqual([expect.objectContaining({ channelId: "urgent" })]);
  });

  it("only lists other incident events for a phone paged in this open period, and alerts it again after a reopen", async () => {
    const ownerPhone = await addPhone(owner);
    const viewerPhone = await addPhone(viewer);
    const incident = await addIncident({ severity: "sev2" });
    await addOnCallRun(incident, owner);
    await deliverIncidentPush(push(incident.id, "unacknowledged"));
    expect(sentTo().map((message) => message.to)).toEqual([viewerPhone.device.pushToken]);
    const alerts = await mockDatabase.select().from(schema.mobileAlerts);
    expect(alerts.find((row) => row.userId === owner)).toMatchObject({ event: "unacknowledged", pushedAt: null });
    await mockDatabase.update(schema.sreIncidents).set({ reopenedAt: new Date() }).where(eq(schema.sreIncidents.id, incident.id));
    await deliverIncidentPush(push(incident.id, "reopened"));
    expect(sentTo().slice(1).map((message) => message.to).sort()).toEqual([ownerPhone.device.pushToken, viewerPhone.device.pushToken].sort());
  });

  it("keeps the assigned event urgent for the assignee even while on-call is paging", async () => {
    await addPhone(owner);
    const incident = await addIncident({ severity: "sev1", assigneeUserId: owner });
    await addOnCallPolicy();
    await deliverIncidentPush(push(incident.id, "assigned", { assigneeUserId: owner, actorUserId: viewer }));
    expect(sentTo()).toEqual([expect.objectContaining({ channelId: "urgent" })]);
  });

  it("calls a test alert a test, also on a phone that hides details", async () => {
    const { device } = await addPhone(owner, { hideDetails: true });
    await sendTestPush({ ...device, pushToken: device.pushToken! });
    expect(sentTo()[0]).toMatchObject({ title: "Test alert" });
  });

  it("forgets a dead token, but not one the phone registered since", async () => {
    const { device } = await addPhone(owner);
    const token = async () => (await mockDatabase.select().from(schema.mobileDevices).where(eq(schema.mobileDevices.id, device.id)))[0].pushToken;
    const [ticket] = await deliverIncidentPush(push((await addIncident()).id, "created"));
    mockReceipts.mockResolvedValue(new Map([[ticket.ticketId, { ok: false, code: "DeviceNotRegistered", gone: true }]]));
    await mockDatabase.update(schema.mobileDevices).set({ pushToken: "ExponentPushToken[replacement1]" }).where(eq(schema.mobileDevices.id, device.id));
    await checkReceipts([ticket]);
    expect(await token()).toBe("ExponentPushToken[replacement1]");
    mockSend.mockResolvedValueOnce([{ ok: false, code: "DeviceNotRegistered", gone: true }]);
    expect(await sendTestPush({ ...device, pushToken: "ExponentPushToken[replacement1]" })).toBe("gone");
    expect(await token()).toBeNull();
  });
});

describe("on-call receipts", () => {
  const deliveryStatus = async (id: string) =>
    (await mockDatabase.select().from(schema.onCallDeliveries).where(eq(schema.onCallDeliveries.id, id)))[0]?.status;
  async function addOnCallDelivery(values: Partial<typeof schema.onCallDeliveries.$inferInsert> = {}) {
    const [row] = await mockDatabase.insert(schema.onCallDeliveries).values({
      organizationId: org.id, projectId: org.projectId, kind: "page", method: "push", status: "sent", userId: owner, sentAt: new Date(), ...values,
    }).returning();
    return row;
  }
  async function addPageDeliveryRows(deliveryId: string, phones: Array<{ id: string; pushToken: string | null }>, ticketIds: string[]) {
    const [alert] = await mockDatabase.insert(schema.mobileAlerts).values({
      userId: owner, projectId: org.projectId, kind: "incident", event: "paged", targetId: randomUUID(),
      title: "Checkout is down", body: "Needs you now", severity: "sev1", dedupeKey: `on-call:${deliveryId}`,
    }).returning();
    await mockDatabase.insert(schema.mobileDeliveries).values(phones.map((device, i) => ({
      alertId: alert.id, deviceId: device.id, sentAt: new Date(), ticketId: ticketIds[i]!, tokenHash: pushTokenHash(device.pushToken!),
    })));
  }
  const ticketFor = (device: { id: string; pushToken: string | null }, ticketId: string, extra = {}) =>
    ({ ticketId, deviceId: device.id, tokenHash: pushTokenHash(device.pushToken!), ...extra });
  const refused = (gone = false) => ({ ok: false, code: gone ? "DeviceNotRegistered" : "InvalidCredentials", gone });

  it("marks the page failed when its only phone refused the receipt", async () => {
    const phone = await addPhone(owner);
    const delivery = await addOnCallDelivery();
    const ticketId = `ticket-${randomUUID()}`;
    await addPageDeliveryRows(delivery.id, [phone.device], [ticketId]);
    mockReceipts.mockResolvedValue(new Map([[ticketId, refused()]]));
    await checkReceipts([ticketFor(phone.device, ticketId)]);
    expect(await deliveryStatus(delivery.id)).toBe("failed");
  });

  it("keeps the page sent when one of two phones refused and the other took it", async () => {
    const first = await addPhone(owner);
    const second = await addPhone(owner);
    const delivery = await addOnCallDelivery();
    const tickets = [`ticket-${randomUUID()}`, `ticket-${randomUUID()}`];
    await addPageDeliveryRows(delivery.id, [first.device, second.device], tickets);
    mockReceipts.mockResolvedValue(new Map<string, { ok: true } | { ok: false; code: string; gone: boolean }>([[tickets[0]!, refused()], [tickets[1]!, { ok: true }]]));
    await checkReceipts([ticketFor(first.device, tickets[0]!), ticketFor(second.device, tickets[1]!)]);
    expect(await deliveryStatus(delivery.id)).toBe("sent");
  });

  it("marks a test page failed when its onCallId ticket fails", async () => {
    const phone = await addPhone(owner);
    const delivery = await addOnCallDelivery({ kind: "test" });
    const ticketId = `ticket-${randomUUID()}`;
    mockReceipts.mockResolvedValue(new Map([[ticketId, refused()]]));
    await checkReceipts([ticketFor(phone.device, ticketId, { onCallId: delivery.id })]);
    expect(await deliveryStatus(delivery.id)).toBe("failed");
  });

  it("marks the page failed and drops the token when the only phone is no longer registered", async () => {
    const phone = await addPhone(owner);
    const delivery = await addOnCallDelivery();
    const ticketId = `ticket-${randomUUID()}`;
    await addPageDeliveryRows(delivery.id, [phone.device], [ticketId]);
    mockReceipts.mockResolvedValue(new Map([[ticketId, refused(true)]]));
    await checkReceipts([ticketFor(phone.device, ticketId)]);
    expect(await deliveryStatus(delivery.id)).toBe("failed");
    const [device] = await mockDatabase.select().from(schema.mobileDevices).where(eq(schema.mobileDevices.id, phone.device.id));
    expect(device?.pushToken).toBeNull();
  });

  it("changes no on-call delivery when an ordinary alert fails", async () => {
    const phone = await addPhone(owner);
    const delivery = await addOnCallDelivery();
    const ticketId = `ticket-${randomUUID()}`;
    const [alert] = await mockDatabase.insert(schema.mobileAlerts).values({
      userId: owner, projectId: org.projectId, kind: "incident", event: "created", targetId: randomUUID(),
      title: "Checkout is down", body: "New incident", severity: "sev1", dedupeKey: `incident:${randomUUID()}:created`,
    }).returning();
    await mockDatabase.insert(schema.mobileDeliveries).values({
      alertId: alert.id, deviceId: phone.device.id, sentAt: new Date(), ticketId, tokenHash: pushTokenHash(phone.device.pushToken!),
    });
    mockReceipts.mockResolvedValue(new Map([[ticketId, refused()]]));
    await checkReceipts([ticketFor(phone.device, ticketId)]);
    expect(await deliveryStatus(delivery.id)).toBe("sent");
  });

  it("never changes an email delivery of the same page", async () => {
    const phone = await addPhone(owner);
    const runId = await addOnCallRun(await addIncident(), owner);
    const [push] = await mockDatabase.select().from(schema.onCallDeliveries).where(eq(schema.onCallDeliveries.runId, runId));
    const [email] = await mockDatabase.insert(schema.onCallDeliveries).values({
      organizationId: org.id, projectId: org.projectId, kind: "page", runId, position: 0, userId: owner, method: "email", status: "sent", sentAt: new Date(),
    }).returning();
    const ticketId = `ticket-${randomUUID()}`;
    await addPageDeliveryRows(push!.id, [phone.device], [ticketId]);
    mockReceipts.mockResolvedValue(new Map([[ticketId, refused()]]));
    await checkReceipts([ticketFor(phone.device, ticketId)]);
    expect(await deliveryStatus(push!.id)).toBe("failed");
    expect(await deliveryStatus(email!.id)).toBe("sent");
  });
});

async function addJob(name = "Nightly", scope = org) {
  const [job] = await mockDatabase.insert(schema.jobs).values({ organizationId: scope.id, projectId: scope.projectId, name }).returning();
  return job;
}
async function addRun(jobId: string, status: "passed" | "failed" | "error" | "running", minutesAgo: number, values: Partial<typeof schema.runs.$inferInsert> = {}) {
  const at = new Date(Date.now() - minutesAgo * 60_000);
  const [run] = await mockDatabase
    .insert(schema.runs)
    .values({ jobId, projectId: org.projectId, status, createdAt: at, startedAt: at, completedAt: status === "running" ? null : at, ...values })
    .returning();
  return run;
}
async function addMonitor(name: string, values: Partial<typeof schema.monitors.$inferInsert> = {}) {
  const [monitor] = await mockDatabase
    .insert(schema.monitors)
    .values({ organizationId: org.id, projectId: org.projectId, name, type: "http_request", target: "https://example.com", status: "up", ...values })
    .returning();
  return monitor;
}

describe("failures without an incident", () => {
  it("retries only outstanding job phones on the next sweep", async () => {
    await addPhone(owner);
    await addPhone(viewer);
    await addRun((await addJob()).id, "failed", 3);
    mockSend.mockResolvedValueOnce([{ ok: true, id: "first" }, { ok: false, code: "Unreachable", gone: false }]);
    await expect(sweepMobileAlerts()).rejects.toThrow("not reached");
    await sweepMobileAlerts();
    expect(sentTo()).toHaveLength(3);
    expect(sentTo()[2].to).toBe(sentTo()[1].to);
  });

  it("keeps a resolved job failure tied to its original run", async () => {
    await addPhone(owner);
    const job = await addJob();
    const run = await addRun(job.id, "failed", 6);
    const incident = await addIncident({ status: "resolved", resolvedAt: new Date() });
    const [event] = await mockDatabase.insert(schema.sreAlertEvents).values({
      organizationId: org.id, projectId: org.projectId, fingerprintHash: "f", sourceType: "job", sourceId: job.id, title: "failed", firedAt: new Date(),
    }).returning();
    await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId: incident.id, alertEventId: event.id, alertFiredAt: run.completedAt });
    await addRun(job.id, "passed", 5);
    const next = await addRun(job.id, "failed", 4);
    await addRun(job.id, "error", 3, { errorDetails: RUN_CANCELLATION_MARKER });
    expect((await getMobileIncident(contextFor(org), incident.id))?.trigger.run?.id).toBe(run.id);
    await sweepMobileAlerts();
    expect(sentTo().map(message => message.data.targetId)).toEqual([next.id]);
  });

  it("uses the linked run even if another failure finished before incident creation", async () => {
    const job = await addJob();
    const run = await addRun(job.id, "failed", 5);
    await addRun(job.id, "failed", 2);
    const incident = await addIncident();
    const [history] = await mockDatabase.insert(schema.alertHistory).values({
      projectId: org.projectId, jobId: job.id, runId: run.id, type: "job_failed", message: "failed", target: job.name, targetType: "job", provider: "email",
    }).returning();
    const [event] = await mockDatabase.insert(schema.sreAlertEvents).values({
      organizationId: org.id, projectId: org.projectId, fingerprintHash: "f", sourceType: "job", sourceId: job.id, title: "failed", firedAt: new Date(),
    }).returning();
    await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId: incident.id, alertEventId: event.id });
    await mockDatabase.insert(schema.sreIncidentTimelineEvents).values({
      incidentId: incident.id, eventType: "state_change", eventData: { state: "created_from_alert_history", alertHistoryId: history.id },
    });
    expect((await getMobileIncident(contextFor(org), incident.id))?.trigger.run?.id).toBe(run.id);
  });

  it("reaches a monitor beyond the first hundred outages", async () => {
    await addPhone(owner);
    const rows = await mockDatabase.insert(schema.monitors).values(Array.from({ length: 101 }, (_, i) => ({
      organizationId: org.id, projectId: org.projectId, name: String(i), type: "http_request" as const, target: "https://example.com", status: "down" as const,
      alertConfig: { enabled: true, incidentEnabled: true } as (typeof schema.monitors.$inferInsert)["alertConfig"],
    }))).returning();
    const last = rows.sort((a, b) => a.id.localeCompare(b.id))[100];
    await mockDatabase.update(schema.monitors).set({ alertConfig: { ...last.alertConfig, incidentEnabled: false } as typeof last.alertConfig }).where(eq(schema.monitors.id, last.id));
    await mockDatabase.insert(schema.alertHistory).values(rows.map(monitor => ({
      message: "down", type: "monitor_failure" as const, target: monitor.name, targetType: "monitor" as const, projectId: org.projectId, monitorId: monitor.id,
      outageKey: randomUUID(), alertOrdinal: 1, provider: "email", sentAt: new Date(),
    })));
    await sweepMobileAlerts();
    expect(sentTo().map(message => message.title)).toEqual([last.name]);
  });

  it("tells about a job when it starts to fail, not each time, and not for a cancelled run", async () => {
    await addPhone(owner);
    const job = await addJob();
    await addRun(job.id, "passed", 30);
    await addRun(job.id, "error", 6, { errorDetails: RUN_CANCELLATION_MARKER });
    const first = await addRun(job.id, "failed", 5);
    await addRun(job.id, "failed", 2);
    await sweepMobileAlerts();
    await sweepMobileAlerts();
    expect(sentTo().map((message) => message.data.targetId)).toEqual([first.id]);
    expect(sentTo()[0]).toMatchObject({ title: "Nightly", body: "Job failed in Shop project" });
  });

  it.each(["failed", "error"] as const)("does not ring for a run (stored as %s) that a worker restart cut off, but rings for the real failure after it", async (status) => {
    await addPhone(owner);
    const job = await addJob();
    await addRun(job.id, "passed", 30);
    await addRun(job.id, status, 6, { errorDetails: WORKER_INTERRUPTED_ERROR });
    const real = await addRun(job.id, "failed", 4);
    await sweepMobileAlerts();
    expect(sentTo().map((message) => message.data.targetId)).toEqual([real.id]);
  });

  it("waits a minute, and leaves the job to its incident when one opens", async () => {
    await addPhone(owner);
    const job = await addJob();
    await addRun(job.id, "failed", 0.5);
    await sweepMobileAlerts();
    expect(mockSend).not.toHaveBeenCalled();
    const [event] = await mockDatabase
      .insert(schema.sreAlertEvents)
      .values({ organizationId: org.id, projectId: org.projectId, fingerprintHash: "f", sourceType: "job", sourceId: job.id, title: "Nightly failed", firedAt: new Date() })
      .returning();
    const incident = await addIncident();
    await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId: incident.id, alertEventId: event.id });
    await sweepMobileAlerts(new Date(Date.now() + 2 * 60_000));
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("follows a monitor's own alert once per outage when incidents are off", async () => {
    await addPhone(owner);
    const alertConfig = { enabled: true, incidentEnabled: false } as (typeof schema.monitors.$inferInsert)["alertConfig"];
    const silent = await addMonitor("API", { status: "down", alertConfig });
    const withIncident = await addMonitor("Web", { status: "down", alertConfig: { ...alertConfig, incidentEnabled: true } as typeof alertConfig });
    const outageKey = randomUUID();
    for (const [monitor, ordinal] of [[silent, 1], [silent, 2], [withIncident, 1]] as const) {
      await mockDatabase.insert(schema.alertHistory).values({
        message: "down", type: "monitor_failure", target: monitor.name, targetType: "monitor", projectId: org.projectId, monitorId: monitor.id,
        outageKey: monitor === silent ? outageKey : randomUUID(), alertOrdinal: ordinal, provider: "email", sentAt: new Date(),
      });
    }
    await sweepMobileAlerts();
    await sweepMobileAlerts();
    expect(sentTo().map((message) => message.title)).toEqual(["API"]);
  });

  it("warns a phone nobody opens before its sign-in ends, every three days, until someone does", async () => {
    const day = 86_400_000;
    const phone = await addPhone(owner);
    await addPhone(viewer, { pushToken: null });
    const end = phone.session.expiresAt.getTime();
    const at = (daysBefore: number) => new Date(end - daysBefore * day);
    await sweepMobileAlerts(at(8));
    expect(mockSend).not.toHaveBeenCalled();
    // Not lost when the push service is away.
    mockSend.mockRejectedValueOnce(new Error("offline"));
    await expect(sweepMobileAlerts(at(6.9))).rejects.toThrow("offline");
    mockSend.mockClear();
    expect(await sweepMobileAlerts(at(6.9))).toHaveLength(1);
    await sweepMobileAlerts(at(6.8));
    expect(sentTo()).toEqual([expect.objectContaining({ to: phone.device.pushToken, body: "This phone is signed out in 7 days unless you open the app.", data: { kind: "notice" }, categoryId: undefined })]);
    await sweepMobileAlerts(at(3.8));
    expect(mockSend).toHaveBeenCalledTimes(2);

    const [device] = await mockDatabase.select().from(schema.mobileDevices).where(eq(schema.mobileDevices.id, phone.device.id));
    await updateDevice(device, {}, at(0.7));
    await sweepMobileAlerts(at(0.7));
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  it("removes alerts after 7 days", async () => {
    const row = { userId: owner, projectId: org.projectId, kind: "job" as const, event: "failed", targetId: randomUUID(), title: "t", body: "b" };
    await mockDatabase.insert(schema.mobileAlerts).values([
      { ...row, dedupeKey: "old", createdAt: new Date(Date.now() - 8 * 86_400_000) },
      { ...row, dedupeKey: "new" },
    ]);
    await sweepMobileAlerts();
    expect((await mockDatabase.select().from(schema.mobileAlerts)).map((alert) => alert.dedupeKey)).toEqual(["new"]);
  });
});

describe("screens", () => {
  it("counts each monitor once and lists what needs a look, in this project only", async () => {
    await addMonitor("Up");
    const down = await addMonitor("Down", { status: "down", lastStatusChangeAt: new Date() });
    await addMonitor("Paused", { status: "paused" });
    await addMonitor("Elsewhere", { organizationId: other.id, projectId: other.projectId, status: "down" });
    const failing = await addJob("Failing");
    const recovered = await addJob("Recovered");
    await addRun(failing.id, "failed", 20);
    const cancelled = await addRun(failing.id, "error", 10, { errorDetails: RUN_CANCELLATION_MARKER });
    await addRun(recovered.id, "failed", 20);
    await addRun(recovered.id, "passed", 10);
    await addRun(recovered.id, "failed", 5, { errorDetails: WORKER_INTERRUPTED_ERROR });
    const incident = await addIncident();
    const [page] = await mockDatabase
      .insert(schema.statusPages)
      .values({ organizationId: org.id, projectId: org.projectId, name: "Shop status", subdomain: randomUUID().slice(0, 12), status: "published" })
      .returning();

    const home = await getMobileHome(contextFor(org));
    expect(home.monitors).toMatchObject({ counts: { up: 1, down: 1, paused: 1, planned: 0, pending: 0 }, down: [{ id: down.id }] });
    expect(home.failedJobs?.map((row) => row.jobName)).toEqual(["Failing"]);
    expect(home.incidents?.open.map((row) => row.id)).toEqual([incident.id]);
    expect(home.statusPages).toEqual([{ id: page.id, name: "Shop status", incident: null }]);
    expect((await getMobileHome(contextFor(other, outsider))).incidents?.open).toEqual([]);

    expect(await getMobileRun(contextFor(org), cancelled.id)).toMatchObject({ status: "cancelled", reason: null, job: { name: "Failing" } });
    expect(await getMobileRun(contextFor(other, outsider), cancelled.id)).toBeNull();
  });

  it("names the page run of the outage it shows", async () => {
    const incident = await addIncident();
    const shown = async () => (await getMobileIncident(contextFor(org), incident.id))?.incident.runId;
    const open = async () => (await client`INSERT INTO on_call_runs (id, organization_id, project_id, incident_id, opened_at, steps, repeat_count)
      SELECT gen_random_uuid(), organization_id, project_id, id, coalesce(reopened_at, created_at), '[]', 0 FROM sre_incidents WHERE id = ${incident.id} RETURNING id`)[0]!.id;
    expect(await shown()).toBeNull();
    const first = await open();
    expect(await shown()).toBe(first);
    await client`UPDATE sre_incidents SET reopened_at = now() WHERE id = ${incident.id}`;
    expect(await shown()).toBeNull();
    const second = await open();
    expect(await shown()).toBe(second);
  });

  it("does not show an investigation that started before the incident reopened", async () => {
    const reopenedAt = new Date("2026-12-30T12:00:00Z");
    const incident = await addIncident({ createdAt: new Date("2026-12-30T10:00:00Z"), reopenedAt });
    const addInvestigation = (createdAt: Date, completedAt: Date) =>
      mockDatabase
        .insert(schema.sreInvestigationRuns)
        .values({
          organizationId: org.id,
          projectId: org.projectId,
          incidentId: incident.id,
          agentType: "investigation",
          status: "completed",
          modelId: "test-model",
          createdAt,
          completedAt,
        })
        .returning();
    await addInvestigation(new Date(reopenedAt.getTime() - 60_000), new Date(reopenedAt.getTime() - 30_000));
    expect((await getMobileIncident(contextFor(org), incident.id))?.investigation).toBeNull();
    const [after] = await addInvestigation(new Date(reopenedAt.getTime() + 60_000), new Date(reopenedAt.getTime() + 90_000));
    expect((await getMobileIncident(contextFor(org), incident.id))?.investigation?.id).toBe(after.id);
  });

  it("shows the AI's cause without its Markdown marks", async () => {
    const incident = await addIncident();
    await client`UPDATE sre_incidents SET root_cause_summary = ${"**Likely cause:** the `checkout-api` deploy"} WHERE id = ${incident.id}`;
    expect((await getMobileIncident(contextFor(org), incident.id))?.incident.rootCause).toBe("Likely cause: the checkout-api deploy");
  });

  it("shows an incident with the check that failed, and nothing to another organization", async () => {
    const monitor = await addMonitor("Checkout", { status: "down" });
    const incident = await addIncident();
    const [event] = await mockDatabase
      .insert(schema.sreAlertEvents)
      .values({ organizationId: org.id, projectId: org.projectId, fingerprintHash: "f", sourceType: "monitor", sourceId: monitor.id, title: "down", firedAt: new Date() })
      .returning();
    await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId: incident.id, alertEventId: event.id });
    await mockDatabase.insert(schema.monitorResults).values({ monitorId: monitor.id, checkedAt: incident.createdAt, status: "down", isUp: false, isStatusChange: true, details: { errorMessage: "HTTP 503" } });

    await mockDatabase.insert(schema.monitorResults).values({ monitorId: monitor.id, checkedAt: new Date(Date.now() + 60_000), status: "down", isUp: false, isStatusChange: true, details: { errorMessage: "later" } });
    const detail = await getMobileIncident(contextFor(org), incident.id);
    expect(detail).toMatchObject({ incident: { title: "Checkout is down", suggestedFix: null }, trigger: { monitor: { name: "Checkout" }, failure: { message: "HTTP 503", screenshotUrl: null }, run: null } });
    expect(detail?.people.map((person) => person.id)).toContain(owner);
    expect(await getMobileIncident(contextFor(other, outsider), incident.id)).toBeNull();
  });

  const shot = `data/${"a".repeat(40)}.png`;
  const report = {
    counts: { failed: 1, flaky: 0, passed: 1, skipped: 1 },
    tests: [
      { title: "Place order", group: "Checkout", status: "failed", durationMs: 6166, failure: 0 },
      { title: "Sign in", group: null, status: "passed", durationMs: 1215, failure: null },
      { title: "Gift card", group: null, status: "skipped", durationMs: 0, failure: null },
    ],
    failures: [{ title: "Place order", message: "Button not found", screenshot: shot, line: 3, testId: null, alone: true }],
  };

  it("lists a finished run's tests from its report, and names the report only when there is one", async () => {
    const job = await addJob();
    const addReport = (runId: string) => mockDatabase.insert(schema.reports).values({ entityType: "job", entityId: runId, status: "failed", reportPath: "x", s3Url: `http://storage/reports/${runId}/index.html` });
    const failed = await addRun(job.id, "failed", 5);
    await addReport(failed.id);
    mockReport.mockResolvedValue(report);
    expect(await getMobileRun(contextFor(org), failed.id)).toMatchObject({
      reportPath: `/report/run/${failed.id}`,
      report: {
        counts: report.counts,
        tests: [
          { title: "Place order", status: "failed", message: "Button not found", screenshotUrl: `/api/test-results/${failed.id}/report/${shot}` },
          { title: "Sign in", status: "passed", message: null, screenshotUrl: null },
          { title: "Gift card", status: "skipped" },
        ],
      },
      failures: [{ title: "Place order", message: "Button not found" }],
    });

    // Only what the phone app reads leaves the report.
    expect((await getMobileRun(contextFor(org), failed.id))!.failures).toEqual([{ title: "Place order", message: "Button not found", screenshotUrl: `/api/test-results/${failed.id}/report/${shot}` }]);

    const passed = await addRun(job.id, "passed", 4);
    await addReport(passed.id);
    expect(await getMobileRun(contextFor(org), passed.id)).toMatchObject({ failures: [], report: { counts: report.counts } });
    mockReport.mockClear();
    for (const status of ["running", "passed"] as const) {
      expect(await getMobileRun(contextFor(org), (await addRun(job.id, status, 1)).id)).toMatchObject({ report: null, reportPath: null });
    }
    // The report of a run that has not ended is not read.
    const running = await addRun(job.id, "running", 1);
    await addReport(running.id);
    expect(await getMobileRun(contextFor(org), running.id)).toMatchObject({ report: null, reportPath: null });
    expect(mockReport).not.toHaveBeenCalled();
  });

  it("finds the project of a link only among the given projects", async () => {
    const incident = await addIncident();
    const run = await addRun((await addJob()).id, "failed", 1);
    const monitor = await addMonitor("API");
    const mine = [org.projectId];
    expect(await projectOfLink(mine, "incident", incident.id)).toBe(org.projectId);
    expect(await projectOfLink(mine, "run", run.id)).toBe(org.projectId);
    expect(await projectOfLink([other.projectId, ...mine], "monitor", monitor.id)).toBe(org.projectId);
    for (const [kind, id] of [["incident", incident.id], ["run", run.id], ["monitor", monitor.id]] as const) {
      expect(await projectOfLink([other.projectId], kind, id)).toBeNull();
      expect(await projectOfLink([], kind, id)).toBeNull();
    }
    expect(await projectOfLink(mine, "run", incident.id)).toBeNull();
    await mockDatabase.update(schema.monitors).set({ deletingAt: new Date() }).where(eq(schema.monitors.id, monitor.id));
    await mockDatabase.update(schema.jobs).set({ deletingAt: new Date() }).where(eq(schema.jobs.id, run.jobId!));
    expect(await projectOfLink(mine, "monitor", monitor.id)).toBeNull();
    expect(await projectOfLink(mine, "run", run.id)).toBeNull();
  });

  it("shows one check with its evidence, to its own project and monitor only", async () => {
    const monitor = await addMonitor("Checkout", { type: "synthetic_test" });
    const second = await addMonitor("Second");
    const executionId = randomUUID();
    const add = async (values: Partial<typeof schema.monitorResults.$inferInsert>) =>
      (await mockDatabase.insert(schema.monitorResults).values({ monitorId: monitor.id, checkedAt: new Date(), status: "down", isUp: false, isStatusChange: false, location: "eu-central", ...values }).returning())[0]!;
    const browser = await add({ details: { errorMessage: "Test failed" }, testExecutionId: executionId, testReportS3Url: "http://storage/reports/a/index.html" });
    mockReport.mockResolvedValue(report);
    const read = (id = browser.id, monitorId = monitor.id, context = contextFor(org)) => getMobileCheck(context, monitorId, id);
    expect(await read()).toEqual({
      id: browser.id, at: browser.checkedAt, location: "eu-central", isUp: false, responseTimeMs: null, inMaintenance: false,
      failure: { message: "Button not found", testTitle: "Place order", screenshotUrl: `/api/test-results/${executionId}/report/${shot}` },
      reportPath: `/report/monitor/${monitor.id}?report=${executionId}`, reportMissing: false,
    });
    expect(await read(browser.id, second.id)).toBeNull();
    expect(await read(browser.id, monitor.id, contextFor(other, outsider))).toBeNull();

    // Its report could not be read here: the stored error is there, and the web page may still open the report.
    mockReport.mockResolvedValue(null);
    expect(await read()).toMatchObject({ failure: { message: "Test failed", screenshotUrl: null }, reportPath: `/report/monitor/${monitor.id}?report=${executionId}`, reportMissing: true });
    const passed = await add({ status: "up", isUp: true, responseTimeMs: 182, testReportS3Url: "http://storage/reports/b/index.html" });
    mockReport.mockClear();
    expect(await read(passed.id)).toMatchObject({ isUp: true, responseTimeMs: 182, failure: null, reportPath: null, reportMissing: false });
    // It can be large, and there is nothing to read it for.
    expect(mockReport).not.toHaveBeenCalled();
  });

  it("names who acknowledged and who did each entry, but nobody outside the organization", async () => {
    const incident = await addIncident({ assigneeUserId: owner, acknowledgedAt: new Date(), acknowledgedByUserId: viewer });
    await mockDatabase.insert(schema.sreIncidentTimelineEvents).values([viewer, outsider].map((actorUserId, n) => (
      { incidentId: incident.id, eventType: "state_change" as const, actorType: "user" as const, actorUserId, eventData: { state: "acknowledged" }, createdAt: new Date(Date.now() - n * 60_000) })));
    const shown = (await getMobileIncident(contextFor(org), incident.id))!;
    expect(shown.incident).toMatchObject({ assigneeUserId: owner, assigneeName: "Owner", acknowledgedByUserId: viewer, acknowledgedByName: "Viewer" });
    expect(shown.timeline.map((event) => event.actor)).toEqual(["Viewer", null]);
    await mockDatabase.update(schema.sreIncidents).set({ acknowledgedByUserId: outsider }).where(eq(schema.sreIncidents.id, incident.id));
    expect((await getMobileIncident(contextFor(org), incident.id))!.incident.acknowledgedByName).toBeNull();
  });

  it("adds a note once however often it is sent, and never answers for another person's, incident's or text's", async () => {
    const [incident, second] = [await addIncident(), await addIncident({ incidentNumber: 2 })];
    const actor = { organizationId: org.id, projectId: org.projectId, userId: owner };
    const requestId = randomUUID();
    const both = await Promise.all([1, 2].map(() => addIncidentUpdate(actor, incident.id, "Rolling back", requestId)));
    expect(both).toEqual([1, 2].map(() => expect.objectContaining({ ok: true, eventId: requestId })));
    const refused = { ok: false, code: "invalid" };
    expect(await addIncidentUpdate({ ...actor, userId: viewer }, incident.id, "Rolling back", requestId)).toMatchObject(refused);
    expect(await addIncidentUpdate(actor, second.id, "Rolling back", requestId)).toMatchObject(refused);
    expect(await addIncidentUpdate(actor, incident.id, "Something else", requestId)).toMatchObject(refused);
    expect(await client`SELECT incident_id, event_data->>'text' AS text FROM sre_incident_timeline_events WHERE event_type = 'comment'`).toEqual([{ incident_id: incident.id, text: "Rolling back" }]);
  });

  it("gives each timeline line an icon and joins repeated paging", async () => {
    const incident = await addIncident();
    const states = ["paged", "failed", "paged"];
    await mockDatabase.insert(schema.sreIncidentTimelineEvents).values([
      ...states.map((state, n) => ({ incidentId: incident.id, eventType: "notification" as const, actorType: "system" as const, eventData: { kind: "on_call", state, assigneeUserId: owner, step: 1 }, createdAt: new Date(Date.now() - (9 - n) * 60_000) })),
      { incidentId: incident.id, eventType: "state_change" as const, actorType: "user" as const, actorUserId: owner, eventData: { state: "acknowledged" }, createdAt: new Date() },
    ]);
    const timeline = (await getMobileIncident(contextFor(org), incident.id))!.timeline;
    expect(timeline[0]).toMatchObject({ title: "Acknowledged", icon: "user-check", tone: "amber", group: null });
    expect(timeline.slice(1).map((event) => event.icon)).toEqual(["bell", "warning", "bell"]);
    expect(new Set(timeline.slice(1).map((event) => JSON.stringify(event.group)))).toEqual(new Set([JSON.stringify({ id: timeline[3]!.id, title: "Paged 1 person, 1 message or call could not be sent" })]));
  });
});

/** A daily schedule that started yesterday, so the second person is on call today. */
async function addSchedule(memberIds: string[]) {
  const [schedule] = await mockDatabase.insert(schema.onCallSchedules).values({
    organizationId: org.id, name: "Primary", timezone: "UTC", rotation: "daily", handoffTime: "00:00",
    anchorDate: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
  }).returning();
  await mockDatabase.insert(schema.onCallScheduleMembers).values(memberIds.map((userId, position) => ({ scheduleId: schedule.id, userId, position })));
  return schedule;
}

it("tells a lost shift by email and on the phone, at most three times an hour", async () => {
  await addPhone(owner);
  const schedule = await addSchedule([owner]);
  await mockDatabase.insert(schema.escalationPolicies).values({
    organizationId: org.id, projectId: org.projectId, name: "Checkout", steps: [{ targetType: "schedule", targetId: schedule.id, waitMinutes: 5 }],
  });
  const second = await addUser("Second", org.id, "org_owner");
  for (let i = 0; i < 4; i += 1) {
    await mockDatabase.transaction(async (tx) => {
      const now = new Date();
      const endsAt = new Date(now.getTime() + 3_600_000);
      const tell = await watchShifts(tx as unknown as Parameters<typeof watchShifts>[0], schedule, second, now);
      const [cover] = await tx.insert(schema.onCallOverrides).values({ scheduleId: schedule.id, userId: second, startsAt: now, endsAt }).returning();
      await tell(now, endsAt);
      await tx.delete(schema.onCallOverrides).where(eq(schema.onCallOverrides.id, cover.id));
    });
  }
  const rows = await mockDatabase.select().from(schema.onCallDeliveries);
  expect(rows.every((row) => row.kind === "removed" && row.userId === owner)).toBe(true);
  expect(rows.map((row) => row.method).sort()).toEqual(["email", "email", "email", "push", "push", "push"]);
});

describe("deleting an account", () => {
  const remove = (userId: string, confirmedOrganizationIds: string[] = []) =>
    deleteUserAccount({ userId, actorUserId: userId, confirmedOrganizationIds, deletedOrganizationIds: [], onOrganizationRequested: async () => {}, audit: async () => {} });

  it("keeps one owner when both delete concurrently", async () => {
    const second = await addUser("Second", org.id, "org_owner");
    const results = await Promise.all([remove(owner), remove(second)]);
    expect(results).toEqual(expect.arrayContaining([{ ok: true }, expect.objectContaining({ reason: "sole_owner" })]));
  });

  it("names an organization that would be left without an owner", async () => {
    expect(await soleOwnedOrganization(owner)).toMatchObject({ id: org.id });
    expect(await soleOwnedOrganization(viewer)).toBeNull();
    expect(await soleOwnedOrganization(outsider)).toBeNull();
  });

  it("deletes the person with their phones and keeps what they made", async () => {
    await addPhone(viewer);
    const job = await addJob();
    await mockDatabase.update(schema.jobs).set({ createdByUserId: viewer }).where(eq(schema.jobs.id, job.id));
    expect(await remove(viewer)).toEqual({ ok: true });
    expect(await mockDatabase.select().from(schema.user).where(eq(schema.user.id, viewer))).toHaveLength(0);
    expect(await mockDatabase.select().from(schema.mobileDevices)).toHaveLength(0);
    expect((await mockDatabase.select().from(schema.jobs))[0].createdByUserId).toBeNull();
  });

  it("keeps whoever is on call when someone else on the schedule is deleted", async () => {
    const second = await addUser("Second", org.id, "org_owner");
    const schedule = await addSchedule([viewer, owner, second]);
    const onCall = async () => {
      const now = new Date();
      return onCallAt((await loadRotation({ organizationId: org.id, projectId: null }, schedule.id, now))!, now)?.userId;
    };
    expect(await onCall()).toBe(owner);
    expect(await remove(viewer)).toEqual({ ok: true });
    expect(await onCall()).toBe(owner);
  });

  it("keeps the account when ownership was transferred to it after the check", async () => {
    await mockDatabase.update(schema.member).set({ role: "org_admin" }).where(eq(schema.member.userId, owner));
    await mockDatabase.update(schema.member).set({ role: "org_owner" }).where(eq(schema.member.userId, viewer));
    expect(await remove(viewer)).toMatchObject({ ok: false, reason: "sole_owner", organization: { id: org.id } });
    expect(await mockDatabase.select().from(schema.user).where(eq(schema.user.id, viewer))).toHaveLength(1);
  });

  it("asks again when the last other member hands over and leaves while the account is being deleted", async () => {
    let removal!: ReturnType<typeof remove>;
    await mockDatabase.transaction(async (tx) => {
      await tx.select({ id: schema.organization.id }).from(schema.organization).where(eq(schema.organization.id, org.id)).for("update");
      removal = remove(viewer);
      for (let waiting = 0; !waiting; await new Promise((resolve) => setTimeout(resolve, 10))) {
        [{ waiting }] = await mockDatabase.execute<{ waiting: number }>(sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
      }
      await tx.update(schema.member).set({ role: "org_owner" }).where(eq(schema.member.userId, viewer));
      await tx.delete(schema.member).where(and(eq(schema.member.organizationId, org.id), ne(schema.member.userId, viewer)));
    });
    expect(await removal).toMatchObject({ ok: false, reason: "confirm_organizations", organizations: [{ id: org.id }] });
    expect(await mockDatabase.select().from(schema.user).where(eq(schema.user.id, viewer))).toHaveLength(1);
  });

  it("asks again when the first sign-in creates an organization while the account is being deleted", async () => {
    await mockDatabase.delete(schema.member).where(eq(schema.member.userId, viewer));
    let removal!: ReturnType<typeof remove>;
    const created = await mockDatabase.transaction(async (tx) => {
      await tx.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.id, viewer)).for("update");
      const [own] = await tx.insert(schema.organization).values({ name: "Own", createdAt: new Date() }).returning();
      await tx.insert(schema.member).values({ organizationId: own.id, userId: viewer, role: "org_owner", createdAt: new Date() });
      removal = remove(viewer);
      for (let waiting = 0; !waiting; await new Promise((resolve) => setTimeout(resolve, 10))) {
        [{ waiting }] = await mockDatabase.execute<{ waiting: number }>(sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
      }
      return own;
    });
    expect(await removal).toMatchObject({ ok: false, reason: "confirm_organizations", organizations: [{ id: created.id }] });
    expect(await mockDatabase.select().from(schema.user).where(eq(schema.user.id, viewer))).toHaveLength(1);
  });

  it("lets two requests to delete the same account finish", async () => {
    const [entry] = await mockDatabase.insert(schema.auditLogs).values({ userId: outsider, action: "sign_in" }).returning();
    await mockDatabase.delete(schema.member).where(eq(schema.member.userId, outsider));
    let removals!: Promise<unknown>;
    await mockDatabase.transaction(async (tx) => {
      // Holds both where they would already share the lock on the person.
      await tx.select({ id: schema.auditLogs.id }).from(schema.auditLogs).where(eq(schema.auditLogs.id, entry.id)).for("update");
      removals = Promise.all([remove(outsider), remove(outsider)]);
      for (let waiting = 0; waiting < 2; await new Promise((resolve) => setTimeout(resolve, 10))) {
        [{ waiting }] = await mockDatabase.execute<{ waiting: number }>(sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`);
      }
    });
    expect(await removals).toEqual([{ ok: true }, { ok: true }]);
    expect(await mockDatabase.select().from(schema.user).where(eq(schema.user.id, outsider))).toHaveLength(0);
  });

  it("asks before an organization goes too, then schedules it", async () => {
    expect(await remove(outsider)).toMatchObject({ ok: false, reason: "confirm_organizations", organizations: [{ id: other.id }] });
    expect(await remove(outsider, [other.id])).toEqual({ ok: true });
    const [row] = await mockDatabase.select().from(schema.organization).where(eq(schema.organization.id, other.id));
    expect(row).toBeDefined();
    expect(await mockDatabase.select().from(schema.user).where(eq(schema.user.id, outsider))).toHaveLength(0);
  });
});
