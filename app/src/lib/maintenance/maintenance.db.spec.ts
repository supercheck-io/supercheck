/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import * as schema from "@/db/schema";
import { v7 as uuidv7 } from "uuid";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkMaintenanceWriteRateLimit: jest.fn(async () => ({ allowed: true, remaining: 10 })) }));
const checkAndIncrement = jest.fn();
jest.mock("@/lib/api-key-rate-limiter", () => ({ apiKeyRateLimiter: { checkAndIncrement: (...a: unknown[]) => checkAndIncrement(...a) } }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
// Permission checks stay real; only the auth module, which reads the database at import, is stubbed.
jest.mock("@/utils/auth", () => ({ auth: {} }));
// Lets one test deny only status_page rights, which no built-in role does while allowing monitor deletes.
let mockDenyStatusPage = false;
jest.mock("@/lib/rbac/middleware", () => {
  const actual = jest.requireActual("@/lib/rbac/middleware");
  return { ...actual, checkPermissionWithContext: (...args: Parameters<typeof actual.checkPermissionWithContext>) =>
    mockDenyStatusPage && args[0] === "status_page" ? false : actual.checkPermissionWithContext(...args) };
});

import { isIncidentPagingSuppressed, isMonitorInMaintenance, monitorsInMaintenance } from "./predicate";
import {
  advanceMaintenanceWindows,
  cancelMaintenanceWindow,
  createMaintenanceWindow,
  deleteMaintenanceWindow,
  endMaintenanceWindow,
  extendMaintenanceWindow,
  getMaintenanceWindow,
  linkStatusPagePost,
  listMaintenanceWindows,
  updateMaintenanceWindow,
} from "./windows";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `maintenance_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

const org = uuidv7();
const otherOrg = uuidv7();
const project = uuidv7();
const otherProject = uuidv7();
const user = uuidv7();
const [monA, monB, monLate, monOther] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
const service = uuidv7();
const actor = { userId: user, organizationId: org, orgPendingDeletion: false, project: { id: project, userRole: "project_editor" } };
const admin = { ...actor, project: { id: project, userRole: "project_admin" } };
const otherActor = { userId: user, organizationId: otherOrg, orgPendingDeletion: false, project: { id: otherProject, userRole: "org_owner" } };

const MIN = 60_000;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const hm = (d: Date) => d.toISOString().slice(11, 16);
/** Taken once per test: two windows built in different minutes would not be identical. */
let testStart = Date.now();
beforeEach(() => { testStart = Date.now(); });
/** A UTC one-off starting `offsetMin` from now. */
const oneOff = (offsetMin: number, duration = 60, extra: Record<string, unknown> = {}) => {
  const start = new Date(Math.ceil((testStart + offsetMin * MIN) / MIN) * MIN);
  return { title: "Deploy", scope: "monitors" as const, targets: { monitorIds: [monA] }, recurrence: "once" as const, timezone: "UTC", localStartTime: hm(start), durationMinutes: duration, startsOn: ymd(start), ...extra };
};
/** A UTC weekly series starting at 02:00 on `startsOn`. */
const weekly = (weekdays: number[], startsOn: string, extra: Record<string, unknown> = {}) => ({
  title: "Deploy", scope: "monitors" as const, targets: { monitorIds: [monA] }, recurrence: "weekly" as const, timezone: "UTC",
  localStartTime: "02:00", durationMinutes: 60, startsOn, weekdays, ...extra,
});
/**
 * A date three days ahead, its weekday, and the same weekday a week earlier: both series' next occurrence is `next`.
 * Never today, so the 02:00 start cannot fall between the two dates whatever time the test runs.
 */
function sameWeekday() {
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 3));
  return { day: next.getUTCDay(), next: ymd(next), before: ymd(new Date(next.getTime() - 7 * 24 * 60 * MIN)) };
}

const pastStart = { ok: false, code: "invalid", error: "The start must be in the future.", fieldErrors: { startsOn: "The start must be in the future." } };
/** A status page with one component, as a window's status page choice. */
async function statusPage(name: string) {
  const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, ${name}, ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
  const [component] = await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (uuidv7(), ${page!.id}, 'C') RETURNING id`;
  return { statusPageId: page!.id as string, componentIds: [component!.id as string] };
}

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
  client = postgres(url.toString(), { max: 2, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
  await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, 'o', ${org}, now()), (${otherOrg}, 'x', ${otherOrg}, now())`;
  await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${project}, ${org}, 'p', ${project}), (${otherProject}, ${otherOrg}, 'q', ${otherProject})`;
  await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${user}, 'u', 'u@example.com', true, now(), now())`;
  await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target) VALUES
    (${monA}, ${org}, ${project}, 'A', 'http_request', 'https://example.com/a'),
    (${monB}, ${org}, ${project}, 'B', 'http_request', 'https://example.com/b'),
    (${monLate}, ${org}, ${project}, 'Late', 'http_request', 'https://example.com/l'),
    (${monOther}, ${otherOrg}, ${otherProject}, 'Other', 'http_request', 'https://example.com/o')`;
  await client`INSERT INTO sre_services (id, organization_id, project_id, name) VALUES (${service}, ${org}, ${project}, 'Checkout')`;
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

beforeEach(() => checkAndIncrement.mockReset().mockResolvedValue({ allowed: true }));
afterEach(async () => {
  await client`DELETE FROM maintenance_windows`;
});

describe("isMonitorInMaintenance (M5)", () => {
  it("covers only the scoped monitor, only inside the occurrence, never after cancel", async () => {
    const created = await createMaintenanceWindow(actor, oneOff(-2), "api");
    expect(created.ok).toBe(true);
    const now = new Date();
    expect(await isMonitorInMaintenance(monA, now)).toBe(true);
    expect(await isMonitorInMaintenance(monB, now)).toBe(false);
    expect(await isMonitorInMaintenance(monA, new Date(now.getTime() + 2 * 60 * MIN))).toBe(false);
    // A failure that fired before the window opened is not muted, even if handled now.
    expect(await isMonitorInMaintenance(monA, new Date(now.getTime() - 30 * MIN))).toBe(false);
    if (!created.ok) return;
    await client`UPDATE maintenance_windows SET cancelled_at = now() WHERE id = ${created.window.id}`;
    expect(await isMonitorInMaintenance(monA, now)).toBe(false);
  });

  it("monitorsInMaintenance returns the covered ids of a list in one query", async () => {
    expect(await monitorsInMaintenance([], new Date())).toEqual(new Set());
    expect((await createMaintenanceWindow(actor, oneOff(-2), "api")).ok).toBe(true);
    expect(await monitorsInMaintenance([monA, monB, monOther], new Date())).toEqual(new Set([monA]));
  });

  it("project scope covers every monitor in the project and none elsewhere", async () => {
    expect((await createMaintenanceWindow(actor, oneOff(-2, 60, { scope: "project", targets: {} }), "api")).ok).toBe(true);
    expect(await isMonitorInMaintenance(monB, new Date())).toBe(true);
    expect(await isMonitorInMaintenance(monOther, new Date())).toBe(false);
  });

  it("service scope covers a monitor mapped to the service after the window was created (AC13)", async () => {
    expect((await createMaintenanceWindow(actor, oneOff(-2, 60, { scope: "services", targets: { serviceIds: [service] } }), "api")).ok).toBe(true);
    expect(await isMonitorInMaintenance(monLate, new Date())).toBe(false);
    await client`INSERT INTO sre_service_resources (id, service_id, resource_type, resource_id) VALUES (${uuidv7()}, ${service}, 'monitor', ${monLate})`;
    expect(await isMonitorInMaintenance(monLate, new Date())).toBe(true);
    await client`DELETE FROM sre_service_resources WHERE resource_id = ${monLate}`;
  });

  it("keeps the status-page scheduled maintenance rule", async () => {
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    const [component] = await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (uuidv7(), ${page!.id}, 'C') RETURNING id`;
    await client`INSERT INTO status_page_component_monitors (component_id, monitor_id) VALUES (${component!.id}, ${monB})`;
    const [incident] = await client`INSERT INTO incidents (id, status_page_id, name, status, impact, scheduled_for, scheduled_until)
      VALUES (uuidv7(), ${page!.id}, 'm', 'scheduled', 'minor', now() - interval '5 minutes', now() + interval '1 hour') RETURNING id`;
    await client`INSERT INTO incident_components (id, incident_id, component_id, old_status, new_status) VALUES (uuidv7(), ${incident!.id}, ${component!.id}, 'operational', 'under_maintenance')`;
    expect(await isMonitorInMaintenance(monB, new Date())).toBe(true);
    // A window's post covers monB too, so listing windows for monB finds that window.
    const window = await createMaintenanceWindow(actor, oneOff(-2), "api");
    if (!window.ok) throw new Error(window.error);
    await client`UPDATE incidents SET maintenance_window_id = ${window.window.id} WHERE id = ${incident!.id}`;
    const forB = await listMaintenanceWindows(actor, { monitorId: monB });
    expect(forB.ok && forB.windows.map((w) => w.id)).toEqual([window.window.id]);
    await client`DELETE FROM incidents WHERE id = ${incident!.id}`;
  });

  it("still covers a result checked before the end once the window is ended or the tick ran", async () => {
    const created = await createMaintenanceWindow(actor, oneOff(-2), "api");
    if (!created.ok) throw new Error(created.error);
    const checkedBefore = new Date(Date.now() - MIN);
    expect((await endMaintenanceWindow(actor, created.window.id)).ok).toBe(true);
    expect(await isMonitorInMaintenance(monA, checkedBefore)).toBe(true);
    expect(await isMonitorInMaintenance(monA, new Date(Date.now() + MIN))).toBe(false);
    // The tick leaves a just-finished occurrence alone for a grace period.
    const recent = await createMaintenanceWindow(actor, oneOff(-2), "api");
    if (!recent.ok) throw new Error(recent.error);
    await client`UPDATE maintenance_windows SET occurrence_starts_at = now() - interval '30 minutes', occurrence_ends_at = now() - interval '2 minutes' WHERE id = ${recent.window.id}`;
    expect(await advanceMaintenanceWindows()).toBe(0);
    expect(await isMonitorInMaintenance(monA, new Date(Date.now() - 3 * MIN))).toBe(true);
  });
});

describe("isIncidentPagingSuppressed (M8, AC14)", () => {
  it("holds an automatic incident whose monitor is in maintenance, never a declared one", async () => {
    await createMaintenanceWindow(actor, oneOff(-2), "api");
    const [auto] = await client`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title, severity, status) VALUES (uuidv7(), ${org}, ${project}, 1, 'auto', 'sev2', 'triggered') RETURNING id`;
    const [alert] = await client`INSERT INTO sre_alert_events (id, organization_id, project_id, fingerprint_hash, source_type, source_id, title, fired_at, status)
      VALUES (uuidv7(), ${org}, ${project}, ${randomUUID().replaceAll("-", "")}, 'monitor', ${monA}, 'Failure', now(), 'firing') RETURNING id`;
    await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id, role) VALUES (uuidv7(), ${auto!.id}, ${alert!.id}, 'trigger')`;
    const [declared] = await client`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title, severity, status) VALUES (uuidv7(), ${org}, ${project}, 2, 'declared', 'sev2', 'triggered') RETURNING id`;
    await client`INSERT INTO sre_incident_resources (id, incident_id, resource_type, resource_id) VALUES (uuidv7(), ${declared!.id}, 'monitor', ${monA})`;
    expect(await isIncidentPagingSuppressed(auto!.id, new Date())).toBe(true);
    expect(await isIncidentPagingSuppressed(declared!.id, new Date())).toBe(false);
    expect(await isIncidentPagingSuppressed(auto!.id, new Date(Date.now() + 3 * 60 * MIN))).toBe(false);
  });
});

