/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
jest.mock("@/lib/session", () => ({}));
jest.mock("@/lib/mobile/home", () => {
  const actual = jest.requireActual<typeof import("@/lib/mobile/home")>("@/lib/mobile/home");
  return { ...actual, failedJobs: jest.fn(actual.failedJobs) };
});
let mockPolar = false;
jest.mock("@/lib/feature-flags", () => ({ ...jest.requireActual("@/lib/feature-flags"), isPolarEnabled: () => mockPolar }));

import type { AuthContext } from "@/lib/auth-context";
import { failedJobs } from "@/lib/mobile/home";
import { getMobileHome } from "@/lib/mobile/home-screen";
import { getMobileOnCall } from "@/lib/mobile/on-call";
import { getCommandCenter, getProjectUptime, getServiceHealthStates } from "./load";
import { sentence } from "./format";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `command_center_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
type Place = { id: string; projectId: string };
let org: Place, otherOrg: Place, sibling: Place;
let me: string, sam: string;
let number: number;

const NOW = new Date();
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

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
  mockDatabase = drizzle(client, { schema });
}, 100_000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

async function addOrg(name: string): Promise<Place> {
  const [row] = await mockDatabase.insert(schema.organization).values({ name, createdAt: NOW }).returning();
  return addProject(row!.id, `${name} project`);
}
async function addProject(id: string, name: string): Promise<Place> {
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: id, name }).returning();
  return { id, projectId: project!.id };
}
async function addUser(name: string, place: Place) {
  const [row] = await mockDatabase.insert(schema.user).values({ name, email: `${randomUUID()}@example.com` }).returning();
  await mockDatabase.insert(schema.member).values({ organizationId: place.id, userId: row!.id, role: "org_owner", createdAt: NOW });
  return row!.id;
}
const scope = (place: Place) => ({ organizationId: place.id, projectId: place.projectId });

async function addMonitor(name: string, over: Partial<typeof schema.monitors.$inferInsert> = {}, place = org) {
  const [row] = await mockDatabase.insert(schema.monitors)
    .values({ ...scope(place), name, type: "http_request", target: "https://example.com", status: "up", enabled: true, frequencyMinutes: 1, lastCheckAt: ago(1), lastStatusChangeAt: ago(300), ...over } as typeof schema.monitors.$inferInsert).returning();
  return row!.id;
}
async function addIncident(title: string, over: Partial<typeof schema.sreIncidents.$inferInsert> = {}, place = org) {
  const [row] = await mockDatabase.insert(schema.sreIncidents)
    .values({ ...scope(place), incidentNumber: ++number, title, severity: "sev2", status: "triggered", createdAt: ago(4), ...over } as typeof schema.sreIncidents.$inferInsert).returning();
  return row!.id;
}
const affects = (incidentId: string, monitorId: string) => mockDatabase.insert(schema.sreIncidentResources).values({ incidentId, resourceType: "monitor", resourceId: monitorId });
async function addService(name: string, monitorIds: string[], place = org) {
  const [row] = await mockDatabase.insert(schema.sreServices).values({ ...scope(place), name }).returning();
  if (monitorIds.length) await mockDatabase.insert(schema.sreServiceResources).values(monitorIds.map((resourceId) => ({ serviceId: row!.id, resourceType: "monitor" as const, resourceId })));
  return row!.id;
}
async function addPolicy(steps: Array<{ targetType: "schedule" | "user"; targetId: string; waitMinutes: number }>, place = org, useIt = true) {
  const [policy] = await mockDatabase.insert(schema.escalationPolicies).values({ ...scope(place), name: randomUUID(), steps }).returning();
  if (useIt) await mockDatabase.insert(schema.notificationPolicies).values({ ...scope(place), escalationPolicyId: policy!.id });
  return policy!.id;
}
async function addSchedule(name: string, members: string[], place = org, useIt = true) {
  const [row] = await mockDatabase.insert(schema.onCallSchedules).values({ organizationId: place.id, name, timezone: "UTC", rotation: "weekly", handoffTime: "09:00", anchorDate: ago(60 * 24 * 3).toISOString().slice(0, 10) }).returning();
  if (members.length) await mockDatabase.insert(schema.onCallScheduleMembers).values(members.map((userId, position) => ({ scheduleId: row!.id, userId, position })));
  await addPolicy([{ targetType: "schedule", targetId: row!.id, waitMinutes: 5 }], place, useIt);
  return row!.id;
}
async function addAlert(over: Partial<typeof schema.sreAlertEvents.$inferInsert> = {}, incidentId?: string, role: "trigger" | "related" = "trigger") {
  const id = randomUUID();
  const [row] = await mockDatabase.insert(schema.sreAlertEvents)
    .values({ ...scope(org), fingerprintHash: id.replaceAll("-", ""), dedupKey: `monitor:${id}:monitor_failure`, severity: "sev1", status: "firing", sourceType: "monitor", title: "Down", firedAt: ago(5), ...over }).returning();
  if (incidentId) await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId, alertEventId: row!.id, role });
  return row!.id;
}
async function addStatusPage(name = "Acme status", update?: string) {
  const [row] = await mockDatabase.insert(schema.statusPages).values({ ...scope(org), name, subdomain: randomUUID(), status: "published" } as typeof schema.statusPages.$inferInsert).returning();
  if (update) await mockDatabase.insert(schema.incidents).values({ statusPageId: row!.id, name: "Down", status: update as "investigating" });
  return row!.id;
}
async function addComponent(statusPageId: string, { monitorId, serviceId, showcase = true }: { monitorId?: string; serviceId?: string; showcase?: boolean }) {
  const [row] = await mockDatabase.insert(schema.statusPageComponents).values({ statusPageId, name: "Part", serviceId, showcase }).returning();
  if (monitorId) await mockDatabase.insert(schema.statusPageComponentMonitors).values({ componentId: row!.id, monitorId });
}
async function addJob(name: string, status?: "passed" | "failed", minutes = 5) {
  const [row] = await mockDatabase.insert(schema.jobs).values({ ...scope(org), name } as typeof schema.jobs.$inferInsert).returning();
  if (status) await mockDatabase.insert(schema.runs).values({ jobId: row!.id, projectId: org.projectId, status, createdAt: ago(minutes), completedAt: ago(minutes) } as typeof schema.runs.$inferInsert);
}
async function page(incidentId: string, userId: string, place = org) {
  const [incident] = await mockDatabase.select().from(schema.sreIncidents).where(eq(schema.sreIncidents.id, incidentId));
  const [run] = await mockDatabase.insert(schema.onCallRuns)
    .values({ ...scope(place), incidentId, openedAt: incident!.createdAt, steps: [{ targetType: "user", targetId: userId, waitMinutes: 5 }, { targetType: "user", targetId: sam, waitMinutes: 5 }], repeatCount: 0, position: 1, nextStepAt: new Date(NOW.getTime() + 60_000), status: "paging" }).returning();
  await mockDatabase.insert(schema.onCallDeliveries).values({ ...scope(place), runId: run!.id, userId, kind: "page", method: "email", position: 0, status: "sent", sentAt: ago(4) } as typeof schema.onCallDeliveries.$inferInsert);
}

const context = (place = org, userRole = "org_owner") =>
  ({ userId: me, organizationId: place.id, orgPendingDeletion: false, isCliAuth: false, project: { id: place.projectId, name: "Storefront", organizationId: place.id, isDefault: true, userRole } }) as AuthContext;
const load = (place = org, role?: string) => getCommandCenter(context(place, role), NOW);
const title = (home: Awaited<ReturnType<typeof load>>) => sentence(home.line.title, NOW.getTime());
const data = <T,>(part: { data: T } | "failed" | null): T => {
  if (!part || part === "failed") throw new Error(`Part is ${part}`);
  return part.data;
};

beforeEach(async () => {
  await client`TRUNCATE organization, "user" CASCADE`;
  mockPolar = false;
  number = 0;
  org = await addOrg("ours");
  otherOrg = await addOrg("theirs");
  sibling = await addProject(org.id, "Warehouse");
  me = await addUser("Me", org);
  sam = await addUser("Sam Ortiz", org);
});
afterEach(() => jest.restoreAllMocks());

it("shows nothing of another project or organization", async () => {
  await addMonitor("ours");
  for (const place of [sibling, otherOrg]) {
    const down = await addMonitor("foreign", { status: "down" }, place);
    await addIncident("foreign", {}, place);
    await addIncident("foreign, fixed", { status: "resolved", resolvedAt: ago(5) }, place);
    await addService("foreign", [down], place);
    await addSchedule(`foreign ${place.projectId}`, [sam], place);
    await mockDatabase.insert(schema.statusPages).values({ ...scope(place), name: "foreign", subdomain: randomUUID(), status: "published" } as typeof schema.statusPages.$inferInsert);
  }
  const home = await load();
  expect(home.line.kind).toBe("clear");
  expect(JSON.stringify(home)).not.toContain("foreign");
  expect(data(home.monitors).counts).toEqual({ up: 1, down: 0, planned: 0, paused: 0, pending: 0 });
  expect(data(home.onCall)).toEqual({ kind: "none", canSetUp: true });
});

it("does not call it a likely cause when the investigation found none", async () => {
  await addIncident("Checkout is failing", { rootCauseSummary: "No evidence is available for this incident.", confidenceScore: "0" });
  expect((await load()).line.cause ?? null).toBeNull();
  await mockDatabase.update(schema.sreIncidents).set({ rootCauseSummary: "The payment service returns errors.", confidenceScore: "0.62" });
  expect((await load()).line.cause).toBe("The payment service returns errors.");
});

it("lists a failed job once: as its open incident, or as the job when that is not open", async () => {
  await addIncident("Checkout is failing", { severity: "sev1" });
  const nightly = await addIncident("Nightly export: job failed", { severity: "sev3" });
  const rows = await mockDatabase.insert(schema.jobs).values(["Nightly export", "Smoke tests"].map((name) => ({ ...scope(org), name })) as Array<typeof schema.jobs.$inferInsert>).returning();
  await mockDatabase.insert(schema.runs).values(rows.map((job) => ({ jobId: job.id, projectId: org.projectId, status: "failed", createdAt: ago(5), completedAt: ago(4) })) as Array<typeof schema.runs.$inferInsert>);
  await addAlert({ sourceType: "job", sourceId: rows[0]!.id }, nightly);
  const { alsoOpen } = await load();
  expect(alsoOpen.incidents.map((incident) => incident.title)).toEqual(["Nightly export: job failed"]);
  expect(alsoOpen.jobs.map((job) => job.jobName)).toEqual(["Smoke tests"]);
  await mockDatabase.update(schema.sreIncidents).set({ status: "resolved", resolvedAt: ago(1) }).where(eq(schema.sreIncidents.id, nightly));
  expect((await load()).alsoOpen.jobs.map((job) => job.jobName).sort()).toEqual(["Nightly export", "Smoke tests"]);
});

it("lists a job once also when its incident is the last of a full list", async () => {
  for (let i = 1; i <= 10; i += 1) await addIncident(`Incident ${i}`, { severity: "sev2" });
  const last = await addIncident("Nightly export: job failed", { severity: "sev4" });
  const [job] = await mockDatabase.insert(schema.jobs).values({ ...scope(org), name: "Nightly export" } as typeof schema.jobs.$inferInsert).returning();
  await mockDatabase.insert(schema.runs).values({ jobId: job!.id, projectId: org.projectId, status: "failed", createdAt: ago(5), completedAt: ago(4) } as typeof schema.runs.$inferInsert);
  await addAlert({ sourceType: "job", sourceId: job!.id }, last);
  const { alsoOpen } = await load();
  expect(alsoOpen.incidents.at(-1)!.title).toBe("Nightly export: job failed");
  expect(alsoOpen.jobs).toEqual([]);
});

it("puts the worst incident first, one that is only watched last, and does not list what is in the top line twice", async () => {
  const checkout = await addMonitor("Checkout API", { status: "down" });
  await addIncident("Being watched", { severity: "sev1", status: "verifying" });
  const worst = await addIncident("Checkout is failing", { severity: "sev2", rootCauseSummary: "The payment service returns errors." });
  await addIncident("Search is slow", { severity: "sev3" });
  await affects(worst, checkout);
  await page(worst, me);
  const home = await load();
  expect(title(home)).toBe("Checkout is failing");
  expect(sentence(home.line.text, NOW.getTime())).toBe("You were paged. Nobody has acknowledged it yet.");
  expect(home.line.cause).toBe("The payment service returns errors.");
  // An old page acknowledges only the outage it shows.
  const [run] = await mockDatabase.select().from(schema.onCallRuns);
  expect(home.line.actions[0]).toMatchObject({ type: "acknowledge", incidentId: worst, runId: run!.id });
  expect(home.line.pager!.map((person) => person.name)).toEqual(["Me", "Sam Ortiz"]);
  expect(home.alsoOpen.incidents.map((incident) => incident.title)).toEqual(["Search is slow", "Being watched"]);
  expect(home.alsoOpen.monitors).toEqual([]);
});

it("finds a down monitor without an incident behind many that have one", async () => {
  const incident = await addIncident("Big outage", { severity: "sev1" });
  for (let i = 0; i < 12; i += 1) await affects(incident, await addMonitor(`covered ${i}`, { status: "down" }));
  await addMonitor("Nightly backup", { status: "down" });
  const home = await load();
  expect(home.alsoOpen.monitors.map((monitor) => monitor.name)).toEqual(["Nightly backup"]);
  expect(data(home.monitors).counts.down).toBe(13);
});

it("says a watched service works again only when its monitors are up", async () => {
  const monitor = await addMonitor("Checkout API");
  const service = await addService("Checkout", [monitor]);
  const incident = await addIncident("Checkout is failing", { status: "verifying", primaryServiceId: service });
  await affects(incident, monitor);
  const home = await load();
  expect(title(home)).toBe("Checkout is working again");
  expect(data(home.services).list).toEqual([{ id: service, name: "Checkout", monitors: 1, state: "watching" }]);
});

it("turns red when a watched incident's monitor is down again, also behind one whose fix holds", async () => {
  const statusPage = await addStatusPage();
  await affects(await addIncident("Search is slow", { severity: "sev1", status: "verifying" }), await addMonitor("Search"));
  const monitor = await addMonitor("Checkout API");
  await addComponent(statusPage, { monitorId: monitor });
  const incident = await addIncident("Checkout is failing", { severity: "sev3", status: "verifying" });
  await affects(incident, monitor);
  await page(incident, me);
  expect((await load()).line.kind).toBe("watching");
  expect(data((await load()).statusPages)).toEqual([]);

  await mockDatabase.update(schema.monitors).set({ status: "down" }).where(eq(schema.monitors.id, monitor));
  const home = await load();
  expect(home.line).toMatchObject({ kind: "incident", tone: "failure" });
  expect(title(home)).toBe("Checkout API is down again");
  expect(sentence(home.line.text, NOW.getTime())).toBe("You were paged. Nobody has acknowledged it yet.");
  expect(home.line.actions[1]).toEqual({ type: "open_incident", incidentId: incident });
  expect(home.alsoOpen.incidents.map((other) => other.title)).toEqual(["Search is slow"]);
  expect(data(home.statusPages)).toMatchObject([{ problem: "no_update" }]);
});

it("shows a down monitor without an incident before an incident that is only watched", async () => {
  await affects(await addIncident("Search is slow", { status: "verifying" }), await addMonitor("Search"));
  await addMonitor("Nightly backup", { status: "down" });
  const home = await load();
  expect(title(home)).toBe("Nightly backup is down");
  expect(home.alsoOpen.incidents.map((incident) => incident.title)).toEqual(["Search is slow"]);
  expect(home.alsoOpen.monitors).toEqual([]);
});

it("stops calling an acknowledged incident broken once the alert that opened it recovered", async () => {
  const monitor = await addMonitor("Checkout API");
  const incident = await addIncident("Checkout is failing", { acknowledgedAt: ago(1) });
  await affects(incident, monitor);
  const says = async () => sentence((await load()).line.text, NOW.getTime());
  await addAlert({ sourceId: monitor }, incident);
  expect(await says()).not.toContain("up again");
  await mockDatabase.update(schema.sreAlertEvents).set({ status: "resolved" });
  expect(await says()).toBe("Its monitor is up again. Resolve the incident when you are sure.");
});

it("does not call an incident recovered that a person declared, or whose monitor was not checked lately", async () => {
  await addMonitor("Checked now");
  const says = async () => sentence((await load()).line.text, NOW.getTime());
  const declared = await addIncident("Payments look wrong", { acknowledgedAt: ago(1) });
  const joined = await addMonitor("Checkout API");
  await affects(declared, joined);
  await addAlert({ sourceId: joined, status: "resolved" }, declared, "related");
  expect(await says()).not.toContain("up again");
  await mockDatabase.update(schema.sreIncidentAlerts).set({ role: "trigger" });
  expect(await says()).toContain("up again");
  await mockDatabase.update(schema.monitors).set({ lastCheckAt: ago(300) }).where(eq(schema.monitors.id, joined));
  expect(await says()).not.toContain("up again");
});

it("does not call an incident recovered that a person reopened after its monitor recovered, or whose job alert is part of it", async () => {
  const monitor = await addMonitor("Checkout API");
  const incident = await addIncident("Checkout is failing", { acknowledgedAt: ago(1), createdAt: ago(60), reopenedAt: ago(5), alertCount: 0 });
  await affects(incident, monitor);
  const alert = await addAlert({ sourceId: monitor, status: "resolved", resolvedAt: ago(20) }, incident);
  const says = async () => sentence((await load()).line.text, NOW.getTime());
  expect(await says()).not.toContain("up again");
  await mockDatabase.update(schema.sreAlertEvents).set({ resolvedAt: ago(2) }).where(eq(schema.sreAlertEvents.id, alert));
  expect(await says()).toContain("up again");
  await addAlert({ sourceType: "job", sourceId: randomUUID(), status: "resolved" }, incident, "related");
  expect(await says()).not.toContain("up again");
});

it("shows an incident that still hurts before a more severe one that has recovered", async () => {
  const fine = await addMonitor("Checkout API");
  const broken = await addMonitor("Cart", { status: "down" });
  const over = await addIncident("Checkout was failing", { severity: "sev1", acknowledgedAt: ago(1) });
  const open = await addIncident("Cart is failing", { severity: "sev2" });
  await affects(over, fine);
  await affects(open, broken);
  await addAlert({ sourceId: fine, status: "resolved" }, over);
  await addAlert({ sourceId: broken }, open);
  const home = await load();
  expect(home.line).toMatchObject({ kind: "incident", title: ["Cart is failing"] });
  expect(home.alsoOpen.incidents.map((incident) => incident.id)).toEqual([over]);
});

it("does not say recovered while an incident without a monitor waits behind many recovered ones, in few reads", async () => {
  const fine = await addMonitor("Checkout API");
  for (let i = 0; i < 160; i += 1) {
    const over = await addIncident(`Over ${i}`, { severity: "sev1", acknowledgedAt: ago(1) });
    await affects(over, fine);
    await addAlert({ sourceId: fine, status: "resolved", dedupKey: `over-${i}` }, over);
  }
  await addIncident("Payments look wrong", { severity: "sev2" });
  const reads = jest.spyOn(mockDatabase, "select");
  const home = await load();
  expect(reads.mock.calls.filter(([fields]) => fields && "outage" in fields)).toHaveLength(2);
  expect(home.line).toMatchObject({ kind: "incident", title: ["Payments look wrong"] });
  // One is in the line above the list: the list still fills with those that hurt.
  for (let i = 0; i < 52; i += 1) await addIncident(`Hurts ${i}`, { severity: "sev2" });
  const full = await load();
  expect(full.alsoOpen.incidents.filter((incident) => incident.title.startsWith("Over"))).toEqual([]);
  expect(full.alsoOpen.incidents).toHaveLength(50);
});

it("lists every incident that still hurts when only some of those read first do", async () => {
  const fine = await addMonitor("Checkout API");
  for (let i = 0; i < 51; i += 1) {
    const over = await addIncident(`Over ${i}`, { severity: "sev1", acknowledgedAt: ago(1), createdAt: ago(60) });
    await affects(over, fine);
    await addAlert({ sourceId: fine, status: "resolved", dedupKey: `over-${i}` }, over);
  }
  await addIncident("Payments look wrong", { severity: "sev1", createdAt: ago(30) });
  for (let i = 0; i < 3; i += 1) await addIncident(`Hurts ${i}`, { severity: "sev2" });
  const home = await load();
  expect(home.line).toMatchObject({ kind: "incident", title: ["Payments look wrong"] });
  expect(home.alsoOpen.incidents.slice(0, 4).map((incident) => incident.title.slice(0, 5))).toEqual(["Hurts", "Hurts", "Hurts", "Over "]);

  // When the others cannot be read, the one that is known still shows.
  jest.spyOn(console, "error").mockImplementation(() => {});
  const select = mockDatabase.select.bind(mockDatabase);
  let reads = 0;
  jest.spyOn(mockDatabase, "select").mockImplementation(((fields: Record<string, unknown>) => {
    if ("outage" in fields && (reads += 1) === 2) throw new Error("connection lost");
    return select(fields as never);
  }) as never);
  expect((await load()).line).toMatchObject({ kind: "incident", title: ["Payments look wrong"] });
  expect(reads).toBe(2);
});

it("puts the most severe incident first when both were beyond the limit", async () => {
  const fine = await addMonitor("Checkout API");
  for (let i = 0; i < 52; i += 1) {
    const over = await addIncident(`Over ${i}`, { severity: "sev1", acknowledgedAt: ago(1) });
    await affects(over, fine);
    await addAlert({ sourceId: fine, status: "resolved", dedupKey: `over-${i}` }, over);
  }
  const minor = await addIncident("Cart is slow", { severity: "sev3" });
  await affects(minor, await addMonitor("Cart", { status: "down" }));
  await addIncident("Refunds look wrong", { severity: "sev2", createdAt: ago(5) });
  await addIncident("Payments look wrong", { severity: "sev2", createdAt: ago(30) });
  const home = await load();
  expect(home.line).toMatchObject({ kind: "incident", title: ["Payments look wrong"] });
  expect(home.alsoOpen.incidents.slice(0, 2).map((incident) => incident.title)).toEqual(["Refunds look wrong", "Cart is slow"]);
});

it("does not say recovered while an incident beyond the limit still hurts", async () => {
  const fine = await addMonitor("Checkout API");
  for (let i = 0; i < 53; i += 1) {
    const over = await addIncident(`Over ${i}`, { severity: "sev1", acknowledgedAt: ago(1) });
    await affects(over, fine);
    await addAlert({ sourceId: fine, status: "resolved", dedupKey: `over-${i}` }, over);
  }
  const broken = await addMonitor("Cart", { status: "down" });
  const open = await addIncident("Cart is failing", { severity: "sev2" });
  await affects(open, broken);
  const home = await load();
  expect(home.line).toMatchObject({ kind: "incident", title: ["Cart is failing"] });
  expect(home.alsoOpen.more).toBe(true);

  // When that one cannot be read, nothing is said about the others either.
  jest.spyOn(console, "error").mockImplementation(() => {});
  const select = mockDatabase.select.bind(mockDatabase);
  let reads = 0;
  jest.spyOn(mockDatabase, "select").mockImplementation(((fields: Record<string, unknown>) => {
    if ("outage" in fields && (reads += 1) === 2) throw new Error("connection lost");
    return select(fields as never);
  }) as never);
  const lost = await load();
  expect(reads).toBe(2);
  expect(lost.alsoOpen.incidentsKnown).toBe(false);
  expect(JSON.stringify(lost.line)).not.toMatch(/recovered/i);
});

it("promises that an incident closes only when it really does", async () => {
  const monitor = await addMonitor("Checkout API");
  const incident = await addIncident("Checkout is failing", { status: "verifying" });
  await affects(incident, monitor);
  const says = async () => sentence((await load()).line.text, NOW.getTime());
  const closes = "Its monitor is up. The incident closes when it stays that way.";
  const byHand = "Its monitor is up. Resolve the incident when you are sure.";
  // Nothing opened it, so no recovery ends it.
  expect(await says()).toBe(byHand);
  const alert = await addAlert({ sourceId: monitor }, incident);
  expect(await says()).toBe(closes);
  await mockDatabase.update(schema.sreIncidents).set({ acknowledgedAt: ago(1) });
  expect(await says()).toBe(byHand);
  await mockDatabase.update(schema.sreIncidents).set({ acknowledgedAt: null });
  await mockDatabase.update(schema.monitors).set({ alertConfig: { enabled: true, autoResolveIncident: false } as never });
  expect(await says()).toBe(byHand);
  await mockDatabase.update(schema.monitors).set({ alertConfig: null });
  // Its recovery came and did not end it, for example because a person opened it again.
  await mockDatabase.update(schema.sreAlertEvents).set({ status: "resolved" }).where(eq(schema.sreAlertEvents.id, alert));
  expect(await says()).toBe(byHand);
  await mockDatabase.update(schema.sreAlertEvents).set({ status: "firing" });
  // A job that joined still fails.
  await addAlert({ sourceType: "job", sourceId: randomUUID(), dedupKey: "job:x:job_failed" }, incident, "related");
  expect(await says()).toBe(byHand);
});

it("promises an incident for a down monitor only when its settings open one", async () => {
  const monitor = await addMonitor("Checkout API", { status: "down" });
  const says = async (alertConfig: object) => {
    await mockDatabase.update(schema.monitors).set({ alertConfig: alertConfig as never }).where(eq(schema.monitors.id, monitor));
    return sentence((await load()).line.text, NOW.getTime());
  };
  expect(await says({ enabled: true, alertOnFailure: true })).toMatch(/^No incident yet/);
  expect(await says({ enabled: true, alertOnFailure: false, alertOnRecovery: true })).toMatch(/set not to open one/);
  expect(await says({ enabled: true, alertOnFailure: true, incidentEnabled: false })).toMatch(/set not to open one/);
});

it("is not clear while a service fails on an alert, or while services cannot be read", async () => {
  const service = await addService("Checkout", [await addMonitor("Checkout API")]);
  await addAlert({ serviceId: service, sourceType: "webhook" });
  const home = await load();
  expect(title(home)).toBe("Checkout is failing");
  expect(home.line.actions).toEqual([{ type: "open_service", serviceId: service }]);
  expect(home.broken).toBe(true);
  jest.spyOn(console, "error").mockImplementation(() => {});
  await client`ALTER TABLE sre_alert_events RENAME TO gone_alerts`;
  try {
    const lost = await load();
    expect(lost.services).toBe("failed");
    expect(sentence(lost.line.state, NOW.getTime())).toBe("No problem found so far");
  } finally {
    await client`ALTER TABLE gone_alerts RENAME TO sre_alert_events`;
  }
});

it("is not clear while a status page still shows a problem, also on the sixth page", async () => {
  await addMonitor("site");
  for (let i = 1; i <= 5; i += 1) await addStatusPage(`page ${i}`);
  const sixth = await addStatusPage("page 6", "investigating");
  const home = await load();
  expect(title(home)).toBe("Everything is up, but page 6 still shows a problem");
  expect(home.line.actions).toEqual([{ type: "open_status_page", statusPageId: sixth }]);
  expect(data(home.statusPages).map((found) => found.name)).toEqual(["page 6"]);
  expect((await getMobileHome(context(), NOW)).statusPages).toHaveLength(5);
  // What is listed stays short.
  for (let i = 7; i <= 12; i += 1) await addStatusPage(`page ${i}`, "investigating");
  expect(data((await load()).statusPages)).toHaveLength(5);
});

it("does not say that it works again while nothing is checked", async () => {
  await addMonitor("site", { status: "paused" });
  await addStatusPage("Acme status", "investigating");
  expect(data((await load()).statusPages)).toEqual([]);
});

it("does not call a page sent before it is", async () => {
  await addMonitor("site");
  const incident = await addIncident("Checkout is failing");
  await page(incident, me);
  await page(await addIncident("Stock sync is failing", {}, sibling), me, sibling);
  await mockDatabase.update(schema.onCallDeliveries).set({ status: "pending", sentAt: null });
  const home = await load();
  expect(sentence(home.line.text, NOW.getTime())).toBe("You are being paged. Nobody has acknowledged it yet.");
  expect(data(home.elsewhere)[0]!.sent).toBe(false);
  // One way that reached them is enough.
  const [sent] = await mockDatabase.select().from(schema.onCallDeliveries).where(eq(schema.onCallDeliveries.projectId, org.projectId));
  await mockDatabase.insert(schema.onCallDeliveries).values({ ...scope(org), runId: sent!.runId, userId: me, kind: "page", method: "push", position: 0, status: "sent", sentAt: ago(1), createdAt: ago(9) } as typeof schema.onCallDeliveries.$inferInsert);
  expect(sentence((await load()).line.text, NOW.getTime())).toBe("You were paged. Nobody has acknowledged it yet.");
});

it("does not list an incident they have, but are asked about, as one that nobody acknowledged", async () => {
  await addMonitor("site");
  const incident = await addIncident("Stock sync is failing", {}, sibling);
  await page(incident, me, sibling);
  expect(data((await load()).elsewhere)).toHaveLength(1);
  await mockDatabase.update(schema.sreIncidents).set({ acknowledgedAt: ago(40), acknowledgedByUserId: me });
  await mockDatabase.update(schema.onCallRuns).set({ status: "acknowledged", askedAt: ago(1) });
  await mockDatabase.update(schema.onCallDeliveries).set({ kind: "test" });
  expect((await getMobileOnCall(me)).waiting).toMatchObject([{ id: incident, asked: true }]);
  expect(data((await load()).elsewhere)).toEqual([]);
});

it("tells the assignee when somebody else acknowledged", async () => {
  await addMonitor("site");
  await addIncident("Checkout is failing", { assigneeUserId: me, acknowledgedAt: ago(2), acknowledgedByUserId: sam });
  const { line } = await load();
  const [{ name }] = await mockDatabase.select({ name: schema.user.name }).from(schema.user).where(eq(schema.user.id, sam)) as [{ name: string }];
  expect(sentence(line.text, NOW.getTime())).toBe(`${name} acknowledged it. It is assigned to you.`);
  expect(line.pager?.map((person) => person.id)).toEqual([sam, me]);
  await mockDatabase.delete(schema.member).where(eq(schema.member.userId, sam));
  expect(JSON.stringify(await load())).not.toContain(sam);
});

it("reads the health of all services at once, worst first", async () => {
  const up = await addMonitor("up");
  const down = await addMonitor("down", { status: "down" });
  await addService("Good", [up]);
  await addService("Half", [up, down]);
  await addService("Bad", [down]);
  await addService("Empty", []);
  const home = await load();
  expect(data(home.services).list.map(({ name, state, monitors }) => [name, state, monitors])).toEqual([["Bad", "failing", 1], ["Half", "degraded", 2], ["Good", "healthy", 1], ["Empty", "unlinked", 0]]);
});

describe("the Services list", () => {
  const states = async (role?: string, place = org) => getServiceHealthStates(context(place, role), NOW);

  it("shows the health that the Command Center shows, for every state", async () => {
    const up = await addMonitor("up");
    const down = await addMonitor("down", { status: "down" });
    const late = await addMonitor("late", { lastCheckAt: ago(600) });
    const moved = await addMonitor("moved", { status: "down" });
    const paused = await addMonitor("paused", { status: "paused" });
    const [window] = await mockDatabase.insert(schema.maintenanceWindows).values({
      ...scope(org), title: "Move", scope: "monitors", recurrence: "once", timezone: "UTC", localStartTime: "00:00", durationMinutes: 90, startsOn: NOW.toISOString().slice(0, 10), occurrenceStartsAt: ago(30), occurrenceEndsAt: new Date(NOW.getTime() + 60 * 60_000),
    }).returning();
    await mockDatabase.insert(schema.maintenanceWindowTargets).values({ windowId: window!.id, targetType: "monitor", targetId: moved });
    const services = {
      healthy: await addService("Good", [up]), failing: await addService("Bad", [down]), degraded: await addService("Half", [up, down]),
      late: await addService("Late", [late]), planned: await addService("Moved", [moved]), paused: await addService("Paused", [paused]), watching: await addService("Fixed", [up]),
    };
    await addIncident("Recovering", { status: "verifying", primaryServiceId: services.watching });
    const mine = await states();
    expect(mine).toEqual({
      [services.healthy]: "healthy", [services.failing]: "failing", [services.degraded]: "degraded", [services.late]: "unchecked",
      [services.planned]: "planned", [services.paused]: "unchecked", [services.watching]: "watching",
    });
    expect(Object.fromEntries(data((await load()).services).list.map((service) => [service.id, service.state]))).toEqual(mine);
  });

  it("says that nothing is linked only without a monitor, a job and an open incident", async () => {
    const addLinkedJob = async (name: string, over: Partial<typeof schema.jobs.$inferInsert> = {}) => {
      const service = await addService(name, []);
      const [job] = await mockDatabase.insert(schema.jobs).values({ ...scope(org), name, ...over } as typeof schema.jobs.$inferInsert).returning();
      await mockDatabase.insert(schema.sreServiceResources).values({ serviceId: service, resourceType: "job", resourceId: job!.id });
      return service;
    };
    const [empty, withJob, goneJob] = [await addService("Empty", []), await addLinkedJob("Nightly"), await addLinkedJob("Gone", { deletingAt: NOW })];
    const goneMonitor = await addService("Gone monitor", [await addMonitor("gone", { deletingAt: NOW })]);
    const broken = await addService("Broken", []);
    await addIncident("Down", { primaryServiceId: broken });
    const mine = await states();
    expect(mine).toEqual({ [empty]: "unlinked", [withJob]: "unchecked", [goneJob]: "unlinked", [goneMonitor]: "unlinked", [broken]: "failing" });
    expect(Object.fromEntries(data((await load()).services).list.map((service) => [service.id, service.state]))).toEqual(mine);
  });

  it("knows nothing when the monitors cannot be read, and shows only its own project", async () => {
    await addService("Good", [await addMonitor("up")]);
    expect(await states("project_viewer", sibling)).toEqual({});
    jest.spyOn(console, "error").mockImplementation(() => {});
    const plain = mockDatabase;
    mockDatabase = new Proxy(plain, { get: (target, key) => key === "select" ? (fields?: Record<string, unknown>) => { if (fields && "alertConfig" in fields) throw new Error("down"); return target.select(fields as never); } : Reflect.get(target, key) });
    expect(await states().finally(() => { mockDatabase = plain; })).toBeNull();
  });
});

describe("a project without monitors", () => {
  const says = async () => {
    const home = await load();
    // The phone shows the same sentence.
    expect((await getMobileHome(context(), NOW)).line).toEqual(home.line);
    return title(home);
  };
  it("asks for the first one only while it has no jobs either", async () => {
    expect(await says()).toBe("Add the first thing to watch");
    await addJob("Never ran");
    expect(await says()).toBe("No job has a recent result");
  });
  it("says how its jobs did, without those of another project, that failed long ago or are being deleted", async () => {
    for (const name of ["a", "b", "c"]) await addJob(name, "passed");
    await mockDatabase.insert(schema.jobs).values({ ...scope(sibling), name: "foreign" } as typeof schema.jobs.$inferInsert);
    await mockDatabase.insert(schema.jobs).values({ ...scope(org), name: "gone", deletingAt: NOW } as typeof schema.jobs.$inferInsert);
    expect(await says()).toBe("All 3 jobs passed their last run");
    await addJob("old", "failed", 60 * 24 * 20);
    expect(await says()).toBe("3 of 4 jobs passed their last run");
    await addJob("Nightly export", "failed");
    expect(await says()).toBe("Nightly export failed");
  });
  it("shows a failed job and nobody on call before paused monitors", async () => {
    await addMonitor("site", { status: "paused" });
    expect(await says()).toBe("All monitors are paused");
    await addJob("Nightly export", "failed");
    expect(await says()).toBe("Nightly export failed");
    await addSchedule("Primary", []);
    expect(await says()).toBe("Nobody is on call");
  });
});

describe("a monitor resumed after a long pause", () => {
  const paused = { status: "pending", lastCheckAt: ago(60 * 24 * 30), createdAt: ago(60 * 24 * 60) } as const;
  it("waits for its first check, then warns from the resume on", async () => {
    const id = await addMonitor("site", { ...paused, updatedAt: ago(2) });
    const home = await load();
    expect(home.line.kind).toBe("pending");
    expect(data(home.monitors)).toMatchObject({ stopped: false, list: [{ state: "pending" }] });
    expect((await getMobileHome(context(), NOW)).line).toEqual(home.line);
    await mockDatabase.update(schema.monitors).set({ updatedAt: ago(20) }).where(eq(schema.monitors.id, id));
    expect(title(await load())).toBe("Checks have not run for 20 minutes");
  });
  it("is not called overdue next to one that runs", async () => {
    await addMonitor("fresh");
    await addMonitor("site", { ...paused, updatedAt: ago(2) });
    const home = await load();
    expect(sentence(home.line.text, NOW.getTime())).toBe("1 monitor still waits for a first check.");
  });
});

describe("a status page without an update", () => {
  const untold = async () => data((await load()).statusPages).map((found) => found.name);
  it("is named only when it shows the monitor that is down, or its service", async () => {
    const down = await addMonitor("Checkout API", { status: "down" });
    const other = await addMonitor("Search");
    const service = await addService("Checkout", [down]);
    await addComponent(await addStatusPage("Other"), { monitorId: other });
    await addStatusPage("Empty");
    await addComponent(await addStatusPage("Hidden from visitors"), { monitorId: down, showcase: false });
    expect(await untold()).toEqual([]);
    await addComponent(await addStatusPage("Shows the monitor"), { monitorId: down });
    await addComponent(await addStatusPage("Shows the service"), { serviceId: service });
    await addComponent(await addStatusPage("Told already", "investigating"), { monitorId: down });
    expect(await untold()).toEqual(["Shows the monitor", "Shows the service"]);
  });
  it("is named for the services and monitors of an open incident, but not of one that is only watched", async () => {
    const service = await addService("Checkout", []);
    const affected = await addService("Search", []);
    const monitor = await addMonitor("Cart");
    const pages = { service, affected, monitor };
    await addComponent(await addStatusPage("Service"), { serviceId: pages.service });
    await addComponent(await addStatusPage("Affected"), { serviceId: pages.affected });
    await addComponent(await addStatusPage("Monitor"), { monitorId: pages.monitor });
    await addMonitor("Unrelated", { status: "down" });
    expect(await untold()).toEqual([]);
    const incident = await addIncident("Checkout is failing", { primaryServiceId: service });
    expect(await untold()).toEqual(["Service"]);
    await affects(incident, monitor);
    await mockDatabase.insert(schema.sreIncidentResources).values({ incidentId: incident, resourceType: "service", resourceId: affected });
    expect(await untold()).toEqual(["Service", "Affected", "Monitor"]);
    await mockDatabase.update(schema.sreIncidents).set({ status: "verifying" });
    expect(await untold()).toEqual([]);
  });
});

describe("checks stopped", () => {
  it("is said when no check came in, whatever a heartbeat does, and nothing is then called down", async () => {
    await addMonitor("site", { lastCheckAt: ago(18) });
    await addMonitor("api", { lastCheckAt: ago(25), status: "down" });
    await addMonitor("backup", { type: "heartbeat", lastCheckAt: ago(1) });
    const home = await load();
    expect(title(home)).toBe("Checks have not run for 18 minutes");
    expect(home.alsoOpen.monitors).toEqual([]);
    expect(data(home.monitors).list.filter((monitor) => monitor.state === "unchecked").map((monitor) => monitor.name)).toEqual(["api", "site"]);
  });
  it("is not said for one slow monitor, a silent heartbeat, or a paused project", async () => {
    await addMonitor("late", { lastCheckAt: ago(18) });
    await addMonitor("fresh");
    // Only that one is not known to work.
    expect(title(await load())).toBe("late has no fresh result");
    await mockDatabase.delete(schema.monitors);
    await addMonitor("backup", { type: "heartbeat", lastCheckAt: ago(600), frequencyMinutes: 1440 });
    await addMonitor("paused", { status: "paused", lastCheckAt: ago(600) });
    expect((await load()).line.kind).toBe("clear");
  });
});

it("names planned work and when it ends, and counts a down monitor in it as planned", async () => {
  await addMonitor("API");
  const site = await addMonitor("Website", { status: "down" });
  const ends = new Date(NOW.getTime() + 60 * 60_000);
  const [window] = await mockDatabase.insert(schema.maintenanceWindows).values({
    ...scope(org), title: "Move", scope: "monitors", recurrence: "once", timezone: "UTC", localStartTime: "00:00", durationMinutes: 90, startsOn: NOW.toISOString().slice(0, 10), occurrenceStartsAt: ago(30), occurrenceEndsAt: ends,
  }).returning();
  await mockDatabase.insert(schema.maintenanceWindowTargets).values({ windowId: window!.id, targetType: "monitor", targetId: site });
  const home = await load();
  expect(home.line.title).toEqual(["Website is in planned work until ", { at: ends.toISOString(), as: "clock" }]);
  expect(data(home.monitors).counts).toMatchObject({ up: 1, down: 0, planned: 1 });
  // With two windows open it is not known which one ends the work on this monitor.
  await mockDatabase.insert(schema.maintenanceWindows).values({ ...scope(org), title: "Other", scope: "monitors", recurrence: "once", timezone: "UTC", localStartTime: "00:00", durationMinutes: 90, startsOn: NOW.toISOString().slice(0, 10), occurrenceStartsAt: ago(30), occurrenceEndsAt: new Date(ends.getTime() + 60 * 60_000) });
  expect((await load()).line.title).toEqual(["Website is in planned work"]);
});

describe("on call", () => {
  beforeEach(() => addMonitor("site"));
  it("lists only schedules this project uses", async () => {
    await addSchedule("Primary", [me, sam]);
    await addSchedule("Unused", [sam], org, false);
    await addSchedule("Warehouse only", [sam], sibling);
    const part = data((await load()).onCall);
    expect(part.kind).toBe("turns");
    if (part.kind !== "turns") return;
    expect(part.turns.map((turn) => [turn.schedule, turn.now?.name, turn.next?.name])).toEqual([["Primary", "Me", "Sam Ortiz"]]);
    expect(Date.parse(part.turns[0]!.until!)).toBeGreaterThan(NOW.getTime());
  });
  it("does not name anyone for a policy that nothing uses", async () => {
    await addSchedule("Primary", [], org, false);
    const home = await load();
    expect(data(home.onCall)).toEqual({ kind: "none", canSetUp: true });
    expect(home.line.kind).toBe("clear");
  });
  it("names people without a schedule, but not one who left", async () => {
    await addPolicy([me, sam].map((targetId) => ({ targetType: "user", targetId, waitMinutes: 5 })));
    await mockDatabase.delete(schema.member).where(eq(schema.member.userId, sam));
    expect(data((await load()).onCall)).toEqual({ kind: "direct", names: ["Me"] });
  });
  it("has no end for someone who is alone", async () => {
    await addSchedule("Primary", [me]);
    expect(data((await load()).onCall)).toMatchObject({ turns: [{ now: { name: "Me" }, until: null, next: null }] });
  });
  it("warns when a used schedule has nobody", async () => {
    const id = await addSchedule("Primary", []);
    const home = await load();
    expect(home.line.kind).toBe("nobody_on_call");
    expect(home.line.actions[0]).toEqual({ type: "add_cover", scheduleId: id });
  });
  it("finds the one person on duty behind many empty schedules", async () => {
    for (let i = 0; i < 11; i += 1) {
      const targetId = await addSchedule(`S${String(i).padStart(2, "0")}`, i === 10 ? [sam] : [], org, false);
      const policy = await addPolicy([{ targetType: "schedule", targetId, waitMinutes: 5 }], org, i === 0);
      if (i) await mockDatabase.update(schema.sreServices).set({ escalationPolicyId: policy }).where(eq(schema.sreServices.id, await addService(`service ${i}`, [])));
    }
    const home = await load();
    expect(home.line.kind).toBe("clear");
    const part = data(home.onCall);
    if (part.kind !== "turns") throw new Error(part.kind);
    expect(part.turns).toHaveLength(10);
    expect(part.turns[0]!.now?.name).toBe("Sam Ortiz");
  });
  it("counts a person who is paged without a schedule next to an empty one", async () => {
    const targetId = await addSchedule("Primary", [], org, false);
    await addPolicy([{ targetType: "schedule", targetId, waitMinutes: 5 }, { targetType: "user", targetId: sam, waitMinutes: 5 }]);
    const home = await load();
    expect(home.line.kind).toBe("clear");
    expect(data(home.onCall)).toMatchObject({ kind: "turns", turns: [{ now: null }], direct: ["Sam Ortiz"] });
    // Someone who left is not paged.
    await mockDatabase.delete(schema.member).where(eq(schema.member.userId, sam));
    expect((await load()).line.kind).toBe("nobody_on_call");
  });
  it("shows where alerts go when the plan has no on-call, without a warning, although a policy is still in use", async () => {
    mockPolar = true;
    await addSchedule("Primary", [me]);
    await mockDatabase.insert(schema.notificationProviders).values([
      { ...scope(org), name: "Email address", type: "email", config: {} },
      { ...scope(org), name: "Off", type: "email", config: {}, isEnabled: false },
      { ...scope(sibling), name: "Foreign", type: "email", config: {} },
    ] as Array<typeof schema.notificationProviders.$inferInsert>);
    const home = await load();
    expect(data(home.onCall)).toEqual({ kind: "off", channels: ["Email address"] });
    expect(home.line.kind).toBe("clear");
  });
});

it("names the incident of another project that waits for this person, and not one of a project they left", async () => {
  await addMonitor("site");
  await page(await addIncident("Stock sync is failing", {}, sibling), me, sibling);
  await page(await addIncident("Not ours any more", {}, otherOrg), me, otherOrg);
  const home = await load();
  expect(data(home.elsewhere).map((incident) => [incident.title, incident.project.name])).toEqual([["Stock sync is failing", "Warehouse"]]);
  expect(title(home)).toBe("Storefront is working");
});

it("reminds of a status page without an update while something is broken, and of an open update after the fix", async () => {
  const monitor = await addMonitor("site", { status: "down" });
  const [statusPage] = await mockDatabase.insert(schema.statusPages).values({ ...scope(org), name: "Acme status", subdomain: randomUUID(), status: "published" } as typeof schema.statusPages.$inferInsert).returning();
  await addComponent(statusPage!.id, { monitorId: monitor });
  const problem = async () => data((await load()).statusPages).map((found) => found.problem);
  expect(await problem()).toEqual(["no_update"]);
  await mockDatabase.insert(schema.incidents).values({ statusPageId: statusPage!.id, name: "Down", status: "investigating" });
  expect(await problem()).toEqual([]);
  await mockDatabase.update(schema.monitors).set({ status: "up" }).where(eq(schema.monitors.id, monitor));
  expect(await problem()).toEqual(["still_open"]);
  // Without a fresh check nobody knows that it works again.
  await mockDatabase.update(schema.monitors).set({ lastCheckAt: ago(60) }).where(eq(schema.monitors.id, monitor));
  expect(await problem()).toEqual([]);
  await mockDatabase.update(schema.monitors).set({ lastCheckAt: ago(1) }).where(eq(schema.monitors.id, monitor));
  await mockDatabase.update(schema.incidents).set({ status: "resolved" });
  expect(await problem()).toEqual([]);
});

it("lists at most three fixed incidents, of the last seven days", async () => {
  for (const day of [1, 2, 3, 4]) await addIncident(`day ${day}`, { status: "resolved", createdAt: ago(day * 1440 + 14), resolvedAt: ago(day * 1440) });
  expect(data((await load()).fixed).map((incident) => incident.title)).toEqual(["day 1", "day 2", "day 3"]);
  await mockDatabase.delete(schema.sreIncidents);
  await addIncident("old", { status: "resolved", resolvedAt: ago(8 * 1440) });
  expect(data((await load()).fixed)).toEqual([]);
});

it("keeps the other parts when one fails, and is not green without incidents", async () => {
  await addMonitor("site");
  await client`ALTER TABLE sre_incidents RENAME COLUMN root_cause_summary TO gone`;
  jest.spyOn(console, "error").mockImplementation(() => {});
  try {
    const home = await load();
    expect(home.line.kind).toBe("unknown");
    expect(data(home.monitors).counts.up).toBe(1);
    expect(data(home.onCall).kind).toBe("none");
  } finally {
    await client`ALTER TABLE sre_incidents RENAME COLUMN gone TO root_cause_summary`;
  }
});

it("keeps the incident when who was paged and what it affects cannot be read", async () => {
  await affects(await addIncident("Checkout is failing"), await addMonitor("site", { status: "down" }));
  jest.spyOn(console, "error").mockImplementation(() => {});
  await client`ALTER TABLE on_call_runs RENAME TO gone_runs`;
  await client`ALTER TABLE sre_incident_resources RENAME TO gone_resources`;
  try {
    const home = await load();
    expect(title(home)).toBe("Checkout is failing");
    expect(sentence(home.line.text, NOW.getTime())).toContain("Who was paged could not be loaded.");
    // It may be part of that incident, so it is not called a second problem.
    expect(home.alsoOpen.monitors).toEqual([]);
  } finally {
    await client`ALTER TABLE gone_runs RENAME TO on_call_runs`;
    await client`ALTER TABLE gone_resources RENAME TO sre_incident_resources`;
  }
});

it("gives a viewer the news without anything they cannot do", async () => {
  const monitor = await addMonitor("site", { status: "down" });
  await addIncident("Checkout is failing");
  await addComponent(await addStatusPage(), { monitorId: monitor });
  const home = await load(org, "project_viewer");
  expect(home.line.actions.map((action) => action.type)).toEqual(["open_incident"]);
  expect(data(home.statusPages)[0]!.canPost).toBe(false);
  expect(data(home.onCall)).toEqual({ kind: "none", canSetUp: false });
});

it("agrees with the phone's numbers for the same data", async () => {
  await addMonitor("up");
  await addMonitor("down", { status: "down" });
  await addMonitor("paused", { status: "paused" });
  await addMonitor("new", { status: "pending", lastCheckAt: null });
  await addIncident("Checkout is failing");
  const [home, phone] = await Promise.all([load(), getMobileHome(context(), NOW)]);
  expect(data(home.monitors).counts).toEqual(phone.monitors!.counts);
  expect(title(home)).toBe(phone.incidents!.open[0]!.title);
});

it("gives one uptime figure over all days, and no bar for a day without checks", async () => {
  const monitor = await addMonitor("site", { createdAt: ago(3 * 1440) });
  const day = (back: number) => { const date = ago(back * 1440); date.setUTCHours(0, 0, 0, 0); return date; };
  await mockDatabase.insert(schema.monitorAggregates).values([[1, 90], [2, 100]].map(([back, up]) => ({ monitorId: monitor, periodType: "daily", periodStart: day(back!), totalChecks: 100, successfulChecks: up, failedChecks: 100 - up!, uptimePercentage: `${up}` })) as Array<typeof schema.monitorAggregates.$inferInsert>);
  const uptime = await getProjectUptime(context(), NOW);
  expect(uptime!.percent).toBe(95);
  expect(uptime!.days).toHaveLength(30);
  expect(uptime!.days.slice(-4).map((entry) => entry.percent)).toEqual([null, 100, 90, null]);
  expect((await getProjectUptime(context(otherOrg), NOW))!.percent).toBeNull();
});

it.each(["triggered", "verifying"] as const)("reads no large table from end to end in a database with many projects, with a %s incident", async (status) => {
  const mine = await Promise.all(Array.from({ length: 20 }, (_, index) => addMonitor(`site ${index}`, index || status === "verifying" ? {} : { status: "down" })));
  const incident = await addIncident("Checkout is failing", { status });
  await affects(incident, mine[0]!);
  await addAlert({ sourceId: mine[0] }, incident);
  await addService("Checkout", mine.slice(0, 5));
  await addSchedule("Primary", [me, sam]);
  // Many small projects, so that ours is a small share of every table.
  await client`INSERT INTO projects (id, organization_id, name) SELECT gen_random_uuid(), ${otherOrg.id}, 'p' || n FROM generate_series(1, 1000) n`;
  await client`INSERT INTO monitors (id, organization_id, project_id, name, type, target, status, last_check_at) SELECT gen_random_uuid(), organization_id, id, 'm' || n, 'http_request', 'https://example.com', 'up', now() FROM projects, generate_series(1, 20) n WHERE organization_id = ${otherOrg.id}`;
  await client`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title, severity, status, resolved_at) SELECT gen_random_uuid(), organization_id, id, 1000 + row_number() OVER (), 'i' || n, 'sev2', 'resolved', now() FROM projects, generate_series(1, 30) n WHERE organization_id = ${otherOrg.id}`;
  await client`INSERT INTO sre_incident_resources (id, incident_id, resource_type, resource_id) SELECT gen_random_uuid(), id, 'monitor', gen_random_uuid() FROM sre_incidents WHERE organization_id = ${otherOrg.id}`;
  await client`INSERT INTO sre_services (id, organization_id, project_id, name) SELECT gen_random_uuid(), organization_id, id, 's' || n FROM projects, generate_series(1, 10) n WHERE organization_id = ${otherOrg.id}`;
  await client`INSERT INTO sre_service_resources (id, service_id, resource_type, resource_id) SELECT gen_random_uuid(), id, 'monitor', gen_random_uuid() FROM sre_services WHERE organization_id = ${otherOrg.id}`;
  await client`INSERT INTO jobs (id, organization_id, project_id, name) SELECT gen_random_uuid(), organization_id, id, 'j' || n FROM projects, generate_series(1, 5) n WHERE organization_id = ${otherOrg.id}`;
  await client`INSERT INTO runs (id, job_id, project_id, status, completed_at) SELECT gen_random_uuid(), id, project_id, 'failed', now() FROM jobs, generate_series(1, 10) n`;
  await client`INSERT INTO sre_alert_events (id, organization_id, project_id, fingerprint_hash, source_type, title, status, fired_at) SELECT id, organization_id, project_id, id::text, 'monitor', 'a', 'resolved', now() FROM sre_incidents WHERE organization_id = ${otherOrg.id}`;
  await client`INSERT INTO sre_incident_alerts (id, incident_id, alert_event_id) SELECT gen_random_uuid(), id, id FROM sre_alert_events WHERE organization_id = ${otherOrg.id}`;
  await client`ANALYZE`;

  const queries: Array<{ text: string; params: unknown[] }> = [];
  const plain = mockDatabase;
  mockDatabase = drizzle(client, { schema, logger: { logQuery: (text, params) => { queries.push({ text, params }); } } });
  const home = await load().finally(() => { mockDatabase = plain; });
  expect(home.line.kind).toBe(status === "verifying" ? "watching" : "incident");
  expect(queries.some(({ text }) => text.includes("autoResolveIncident"))).toBe(status === "verifying");

  const plans = await Promise.all(queries.filter(({ text }) => /^\s*(select|with)/i.test(text)).map(async ({ text, params }) =>
    (await client.unsafe(`EXPLAIN ${text}`, params as never[])).map((row) => row["QUERY PLAN"]).join("\n")));
  const large = /Seq Scan on (monitors|sre_incidents|sre_incident_resources|sre_services|sre_service_resources|sre_alert_events|sre_incident_alerts|jobs|runs)\b/;
  expect(plans.filter((plan) => large.test(plan))).toEqual([]);
  // One screen, every 30 seconds: a query per monitor or per service would show here.
  expect(queries.length).toBeLessThanOrEqual(35);
});

it("gives the phone the web's sentence and its lists from the same read", async () => {
  const down = await addMonitor("Checkout", { status: "down" });
  await addMonitor("Search");
  await addSchedule("Payments", [me, sam]);
  const incident = await addIncident("Checkout fails");
  await affects(incident, down);
  await page(incident, me);
  for (const role of ["org_owner", "project_viewer"]) {
    const phone = await getMobileHome(context(org, role), NOW);
    expect(phone.line).toEqual((await load(org, role)).line);
    expect(phone.line.actions.some((action) => action.type === "acknowledge")).toBe(role === "org_owner");
    expect(phone.line.pager?.length).toBeGreaterThan(0);
    expect(phone.monitors).toMatchObject({ counts: { up: 1, down: 1 }, down: [{ id: down, name: "Checkout" }] });
    expect(phone.incidents?.open.map((row) => row.id)).toEqual([incident]);
  }
});

it("still gives the phone the incident when failed jobs cannot be read", async () => {
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.mocked(failedJobs).mockRejectedValueOnce(new Error("down"));
  await addIncident("Checkout fails");
  const phone = await getMobileHome(context(), NOW);
  expect(phone.line.kind).toBe("incident");
  expect(phone.failedJobs).toBeNull();
});

it("gives the phone the open incidents from the banner's one read, in the banner's order", async () => {
  for (let index = 0; index < 5; index += 1) await addIncident(`Fixed ${index}`, { severity: "sev1", status: "verifying" });
  const active = await addIncident("Still failing", { severity: "sev2", reopenedAt: ago(2) });
  const reads: string[] = [];
  const quiet = mockDatabase;
  mockDatabase = drizzle(client, { schema, logger: { logQuery: (query) => { if (/from "sre_incidents" left join "user"/.test(query) && query.includes(`"sre_incidents"."status" <> $`)) reads.push(query); } } });
  const phone = await getMobileHome(context(), NOW);
  mockDatabase = quiet;
  expect(reads).toHaveLength(1);
  expect(phone.line.actions).toContainEqual({ type: "open_incident", incidentId: active });
  // Nobody was paged, so only this keeps an old page from acknowledging a newer outage.
  expect(phone.line.actions).toContainEqual(expect.objectContaining({ type: "acknowledge", runId: null, openingAt: ago(2).toISOString() }));
  expect(phone.incidents?.open).toHaveLength(5);
  expect(phone.incidents?.open[0]).toMatchObject({ id: active, number: 6, title: "Still failing", displayStatus: "triggered", assigneeUserId: null, assigneeName: null, resolvedAt: null, openingAt: ago(2) });
});

it("tells the phone that it works only when the web would say so", async () => {
  const id = await addMonitor("Checkout");
  await addStatusPage("Acme status", "investigating");
  expect((await getMobileHome(context(), NOW)).works).toBe(true);
  await mockDatabase.update(schema.monitors).set({ lastCheckAt: ago(60) }).where(eq(schema.monitors.id, id));
  await addMonitor("Search");
  expect((await getMobileHome(context(), NOW)).works).toBe(false);
});

it("shows the pictures of who was paged and who is next on the web, and adds nothing to the phone's answer", async () => {
  const picture = "/avatars/notionists-03.svg";
  await mockDatabase.update(schema.user).set({ image: picture }).where(eq(schema.user.id, sam));
  const incident = await addIncident("Checkout fails");
  await page(incident, me);
  const [home, phone] = [await load(), await getMobileHome(context(), NOW)];
  expect(home.line.pager!.map((person) => person.name)).toEqual(["Me", "Sam Ortiz"]);
  expect(home.pagerPictures).toEqual([{ userId: me, image: null }, { userId: sam, image: picture }]);
  expect(JSON.stringify(phone)).not.toMatch(/image|picture|nextUserId/i);
  expect(phone.line).toEqual(home.line);

  await mockDatabase.update(schema.sreIncidents).set({ acknowledgedAt: ago(1), acknowledgedByUserId: sam, assigneeUserId: sam }).where(eq(schema.sreIncidents.id, incident));
  expect((await load()).pagerPictures).toEqual([{ userId: sam, image: picture }]);
});