describe("window lifecycle (M10, AC12)", () => {
  it("answers not found, not invalid, for a canonical id that is not a version-4 UUID", async () => {
    const id = "11111111-1111-1111-1111-111111111111";
    expect(await endMaintenanceWindow(actor, id)).toMatchObject({ ok: false, code: "not_found" });
    expect(await cancelMaintenanceWindow(actor, id)).toMatchObject({ ok: false, code: "not_found" });
  });

  it("ends an active one-off at once and completes it", async () => {
    const created = await createMaintenanceWindow(actor, oneOff(-2), "api");
    if (!created.ok) throw new Error(created.error);
    expect(created.window.state).toBe("active");
    const ended = await endMaintenanceWindow(actor, created.window.id);
    expect(ended).toMatchObject({ ok: true, window: { state: "completed" } });
    expect(await isMonitorInMaintenance(monA, new Date())).toBe(false);
  });

  it("extends only an active window and never past 7 days", async () => {
    const created = await createMaintenanceWindow(actor, oneOff(-2), "api");
    if (!created.ok) throw new Error(created.error);
    const extended = await extendMaintenanceWindow(actor, created.window.id, { byMinutes: 30 });
    expect(extended.ok && extended.window.occurrenceEndsAt!.getTime() - created.window.occurrenceEndsAt!.getTime()).toBe(30 * MIN);
    expect(await extendMaintenanceWindow(actor, created.window.id, { byMinutes: 7 * 24 * 60 })).toMatchObject({ ok: false, code: "invalid" });
    const later = await createMaintenanceWindow(actor, oneOff(120), "api");
    if (!later.ok) throw new Error(later.error);
    expect(await extendMaintenanceWindow(actor, later.window.id, { byMinutes: 30 })).toMatchObject({ ok: false, code: "conflict" });
  });

  it("never shortens a window through extend", async () => {
    const created = await createMaintenanceWindow(actor, oneOff(-2), "api");
    if (!created.ok) throw new Error(created.error);
    const earlier = new Date(created.window.occurrenceEndsAt!.getTime() - 10 * MIN);
    expect(await extendMaintenanceWindow(actor, created.window.id, { until: earlier })).toMatchObject({ ok: false, code: "invalid", error: "The new end must be after the current end" });
    expect(await extendMaintenanceWindow(actor, created.window.id, { until: created.window.occurrenceEndsAt! })).toMatchObject({ ok: false, code: "invalid" });
    expect(await isMonitorInMaintenance(monA, new Date())).toBe(true);
  });

  it("refuses days that the schedule would drop", async () => {
    const created = await createMaintenanceWindow(actor, oneOff(60), "api");
    if (!created.ok) throw new Error(created.error);
    expect(await updateMaintenanceWindow(actor, created.window.id, { weekdays: [1] })).toMatchObject({ ok: false, code: "invalid", fieldErrors: { weekdays: expect.any(String) } });
    expect(await updateMaintenanceWindow(actor, created.window.id, { monthDay: 3 })).toMatchObject({ ok: false, code: "invalid", fieldErrors: { monthDay: expect.any(String) } });
    expect(await updateMaintenanceWindow(actor, created.window.id, { recurrence: "weekly", weekdays: [1] })).toMatchObject({ ok: true, window: { weekdays: [1] } });
  });

  it("lists a monitor-scoped window under the service its monitor is mapped to", async () => {
    await client`INSERT INTO sre_service_resources (id, service_id, resource_type, resource_id) VALUES (${uuidv7()}, ${service}, 'monitor', ${monB})`;
    const onMonitor = await createMaintenanceWindow(actor, oneOff(60, 60, { targets: { monitorIds: [monB] } }), "api");
    const unrelated = await createMaintenanceWindow(actor, oneOff(60, 60, { targets: { monitorIds: [monA] } }), "api");
    if (!onMonitor.ok || !unrelated.ok) throw new Error("create failed");
    const listed = await listMaintenanceWindows(actor, { serviceId: service });
    expect(listed.ok && listed.windows.map((w) => w.id)).toEqual([onMonitor.window.id]);
    await client`DELETE FROM sre_service_resources WHERE resource_id = ${monB}`;
  });

  it("lists in one order whatever the state filter: live soonest first, then past most recently ended first", async () => {
    const made = await Promise.all([60, 120, 180, 240, 300].map((offset) => createMaintenanceWindow(actor, oneOff(offset, 30), "api")));
    const [soon, later, endedEarlier, endedRecently, cancelledLongAgo] = made.map((result) => { if (!result.ok) throw new Error("create failed"); return result.window.id; });
    // Cancelled before its (still future) occurrence: it ended when it was cancelled, not at its planned end.
    await client`UPDATE maintenance_windows SET cancelled_at = now() - interval '5 hours' WHERE id = ${cancelledLongAgo}`;
    // A one-off whose occurrence is over counts as past even before the advance tick completes it.
    await client`UPDATE maintenance_windows SET occurrence_starts_at = now() - interval '3 hours', occurrence_ends_at = now() - interval '2 hours' WHERE id = ${endedEarlier}`;
    await client`UPDATE maintenance_windows SET cancelled_at = now(), occurrence_ends_at = now() - interval '1 hour' WHERE id = ${endedRecently}`;
    const all = await listMaintenanceWindows(actor);
    expect(all.ok && all.windows.map((w) => w.id)).toEqual([soon, later, endedRecently, endedEarlier, cancelledLongAgo]);
    const past = await listMaintenanceWindows(actor, { state: "past" });
    expect(past.ok && past.windows.map((w) => w.id)).toEqual([endedRecently, endedEarlier, cancelledLongAgo]);
  });

  it("keeps 10 minutes before a series' next occurrence when extending", async () => {
    // Daily 60 minutes, started 5 minutes ago: tomorrow starts 1440 minutes after today's start.
    const series = await createMaintenanceWindow(actor, { ...oneOff(-5), recurrence: "daily" }, "api");
    if (!series.ok) throw new Error(series.error);
    const toNextStart = 1440 - 60;
    expect(await extendMaintenanceWindow(actor, series.window.id, { byMinutes: toNextStart })).toMatchObject({ ok: false, code: "invalid" });
    expect(await extendMaintenanceWindow(actor, series.window.id, { byMinutes: toNextStart - 10 })).toMatchObject({ ok: true });
  });

  it("publishes through create: links the post, advances the version, returns the stored window, refuses MCP", async () => {
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S5', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    const [component] = await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (uuidv7(), ${page!.id}, 'C') RETURNING id`;
    const created = await createMaintenanceWindow(admin, oneOff(120, 60, { statusPages: [{ statusPageId: page!.id, componentIds: [component!.id] }] }), "api");
    if (!created.ok) throw new Error(created.error);
    expect(created).not.toHaveProperty("warning");
    const [row] = await client`SELECT created_at, updated_at FROM maintenance_windows WHERE id = ${created.window.id}`;
    expect(new Date(row!.updated_at).getTime()).toBeGreaterThan(new Date(row!.created_at).getTime());
    expect(created.window.updatedAt.getTime()).toBe(new Date(row!.updated_at).getTime());
    const [linked] = await client`SELECT status FROM incidents WHERE maintenance_window_id = ${created.window.id}`;
    expect(linked!.status).toBe("scheduled");
    // MCP is refused for a window on a status page.
    expect(await cancelMaintenanceWindow(admin, created.window.id, "mcp")).toMatchObject({ ok: false, code: "conflict" });
  });

  it("carries a title and description edit onto the window's status-page post", async () => {
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S5b', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    const [component] = await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (uuidv7(), ${page!.id}, 'C') RETURNING id`;
    const created = await createMaintenanceWindow(admin, oneOff(120, 60, { statusPages: [{ statusPageId: page!.id, componentIds: [component!.id] }] }), "api");
    if (!created.ok) throw new Error(created.error);
    expect(await updateMaintenanceWindow(admin, created.window.id, { title: "Renamed", description: "New details" }, "api")).toMatchObject({ ok: true });
    const [post] = await client`SELECT name, body FROM incidents WHERE maintenance_window_id = ${created.window.id}`;
    expect(post).toMatchObject({ name: "Renamed", body: "New details" });
    const [first] = await client`SELECT u.body FROM incident_updates u JOIN incidents i ON i.id = u.incident_id WHERE i.maintenance_window_id = ${created.window.id} ORDER BY u.created_at, u.id LIMIT 1`;
    expect(first!.body).toBe("New details");
    // Clearing the description falls back to the system message built from the current title.
    expect(await updateMaintenanceWindow(admin, created.window.id, { description: "" }, "api")).toMatchObject({ ok: true });
    const [cleared] = await client`SELECT u.body FROM incident_updates u JOIN incidents i ON i.id = u.incident_id WHERE i.maintenance_window_id = ${created.window.id} ORDER BY u.created_at, u.id LIMIT 1`;
    expect(cleared!.body).toBe("Scheduled Maintenance: Renamed");
  });

  it("keeps the post's reminder-relevant timestamp, a custom first update and its original language on a text edit", async () => {
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S5c', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    const [component] = await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (uuidv7(), ${page!.id}, 'C') RETURNING id`;
    const created = await createMaintenanceWindow(admin, oneOff(120, 60, { statusPages: [{ statusPageId: page!.id, componentIds: [component!.id] }] }), "api");
    if (!created.ok) throw new Error(created.error);
    const [before] = await client`SELECT updated_at FROM incidents WHERE maintenance_window_id = ${created.window.id}`;
    // The page language changed after the post was written in English.
    await client`UPDATE status_pages SET language = 'de' WHERE id = ${page!.id}`;
    expect(await updateMaintenanceWindow(admin, created.window.id, { title: "Renamed" }, "api")).toMatchObject({ ok: true });
    const [after] = await client`SELECT updated_at, name FROM incidents WHERE maintenance_window_id = ${created.window.id}`;
    expect(after!.name).toBe("Renamed");
    expect(new Date(after!.updated_at).getTime()).toBe(new Date(before!.updated_at).getTime());
    const first = () => client`SELECT u.id, u.body FROM incident_updates u JOIN incidents i ON i.id = u.incident_id WHERE i.maintenance_window_id = ${created.window.id} ORDER BY u.created_at, u.id LIMIT 1`;
    expect((await first())[0]!.body).toBe("Scheduled Maintenance: Renamed");
    // An owner-edited first update is not ours to overwrite.
    await client`UPDATE incident_updates SET body = 'Owner wrote this' WHERE id = ${(await first())[0]!.id}`;
    expect(await updateMaintenanceWindow(admin, created.window.id, { title: "Again" }, "api")).toMatchObject({ ok: true });
    expect((await first())[0]!.body).toBe("Owner wrote this");
  });

  it("moves the post's schedule and bumps its updated_at on a reschedule", async () => {
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S5d', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    const [component] = await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (uuidv7(), ${page!.id}, 'C') RETURNING id`;
    const created = await createMaintenanceWindow(admin, oneOff(120, 60, { statusPages: [{ statusPageId: page!.id, componentIds: [component!.id] }] }), "api");
    if (!created.ok) throw new Error(created.error);
    const [before] = await client`SELECT scheduled_for, scheduled_until, updated_at FROM incidents WHERE maintenance_window_id = ${created.window.id}`;
    const moved = oneOff(240, 30);
    expect(await updateMaintenanceWindow(admin, created.window.id, { localStartTime: moved.localStartTime, startsOn: moved.startsOn, durationMinutes: 30 }, "api")).toMatchObject({ ok: true });
    const [after] = await client`SELECT scheduled_for, scheduled_until, updated_at FROM incidents WHERE maintenance_window_id = ${created.window.id}`;
    expect(new Date(after!.scheduled_for).getTime()).toBeGreaterThan(new Date(before!.scheduled_for).getTime());
    expect(new Date(after!.scheduled_until).getTime() - new Date(after!.scheduled_for).getTime()).toBe(30 * MIN);
    expect(new Date(after!.updated_at).getTime()).toBeGreaterThan(new Date(before!.updated_at).getTime());
  });

  // SC-448: the notify choice made at creation could not be changed afterwards.
  it("changes the start and end notice choice of a window on a status page, only there and never through MCP", async () => {
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S448', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    const [component] = await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (uuidv7(), ${page!.id}, 'C') RETURNING id`;
    const created = await createMaintenanceWindow(admin, oneOff(120, 60, { statusPages: [{ statusPageId: page!.id, componentIds: [component!.id] }] }), "api");
    if (!created.ok) throw new Error(created.error);
    const flags = async () => (await client`SELECT deliver_notifications, auto_transition_deliver_notifications_at_start, auto_transition_deliver_notifications_at_end FROM incidents WHERE maintenance_window_id = ${created.window.id}`)[0];
    expect(await flags()).toEqual({ deliver_notifications: false, auto_transition_deliver_notifications_at_start: false, auto_transition_deliver_notifications_at_end: false });
    expect(await updateMaintenanceWindow(admin, created.window.id, { notifySubscribers: true }, "mcp")).toMatchObject({ ok: false, code: "conflict" });
    expect(await updateMaintenanceWindow(admin, created.window.id, { notifySubscribers: true }, "api")).toMatchObject({ ok: true });
    expect(await flags()).toEqual({ deliver_notifications: true, auto_transition_deliver_notifications_at_start: true, auto_transition_deliver_notifications_at_end: true });
    // A window on no status page has no notices to change.
    const plain = await createMaintenanceWindow(admin, oneOff(180), "api");
    if (!plain.ok) throw new Error(plain.error);
    expect(await updateMaintenanceWindow(admin, plain.window.id, { notifySubscribers: true }, "api")).toMatchObject({ ok: false, code: "invalid" });
  });

  it("spends no allowance on a request that is refused as a duplicate or out of date", async () => {
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'Limit 2', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    const [component] = await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (uuidv7(), ${page!.id}, 'C') RETURNING id`;
    const publish = (offset: number, notifySubscribers: boolean) => createMaintenanceWindow(admin, oneOff(offset, 60, { notifySubscribers, statusPages: [{ statusPageId: page!.id, componentIds: [component!.id] }] }), "api");
    expect(await publish(120, true)).toMatchObject({ ok: true });
    expect(checkAndIncrement).toHaveBeenCalledTimes(1);
    expect(await publish(120, true)).toMatchObject({ ok: false, code: "conflict" });
    expect(checkAndIncrement).toHaveBeenCalledTimes(1);

    const other = await publish(600, false);
    if (!other.ok) throw new Error(other.error);
    const [first] = await client`SELECT to_char(starts_on, 'YYYY-MM-DD') AS "startsOn", to_char(local_start_time, 'HH24:MI') AS "localStartTime" FROM maintenance_windows WHERE id <> ${other.window.id}`;
    expect(await updateMaintenanceWindow(admin, other.window.id, { ...first, notifySubscribers: true }, "api")).toMatchObject({ ok: false, code: "conflict" });
    expect(checkAndIncrement).toHaveBeenCalledTimes(1);
  });

  it("counts turning notices on against the page's limit once, and writes nothing when it is refused", async () => {
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'Limit', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    const [component] = await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (uuidv7(), ${page!.id}, 'C') RETURNING id`;
    const created = await createMaintenanceWindow(admin, oneOff(120, 60, { statusPages: [{ statusPageId: page!.id, componentIds: [component!.id] }] }), "api");
    if (!created.ok) throw new Error(created.error);
    const saved = async () => (await client`SELECT w.title, i.deliver_notifications AS notify FROM maintenance_windows w JOIN incidents i ON i.maintenance_window_id = w.id WHERE w.id = ${created.window.id}`)[0];
    const turnOn = () => updateMaintenanceWindow(admin, created.window.id, { title: "Renamed", notifySubscribers: true }, "api");
    // Created without notices: nothing was counted.
    expect(checkAndIncrement).not.toHaveBeenCalled();

    for (const [unavailable, code] of [[undefined, "rate_limited"], [true, "unavailable"]] as const) {
      checkAndIncrement.mockResolvedValueOnce({ allowed: false, remaining: 0, limit: 20, resetAt: new Date(), retryAfter: 90, unavailable });
      expect(await turnOn()).toMatchObject({ ok: false, code, retryAfterSeconds: 90 });
      expect(await saved()).toEqual({ title: "Deploy", notify: false });
    }

    checkAndIncrement.mockClear();
    expect(await turnOn()).toMatchObject({ ok: true });
    expect(await saved()).toEqual({ title: "Renamed", notify: true });
    expect(checkAndIncrement.mock.calls.map(([key]) => key)).toEqual([`status-page-notify:${page!.id}`]);
    // Already on, or turned off: free.
    expect(await turnOn()).toMatchObject({ ok: true });
    expect(await updateMaintenanceWindow(admin, created.window.id, { notifySubscribers: false }, "api")).toMatchObject({ ok: true });
    expect(checkAndIncrement).toHaveBeenCalledTimes(1);
  });

  it("counts turning notices on when another update turns them off at the same time", async () => {
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'Limit 3', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    const [component] = await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (uuidv7(), ${page!.id}, 'C') RETURNING id`;
    const created = await createMaintenanceWindow(admin, oneOff(120, 60, { notifySubscribers: true, statusPages: [{ statusPageId: page!.id, componentIds: [component!.id] }] }), "api");
    if (!created.ok) throw new Error(created.error);
    checkAndIncrement.mockClear();
    let turnOn: ReturnType<typeof updateMaintenanceWindow> | undefined;
    await client.begin(async (other) => {
      await other`UPDATE incidents SET deliver_notifications = false WHERE maintenance_window_id = ${created.window.id}`;
      turnOn = updateMaintenanceWindow(admin, created.window.id, { notifySubscribers: true }, "api");
      // Commit only once the edit waits for this row. Watched from the maintenance connection: the two others are in use.
      for (let waited = 0; ; waited += 50) {
        const [waiting] = await maintenance`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = ${client.options.database} AND wait_event_type = 'Lock'`;
        if (waiting!.n > 0) break;
        if (waited > 10_000) throw new Error("the edit never waited on the post's row lock");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    });
    expect(await turnOn).toMatchObject({ ok: true });
    expect(checkAndIncrement).toHaveBeenCalledTimes(1);
  });

  it("turns notices on only for posts it counted: a resolved post cannot be reopened between the count and the write", async () => {
    const created = await createMaintenanceWindow(admin, oneOff(120), "api");
    if (!created.ok) throw new Error(created.error);
    const addPost = async (status: string) => {
      const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'Limit 4', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
      const [post] = await client`INSERT INTO incidents (id, status_page_id, name, status, impact, scheduled_for, scheduled_until, maintenance_window_id, deliver_notifications)
        VALUES (uuidv7(), ${page!.id}, 'm', ${status}, 'minor', now() + interval '2 hours', now() + interval '3 hours', ${created.window.id}, false) RETURNING id`;
      return { page: page!.id as string, post: post!.id as string };
    };
    const open = await addPost("scheduled");
    const resolved = await addPost("resolved");
    let reopen: unknown;
    checkAndIncrement.mockImplementationOnce(async () => {
      // The allowance was just counted, the notices are not written yet.
      reopen = await client.begin(async (other) => {
        await other`SET LOCAL lock_timeout = '300ms'`;
        await other`UPDATE incidents SET status = 'scheduled' WHERE id = ${resolved.post}`;
        return "reopened";
      }).catch((error: { code?: string }) => error.code);
      return { allowed: true };
    });
    expect(await updateMaintenanceWindow(admin, created.window.id, { notifySubscribers: true }, "api")).toMatchObject({ ok: true });
    expect(checkAndIncrement.mock.calls.map(([key]) => key)).toEqual([`status-page-notify:${open.page}`]);
    const rows = await client`SELECT id, deliver_notifications AS notify FROM incidents WHERE maintenance_window_id = ${created.window.id}`;
    expect(Object.fromEntries(rows.map((row) => [row.id, row.notify]))).toEqual({ [open.post]: true, [resolved.post]: false });
    // 55P03: the reopen waited for this edit instead of slipping in.
    expect(reopen).toBe("55P03");
  });

  it("a notifySubscribers change whose post was resolved meanwhile gets a conflict and changes nothing (SC-458)", async () => {
    const created = await createMaintenanceWindow(admin, oneOff(120), "api");
    if (!created.ok) throw new Error(created.error);
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S7', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    const [post] = await client`INSERT INTO incidents (id, status_page_id, name, status, impact, scheduled_for, scheduled_until, maintenance_window_id)
      VALUES (uuidv7(), ${page!.id}, 'm', 'scheduled', 'minor', now() + interval '2 hours', now() + interval '3 hours', ${created.window.id}) RETURNING id`;
    let update: ReturnType<typeof updateMaintenanceWindow> | undefined;
    await mockDatabase.transaction(async (tx) => {
      await tx.execute(sql`UPDATE incidents SET status = 'resolved' WHERE id = ${post!.id}`);
      // Not committed yet: the update reads the window as on a status page, then waits on the post's row lock.
      update = updateMaintenanceWindow(admin, created.window.id, { notifySubscribers: true, targets: { monitorIds: [monB] } }, "api");
      // Commit only once the edit is blocked on the post's row lock, so it has already read the post as live.
      for (let waited = 0; ; waited += 20) {
        // Through tx: the pool's other connection is the blocked edit, waiting on this transaction's lock.
        const [row] = (await tx.execute(sql`SELECT count(*)::int AS blocked FROM pg_stat_activity WHERE pg_blocking_pids(pid) @> ARRAY[pg_backend_pid()]`)) as unknown as Array<{ blocked: number }>;
        if (row!.blocked > 0) break;
        if (waited > 10_000) throw new Error("the edit never waited on the post's row lock");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    });
    expect(await update).toMatchObject({ ok: false, code: "conflict" });
    const targets = await client`SELECT target_id FROM maintenance_window_targets WHERE window_id = ${created.window.id}`;
    expect(targets.map((t) => t.target_id)).toEqual([monA]);
  });

  it("an MCP cancel that read the window before its post was linked gets a conflict and leaves the post alone", async () => {
    const created = await createMaintenanceWindow(admin, oneOff(120), "api");
    if (!created.ok) throw new Error(created.error);
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S6', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    const [post] = await client`INSERT INTO incidents (id, status_page_id, name, status, impact, scheduled_for, scheduled_until)
      VALUES (uuidv7(), ${page!.id}, 'm', 'scheduled', 'minor', now() + interval '2 hours', now() + interval '3 hours') RETURNING id`;
    let cancel: ReturnType<typeof cancelMaintenanceWindow> | undefined;
    await mockDatabase.transaction(async (tx) => {
      const occurrence = { startsAt: created.window.occurrenceStartsAt!, endsAt: created.window.occurrenceEndsAt! };
      expect(await linkStatusPagePost(tx as never, created.window.id, post!.id, occurrence)).toBe(true);
      // Not committed yet: the cancel reads the window as not on a status page, then waits on the row lock.
      cancel = cancelMaintenanceWindow(admin, created.window.id, "mcp");
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    expect(await cancel).toMatchObject({ ok: false, code: "conflict" });
    const [after] = await client`SELECT status, maintenance_window_id FROM incidents WHERE id = ${post!.id}`;
    expect(after).toMatchObject({ status: "scheduled", maintenance_window_id: created.window.id });
    const [window] = await client`SELECT cancelled_at FROM maintenance_windows WHERE id = ${created.window.id}`;
    expect(window!.cancelled_at).toBeNull();
  });

  it("always moves the version forward, even when the stored one is not older than the clock", async () => {
    const created = await createMaintenanceWindow(actor, oneOff(120), "api");
    if (!created.ok) throw new Error(created.error);
    // A version at or past the clock (same millisecond, or skew): the next write must still change it.
    const [{ v }] = await client`UPDATE maintenance_windows SET updated_at = date_trunc('milliseconds', now() + interval '1 hour') WHERE id = ${created.window.id} RETURNING updated_at AS v`;
    expect(await updateMaintenanceWindow(actor, created.window.id, { title: "Renamed" })).toMatchObject({ ok: true });
    const [after] = await client`SELECT updated_at FROM maintenance_windows WHERE id = ${created.window.id}`;
    expect(new Date(after!.updated_at).getTime()).toBeGreaterThan(new Date(v).getTime());
  });

  it("refuses to delete once a status-page post is linked, even after the window was read", async () => {
    const created = await createMaintenanceWindow(actor, oneOff(120), "api");
    if (!created.ok) throw new Error(created.error);
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S4', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    await client`INSERT INTO incidents (id, status_page_id, name, status, impact, scheduled_for, scheduled_until, maintenance_window_id)
      VALUES (uuidv7(), ${page!.id}, 'm', 'scheduled', 'minor', now() + interval '2 hours', now() + interval '3 hours', ${created.window.id})`;
    expect(await deleteMaintenanceWindow(admin, created.window.id)).toMatchObject({ ok: false, code: "conflict", error: "This window is on a status page. Cancel it first." });
    // An active window cannot be cancelled, only ended.
    const at = async (from: number, to: number) => client`UPDATE maintenance_windows SET occurrence_starts_at = ${new Date(Date.now() + from).toISOString()}::timestamptz, occurrence_ends_at = ${new Date(Date.now() + to).toISOString()}::timestamptz WHERE id = ${created.window.id}`;
    await at(-60_000, 3600_000);
    expect(await deleteMaintenanceWindow(admin, created.window.id)).toMatchObject({ ok: false, code: "conflict", error: "End the window before deleting it" });
    await at(7200_000, 10800_000);
    await client`UPDATE incidents SET status = 'resolved' WHERE maintenance_window_id = ${created.window.id}`;
    expect(await deleteMaintenanceWindow(admin, created.window.id)).toMatchObject({ ok: true });
  });

  it("deletes a window that is over and closes its leftover status-page post (SC-461)", async () => {
    const created = await createMaintenanceWindow(actor, oneOff(120), "api");
    if (!created.ok) throw new Error(created.error);
    // Ended an hour ago, but its post was moved on by hand and never closed.
    await client`UPDATE maintenance_windows SET occurrence_starts_at = now() - interval '2 hours', occurrence_ends_at = now() - interval '1 hour' WHERE id = ${created.window.id}`;
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, language, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S8', 'de', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    const [post] = await client`INSERT INTO incidents (id, status_page_id, name, status, impact, scheduled_for, scheduled_until, maintenance_window_id, deliver_notifications)
      VALUES (uuidv7(), ${page!.id}, 'm', 'identified', 'minor', now() - interval '2 hours', now() - interval '1 hour', ${created.window.id}, true) RETURNING id`;
    expect(await deleteMaintenanceWindow(admin, created.window.id)).toMatchObject({ ok: true });
    const [row] = await client`SELECT status, resolved_at, maintenance_window_id FROM incidents WHERE id = ${post!.id}`;
    expect(row).toMatchObject({ status: "resolved", maintenance_window_id: null });
    expect(row!.resolved_at).not.toBeNull();
    const updates = await client`SELECT body, status, deliver_notifications FROM incident_updates WHERE incident_id = ${post!.id}`;
    expect(updates).toEqual([{ body: "Die geplante Wartung ist abgeschlossen.", status: "resolved", deliver_notifications: true }]);
    const [{ events }] = await client`SELECT count(*)::int AS events FROM status_page_notification_events WHERE incident_id = ${post!.id}`;
    expect(events).toBe(1);
  });

  it("closes the leftover post of an ended window without a notice when its notices are off (SC-461)", async () => {
    const created = await createMaintenanceWindow(actor, oneOff(120), "api");
    if (!created.ok) throw new Error(created.error);
    await client`UPDATE maintenance_windows SET occurrence_starts_at = now() - interval '2 hours', occurrence_ends_at = now() - interval '1 hour' WHERE id = ${created.window.id}`;
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S8b', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    // Notify off, as every writer stores it: the post's notice flag and both auto-transition flags together.
    const [post] = await client`INSERT INTO incidents (id, status_page_id, name, status, impact, scheduled_for, scheduled_until, maintenance_window_id,
        deliver_notifications, auto_transition_deliver_notifications_at_start, auto_transition_deliver_notifications_at_end)
      VALUES (uuidv7(), ${page!.id}, 'm', 'identified', 'minor', now() - interval '2 hours', now() - interval '1 hour', ${created.window.id}, false, false, false) RETURNING id`;
    expect(await deleteMaintenanceWindow(admin, created.window.id)).toMatchObject({ ok: true });
    const updates = await client`SELECT body, status, deliver_notifications FROM incident_updates WHERE incident_id = ${post!.id}`;
    expect(updates).toEqual([{ body: "Scheduled maintenance completed.", status: "resolved", deliver_notifications: false }]);
    const [{ events }] = await client`SELECT count(*)::int AS events FROM status_page_notification_events WHERE incident_id = ${post!.id}`;
    expect(events).toBe(0);
  });

  it("deleting an ended window with an open post still needs status-page rights and is refused over MCP (SC-461)", async () => {
    const created = await createMaintenanceWindow(actor, oneOff(120), "api");
    if (!created.ok) throw new Error(created.error);
    await client`UPDATE maintenance_windows SET cancelled_at = now() WHERE id = ${created.window.id}`;
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S10', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    const [post] = await client`INSERT INTO incidents (id, status_page_id, name, status, impact, scheduled_for, scheduled_until, maintenance_window_id)
      VALUES (uuidv7(), ${page!.id}, 'm', 'identified', 'minor', now(), now() + interval '1 hour', ${created.window.id}) RETURNING id`;
    expect(await deleteMaintenanceWindow(admin, created.window.id, "mcp")).toMatchObject({ ok: false, code: "conflict" });
    mockDenyStatusPage = true;
    try {
      expect(await deleteMaintenanceWindow(admin, created.window.id)).toMatchObject({ ok: false, code: "forbidden", error: "Insufficient permissions to change the status page post" });
    } finally {
      mockDenyStatusPage = false;
    }
    const [row] = await client`SELECT status FROM incidents WHERE id = ${post!.id}`;
    expect(row!.status).toBe("identified");
  });

  it("refuses to delete a window that started between the read and the lock", async () => {
    const created = await createMaintenanceWindow(actor, oneOff(120), "api");
    if (!created.ok) throw new Error(created.error);
    await client`UPDATE maintenance_windows SET occurrence_starts_at = ${new Date(Date.now() + 1000).toISOString()}::timestamptz, occurrence_ends_at = ${new Date(Date.now() + 3600_000).toISOString()}::timestamptz WHERE id = ${created.window.id}`;
    // The read sees it scheduled (the app's clock decides, so the start is set from it); by the time the delete takes the lock, it has started.
    const original = mockDatabase.transaction.bind(mockDatabase);
    const spy = jest.spyOn(mockDatabase, "transaction").mockImplementationOnce((async (...args: Parameters<typeof original>) => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return original(...args);
    }) as typeof mockDatabase.transaction);
    try {
      expect(await deleteMaintenanceWindow(admin, created.window.id)).toMatchObject({ ok: false, code: "conflict", error: "End the window before deleting it" });
    } finally {
      spy.mockRestore();
    }
    const [{ n }] = await client`SELECT count(*)::int AS n FROM maintenance_windows WHERE id = ${created.window.id}`;
    expect(n).toBe(1);
  });

  it("a post reopened between the read and the lock blocks the delete (SC-461)", async () => {
    const created = await createMaintenanceWindow(actor, oneOff(120), "api");
    if (!created.ok) throw new Error(created.error);
    await client`UPDATE maintenance_windows SET occurrence_starts_at = now() - interval '2 hours', occurrence_ends_at = now() - interval '1 hour' WHERE id = ${created.window.id}`;
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S11', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    const [post] = await client`INSERT INTO incidents (id, status_page_id, name, status, impact, scheduled_for, scheduled_until, maintenance_window_id)
      VALUES (uuidv7(), ${page!.id}, 'm', 'resolved', 'minor', now() - interval '2 hours', now() - interval '1 hour', ${created.window.id}) RETURNING id`;
    // Reopen the post after loadForWrite saw it resolved, just before the delete transaction starts.
    const original = mockDatabase.transaction.bind(mockDatabase);
    const spy = jest.spyOn(mockDatabase, "transaction").mockImplementationOnce((async (...args: Parameters<typeof original>) => {
      await client`UPDATE incidents SET status = 'identified' WHERE id = ${post!.id}`;
      return original(...args);
    }) as typeof mockDatabase.transaction);
    try {
      expect(await deleteMaintenanceWindow(admin, created.window.id, "mcp")).toMatchObject({ ok: false, code: "conflict" });
    } finally {
      spy.mockRestore();
    }
    const [row] = await client`SELECT status, maintenance_window_id FROM incidents WHERE id = ${post!.id}`;
    expect(row).toMatchObject({ status: "identified", maintenance_window_id: created.window.id });
    const [{ n }] = await client`SELECT count(*)::int AS n FROM maintenance_windows WHERE id = ${created.window.id}`;
    expect(n).toBe(1);
  });

  it("deleting a cancelled window closes a post still open as cancelled (SC-461)", async () => {
    const created = await createMaintenanceWindow(actor, oneOff(120), "api");
    if (!created.ok) throw new Error(created.error);
    await client`UPDATE maintenance_windows SET cancelled_at = now() WHERE id = ${created.window.id}`;
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S9', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    const [post] = await client`INSERT INTO incidents (id, status_page_id, name, status, impact, scheduled_for, scheduled_until, maintenance_window_id, deliver_notifications)
      VALUES (uuidv7(), ${page!.id}, 'm', 'scheduled', 'minor', now() + interval '2 hours', now() + interval '3 hours', ${created.window.id}, true) RETURNING id`;
    expect(await deleteMaintenanceWindow(admin, created.window.id)).toMatchObject({ ok: true });
    const [row] = await client`SELECT status, maintenance_window_id FROM incidents WHERE id = ${post!.id}`;
    expect(row).toMatchObject({ status: "resolved", maintenance_window_id: null });
    // Subscribers were told at cancel time: no second notice, even when the post delivers.
    const updates = await client`SELECT body, deliver_notifications FROM incident_updates WHERE incident_id = ${post!.id}`;
    expect(updates).toEqual([{ body: "This maintenance was cancelled.", deliver_notifications: false }]);
    const [{ events }] = await client`SELECT count(*)::int AS events FROM status_page_notification_events WHERE incident_id = ${post!.id}`;
    expect(events).toBe(0);
  });

  it("cancels a scheduled one-off and resolves its linked status-page maintenance in the page's language", async () => {
    const created = await createMaintenanceWindow(actor, oneOff(120), "api");
    if (!created.ok) throw new Error(created.error);
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, language, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S2', 'de', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    const [linked] = await client`INSERT INTO incidents (id, status_page_id, name, status, impact, scheduled_for, scheduled_until, maintenance_window_id, deliver_notifications)
      VALUES (uuidv7(), ${page!.id}, 'm', 'scheduled', 'minor', now() + interval '2 hours', now() + interval '3 hours', ${created.window.id}, false) RETURNING id`;
    // While it is on a status page: no delete, no MCP change, and a role without status_page:update is refused.
    expect(await deleteMaintenanceWindow(admin, created.window.id)).toMatchObject({ ok: false, code: "conflict" });
    expect(await cancelMaintenanceWindow(actor, created.window.id, "mcp")).toMatchObject({ ok: false, code: "conflict" });
    expect(await cancelMaintenanceWindow(actor, created.window.id)).toMatchObject({ ok: true, window: { state: "cancelled" } });
    expect(await deleteMaintenanceWindow(admin, created.window.id)).toMatchObject({ ok: true });
    const [row] = await client`SELECT status FROM incidents WHERE id = ${linked!.id}`;
    expect(row!.status).toBe("resolved");
    const updates = await client`SELECT body, deliver_notifications FROM incident_updates WHERE incident_id = ${linked!.id}`;
    expect(updates).toEqual([expect.objectContaining({ body: "Diese Wartung wurde abgesagt.", deliver_notifications: false })]);
    const events = await client`SELECT 1 FROM status_page_notification_events WHERE incident_id = ${linked!.id}`;
    expect(events).toHaveLength(0);
  });

  it("advances a finished occurrence of a series to the next one and completes a finished one-off", async () => {
    const series = await createMaintenanceWindow(actor, { ...oneOff(-5), recurrence: "daily" }, "api");
    const once = await createMaintenanceWindow(actor, oneOff(-2), "api");
    if (!series.ok || !once.ok) throw new Error("create failed");
    await client`UPDATE maintenance_windows SET occurrence_starts_at = now() - interval '2 hours', occurrence_ends_at = now() - interval '1 hour'`;
    expect(await advanceMaintenanceWindows()).toBe(2);
    const seriesNow = await getMaintenanceWindow(actor, series.window.id);
    const onceNow = await getMaintenanceWindow(actor, once.window.id);
    // Today's occurrence (started 5 minutes ago) is current again; the stale one an hour back is gone.
    expect(seriesNow.ok && seriesNow.window.occurrenceEndsAt!.getTime()).toBeGreaterThan(Date.now());
    expect(onceNow).toMatchObject({ ok: true, window: { state: "completed" } });
  });
});

describe("updates", () => {
  it.each([
    ["a one-off on a later date", 3 * 24 * 60, { recurrence: "once" as const }],
    ["a one-off that starts before the running occurrence ends", 30, { recurrence: "once" as const }],
    ["a one-off that was over before the running occurrence began", -3 * 24 * 60, { recurrence: "once" as const }],
    ["a later time today", 30, {}],
  ])("refuses to change a running series to %s, so ending it resumes alerts", async (_name, offset, extra) => {
    const series = await createMaintenanceWindow(actor, { ...oneOff(-2), recurrence: "daily" }, "api");
    if (!series.ok) throw new Error(series.error);
    const later = oneOff(offset);
    const refused = "This window is in progress. End it before changing its schedule.";
    expect(await updateMaintenanceWindow(actor, series.window.id, { startsOn: later.startsOn, localStartTime: later.localStartTime, ...extra }))
      .toEqual({ ok: false, code: "invalid", error: refused, fieldErrors: { startsOn: refused } });
    expect(await endMaintenanceWindow(actor, series.window.id)).toMatchObject({ ok: true, window: { recurrence: "daily", state: "scheduled" } });
    expect(await isMonitorInMaintenance(monA, new Date(Date.now() + MIN))).toBe(false);
  });


  it.each([
    ["daily", {}],
    ["monthly", { monthDay: 15 }],
  ] as const)("starts a %s series at once when its start is moved to now", async (recurrence, extra) => {
    // A monthly series cannot start on the 29th to 31st, so the test always runs on the 15th of next month.
    const real = new Date();
    jest.useFakeTimers({
      now: Date.UTC(real.getUTCFullYear(), real.getUTCMonth() + 1, 15, 12),
      doNotFake: ["hrtime", "nextTick", "performance", "queueMicrotask", "setImmediate", "clearImmediate", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
    });
    testStart = Date.now();
    try {
      const series = await createMaintenanceWindow(actor, { ...oneOff(300), recurrence, ...extra }, "api");
      if (!series.ok) throw new Error(series.error);
      const { startsOn, localStartTime } = oneOff(-1);
      const moved = await updateMaintenanceWindow(actor, series.window.id, { startsOn, localStartTime, ...extra });
      expect(moved).toMatchObject({ ok: true, window: { state: "active" } });
      expect(await isMonitorInMaintenance(monA, new Date())).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it("does not bring back an occurrence ended moments ago when the series stops repeating", async () => {
    const series = await createMaintenanceWindow(actor, { ...oneOff(-3), recurrence: "daily" }, "api");
    if (!series.ok) throw new Error(series.error);
    expect((await endMaintenanceWindow(actor, series.window.id)).ok).toBe(true);
    expect(await updateMaintenanceWindow(actor, series.window.id, { recurrence: "once" })).toEqual(pastStart);
    expect(await isMonitorInMaintenance(monA, new Date(Date.now() + 1000))).toBe(false);
  });

  it.each([
    ["renamed", () => ({ title: "Renamed" })],
    ["moved to a start that has passed", () => ({ localStartTime: oneOff(-30).localStartTime, startsOn: oneOff(-30).startsOn })],
    ["moved to a start a moment ago, inside the ended occurrence", () => ({ localStartTime: oneOff(-2).localStartTime, startsOn: oneOff(-2).startsOn })],
  ])("keeps an ended occurrence over when its series is %s", async (_name, edit) => {
    const series = await createMaintenanceWindow(actor, { ...oneOff(-60), durationMinutes: 120, recurrence: "daily" }, "api");
    if (!series.ok) throw new Error(series.error);
    expect(await endMaintenanceWindow(actor, series.window.id)).toMatchObject({ ok: true, window: { state: "scheduled" } });
    expect(await updateMaintenanceWindow(actor, series.window.id, edit())).toMatchObject({ ok: true, window: { state: "scheduled" } });
    expect(await isMonitorInMaintenance(monA, new Date(Date.now() + MIN))).toBe(false);
  });

  it.each([
    ["alone", false],
    ["with its start sent again", true],
  ])("does not bring back an occurrence ended a moment ago when its series is told not to repeat, %s", async (_name, resend) => {
    const start = oneOff(-2);
    const series = await createMaintenanceWindow(actor, { ...start, recurrence: "daily" }, "api");
    if (!series.ok) throw new Error(series.error);
    expect(await endMaintenanceWindow(actor, series.window.id)).toMatchObject({ ok: true, window: { state: "scheduled" } });
    expect(await updateMaintenanceWindow(actor, series.window.id, { recurrence: "once", ...(resend ? { startsOn: start.startsOn, localStartTime: start.localStartTime } : {}) })).toEqual(pastStart);
    expect(await isMonitorInMaintenance(monA, new Date(Date.now() + MIN))).toBe(false);
  });

  it("does not bring back an occurrence ended a moment ago when only the first day of its series changes", async () => {
    const series = await createMaintenanceWindow(actor, { ...oneOff(-2 - 24 * 60), recurrence: "daily" }, "api");
    if (!series.ok) throw new Error(series.error);
    expect(await endMaintenanceWindow(actor, series.window.id)).toMatchObject({ ok: true, window: { state: "scheduled" } });
    expect(await updateMaintenanceWindow(actor, series.window.id, { startsOn: oneOff(-2).startsOn })).toMatchObject({ ok: true, window: { state: "scheduled" } });
    expect(await isMonitorInMaintenance(monA, new Date(Date.now() + MIN))).toBe(false);
  });

  it.each([
    ["series", "daily" as const, {}],
    ["one-off that becomes a series", "once" as const, { recurrence: "daily" as const }],
  ])("starts a scheduled %s now when its new start is the current minute", async (_name, recurrence, extra) => {
    const created = await createMaintenanceWindow(actor, { ...oneOff(120), recurrence }, "api");
    if (!created.ok) throw new Error(created.error);
    const start = oneOff(-1);
    expect(await updateMaintenanceWindow(actor, created.window.id, { startsOn: start.startsOn, localStartTime: start.localStartTime, timezone: "UTC", ...extra }, "cli"))
      .toMatchObject({ ok: true, window: { recurrence: "daily", state: "active" } });
    expect(await isMonitorInMaintenance(monA, new Date(Date.now() + MIN))).toBe(true);
  });

  it.each([
    ["sent every field unchanged", 0],
    ["moved to a later day", 3],
  ])("accepts a running series %s and keeps the occurrence running", async (_name, days) => {
    const input = { ...oneOff(-2), recurrence: "daily" as const };
    const series = await createMaintenanceWindow(actor, input, "api");
    if (!series.ok) throw new Error(series.error);
    expect(await updateMaintenanceWindow(actor, series.window.id, { ...input, startsOn: oneOff(-2 + days * 24 * 60).startsOn }, "ui"))
      .toMatchObject({ ok: true, window: { state: "active", occurrenceEndsAt: series.window.occurrenceEndsAt } });
  });

  it.each([
    ["alone", 0],
    ["with the start of the running occurrence", 1],
  ])("completes a running series that was told not to repeat, sent %s", async (_name, days) => {
    const start = oneOff(-2);
    const first = oneOff(-2 - days * 24 * 60);
    const series = await createMaintenanceWindow(actor, { ...first, recurrence: "daily" }, "api");
    if (!series.ok) throw new Error(series.error);
    expect(await updateMaintenanceWindow(actor, series.window.id, { recurrence: "once", ...(days ? { startsOn: start.startsOn, localStartTime: start.localStartTime } : {}) }))
      .toMatchObject({ ok: true, window: { state: "active" } });
    expect(await endMaintenanceWindow(actor, series.window.id)).toMatchObject({ ok: true, window: { state: "completed" } });
  });

  it("refuses schedule edits on an active one-off and keeps a status-page window one-off", async () => {
    const active = await createMaintenanceWindow(actor, oneOff(-2), "api");
    if (!active.ok) throw new Error(active.error);
    expect(await updateMaintenanceWindow(actor, active.window.id, { durationMinutes: 120 })).toMatchObject({ ok: false, code: "conflict" });
    expect(await updateMaintenanceWindow(actor, active.window.id, { title: "Renamed" })).toMatchObject({ ok: true, window: { title: "Renamed" } });

    const later = await createMaintenanceWindow(actor, oneOff(120), "api");
    if (!later.ok) throw new Error(later.error);
    const [page] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, 'S3', ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
    await client`INSERT INTO incidents (id, status_page_id, name, status, impact, scheduled_for, scheduled_until, maintenance_window_id)
      VALUES (uuidv7(), ${page!.id}, 'm', 'scheduled', 'minor', now() + interval '2 hours', now() + interval '3 hours', ${later.window.id})`;
    expect(await updateMaintenanceWindow(actor, later.window.id, { recurrence: "daily" })).toMatchObject({ ok: false, code: "invalid" });
    const moved = await updateMaintenanceWindow(actor, later.window.id, { durationMinutes: 90 });
    expect(moved.ok && moved.window.occurrenceEndsAt!.getTime() - moved.window.occurrenceStartsAt!.getTime()).toBe(90 * MIN);
    const [linked] = await client`SELECT scheduled_until FROM incidents WHERE maintenance_window_id = ${later.window.id}`;
    expect(new Date(linked!.scheduled_until).getTime()).toBe(moved.ok && moved.window.occurrenceEndsAt!.getTime());
  });

  it("refuses to move a scheduled one-off into the past and leaves it and its status-page post alone", async () => {
    const publicPost = await statusPage("Past update");
    const created = await createMaintenanceWindow(admin, oneOff(120, 60, { statusPages: [publicPost] }), "api");
    if (!created.ok) throw new Error(created.error);
    const stored = async () => [
      ...(await client`SELECT * FROM maintenance_windows WHERE id = ${created.window.id}`),
      ...(await client`SELECT * FROM incidents WHERE maintenance_window_id = ${created.window.id}`),
    ];
    const before = await stored();
    const past = oneOff(-30);
    expect(await updateMaintenanceWindow(admin, created.window.id, { startsOn: past.startsOn, localStartTime: past.localStartTime }, "api")).toEqual(pastStart);
    expect(await stored()).toEqual(before);
    // "Start now" sends the current minute, which has already begun.
    const now = oneOff(-1);
    expect(await updateMaintenanceWindow(admin, created.window.id, { startsOn: now.startsOn, localStartTime: now.localStartTime }, "api")).toMatchObject({ ok: true, window: { state: "active" } });
  });

  it("refuses to turn a scheduled series into a one-off that has already started", async () => {
    const series = await createMaintenanceWindow(actor, { ...oneOff(120), recurrence: "daily" }, "api");
    if (!series.ok) throw new Error(series.error);
    const past = oneOff(-30);
    expect(await updateMaintenanceWindow(actor, series.window.id, { recurrence: "once", startsOn: past.startsOn, localStartTime: past.localStartTime })).toEqual(pastStart);
    expect(await getMaintenanceWindow(actor, series.window.id)).toMatchObject({ ok: true, window: { recurrence: "daily", state: "scheduled" } });
  });

  it("still renames a one-off that has been running for a while", async () => {
    const created = await createMaintenanceWindow(actor, oneOff(-2), "api");
    if (!created.ok) throw new Error(created.error);
    await client`UPDATE maintenance_windows SET occurrence_starts_at = now() - interval '30 minutes' WHERE id = ${created.window.id}`;
    expect(await updateMaintenanceWindow(actor, created.window.id, { title: "Renamed" })).toMatchObject({ ok: true, window: { title: "Renamed", state: "active" } });
  });

  it.each([false, true])("a rename does not skip a repeat that began before the scheduler moved the series on (unchanged schedule sent too: %s)", async (withSchedule) => {
    const schedule = { ...oneOff(-30), recurrence: "daily" as const };
    const series = await createMaintenanceWindow(actor, schedule, "api");
    if (!series.ok) throw new Error(series.error);
    // Still at yesterday's occurrence: the scheduler was down when today's began.
    await client`UPDATE maintenance_windows SET occurrence_starts_at = occurrence_starts_at - interval '1 day', occurrence_ends_at = occurrence_ends_at - interval '1 day' WHERE id = ${series.window.id}`;
    const { recurrence, timezone, localStartTime, durationMinutes, startsOn } = schedule;
    const sent = withSchedule ? { recurrence, timezone, localStartTime, durationMinutes, startsOn, endsOn: null, weekdays: null, monthDay: null } : {};
    expect(await updateMaintenanceWindow(actor, series.window.id, { title: "Renamed", ...sent })).toMatchObject({ ok: true, window: { title: "Renamed" } });
    expect(await advanceMaintenanceWindows()).toBe(1);
    expect(await getMaintenanceWindow(actor, series.window.id)).toMatchObject({ ok: true, window: { title: "Renamed", state: "active" } });
  });

  it("never brings back an occurrence that already ran after the schedule is lengthened", async () => {
    const series = await createMaintenanceWindow(actor, { ...oneOff(-30), recurrence: "daily" }, "api");
    if (!series.ok) throw new Error(series.error);
    // Lengthened mid-occurrence: today's stays 60 minutes, and ending it moves to tomorrow, not a longer today.
    const edited = await updateMaintenanceWindow(actor, series.window.id, { durationMinutes: 180 });
    expect(edited.ok && edited.window.occurrenceEndsAt!.getTime()).toBe(series.window.occurrenceEndsAt!.getTime());
    const ended = await endMaintenanceWindow(actor, series.window.id);
    expect(ended.ok && ended.window.occurrenceStartsAt!.getTime() - series.window.occurrenceStartsAt!.getTime()).toBe(24 * 60 * MIN);
    // The tick, too, after the stored occurrence is over.
    await client`UPDATE maintenance_windows SET occurrence_starts_at = ${series.window.occurrenceStartsAt!.toISOString()}::timestamptz, occurrence_ends_at = now() - interval '15 minutes' WHERE id = ${series.window.id}`;
    expect(await advanceMaintenanceWindows()).toBe(1);
    const advanced = await getMaintenanceWindow(actor, series.window.id);
    expect(advanced.ok && advanced.window.occurrenceStartsAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it("ends a series' active occurrence by moving to the next one, and lists live windows before history", async () => {
    const series = await createMaintenanceWindow(actor, { ...oneOff(-5), recurrence: "daily" }, "api");
    if (!series.ok) throw new Error(series.error);
    const ended = await endMaintenanceWindow(actor, series.window.id);
    expect(ended).toMatchObject({ ok: true, window: { state: "scheduled" } });
    expect(ended.ok && ended.window.occurrenceStartsAt!.getTime()).toBeGreaterThan(Date.now());
    // The ended occurrence is over, so it can no longer be extended.
    expect(await extendMaintenanceWindow(actor, series.window.id, { byMinutes: 30 })).toMatchObject({ ok: false, code: "conflict" });
    await client`INSERT INTO maintenance_windows (id, organization_id, project_id, title, scope, recurrence, timezone, local_start_time, duration_minutes, starts_on, occurrence_starts_at, occurrence_ends_at, completed_at)
      SELECT uuidv7(), ${org}, ${project}, 'old', 'project', 'once', 'UTC', '01:00', 60, '2026-01-01', now() - interval '3 days', now() - interval '3 days' + interval '1 hour', now() FROM generate_series(1, 205)`;
    const listed = await listMaintenanceWindows(actor);
    expect(listed.ok && listed.windows[0]!.id).toBe(series.window.id);
  });
});

describe("validation, caps and tenant isolation (AC7)", () => {
  it("refuses a one-off that started in the past and writes nothing", async () => {
    const publicPost = await statusPage("Past create");
    const input = oneOff(-30, 60, { statusPages: [publicPost], notifySubscribers: true });
    expect(await createMaintenanceWindow(admin, input, "api")).toEqual(pastStart);
    // Over already: the same answer, on the same field.
    expect(await createMaintenanceWindow(admin, oneOff(-120, 60), "mcp")).toEqual(pastStart);
    const [rows] = await client`SELECT (SELECT count(*)::int FROM maintenance_windows) AS windows, (SELECT count(*)::int FROM maintenance_window_status_pages) AS links,
      (SELECT count(*)::int FROM incidents WHERE status_page_id = ${publicPost.statusPageId}) AS posts,
      (SELECT count(*)::int FROM maintenance_reminders r JOIN incidents i ON i.id = r.incident_id WHERE i.status_page_id = ${publicPost.statusPageId}) AS reminders`;
    expect(rows).toEqual({ windows: 0, links: 0, posts: 0, reminders: 0 });
    expect(checkAndIncrement).not.toHaveBeenCalled();
  });

  it("starts a one-off now, and posts it, when the start is the current minute", async () => {
    const publicPost = await statusPage("Now");
    const created = await createMaintenanceWindow(admin, oneOff(-1, 60, { statusPages: [publicPost] }), "cli");
    expect(created).toMatchObject({ ok: true, window: { state: "active", published: true } });
    expect(created).not.toHaveProperty("warning");
  });

  it("rejects targets in another project and a viewer", async () => {
    expect(await createMaintenanceWindow(actor, oneOff(60, 60, { targets: { monitorIds: [monOther] } }), "api")).toMatchObject({ ok: false, code: "not_found" });
    expect(await createMaintenanceWindow({ ...actor, project: { id: project, userRole: "project_viewer" } }, oneOff(60), "api")).toMatchObject({ ok: false, code: "forbidden" });
    expect(await createMaintenanceWindow({ ...actor, orgPendingDeletion: true }, oneOff(60), "api")).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("never reads or writes another org's window", async () => {
    const created = await createMaintenanceWindow(actor, oneOff(60), "api");
    if (!created.ok) throw new Error(created.error);
    expect(await getMaintenanceWindow(otherActor, created.window.id)).toMatchObject({ ok: false, code: "not_found" });
    expect(await cancelMaintenanceWindow(otherActor, created.window.id)).toMatchObject({ ok: false, code: "not_found" });
    const listed = await listMaintenanceWindows(otherActor);
    expect(listed.ok && listed.windows).toEqual([]);
  });

  it("lists by state and by covered monitor", async () => {
    await createMaintenanceWindow(actor, oneOff(-2), "api");
    await createMaintenanceWindow(actor, oneOff(120, 60, { targets: { monitorIds: [monB] } }), "api");
    const active = await listMaintenanceWindows(actor, { state: "active" });
    const forB = await listMaintenanceWindows(actor, { monitorId: monB });
    expect(active.ok && active.windows.map((w) => w.state)).toEqual(["active"]);
    expect(forB.ok && forB.windows).toHaveLength(1);
  });
});

describe("overlaps and identical windows (SC-392)", () => {
  it("refuses an identical window with 409 and keeps the first", async () => {
    const input = oneOff(120, 60);
    const first = await createMaintenanceWindow(actor, input, "api");
    if (!first.ok) throw new Error(first.error);
    expect(await createMaintenanceWindow(actor, input, "api")).toEqual({
      ok: false, code: "conflict", error: "An identical maintenance window already exists",
    });
    const [row] = await client`SELECT count(*)::int AS n FROM maintenance_windows`;
    expect(row!.n).toBe(1);
  });

  it("does not take a monitors window that lost its last target for an identical project window", async () => {
    const emptied = await createMaintenanceWindow(actor, oneOff(120, 60), "api");
    if (!emptied.ok) throw new Error(emptied.error);
    // Deleting the monitor drops its targets, leaving the window with none, as a project window has.
    await client`DELETE FROM maintenance_window_targets WHERE window_id = ${emptied.window.id}`;
    expect(await createMaintenanceWindow(actor, oneOff(120, 60, { scope: "project", targets: {} }), "api")).toMatchObject({ ok: true });
  });

  it("allows an overlap and returns it as overlapsWith", async () => {
    const first = await createMaintenanceWindow(actor, oneOff(120, 60), "api");
    if (!first.ok) throw new Error(first.error);
    // Starts inside the first's occurrence: alerts stay muted until the last of the two ends.
    const second = await createMaintenanceWindow(actor, oneOff(150, 60, { title: "Overlapping" }), "api");
    expect(second).toMatchObject({ ok: true, window: { title: "Overlapping" }, overlapsWith: [{ id: first.window.id, title: "Deploy" }] });
  });

  it("returns no overlapsWith for a window that does not intersect or share a target", async () => {
    const first = await createMaintenanceWindow(actor, oneOff(120, 60), "api");
    if (!first.ok) throw new Error(first.error);
    expect(await createMaintenanceWindow(actor, oneOff(300, 60), "api")).not.toHaveProperty("overlapsWith");
    expect(await createMaintenanceWindow(actor, oneOff(120, 60, { targets: { monitorIds: [monB] } }), "api")).not.toHaveProperty("overlapsWith");
  });

  it("reports the windows an edit or an extension newly overlaps", async () => {
    const first = await createMaintenanceWindow(actor, oneOff(120, 60), "api");
    if (!first.ok) throw new Error(first.error);
    const later = await createMaintenanceWindow(actor, oneOff(300, 90), "api");
    if (!later.ok) throw new Error(later.error);
    const moved = await updateMaintenanceWindow(actor, later.window.id, {
      startsOn: ymd(first.window.occurrenceStartsAt!), localStartTime: hm(first.window.occurrenceStartsAt!),
    });
    expect(moved).toMatchObject({ ok: true, overlapsWith: [{ id: first.window.id, title: "Deploy" }] });

    const active = await createMaintenanceWindow(actor, oneOff(-2, 60), "api");
    const next = await createMaintenanceWindow(actor, oneOff(60, 60), "api");
    if (!active.ok || !next.ok) throw new Error("create failed");
    // Ends 2 minutes before the next one starts; extending by 10 runs into it.
    const extended = await extendMaintenanceWindow(actor, active.window.id, { byMinutes: 10 });
    expect(extended).toMatchObject({ ok: true, overlapsWith: [{ id: next.window.id, title: "Deploy" }] });
  });

  it("keeps a weekly series that only shares its next occurrence with another", async () => {
    const { day, next } = sameWeekday();
    const single = await createMaintenanceWindow(actor, weekly([day], next), "api");
    if (!single.ok) throw new Error(single.error);
    // Same next occurrence, but a second weekday joins the series: not the same schedule, so not a duplicate.
    const twoDays = await createMaintenanceWindow(actor, weekly([day, (day + 1) % 7], next), "api");
    expect(twoDays).toMatchObject({ ok: true, overlapsWith: [{ id: single.window.id, title: "Deploy" }] });
  });

  it("keeps a series that only shares its next occurrence, and a title edit neither refuses nor warns", async () => {
    const { day, next, before } = sameWeekday();
    const first = await createMaintenanceWindow(actor, weekly([day], next), "api");
    if (!first.ok) throw new Error(first.error);
    // Started a week earlier, so the stored schedule differs although the next occurrence is the same day.
    const second = await createMaintenanceWindow(actor, weekly([day], before), "api");
    expect(second).toMatchObject({ ok: true, overlapsWith: [{ id: first.window.id, title: "Deploy" }] });
    if (!second.ok) return;
    const renamed = await updateMaintenanceWindow(actor, second.window.id, { title: "Renamed" });
    expect(renamed).toMatchObject({ ok: true, window: { title: "Renamed" } });
    expect(renamed).not.toHaveProperty("overlapsWith");
  });

  it("refuses an edit that makes a window identical to another", async () => {
    const first = await createMaintenanceWindow(actor, oneOff(120, 60), "api");
    const later = await createMaintenanceWindow(actor, oneOff(300, 90), "api");
    if (!first.ok || !later.ok) throw new Error("create failed");
    const duplicate = await updateMaintenanceWindow(actor, later.window.id, {
      startsOn: ymd(first.window.occurrenceStartsAt!), localStartTime: hm(first.window.occurrenceStartsAt!), durationMinutes: 60,
    });
    expect(duplicate).toEqual({ ok: false, code: "conflict", error: "An identical maintenance window already exists" });
  });

  it("keeps a same-schedule window that posts to a status page the other is not on, and refuses one that adds none", async () => {
    const page = async (name: string) => {
      const [row] = await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain) VALUES (uuidv7(), ${org}, ${project}, ${name}, ${`s${randomUUID().slice(0, 8)}`}) RETURNING id`;
      const [component] = await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (uuidv7(), ${row!.id}, 'C') RETURNING id`;
      return { statusPageId: row!.id as string, componentIds: [component!.id as string] };
    };
    const [pageA, pageB] = [await page("A"), await page("B")];
    // One schedule for every call: a new one per call differs when the minute changes during the test.
    const schedule = oneOff(120, 60);
    const onA = await createMaintenanceWindow(admin, { ...schedule, statusPages: [pageA] }, "api");
    if (!onA.ok) throw new Error(onA.error);
    // Windows cannot gain a status page after creation, so posting the same maintenance elsewhere needs a second window.
    expect(await createMaintenanceWindow(admin, { ...schedule, statusPages: [pageB] }, "api"))
      .toMatchObject({ ok: true, overlapsWith: [{ id: onA.window.id, title: "Deploy" }] });
    const identical = { ok: false, code: "conflict", error: "An identical maintenance window already exists" };
    expect(await createMaintenanceWindow(admin, { ...schedule, statusPages: [pageA] }, "api")).toEqual(identical);
    expect(await createMaintenanceWindow(admin, schedule, "api")).toEqual(identical);

    // An edit compares the pages the edited window is posted on.
    const plain = await createMaintenanceWindow(admin, oneOff(600, 60, { targets: { monitorIds: [monB] } }), "api");
    const posted = await createMaintenanceWindow(admin, oneOff(900, 90, { targets: { monitorIds: [monB] }, statusPages: [await page("C")] }), "api");
    if (!plain.ok || !posted.ok) throw new Error("create failed");
    const moved = await updateMaintenanceWindow(admin, posted.window.id, {
      startsOn: ymd(plain.window.occurrenceStartsAt!), localStartTime: hm(plain.window.occurrenceStartsAt!), durationMinutes: 60,
    });
    expect(moved).toMatchObject({ ok: true, overlapsWith: [{ id: plain.window.id, title: "Deploy" }] });
  });

  it("ignores cancelled and completed windows for both overlaps and duplicates", async () => {
    const cancelled = await createMaintenanceWindow(actor, oneOff(120, 60), "api");
    if (!cancelled.ok) throw new Error(cancelled.error);
    expect(await cancelMaintenanceWindow(actor, cancelled.window.id)).toMatchObject({ ok: true });
    const replacement = await createMaintenanceWindow(actor, oneOff(120, 60), "api");
    expect(replacement).toMatchObject({ ok: true });
    expect(replacement).not.toHaveProperty("overlapsWith");

    const completed = await createMaintenanceWindow(actor, oneOff(400, 60, { targets: { monitorIds: [monB] } }), "api");
    if (!completed.ok) throw new Error(completed.error);
    await client`UPDATE maintenance_windows SET completed_at = now() WHERE id = ${completed.window.id}`;
    const afterCompleted = await createMaintenanceWindow(actor, oneOff(400, 60, { targets: { monitorIds: [monB] } }), "api");
    expect(afterCompleted).toMatchObject({ ok: true });
    expect(afterCompleted).not.toHaveProperty("overlapsWith");
  });

  it("overlaps a project-scoped window with a monitor-scoped one", async () => {
    const projectWindow = await createMaintenanceWindow(actor, oneOff(120, 60, { scope: "project", targets: {} }), "api");
    if (!projectWindow.ok) throw new Error(projectWindow.error);
    const monitorWindow = await createMaintenanceWindow(actor, oneOff(150, 60, { targets: { monitorIds: [monB] } }), "api");
    expect(monitorWindow).toMatchObject({ ok: true, overlapsWith: [{ id: projectWindow.window.id, title: "Deploy" }] });
  });
});
