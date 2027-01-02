/** @jest-environment node */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { and, eq } from "drizzle-orm";
import { checkSubscriberLimit } from "@/lib/middleware/plan-enforcement";
import { sendWebhookVerificationChallenge } from "@/lib/webhook-delivery.service";
import { sendWebhookChallenge } from "./incident-notifications/webhook-verification";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
jest.mock("./incident-notifications/send-incident-notifications", () => ({
  sendIncidentNotifications: jest.fn(async () => ({ success: true })),
}));
jest.mock("./incident-notifications/send-webhook-notifications", () => ({
  sendWebhookNotifications: jest.fn(async () => ({ success: true })),
}));
jest.mock("./incident-notifications/send-slack-notifications", () => ({
  sendSlackNotifications: jest.fn(async () => ({ success: true })),
}));
jest.mock("@/lib/project-context", () => ({ requireProjectContext: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({
  requirePermissions: jest.fn(async () => undefined),
  checkPermissionWithContext: jest.fn(() => true),
}));
jest.mock("@/lib/middleware/plan-enforcement", () => ({ checkSubscriberLimit: jest.fn() }));
jest.mock("@/lib/webhook-delivery.service", () => ({ sendWebhookVerificationChallenge: jest.fn() }));
const checkAndIncrement = jest.fn(async (..._args: unknown[]): Promise<Record<string, unknown>> => ({ allowed: true }));
const refund = jest.fn(async (..._args: unknown[]) => undefined);
jest.mock("@/lib/api-key-rate-limiter", () => ({ apiKeyRateLimiter: { checkAndIncrement: (...args: unknown[]) => checkAndIncrement(...args), refund: (...args: unknown[]) => refund(...args) } }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/queue", () => ({ queueLogger: { warn: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/deletion/queue", () => ({ triggerDeletion: jest.fn() }));
jest.mock("@/lib/monitor-scheduler", () => ({ deleteScheduledMonitor: jest.fn() }));
jest.mock("@/lib/job-scheduler", () => ({ deleteScheduledJob: jest.fn() }));
import { PROJECT_RESTRICTED_LOCATIONS_DISABLED_ERROR } from "@/lib/location-registry";
import { recordSchedulingFailure } from "@/lib/monitor-scheduling-failure";
import { statusAggregationService } from "@/lib/status-aggregation.service";
import { reconcileStatusPages } from "./status-page-reconciliation";
import { updateIncidentStatus } from "@/actions/update-incident-status";
import { createStatusPageIncident, httpStatusForIncidentFailure, publishSreResolutionToStatusPages } from "./status-page-incident-core";
import { GET as getCalendar } from "@/app/api/status-pages/[id]/ical/route";
import { deleteComponent, updateComponent } from "@/lib/status-pages/service";
import { requestMonitorDeletion } from "@/lib/deletion/request";
import { deleteIncident } from "@/actions/delete-incident";
import { requireProjectContext } from "@/lib/project-context";
import { getPublicComponents } from "@/actions/get-public-components";
import { getPublicIncidents } from "@/actions/get-public-incidents";
import { checkUptimePercentage } from "@/lib/status-page-uptime";
import { monitorAggregationService } from "@/lib/monitor-aggregation-service";
import {
  deleteExpiredDeliveries,
  enqueuePendingDeliveries,
  processDelivery,
} from "./incident-notifications/delivery-worker";
import type { Queue } from "bullmq";

const execFileAsync = promisify(execFile);
const name = `status_pages_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let pageId: string;
let componentId: string;
let monitorId: string;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL)
    throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, {
    max: 1,
    onnotice: () => {},
  });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../..");
  await execFileAsync(
    process.execPath,
    [path.join(appRoot, "scripts/db-migrate.js")],
    {
      cwd: appRoot,
      env: {
        ...process.env,
        DATABASE_URL: target.toString(),
        SELF_HOSTED: "true",
        NODE_ENV: "test",
      },
      timeout: 90000,
    },
  );
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

beforeEach(async () => {
  await client`TRUNCATE status_pages, monitors, organization CASCADE`;
  const [organization] = await mockDatabase
    .insert(schema.organization)
    .values({ name: "Test", createdAt: new Date() })
    .returning();
  const [project] = await mockDatabase
    .insert(schema.projects)
    .values({ organizationId: organization.id, name: "Project" })
    .returning();
  const [testUser] = await mockDatabase
    .insert(schema.user)
    .values({ name: "Test User", email: `${randomUUID()}@example.com` })
    .returning();
  jest.mocked(requireProjectContext).mockResolvedValue({
    userId: testUser.id,
    organizationId: organization.id,
    project: { id: project.id, name: "Project" },
  } as never);
  const [page] = await mockDatabase
    .insert(schema.statusPages)
    .values({
      organizationId: organization.id,
      projectId: project.id,
      name: "Status",
      subdomain: randomUUID().replaceAll("-", ""),
      status: "published",
    })
    .returning();
  pageId = page.id;
  const [monitor] = await mockDatabase
    .insert(schema.monitors)
    .values({
      organizationId: organization.id,
      projectId: project.id,
      name: "API",
      type: "http_request",
      target: "https://example.com",
      status: "up",
    })
    .returning();
  monitorId = monitor.id;
  const [component] = await mockDatabase
    .insert(schema.statusPageComponents)
    .values({ statusPageId: pageId, name: "API" })
    .returning();
  componentId = component.id;
  await mockDatabase
    .insert(schema.statusPageComponentMonitors)
    .values({ componentId, monitorId });
});

it("drives component health automatically and creates public incidents only when enabled", async () => {
  await mockDatabase
    .update(schema.monitors)
    .set({ status: "down", lastCheckAt: new Date() })
    .where(eq(schema.monitors.id, monitorId));
  await reconcileStatusPages();
  expect(
    (await mockDatabase.query.statusPageComponents.findFirst())?.status,
  ).toBe("major_outage");
  expect(await mockDatabase.query.incidents.findMany()).toHaveLength(0);
  await mockDatabase
    .update(schema.statusPageComponents)
    .set({ autoCreateIncidents: true, updatedAt: new Date() })
    .where(eq(schema.statusPageComponents.id, componentId));
  await Promise.all([reconcileStatusPages(), reconcileStatusPages()]);
  expect(await mockDatabase.query.incidents.findMany()).toHaveLength(1);
  expect(
    await mockDatabase.query.statusPageNotificationEvents.findMany(),
  ).toHaveLength(1);
  await mockDatabase
    .update(schema.monitors)
    .set({ status: "up", lastCheckAt: new Date() })
    .where(eq(schema.monitors.id, monitorId));
  await reconcileStatusPages();
  expect((await mockDatabase.query.incidents.findFirst())?.status).toBe(
    "resolved",
  );
  expect(
    (await mockDatabase.query.statusPageComponents.findFirst())?.status,
  ).toBe("operational");
});

describe("a monitor whose checks cannot run", () => {
  const componentStatus = async () => (await mockDatabase.query.statusPageComponents.findFirst())?.status;
  const setMonitor = (status: "up" | "down") => mockDatabase.update(schema.monitors).set({ status, lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
  const result = (isUp: boolean) => mockDatabase.insert(schema.monitorResults).values({ monitorId, location: "eu", checkedAt: new Date(), status: isUp ? "up" : "down", isUp });
  const couldNotRun = () => recordSchedulingFailure(monitorId, PROJECT_RESTRICTED_LOCATIONS_DISABLED_ERROR);
  beforeEach(async () => {
    await mockDatabase.update(schema.monitors).set({ config: { locationConfig: { enabled: true, locations: ["eu"], threshold: 50, strategy: "majority" } } }).where(eq(schema.monitors.id, monitorId));
    await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true }).where(eq(schema.statusPageComponents.id, componentId));
  });

  it("shows no outage and opens no incident, until a real check fails", async () => {
    await result(true);
    await couldNotRun();
    await couldNotRun();
    // A late location of an earlier check: its result is stored, and changes no status.
    await result(true);
    expect((await mockDatabase.query.monitors.findFirst())?.status).toBe("down");
    await reconcileStatusPages();
    expect(await componentStatus()).toBe("operational");
    expect(await mockDatabase.query.incidents.findMany()).toEqual([]);
    expect(await statusAggregationService.calculateComponentStatus(componentId)).toBe("operational");

    await result(false);
    await mockDatabase.update(schema.statusPageComponents).set({ updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
    await setMonitor("down");
    await reconcileStatusPages();
    expect(await componentStatus()).toBe("major_outage");
    expect(await mockDatabase.query.incidents.findMany()).toHaveLength(1);
  });

  it("goes on showing an outage that a check saw before that", async () => {
    await result(false);
    await setMonitor("down");
    await reconcileStatusPages();
    await couldNotRun();
    await reconcileStatusPages();
    expect(await componentStatus()).toBe("major_outage");
    expect(await mockDatabase.query.incidents.findMany()).toMatchObject([{ status: "investigating" }]);
  });
});

it("reads what it needs once per tick, however many components there are, and keeps each one's own status", async () => {
  const monitor = (await mockDatabase.query.monitors.findFirst())!;
  const addComponents = async (count: number) => {
    const values = Array.from({ length: count }, (_, i) => ({ statusPageId: pageId, name: `Part ${i}` }));
    const components = await mockDatabase.insert(schema.statusPageComponents).values(values).returning();
    const monitors = await mockDatabase.insert(schema.monitors)
      .values(components.map((_, i) => ({ organizationId: monitor.organizationId, projectId: monitor.projectId, name: `M${i}`, type: "http_request" as const, target: "https://example.com", status: i % 2 ? "down" as const : "up" as const })))
      .returning();
    await mockDatabase.insert(schema.statusPageComponentMonitors).values(components.map((component, i) => ({ componentId: component.id, monitorId: monitors[i].id })));
    return components;
  };
  const statements = async () => {
    const original = mockDatabase;
    const queries: string[] = [];
    mockDatabase = drizzle(client, { schema, logger: { logQuery: (query) => void queries.push(query) } });
    await reconcileStatusPages().finally(() => { mockDatabase = original; });
    // A component whose status changes is still written on its own.
    return queries.filter((query) => !query.startsWith('update "status_page_components" set "status"')).length;
  };
  await addComponents(2);
  const few = await statements();
  const many = await addComponents(40);
  expect(await statements()).toBe(few);

  const rows = new Map((await mockDatabase.query.statusPageComponents.findMany()).map((row) => [row.id, row]));
  expect(many.map((component) => rows.get(component.id)!.status)).toEqual(many.map((_, i) => (i % 2 ? "major_outage" : "operational")));
  expect([...rows.values()].every((row) => row.lastReconciledAt)).toBe(true);
});

it("keeps going until every due component was looked at, in transactions of a bounded size", async () => {
  await mockDatabase.insert(schema.statusPageComponents).values(Array.from({ length: 2100 }, (_, i) => ({ statusPageId: pageId, name: `Part ${i}` })));
  const spy = jest.spyOn(mockDatabase, "transaction");
  await reconcileStatusPages();
  expect(spy).toHaveBeenCalledTimes(3);
  spy.mockRestore();
  const rows = await mockDatabase.query.statusPageComponents.findMany();
  expect(rows).toHaveLength(2101);
  expect(rows.every((row) => row.lastReconciledAt)).toBe(true);
});

it("looks at a component that is new, edited, or whose monitor or post changed, once, also with two workers", async () => {
  const looked = new Date(Date.now() - 60_000);
  const before = new Date(Date.now() - 120_000);
  const after = new Date(Date.now() - 30_000);
  const { organizationId, projectId } = (await mockDatabase.query.monitors.findFirst())!;
  await mockDatabase.delete(schema.statusPageComponents);
  const add = async (name: string, set: Partial<typeof schema.statusPageComponents.$inferInsert> = {}) =>
    (await mockDatabase.insert(schema.statusPageComponents).values({ statusPageId: pageId, name, updatedAt: before, lastReconciledAt: looked, ...set }).returning())[0].id;
  const watch = async (id: string, set: Partial<typeof schema.monitors.$inferInsert>) => {
    const [monitor] = await mockDatabase.insert(schema.monitors).values({ organizationId, projectId, name: randomUUID(), type: "http_request", target: "https://example.com", status: "up", lastCheckAt: before, updatedAt: before, ...set }).returning();
    await mockDatabase.insert(schema.statusPageComponentMonitors).values({ componentId: id, monitorId: monitor.id });
  };
  const post = async (id: string, updatedAt: Date) => {
    const [incident] = await mockDatabase.insert(schema.incidents).values({ statusPageId: pageId, name: "Post", status: "resolved", updatedAt }).returning();
    await mockDatabase.insert(schema.incidentComponents).values({ incidentId: incident.id, componentId: id });
  };
  await add("new", { lastReconciledAt: null });
  await add("edited", { updatedAt: after });
  await watch(await add("checked"), { lastCheckAt: after });
  await watch(await add("monitor edited"), { updatedAt: after });
  await watch(await add("monitor never checked"), { lastCheckAt: null });
  await post(await add("post changed"), after);
  await post(await add("old post"), before);
  await watch(await add("old check"), {});
  await add("nothing linked");
  // Due for every reason, several times over.
  const all = await add("all", { updatedAt: after, autoCreateIncidents: true });
  for (let i = 0; i < 2; i++) { await watch(all, { status: "down", lastCheckAt: after, updatedAt: after }); await post(all, after); }
  // One write per component looked at: `last_reconciled_at` is only ever set for the chosen batch.
  await client.unsafe(`CREATE TABLE looked_at (name text);
    CREATE FUNCTION note_look() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO looked_at VALUES (NEW.name); RETURN NEW; END $$;
    CREATE TRIGGER note_look AFTER UPDATE ON status_page_components FOR EACH ROW WHEN (OLD.last_reconciled_at IS DISTINCT FROM NEW.last_reconciled_at) EXECUTE FUNCTION note_look()`);
  try {
    await Promise.all([reconcileStatusPages(), reconcileStatusPages()]);
    const names = (await client`SELECT name FROM looked_at`).map((row) => row.name);
    // The second worker finds the lock taken, or runs after the first: then only what the first one wrote is due again.
    expect(names.filter((name) => name !== "all").sort()).toEqual(["checked", "edited", "monitor edited", "new", "post changed"]);
    expect(names).toContain("all");
    expect(await mockDatabase.query.incidents.findMany({ where: eq(schema.incidents.sourceComponentId, all) })).toHaveLength(1);
  } finally {
    await client.unsafe("DROP TRIGGER note_look ON status_page_components; DROP FUNCTION note_look(); DROP TABLE looked_at");
  }
});

it("goes on to the next batch when another component became due while one was read", async () => {
  await mockDatabase.insert(schema.statusPageComponents).values(Array.from({ length: 1100 }, (_, i) => ({ statusPageId: pageId, name: `Part ${i}`, lastReconciledAt: new Date(Date.now() - 60000 + i) })));
  // A row never reconciled sorts first, so it takes a place in the second reading of the batch.
  await tickWithEditAfterListing(() => client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (${randomUUID()}, ${pageId}, 'Late')`);
  const rows = await mockDatabase.query.statusPageComponents.findMany();
  expect(rows.filter((row) => !row.lastReconciledAt || row.lastReconciledAt < row.updatedAt!)).toEqual([]);
});

it("finishes the tick when a person reopens the automatic incident during it", async () => {
  const [other] = await mockDatabase.insert(schema.statusPageComponents).values({ statusPageId: pageId, name: "Other" }).returning();
  await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
  await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
  const [earlier] = await mockDatabase.insert(schema.incidents).values({ statusPageId: pageId, sourceComponentId: componentId, name: "Earlier", status: "resolved" }).returning();
  // The reopen lands after the tick read the open incidents and before it adds its own.
  await client.unsafe(`CREATE FUNCTION reopen_earlier() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    UPDATE incidents SET status = 'investigating' WHERE id = '${earlier.id}'; RETURN NEW; END $$;
    CREATE TRIGGER reopen_earlier BEFORE INSERT ON incidents FOR EACH ROW EXECUTE FUNCTION reopen_earlier()`);
  try {
    await reconcileStatusPages();
  } finally {
    await client.unsafe("DROP TRIGGER reopen_earlier ON incidents; DROP FUNCTION reopen_earlier()");
  }
  expect(await mockDatabase.query.incidents.findMany()).toEqual([expect.objectContaining({ id: earlier.id, status: "investigating" })]);
  expect((await mockDatabase.query.statusPageComponents.findFirst({ where: eq(schema.statusPageComponents.id, other.id) }))?.lastReconciledAt).not.toBeNull();
});

it("opens no public incident on a page unpublished during the tick", async () => {
  await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
  await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
  // The tick writes the component's new status after it read the pages and before it opens the incident.
  await client.unsafe(`CREATE FUNCTION unpublish_page() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    UPDATE status_pages SET status = 'draft' WHERE id = '${pageId}'; RETURN NEW; END $$;
    CREATE TRIGGER unpublish_page BEFORE UPDATE OF status ON status_page_components FOR EACH ROW EXECUTE FUNCTION unpublish_page()`);
  try {
    await reconcileStatusPages();
  } finally {
    await client.unsafe("DROP TRIGGER unpublish_page ON status_page_components; DROP FUNCTION unpublish_page()");
  }
  expect((await mockDatabase.query.statusPages.findFirst())?.status).toBe("draft");
  expect(await mockDatabase.query.incidents.findMany()).toEqual([]);
});

it("opens the automatic incident with the component's impact and notify choice, and resolves it quietly when recovered", async () => {
  await mockDatabase
    .update(schema.statusPageComponents)
    .set({ autoCreateIncidents: true, autoIncidentImpact: "critical", autoIncidentNotify: false, updatedAt: new Date() })
    .where(eq(schema.statusPageComponents.id, componentId));
  await mockDatabase
    .update(schema.monitors)
    .set({ status: "down", lastCheckAt: new Date() })
    .where(eq(schema.monitors.id, monitorId));
  await reconcileStatusPages();
  const opened = await mockDatabase.query.incidents.findFirst();
  expect(opened).toMatchObject({ impact: "critical", status: "investigating", deliverNotifications: false });
  expect(await mockDatabase.query.statusPageNotificationEvents.findMany()).toHaveLength(0);
  await mockDatabase
    .update(schema.monitors)
    .set({ status: "up", lastCheckAt: new Date() })
    .where(eq(schema.monitors.id, monitorId));
  await reconcileStatusPages();
  const resolved = await mockDatabase.query.incidents.findFirst();
  expect(resolved?.status).toBe("resolved");
  expect(resolved?.resolvedAt).not.toBeNull();
  expect(await mockDatabase.query.statusPageNotificationEvents.findMany()).toHaveLength(0);
});

it("does not publish an outage for an unrun pending monitor", async () => {
  await mockDatabase.update(schema.monitors).set({ status: "pending" }).where(eq(schema.monitors.id, monitorId));
  await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
  await reconcileStatusPages();
  expect(await mockDatabase.query.incidents.findMany()).toHaveLength(0);
});

it("keeps the worst active manual incident status", async () => {
  for (const status of ["degraded_performance", "major_outage"] as const) {
    const [incident] = await mockDatabase.insert(schema.incidents).values({ statusPageId: pageId, name: status }).returning();
    await mockDatabase.insert(schema.incidentComponents).values({ incidentId: incident.id, componentId, newStatus: status });
  }
  await reconcileStatusPages();
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.status).toBe("major_outage");
});

it("uses failed checks for uptime even with no incident", async () => {
  await mockDatabase
    .insert(schema.monitorResults)
    .values({
      monitorId,
      checkedAt: new Date(),
      location: "local",
      status: "down",
      isUp: false,
    });
  const result = await getPublicComponents(pageId);
  expect(result.success).toBe(true);
  expect(result.components[0].dailyMetrics).toEqual([
    expect.objectContaining({ totalChecks: 1, successfulChecks: 0 }),
  ]);
  expect(result.components[0].monitored).toBe(true);
});

it("uses historical location rows when a single-location monitor has no combined row", async () => {
  const day = new Date();
  day.setUTCHours(0, 0, 0, 0);
  day.setUTCDate(day.getUTCDate() - 1);
  await mockDatabase.insert(schema.monitorAggregates).values({
    monitorId,
    periodType: "daily",
    periodStart: day,
    location: "local",
    totalChecks: 10,
    successfulChecks: 9,
    failedChecks: 1,
    uptimePercentage: "90.00",
  });

  const result = await getPublicComponents(pageId);
  expect(result.success).toBe(true);
  expect(result.components[0].dailyMetrics).toEqual([
    { date: day.toISOString().slice(0, 10), totalChecks: 10, successfulChecks: 9 },
  ]);
  expect(checkUptimePercentage(result.components[0].dailyMetrics)).toBe(90);

  await mockDatabase.insert(schema.monitorAggregates).values({
    monitorId,
    periodType: "daily",
    periodStart: day,
    location: null,
    totalChecks: 10,
    successfulChecks: 9,
    failedChecks: 1,
    uptimePercentage: "90.00",
  });
  const combined = await getPublicComponents(pageId);
  expect(combined.components[0].dailyMetrics).toEqual(result.components[0].dailyMetrics);
});

it("writes a combined daily aggregate for a single-location monitor", async () => {
  const day = new Date();
  day.setUTCHours(0, 0, 0, 0);
  day.setUTCDate(day.getUTCDate() - 1);
  await mockDatabase.insert(schema.monitorResults).values([
    { monitorId, checkedAt: new Date(day.getTime() + 60_000), location: "local", status: "up", isUp: true },
    { monitorId, checkedAt: new Date(day.getTime() + 120_000), location: "local", status: "down", isUp: false },
  ]);

  const aggregation = await monitorAggregationService.runDailyAggregation();
  expect(aggregation.success).toBe(true);
  expect(aggregation.errors).toEqual([]);
  const rows = await mockDatabase.select().from(schema.monitorAggregates).where(and(
    eq(schema.monitorAggregates.monitorId, monitorId),
    eq(schema.monitorAggregates.periodType, "daily"),
    eq(schema.monitorAggregates.periodStart, day),
  ));
  expect(rows).toHaveLength(2);
  const location = rows.find((row) => row.location === "local");
  const combined = rows.find((row) => row.location === null);
  expect(location).toBeDefined();
  expect(combined).toMatchObject({
    totalChecks: location?.totalChecks,
    successfulChecks: location?.successfulChecks,
    failedChecks: location?.failedChecks,
  });
  expect(combined?.totalChecks).toBe(2);
  expect(combined?.successfulChecks).toBe(1);
  expect(combined?.location).toBeNull();

  const rerun = await monitorAggregationService.runDailyAggregation();
  expect(rerun.success).toBe(true);
  expect(await mockDatabase.select().from(schema.monitorAggregates).where(and(
    eq(schema.monitorAggregates.monitorId, monitorId),
    eq(schema.monitorAggregates.periodType, "daily"),
    eq(schema.monitorAggregates.periodStart, day),
  ))).toHaveLength(2);
});

// SC-448: the start and end notices follow the stored choice, which can change after scheduling.
it("sends the automatic start and end notices with each one's stored subscriber choice", async () => {
  const [incident] = await mockDatabase.insert(schema.incidents).values({
    statusPageId: pageId, name: "Notices", status: "scheduled",
    scheduledFor: new Date(Date.now() - 10000), scheduledUntil: new Date(Date.now() + 60000),
    autoTransitionDeliverNotificationsAtStart: false, autoTransitionDeliverNotificationsAtEnd: true,
  }).returning();
  await reconcileStatusPages();
  await mockDatabase.update(schema.incidents).set({ scheduledUntil: new Date(Date.now() - 1000) }).where(eq(schema.incidents.id, incident.id));
  await reconcileStatusPages();
  const updates = await mockDatabase.query.incidentUpdates.findMany({ where: eq(schema.incidentUpdates.incidentId, incident.id), orderBy: (u, { asc }) => [asc(u.createdAt)] });
  expect(updates.map((u) => [u.status, u.deliverNotifications])).toEqual([["monitoring", false], ["resolved", true]]);
});

it("skips a due post resolved after the tick listed it, so subscribers get one end notice", async () => {
  const [incident] = await mockDatabase.insert(schema.incidents).values({
    statusPageId: pageId, name: "Raced", status: "monitoring",
    scheduledFor: new Date(Date.now() - 60000), scheduledUntil: new Date(Date.now() - 1000),
    autoTransitionDeliverNotificationsAtEnd: true,
  }).returning();
  // Resolve the post on another connection right after the tick lists it, as a window cancel or delete would.
  const original = mockDatabase.transaction.bind(mockDatabase);
  const spy = jest.spyOn(mockDatabase, "transaction").mockImplementationOnce(((run: Parameters<typeof original>[0]) => original(async (tx) => {
    const findMany = tx.query.incidents.findMany.bind(tx.query.incidents);
    tx.query.incidents.findMany = (async (...args: Parameters<typeof findMany>) => {
      const rows = await findMany(...args);
      await client`UPDATE incidents SET status = 'resolved', resolved_at = now() WHERE id = ${incident.id}`;
      return rows;
    }) as typeof tx.query.incidents.findMany;
    return run(tx);
  })) as typeof mockDatabase.transaction);
  try {
    await reconcileStatusPages();
  } finally {
    spy.mockRestore();
  }
  expect(await mockDatabase.query.incidentUpdates.findMany({ where: eq(schema.incidentUpdates.incidentId, incident.id) })).toHaveLength(0);
});

/** Runs one tick with `edit` committed right after the tick first listed the components (before it locks them), as a concurrent edit would. */
async function tickWithEditAfterListing(edit: () => Promise<unknown>) {
  const original = mockDatabase.transaction.bind(mockDatabase);
  let edited = false;
  const spy = jest.spyOn(mockDatabase, "transaction").mockImplementation(((run: Parameters<typeof original>[0]) => original(async (tx) => {
    const findMany = tx.query.statusPageComponents.findMany.bind(tx.query.statusPageComponents);
    tx.query.statusPageComponents.findMany = (async (...args: Parameters<typeof findMany>) => {
      const rows = await findMany(...args);
      if (rows.length && !edited) { edited = true; await edit(); }
      return rows;
    }) as typeof tx.query.statusPageComponents.findMany;
    return run(tx);
  })) as typeof mockDatabase.transaction);
  try {
    await reconcileStatusPages();
  } finally {
    spy.mockRestore();
  }
}

it("opens no outage from a monitor removed after the tick listed the component", async () => {
  await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
  await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
  await tickWithEditAfterListing(() => client`DELETE FROM status_page_component_monitors WHERE component_id = ${componentId}`);
  expect(await mockDatabase.query.incidents.findMany()).toHaveLength(0);
});

it("opens no outage when automatic incidents were turned off after the tick listed the component", async () => {
  await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
  await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
  await tickWithEditAfterListing(() => client`UPDATE status_page_components SET auto_create_incidents = false WHERE id = ${componentId}`);
  expect(await mockDatabase.query.incidents.findMany()).toHaveLength(0);
});

it("starts and completes maintenance, and catches up an expired window without a false start", async () => {
  const [incident] = await mockDatabase
    .insert(schema.incidents)
    .values({
      statusPageId: pageId,
      name: "Maintenance",
      status: "scheduled",
      scheduledFor: new Date(Date.now() - 10000),
      scheduledUntil: new Date(Date.now() + 60000),
    })
    .returning();
  await mockDatabase
    .insert(schema.incidentComponents)
    .values({
      incidentId: incident.id,
      componentId,
      oldStatus: "operational",
      newStatus: "under_maintenance",
    });
  await reconcileStatusPages();
  expect((await mockDatabase.query.incidents.findFirst())?.status).toBe(
    "monitoring",
  );
  expect(
    (await mockDatabase.query.statusPageComponents.findFirst())?.status,
  ).toBe("under_maintenance");
  await mockDatabase
    .update(schema.incidents)
    .set({ scheduledUntil: new Date(Date.now() - 1000) })
    .where(eq(schema.incidents.id, incident.id));
  await reconcileStatusPages();
  expect(
    (await mockDatabase.query.statusPageComponents.findFirst())?.status,
  ).toBe("operational");
  await mockDatabase
    .update(schema.incidents)
    .set({ status: "scheduled" })
    .where(eq(schema.incidents.id, incident.id));
  await reconcileStatusPages();
  expect((await mockDatabase.query.incidents.findFirst())?.status).toBe(
    "resolved",
  );
});

describe("a component without monitors after maintenance ends", () => {
  type Status = "operational" | "degraded_performance" | "major_outage" | "under_maintenance";
  const MINUTE = 60_000;
  const componentStatus = async () => (await mockDatabase.query.statusPageComponents.findFirst({ where: eq(schema.statusPageComponents.id, componentId) }))?.status;
  const setByHand = (status: Status) => mockDatabase.update(schema.statusPageComponents).set({ status, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
  /** Posts through the real create path, so the saved status is the one production would store. */
  async function post(status: "investigating" | "scheduled", componentStatus: Status, startsInMinutes = 0) {
    const page = await mockDatabase.query.statusPages.findFirst();
    const start = Date.now() + startsInMinutes * MINUTE;
    const result = await createStatusPageIncident(
      { userId: (await mockDatabase.query.user.findFirst())!.id, organizationId: page!.organizationId, orgPendingDeletion: false, project: { id: page!.projectId!, userRole: "org_owner" } },
      { statusPageId: pageId, name: status, status, impact: "minor", affectedComponentIds: [componentId], componentStatus, deliverNotifications: false, ...(status === "scheduled" ? { scheduledFor: new Date(start), scheduledUntil: new Date(start + 60 * MINUTE) } : {}) },
    );
    if (!result.success) throw new Error(result.message);
    return result.incident.id;
  }
  const maintenance = (startsInMinutes = -1) => post("scheduled", "under_maintenance", startsInMinutes);
  const makeDue = (id: string, column: "scheduledFor" | "scheduledUntil") => mockDatabase.update(schema.incidents).set({ [column]: new Date(Date.now() - 1000) }).where(eq(schema.incidents.id, id));
  async function end(id: string) {
    await makeDue(id, "scheduledUntil");
    await reconcileStatusPages();
    // A second tick must not bring anything back.
    await reconcileStatusPages();
  }
  const resolve = (incidentId: string, restoreComponentStatus: boolean) =>
    updateIncidentStatus({ incidentId, statusPageId: pageId, status: "resolved", body: "Fixed", deliverNotifications: false, restoreComponentStatus });

  beforeEach(() => client`DELETE FROM status_page_component_monitors WHERE component_id = ${componentId}`);

  it("does not return to an outage resolved while the maintenance ran", async () => {
    const outage = await post("investigating", "major_outage");
    const window = await maintenance();
    await reconcileStatusPages();
    expect(await resolve(outage, true)).toMatchObject({ success: true });
    await reconcileStatusPages();
    expect(await componentStatus()).toBe("under_maintenance");
    await end(window);
    expect(await componentStatus()).toBe("operational");
  });

  it("does not return to an outage resolved just as the tick that ends the maintenance runs", async () => {
    const outage = await post("investigating", "major_outage");
    const window = await maintenance();
    await reconcileStatusPages();
    await makeDue(window, "scheduledUntil");
    await tickWithEditAfterListing(() => resolve(outage, true));
    expect(await componentStatus()).toBe("operational");
  });

  it("does not return to an outage deleted while the maintenance ran", async () => {
    const outage = await post("investigating", "major_outage");
    const window = await maintenance();
    await reconcileStatusPages();
    expect(await deleteIncident(outage, pageId)).toMatchObject({ success: true });
    await end(window);
    expect(await componentStatus()).toBe("operational");
  });

  it("keeps the outage status when the outage was resolved without restoring components", async () => {
    const outage = await post("investigating", "major_outage");
    const window = await maintenance();
    await reconcileStatusPages();
    expect(await resolve(outage, false)).toMatchObject({ success: true });
    await end(window);
    expect(await componentStatus()).toBe("major_outage");
  });

  it("returns to an outage that is still open, until it is resolved", async () => {
    const outage = await post("investigating", "major_outage");
    const window = await maintenance();
    await reconcileStatusPages();
    await end(window);
    expect(await componentStatus()).toBe("major_outage");
    await resolve(outage, true);
    expect(await componentStatus()).toBe("operational");
  });

  it("does not stay under maintenance after two overlapping maintenances", async () => {
    const first = await maintenance();
    await reconcileStatusPages();
    // Posted while the first one runs, so the status seen at that moment is under_maintenance.
    const second = await maintenance();
    await reconcileStatusPages();
    await end(first);
    expect(await componentStatus()).toBe("under_maintenance");
    await end(second);
    expect(await componentStatus()).toBe("operational");
  });

  it("stays under maintenance when that was set by hand before the maintenance", async () => {
    await setByHand("under_maintenance");
    const window = await maintenance();
    await reconcileStatusPages();
    await end(window);
    expect(await componentStatus()).toBe("under_maintenance");
  });

  it("stays under maintenance set by hand through overlapping maintenances", async () => {
    await setByHand("under_maintenance");
    const first = await maintenance();
    await reconcileStatusPages();
    const second = await maintenance();
    await reconcileStatusPages();
    await end(first);
    await end(second);
    expect(await componentStatus()).toBe("under_maintenance");
  });

  it("stays under maintenance set by hand when the maintenance is resolved by hand", async () => {
    await setByHand("under_maintenance");
    const window = await maintenance();
    await reconcileStatusPages();
    expect(await resolve(window, true)).toMatchObject({ success: true });
    await reconcileStatusPages();
    expect(await componentStatus()).toBe("under_maintenance");
  });

  it("does not keep the status of another maintenance that ran when this one was posted", async () => {
    const first = await maintenance();
    await reconcileStatusPages();
    const second = await maintenance(30);
    await end(first);
    expect(await componentStatus()).toBe("operational");
    // Started without the component status change, so the status saved when it was posted is the one used.
    await mockDatabase.update(schema.incidents).set({ autoTransitionToMaintenanceState: false }).where(eq(schema.incidents.id, second));
    await makeDue(second, "scheduledFor");
    await reconcileStatusPages();
    await end(second);
    expect(await componentStatus()).toBe("operational");
  });

  it("does not return to an outage that was over before overlapping maintenances began", async () => {
    const outage = await post("investigating", "major_outage");
    const second = await maintenance(30);
    await resolve(outage, true);
    const first = await maintenance();
    await reconcileStatusPages();
    await makeDue(second, "scheduledFor");
    await reconcileStatusPages();
    await end(first);
    await end(second);
    expect(await componentStatus()).toBe("operational");
  });

  it("keeps a status set by hand through overlapping maintenances", async () => {
    await setByHand("degraded_performance");
    const first = await maintenance();
    await reconcileStatusPages();
    const second = await maintenance();
    await reconcileStatusPages();
    await end(first);
    await end(second);
    expect(await componentStatus()).toBe("degraded_performance");
  });

  it("keeps a status set by hand after its last monitor was removed, when its automatic outage resolves during the maintenance", async () => {
    await mockDatabase.insert(schema.statusPageComponentMonitors).values({ componentId, monitorId });
    await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
    await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
    await reconcileStatusPages();
    await client`DELETE FROM status_page_component_monitors WHERE component_id = ${componentId}`;
    await setByHand("degraded_performance");
    const window = await maintenance();
    await reconcileStatusPages();
    await end(window);
    expect(await componentStatus()).toBe("degraded_performance");
  });

  it("keeps an outage status that was kept on purpose when the first of two overlapping maintenances is resolved by hand", async () => {
    const outage = await post("investigating", "major_outage");
    const first = await maintenance();
    const second = await maintenance();
    await reconcileStatusPages();
    expect(await resolve(outage, false)).toMatchObject({ success: true });
    await reconcileStatusPages();
    expect(await resolve(first, true)).toMatchObject({ success: true });
    await end(second);
    expect(await componentStatus()).toBe("major_outage");
  });

  it("keeps a status set by hand before the maintenance when an outage with the same status began and ended during it", async () => {
    await setByHand("degraded_performance");
    const window = await maintenance();
    await reconcileStatusPages();
    const outage = await post("investigating", "degraded_performance");
    expect(await resolve(outage, true)).toMatchObject({ success: true });
    await end(window);
    expect(await componentStatus()).toBe("degraded_performance");
  });

  it("recovers when its last monitor is removed and the maintenance is resolved by hand before the next tick", async () => {
    await mockDatabase.insert(schema.statusPageComponentMonitors).values({ componentId, monitorId });
    await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
    await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
    await reconcileStatusPages();
    const window = await maintenance();
    await reconcileStatusPages();
    expect(await componentStatus()).toBe("under_maintenance");
    await client`DELETE FROM status_page_component_monitors WHERE component_id = ${componentId}`;
    await mockDatabase.update(schema.statusPageComponents).set({ updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
    expect(await resolve(window, true)).toMatchObject({ success: true });
    await reconcileStatusPages();
    await reconcileStatusPages();
    expect(await componentStatus()).toBe("operational");
  });

  it("recovers when its last monitor is removed while the maintenance covers its automatic outage", async () => {
    await mockDatabase.insert(schema.statusPageComponentMonitors).values({ componentId, monitorId });
    await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
    await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
    await reconcileStatusPages();
    const window = await maintenance();
    await reconcileStatusPages();
    await client`DELETE FROM status_page_component_monitors WHERE component_id = ${componentId}`;
    await mockDatabase.update(schema.statusPageComponents).set({ updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
    await reconcileStatusPages();
    await end(window);
    expect(await componentStatus()).toBe("operational");
  });
});

it("persists delivery history and never queues a resolution ahead of an earlier pending update", async () => {
  const [subscriber] = await mockDatabase
    .insert(schema.statusPageSubscribers)
    .values({
      statusPageId: pageId,
      mode: "email",
      email: "test@example.com",
      verifiedAt: new Date(),
    })
    .returning();
  const [incident] = await mockDatabase
    .insert(schema.incidents)
    .values({ statusPageId: pageId, name: "Outage" })
    .returning();
  for (const status of ["investigating", "resolved"] as const) {
    const [update] = await mockDatabase
      .insert(schema.incidentUpdates)
      .values({
        incidentId: incident.id,
        body: status,
        status,
        deliverNotifications: true,
      })
      .returning();
    await mockDatabase
      .insert(schema.statusPageNotificationEvents)
      .values({
        incidentId: incident.id,
        updateId: update.id,
        isCreation: status === "investigating",
      });
  }
  const queue = { add: jest.fn(), getJob: jest.fn(async () => null), getJobCounts: jest.fn(async () => ({})) };
  await enqueuePendingDeliveries(queue as unknown as Queue);
  expect(queue.add).toHaveBeenCalledTimes(1);
  const firstId = queue.add.mock.calls[0][1].deliveryId;
  const read = jest.spyOn(mockDatabase.query.statusPageNotificationEvents, "findFirst");
  read.mockRejectedValueOnce(new Error("Transient DB read"));
  await expect(processDelivery(firstId)).rejects.toThrow("Transient DB read");
  expect((await mockDatabase.query.statusPageNotificationDeliveries.findFirst({ where: eq(schema.statusPageNotificationDeliveries.id, firstId) }))?.leasedUntil).toBeNull();
  read.mockRestore();
  await processDelivery(firstId);
  expect(
    (
      await mockDatabase.query.statusPageNotificationDeliveries.findFirst({
        where: eq(schema.statusPageNotificationDeliveries.id, firstId),
      })
    )?.status,
  ).toBe("delivered");
  queue.add.mockClear();
  await enqueuePendingDeliveries(queue as unknown as Queue);
  expect(queue.add).toHaveBeenCalledTimes(1);
  expect(queue.add.mock.calls[0][1].deliveryId).not.toBe(firstId);
  expect(
    (
      await mockDatabase.query.statusPageNotificationDeliveries.findMany()
    ).every((delivery) => delivery.subscriberId === subscriber.id),
  ).toBe(true);
});

it("queues every pending delivery in one tick instead of stopping at 100", async () => {
  const [incident] = await mockDatabase
    .insert(schema.incidents)
    .values({ statusPageId: pageId, name: "Fanout" })
    .returning();
  const [update] = await mockDatabase
    .insert(schema.incidentUpdates)
    .values({ incidentId: incident.id, body: "Fanout", status: "investigating", deliverNotifications: true })
    .returning();
  await mockDatabase.insert(schema.statusPageNotificationEvents).values({ incidentId: incident.id, updateId: update.id, isCreation: true });
  await mockDatabase.insert(schema.statusPageSubscribers).values(
    Array.from({ length: 120 }, (_, index) => ({
      statusPageId: pageId,
      mode: "email" as const,
      email: `subscriber-${index}@example.com`,
      verifiedAt: new Date(),
    })),
  );
  const queue = { add: jest.fn(), getJob: jest.fn(async () => null), getJobCounts: jest.fn(async () => ({})) };
  await enqueuePendingDeliveries(queue as unknown as Queue);
  expect(await mockDatabase.query.statusPageNotificationDeliveries.findMany()).toHaveLength(120);
  expect(queue.add).toHaveBeenCalledTimes(120);
});

it("does not re-queue rows that a worker already holds, so later backlog rows advance", async () => {
  const [incident] = await mockDatabase
    .insert(schema.incidents)
    .values({ statusPageId: pageId, name: "Backlog" })
    .returning();
  const [update] = await mockDatabase
    .insert(schema.incidentUpdates)
    .values({ incidentId: incident.id, body: "Backlog", status: "investigating", deliverNotifications: true })
    .returning();
  await mockDatabase
    .insert(schema.statusPageNotificationEvents)
    .values({ incidentId: incident.id, updateId: update.id, isCreation: true });
  const subscribers = await mockDatabase
    .insert(schema.statusPageSubscribers)
    .values(
      Array.from({ length: 2 }, (_, index) => ({
        statusPageId: pageId,
        mode: "email" as const,
        email: `backlog-${index}@example.com`,
        verifiedAt: new Date(),
      })),
    )
    .returning();

  const queue = { add: jest.fn(), getJob: jest.fn(async () => null), getJobCounts: jest.fn(async () => ({})) };
  await enqueuePendingDeliveries(queue as unknown as Queue);
  expect(queue.add).toHaveBeenCalledTimes(2);

  // Immediately after enqueueing, both rows are leased to their BullMQ jobs.
  queue.add.mockClear();
  await enqueuePendingDeliveries(queue as unknown as Queue);
  expect(queue.add).not.toHaveBeenCalled();

  // Once a lease lapses (lost worker), that row is eligible again; the other
  // row stays held so the backlog cannot pin the same first rows forever.
  const queued = await mockDatabase.query.statusPageNotificationDeliveries.findMany();
  const lapsed = queued.find(
    (delivery) => delivery.subscriberId === subscribers[0].id,
  );
  if (!lapsed) throw new Error("delivery for the first subscriber missing");
  await mockDatabase
    .update(schema.statusPageNotificationDeliveries)
    .set({ enqueuedAt: new Date(Date.now() - 10 * 60 * 1000) })
    .where(eq(schema.statusPageNotificationDeliveries.id, lapsed.id));
  queue.add.mockClear();
  await enqueuePendingDeliveries(queue as unknown as Queue);
  expect(queue.add).toHaveBeenCalledTimes(1);
});

it("deletes only terminal deliveries older than the retention window", async () => {
  const [incident] = await mockDatabase.insert(schema.incidents).values({ statusPageId: pageId, name: "Retention" }).returning();
  const [update] = await mockDatabase.insert(schema.incidentUpdates).values({ incidentId: incident.id, body: "Retention", status: "investigating" }).returning();
  const [event] = await mockDatabase.insert(schema.statusPageNotificationEvents).values({ incidentId: incident.id, updateId: update.id }).returning();
  const [oldSubscriber, recentSubscriber] = await mockDatabase
    .insert(schema.statusPageSubscribers)
    .values([
      { statusPageId: pageId, mode: "email", email: "old@example.com", verifiedAt: new Date() },
      { statusPageId: pageId, mode: "email", email: "recent@example.com", verifiedAt: new Date() },
    ])
    .returning();
  await mockDatabase.insert(schema.statusPageNotificationDeliveries).values([
    { eventId: event.id, subscriberId: oldSubscriber.id, mode: "email", status: "delivered", updatedAt: new Date(Date.now() - 31 * 86400000) },
    { eventId: event.id, subscriberId: recentSubscriber.id, mode: "email", status: "delivered", updatedAt: new Date(Date.now() - 29 * 86400000) },
  ]);
  await deleteExpiredDeliveries(30);
  const remaining = await mockDatabase.query.statusPageNotificationDeliveries.findMany();
  expect(remaining).toHaveLength(1);
  expect(remaining[0].subscriberId).toBe(recentSubscriber.id);
});

it("deletes an expired delivery backlog larger than one batch", async () => {
  const [incident] = await mockDatabase.insert(schema.incidents).values({ statusPageId: pageId, name: "Backlog" }).returning();
  const [update] = await mockDatabase.insert(schema.incidentUpdates).values({ incidentId: incident.id, body: "Backlog", status: "investigating" }).returning();
  const [event] = await mockDatabase.insert(schema.statusPageNotificationEvents).values({ incidentId: incident.id, updateId: update.id }).returning();
  const subscribers = await mockDatabase
    .insert(schema.statusPageSubscribers)
    .values(Array.from({ length: 1005 }, (_, i) => ({ statusPageId: pageId, mode: "email" as const, email: `backlog-${i}@example.com`, verifiedAt: new Date() })))
    .returning();
  await mockDatabase.insert(schema.statusPageNotificationDeliveries).values(
    subscribers.map((subscriber) => ({ eventId: event.id, subscriberId: subscriber.id, mode: "email" as const, status: "delivered" as const, updatedAt: new Date(Date.now() - 31 * 86400000) })),
  );
  await deleteExpiredDeliveries(30);
  expect(await mockDatabase.query.statusPageNotificationDeliveries.findMany()).toHaveLength(0);
});

it("does not recreate a manually resolved automatic incident until the component recovers", async () => {
  await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
  await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
  await reconcileStatusPages();
  const [automatic] = await mockDatabase.query.incidents.findMany();
  expect(automatic.status).toBe("investigating");

  // Manual resolve sets the suppression flag (covered by the action test below).
  await mockDatabase.update(schema.incidents).set({ status: "resolved", resolvedAt: new Date(), updatedAt: new Date() }).where(eq(schema.incidents.id, automatic.id));
  await mockDatabase.update(schema.statusPageComponents).set({ autoIncidentSuppressed: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));

  await reconcileStatusPages();
  expect(await mockDatabase.query.incidents.findMany()).toHaveLength(1);

  await mockDatabase.update(schema.monitors).set({ status: "up", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
  await reconcileStatusPages();
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.autoIncidentSuppressed).toBe(false);

  await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
  await reconcileStatusPages();
  expect(await mockDatabase.query.incidents.findMany()).toHaveLength(2);
});

it("opens no public incident for a monitor failing inside a maintenance window", async () => {
  await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
  await client`INSERT INTO maintenance_windows (id, organization_id, project_id, title, scope, recurrence, timezone, local_start_time, duration_minutes, starts_on, occurrence_starts_at, occurrence_ends_at)
    SELECT uuidv7(), organization_id, project_id, 'Deploy', 'project', 'once', 'UTC', '00:00', 60, CURRENT_DATE, now() - interval '5 minutes', now() + interval '55 minutes' FROM monitors WHERE id = ${monitorId}`;
  await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
  await reconcileStatusPages();
  expect(await mockDatabase.query.incidents.findMany()).toHaveLength(0);

  await client`UPDATE maintenance_windows SET cancelled_at = now()`;
  await reconcileStatusPages();
  expect(await mockDatabase.query.incidents.findMany()).toHaveLength(1);
});

it("writes automatic incident text in the configured page language", async () => {
  await mockDatabase.update(schema.statusPages).set({ language: "es" }).where(eq(schema.statusPages.id, pageId));
  await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
  await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
  await reconcileStatusPages();

  const incident = await mockDatabase.query.incidents.findFirst();
  const update = await mockDatabase.query.incidentUpdates.findFirst();
  expect(incident?.name).toBe("API está experimentando una interrupción");
  expect(update?.body).toBe("La monitorización detectó un problema de disponibilidad.");
});

it("sets suppression when an automatic incident is resolved manually", async () => {
  await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
  await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
  await reconcileStatusPages();
  const automatic = await mockDatabase.query.incidents.findFirst();

  const result = await updateIncidentStatus({
    incidentId: automatic!.id,
    statusPageId: pageId,
    status: "resolved",
    body: "Resolved manually while the monitor is still down.",
    deliverNotifications: true,
    restoreComponentStatus: false,
  });

  expect(result.success).toBe(true);
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.autoIncidentSuppressed).toBe(true);
});

async function pendingWebhook() {
  const [row] = await mockDatabase.insert(schema.statusPageSubscribers).values({
    statusPageId: pageId, mode: "webhook", endpoint: `https://${randomUUID()}.example.com/hook`,
  }).returning();
  return { subscriberId: row.id, statusPageId: pageId, endpoint: row.endpoint! };
}

it("serializes concurrent webhook activations against the verified subscriber limit", async () => {
  jest.mocked(checkSubscriberLimit).mockImplementation(async (_org, count) => ({ allowed: count < 1, limit: 1, error: count >= 1 ? "Subscriber limit reached" : undefined }) as never);
  jest.mocked(sendWebhookVerificationChallenge).mockResolvedValue({ success: true });
  const pending = await Promise.all([pendingWebhook(), pendingWebhook()]);
  const results = await Promise.all(pending.map(sendWebhookChallenge));
  expect(results.filter((result) => result.verified)).toHaveLength(1);
  const rows = await mockDatabase.query.statusPageSubscribers.findMany();
  expect(rows.filter((row) => row.verifiedAt)).toHaveLength(1);
});

it("rejects an older ownership response after a newer challenge has replaced it", async () => {
  jest.mocked(checkSubscriberLimit).mockResolvedValue({ allowed: true } as never);
  const pending = await pendingWebhook();
  let finishOld!: (result: { success: boolean }) => void;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  jest.mocked(sendWebhookVerificationChallenge)
    .mockImplementationOnce(() => { started(); return new Promise((resolve) => { finishOld = resolve; }); })
    .mockResolvedValueOnce({ success: false, error: "No echo" });
  const older = sendWebhookChallenge(pending);
  await ready;
  await expect(sendWebhookChallenge(pending)).resolves.toMatchObject({ verified: false });
  finishOld({ success: true });
  await expect(older).resolves.toMatchObject({ verified: false });
  expect((await mockDatabase.query.statusPageSubscribers.findFirst())?.verifiedAt).toBeNull();
});

it("does not reactivate a subscriber removed while endpoint verification was pending", async () => {
  jest.mocked(checkSubscriberLimit).mockResolvedValue({ allowed: true } as never);
  const pending = await pendingWebhook();
  jest.mocked(sendWebhookVerificationChallenge).mockImplementationOnce(async () => {
    await mockDatabase.update(schema.statusPageSubscribers).set({ purgeAt: new Date() }).where(eq(schema.statusPageSubscribers.id, pending.subscriberId));
    return { success: true };
  });
  await expect(sendWebhookChallenge(pending)).resolves.toMatchObject({ verified: false });
  expect((await mockDatabase.query.statusPageSubscribers.findFirst())?.verifiedAt).toBeNull();
});

it("locks the automatic component before its incident to avoid deadlocking reconciliation", async () => {
  const [incident] = await mockDatabase.insert(schema.incidents).values({ statusPageId: pageId, sourceComponentId: componentId, name: "Automatic outage", status: "investigating" }).returning();
  let action!: ReturnType<typeof updateIncidentStatus>;
  await client.begin(async (reconciler) => {
    await reconciler`SELECT id FROM status_page_components WHERE id = ${componentId} FOR UPDATE`;
    action = updateIncidentStatus({ incidentId: incident.id, statusPageId: pageId, status: "resolved", body: "Resolved manually", deliverNotifications: false, restoreComponentStatus: false });
    let waiting = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      const rows = await client`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%status_page_components%'`;
      if (rows.length) { waiting = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(waiting).toBe(true);
    await reconciler`SET LOCAL lock_timeout = '500ms'`;
    // Reconciliation can still lock the incident while the action waits for
    // its component. The old incident-first order timed out here.
    await reconciler`SELECT id FROM incidents WHERE id = ${incident.id} FOR UPDATE`;
  });
  await expect(action).resolves.toMatchObject({ success: true });
});

it("ends due maintenance locking its components before the post, the order manual updates use", async () => {
  const [incident] = await mockDatabase.insert(schema.incidents).values({
    statusPageId: pageId, name: "Due maintenance", status: "monitoring",
    scheduledFor: new Date(Date.now() - 60000), scheduledUntil: new Date(Date.now() - 1000),
  }).returning();
  await mockDatabase.insert(schema.incidentComponents).values({ incidentId: incident.id, componentId, oldStatus: "operational", newStatus: "under_maintenance" });
  let tick!: Promise<boolean>;
  await client.begin(async (manual) => {
    // A manual status update holds the component, as status-page-incident-update does before the incident.
    await manual`SELECT id FROM status_page_components WHERE id = ${componentId} FOR UPDATE`;
    tick = reconcileStatusPages();
    let waiting = false;
    for (let attempt = 0; attempt < 200; attempt++) {
      const rows = await client`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%status_page_components%'`;
      if (rows.length) { waiting = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(waiting).toBe(true);
    await manual`SET LOCAL lock_timeout = '500ms'`;
    // The post is still free while the tick waits on the component; post-first locking timed out here.
    await manual`SELECT id FROM incidents WHERE id = ${incident.id} FOR UPDATE`;
  });
  await expect(tick).resolves.toBe(true);
  expect((await mockDatabase.query.incidents.findFirst({ where: eq(schema.incidents.id, incident.id) }))?.status).toBe("resolved");
});

it("links an automatic status update to the open incident for its monitor", async () => {
  const page = await mockDatabase.query.statusPages.findFirst({ where: eq(schema.statusPages.id, pageId) });
  const scope = { organizationId: page!.organizationId, projectId: page!.projectId! };
  const [sre] = await mockDatabase
    .insert(schema.sreIncidents)
    .values({ ...scope, incidentNumber: 1, title: "API: Monitor Failure", severity: "sev2", status: "triggered" })
    .returning();
  const [event] = await mockDatabase
    .insert(schema.sreAlertEvents)
    .values({
      ...scope,
      fingerprintHash: randomUUID(),
      dedupKey: `${scope.projectId}:monitor:${monitorId}:monitor_failure`,
      severity: "sev2",
      status: "firing",
      sourceType: "monitor",
      sourceId: monitorId,
      title: "API: Monitor Failure",
      firedAt: new Date(),
    })
    .returning();
  await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId: sre.id, alertEventId: event.id, role: "trigger" });
  await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
  await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
  await reconcileStatusPages();
  const [publicIncident] = await mockDatabase.query.incidents.findMany();
  expect(publicIncident.sreIncidentId).toBe(sre.id);
  const linked = await mockDatabase.query.sreIncidents.findFirst({ where: eq(schema.sreIncidents.id, sre.id) });
  expect(linked?.statusPageIncidentId).toBe(publicIncident.id);
});

it("posts an already resolved update as over: resolvedAt set and component health unchanged", async () => {
  const page = await mockDatabase.query.statusPages.findFirst();
  const result = await createStatusPageIncident(
    { userId: (await mockDatabase.query.user.findFirst())!.id, organizationId: page!.organizationId, orgPendingDeletion: false, project: { id: page!.projectId!, userRole: "org_owner" } },
    { statusPageId: pageId, name: "Yesterday's checkout errors", status: "resolved", impact: "critical", body: "Fixed", affectedComponentIds: [componentId], componentStatus: "major_outage", deliverNotifications: false },
  );
  expect(result.success).toBe(true);
  const incident = await mockDatabase.query.incidents.findFirst();
  expect(incident?.resolvedAt).toBeInstanceOf(Date);
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.status).toBe("operational");
});

it("posts a retrospective incident dated to its window, silent, with component health unchanged", async () => {
  const page = await mockDatabase.query.statusPages.findFirst();
  const startedAt = new Date(Date.now() - 3 * 86_400_000);
  const resolvedAt = new Date(Date.now() - 3 * 86_400_000 + 3_600_000);
  const result = await createStatusPageIncident(
    { userId: (await mockDatabase.query.user.findFirst())!.id, organizationId: page!.organizationId, orgPendingDeletion: false, project: { id: page!.projectId!, userRole: "org_owner" } },
    { statusPageId: pageId, name: "Last week's outage", status: "resolved", impact: "major", body: "Fixed", affectedComponentIds: [componentId], componentStatus: "major_outage", deliverNotifications: false, startedAt, resolvedAt },
  );
  expect(result.success).toBe(true);
  const incident = await mockDatabase.query.incidents.findFirst();
  expect(incident?.createdAt?.getTime()).toBe(startedAt.getTime());
  expect(incident?.resolvedAt?.getTime()).toBe(resolvedAt.getTime());
  expect(await mockDatabase.query.statusPageNotificationEvents.findMany()).toHaveLength(0);
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.status).toBe("operational");
});

describe("SRE incident linked to several status pages", () => {
  async function scope() {
    const page = (await mockDatabase.query.statusPages.findFirst({ where: eq(schema.statusPages.id, pageId) }))!;
    const user = (await mockDatabase.query.user.findFirst())!;
    const actor = { userId: user.id, organizationId: page.organizationId, orgPendingDeletion: false, project: { id: page.projectId!, userRole: "org_owner" } };
    const [second] = await mockDatabase.insert(schema.statusPages).values({ organizationId: page.organizationId, projectId: page.projectId, name: "Enterprise", subdomain: randomUUID().replaceAll("-", ""), status: "published" }).returning();
    const [secondComponent] = await mockDatabase.insert(schema.statusPageComponents).values({ statusPageId: second.id, name: "API" }).returning();
    const [sre] = await mockDatabase.insert(schema.sreIncidents).values({ organizationId: page.organizationId, projectId: page.projectId!, incidentNumber: 1, title: "Checkout errors", severity: "sev2", status: "triggered" }).returning();
    const post = (statusPageId: string, component: string, deliverNotifications = false) =>
      createStatusPageIncident(actor, { sreIncidentId: sre.id, statusPageId, name: "Checkout errors", status: "investigating", impact: "major", body: "Looking", affectedComponentIds: [component], componentStatus: "major_outage", deliverNotifications });
    return { page, actor, second, secondComponent, sre, post };
  }

  it("posts one SRE incident to two status pages and keeps the legacy pointer on the first", async () => {
    const { second, secondComponent, sre, post } = await scope();
    const first = await post(pageId, componentId);
    const other = await post(second.id, secondComponent.id);
    expect(first).toMatchObject({ success: true });
    expect(other).toMatchObject({ success: true });
    // Still one post per page.
    expect(await post(second.id, secondComponent.id)).toMatchObject({ success: false, message: "This incident already has a public incident on this status page." });
    const linked = await mockDatabase.query.incidents.findMany({ where: eq(schema.incidents.sreIncidentId, sre.id) });
    expect(linked).toHaveLength(2);
    const pointer = await mockDatabase.query.sreIncidents.findFirst({ where: eq(schema.sreIncidents.id, sre.id) });
    expect(pointer?.statusPageIncidentId).toBe(first.success ? first.incident.id : null);
  });

  it("spends no notice allowance on a post its SRE incident refuses, and writes nothing when the allowance is spent", async () => {
    const { second, secondComponent, sre, post } = await scope();
    checkAndIncrement.mockClear();
    expect(await post(pageId, componentId, true)).toMatchObject({ success: true });
    expect(checkAndIncrement).toHaveBeenCalledTimes(1);
    expect(await post(pageId, componentId, true)).toMatchObject({ success: false, message: "This incident already has a public incident on this status page." });
    expect(checkAndIncrement).toHaveBeenCalledTimes(1);

    checkAndIncrement.mockResolvedValueOnce({ allowed: false, remaining: 0, limit: 20, resetAt: new Date(), retryAfter: 90 });
    expect(await post(second.id, secondComponent.id, true)).toMatchObject({ success: false, limit: { retryAfter: 90 } });
    expect(await mockDatabase.query.incidents.findMany({ where: eq(schema.incidents.sreIncidentId, sre.id) })).toHaveLength(1);

    checkAndIncrement.mockClear();
    await mockDatabase.update(schema.sreIncidents).set({ status: "resolved" }).where(eq(schema.sreIncidents.id, sre.id));
    expect(await post(second.id, secondComponent.id, true)).toMatchObject({ success: false, message: expect.stringContaining("This incident is resolved") });
    expect(checkAndIncrement).not.toHaveBeenCalled();
  });

  it("publishes an SRE resolution to every open linked public incident with its own notify setting", async () => {
    const { actor, second, secondComponent, sre, post } = await scope();
    await post(pageId, componentId, true);
    await post(second.id, secondComponent.id, false);
    const result = await publishSreResolutionToStatusPages(actor, sre.id, "Rolled back the deploy.");
    expect(result).toEqual({ published: expect.arrayContaining(["Status", "Enterprise"]), failed: [], forbidden: false });
    const rows = await mockDatabase.query.incidents.findMany({ where: eq(schema.incidents.sreIncidentId, sre.id), with: { updates: true } });
    expect(rows.map((row) => row.status)).toEqual(["resolved", "resolved"]);
    for (const row of rows) {
      const resolution = row.updates.find((update) => update.status === "resolved")!;
      expect(resolution.body).toBe("Rolled back the deploy.");
      expect(resolution.deliverNotifications).toBe(row.deliverNotifications);
    }
    // Components of hand-posted incidents (no monitors) return to operational.
    const component = await mockDatabase.query.statusPageComponents.findFirst({ where: eq(schema.statusPageComponents.id, secondComponent.id) });
    expect(component?.status).toBe("operational");
    // Nothing left open, so a second call publishes nothing.
    expect(await publishSreResolutionToStatusPages(actor, sre.id, "Again")).toEqual({ published: [], failed: [], forbidden: false });
  });

  it("publishes nothing without status page permission or outside the actor's project", async () => {
    const { actor, sre, post } = await scope();
    await post(pageId, componentId);
    const { checkPermissionWithContext } = jest.requireMock("@/lib/rbac/middleware") as { checkPermissionWithContext: jest.Mock };
    checkPermissionWithContext.mockReturnValueOnce(false);
    expect(await publishSreResolutionToStatusPages(actor, sre.id, "Fixed")).toEqual({ published: [], failed: [], forbidden: true });
    // Same SRE incident id, but the actor belongs to another project: its rows are invisible.
    const [otherProject] = await mockDatabase.insert(schema.projects).values({ organizationId: actor.organizationId, name: "Other" }).returning();
    expect(await publishSreResolutionToStatusPages({ ...actor, project: { ...actor.project, id: otherProject.id } }, sre.id, "Fixed")).toEqual({ published: [], failed: [], forbidden: false });
    expect((await mockDatabase.query.incidents.findFirst({ where: eq(schema.incidents.sreIncidentId, sre.id) }))?.status).toBe("investigating");
  });

  it("publishes a resolution while reconciliation holds the component, without deadlocking", async () => {
    const { actor, sre } = await scope();
    const [incident] = await mockDatabase.insert(schema.incidents).values({ statusPageId: pageId, sourceComponentId: componentId, sreIncidentId: sre.id, name: "Automatic outage", status: "investigating" }).returning();
    let publish!: ReturnType<typeof publishSreResolutionToStatusPages>;
    await client.begin(async (reconciler) => {
      await reconciler`SELECT id FROM status_page_components WHERE id = ${componentId} FOR UPDATE`;
      publish = publishSreResolutionToStatusPages(actor, sre.id, "Fixed");
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const rows = await client`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%status_page_components%'`;
        if (rows.length) { waiting = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
      await reconciler`SET LOCAL lock_timeout = '500ms'`;
      // The publisher waits for the component before it locks the incident, so reconciliation still gets it.
      await reconciler`SELECT id FROM incidents WHERE id = ${incident.id} FOR UPDATE`;
    });
    await expect(publish).resolves.toEqual({ published: ["Status"], failed: [], forbidden: false });
  });

  it("locks a hand-posted incident's components before the incident when publishing a resolution", async () => {
    const { actor, sre, post } = await scope();
    await mockDatabase.delete(schema.statusPageComponentMonitors);
    const posted = await post(pageId, componentId);
    const incidentId = posted.success ? posted.incident.id : "";
    let publish!: ReturnType<typeof publishSreResolutionToStatusPages>;
    await client.begin(async (reconciler) => {
      await reconciler`SELECT id FROM status_page_components WHERE id = ${componentId} FOR UPDATE`;
      publish = publishSreResolutionToStatusPages(actor, sre.id, "Fixed");
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const rows = await client`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%status_page_components%'`;
        if (rows.length) { waiting = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
      await reconciler`SET LOCAL lock_timeout = '500ms'`;
      // A maintenance window ends the same way: component, then incident.
      await reconciler`SELECT id FROM incidents WHERE id = ${incidentId} FOR UPDATE`;
    });
    await expect(publish).resolves.toEqual({ published: ["Status"], failed: [], forbidden: false });
    expect((await mockDatabase.query.statusPageComponents.findFirst({ where: eq(schema.statusPageComponents.id, componentId) }))?.status).toBe("operational");
  });

  it("does not reopen an automatic public incident resolved from SRE while its monitor still fails", async () => {
    const { actor, sre } = await scope();
    await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
    await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
    await reconcileStatusPages();
    const [automatic] = await mockDatabase.query.incidents.findMany();
    await mockDatabase.update(schema.incidents).set({ sreIncidentId: sre.id }).where(eq(schema.incidents.id, automatic.id));
    expect((await publishSreResolutionToStatusPages(actor, sre.id, "Fixed upstream")).published).toEqual(["Status"]);
    await reconcileStatusPages();
    const all = await mockDatabase.query.incidents.findMany();
    expect(all).toHaveLength(1);
    expect(all[0].status).toBe("resolved");
  });
});

it("resolves a component's open automatic incident when the component is deleted", async () => {
  await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
  await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
  await reconcileStatusPages();
  const page = (await mockDatabase.query.statusPages.findFirst())!;
  const result = await deleteComponent({ userId: (await mockDatabase.query.user.findFirst())!.id, organizationId: page.organizationId, projectId: page.projectId! }, pageId, componentId);
  expect(result.ok).toBe(true);
  const incident = await mockDatabase.query.incidents.findFirst({ with: { updates: true } });
  expect(incident?.status).toBe("resolved");
  expect(incident?.updates.map((update) => update.status)).toContain("resolved");
});

it("ends a component's automatic outage when its only monitor is deleted", async () => {
  await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
  await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
  await reconcileStatusPages();
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.status).not.toBe("operational");
  const page = (await mockDatabase.query.statusPages.findFirst())!;
  const requested = await requestMonitorDeletion({ id: monitorId, organizationId: page.organizationId, projectId: page.projectId!, userId: (await mockDatabase.query.user.findFirst())!.id });
  expect(requested.status).toBe("requested");
  await reconcileStatusPages();
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.status).toBe("operational");
  expect((await mockDatabase.query.incidents.findFirst())?.status).toBe("resolved");
});

it("ends the outage its only monitor set when that monitor is deleted, also without automatic incidents", async () => {
  await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
  await reconcileStatusPages();
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.status).toBe("major_outage");
  const page = (await mockDatabase.query.statusPages.findFirst())!;
  const scope = { id: monitorId, organizationId: page.organizationId, projectId: page.projectId!, userId: (await mockDatabase.query.user.findFirst())!.id };
  expect((await requestMonitorDeletion(scope)).status).toBe("requested");
  await reconcileStatusPages();
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.status).toBe("operational");
});

it("keeps what an open post or a person says about a component when its only monitor is deleted", async () => {
  const page = (await mockDatabase.query.statusPages.findFirst())!;
  const userId = (await mockDatabase.query.user.findFirst())!.id;
  await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
  await createStatusPageIncident(
    { userId, organizationId: page.organizationId, orgPendingDeletion: false, project: { id: page.projectId!, userRole: "org_owner" } },
    { statusPageId: pageId, name: "API down", status: "investigating", impact: "major", body: "Looking", affectedComponentIds: [componentId], componentStatus: "major_outage", deliverNotifications: false },
  );
  const [byHand] = await mockDatabase.insert(schema.statusPageComponents).values({ statusPageId: pageId, name: "By hand", status: "partial_outage" }).returning();
  await mockDatabase.insert(schema.statusPageComponentMonitors).values({ componentId: byHand.id, monitorId });
  expect((await requestMonitorDeletion({ id: monitorId, organizationId: page.organizationId, projectId: page.projectId!, userId })).status).toBe("requested");
  // At once, not only after a tick: a visitor must not see it green in between.
  expect((await mockDatabase.query.statusPageComponents.findFirst({ where: eq(schema.statusPageComponents.id, componentId) }))?.status).toBe("major_outage");
  await reconcileStatusPages();
  expect((await mockDatabase.query.statusPageComponents.findFirst({ where: eq(schema.statusPageComponents.id, componentId) }))?.status).toBe("major_outage");
  expect((await mockDatabase.query.statusPageComponents.findFirst({ where: eq(schema.statusPageComponents.id, byHand.id) }))?.status).toBe("partial_outage");
});

it("does not call an automatic outage over while its resumed monitor waits for the first check", async () => {
  await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
  const check = async (status: "down" | "paused" | "pending" | "up") => {
    await mockDatabase.update(schema.monitors).set({ status, updatedAt: new Date() }).where(eq(schema.monitors.id, monitorId));
    await reconcileStatusPages();
    return { component: (await mockDatabase.query.statusPageComponents.findFirst())?.status, incidents: (await mockDatabase.query.incidents.findMany()).map((row) => row.status) };
  };
  const outage = { component: "major_outage", incidents: ["investigating"] };
  expect(await check("down")).toEqual(outage);
  expect(await check("paused")).toEqual(outage);
  expect(await check("pending")).toEqual(outage);
  expect(await check("down")).toEqual(outage);
  expect(await mockDatabase.query.statusPageNotificationEvents.findMany()).toHaveLength(1);
  await check("pending");
  expect(await check("up")).toEqual({ component: "operational", incidents: ["resolved"] });
});

/** Opens the automatic outage of the component, then lets its monitor take other statuses, each with one tick. */
async function openAutomaticOutage() {
  await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
  const setMonitor = async (status: "down" | "maintenance" | "paused" | "pending" | "up") => {
    await mockDatabase.update(schema.monitors).set({ status, updatedAt: new Date() }).where(eq(schema.monitors.id, monitorId));
    await reconcileStatusPages();
  };
  await setMonitor("down");
  const automatic = (await mockDatabase.query.incidents.findFirst({ where: eq(schema.incidents.sourceComponentId, componentId) }))!;
  const page = (await mockDatabase.query.statusPages.findFirst())!;
  const userId = (await mockDatabase.query.user.findFirst())!.id;
  return {
    setMonitor, page, userId,
    state: async () => ({
      component: (await mockDatabase.query.statusPageComponents.findFirst({ where: eq(schema.statusPageComponents.id, componentId) }))?.status,
      outage: (await mockDatabase.query.incidents.findFirst({ where: eq(schema.incidents.id, automatic.id) }))?.status,
    }),
  };
}

it("keeps an automatic outage open when its monitor is paused during maintenance and then resumed", async () => {
  const { setMonitor, state } = await openAutomaticOutage();
  await setMonitor("maintenance");
  expect(await state()).toEqual({ component: "under_maintenance", outage: "investigating" });
  await setMonitor("paused");
  expect(await state()).toEqual({ component: "major_outage", outage: "investigating" });
  await setMonitor("maintenance");
  await setMonitor("pending");
  expect(await state()).toEqual({ component: "major_outage", outage: "investigating" });
  await setMonitor("up");
  expect(await state()).toEqual({ component: "operational", outage: "resolved" });
});

it("keeps an automatic outage open when a post with another level is resolved while its monitor waits for a check", async () => {
  const { setMonitor, state, page, userId } = await openAutomaticOutage();
  const posted = await createStatusPageIncident(
    { userId, organizationId: page.organizationId, orgPendingDeletion: false, project: { id: page.projectId!, userRole: "org_owner" } },
    { statusPageId: pageId, name: "Slow API", status: "investigating", impact: "minor", body: "Looking", affectedComponentIds: [componentId], componentStatus: "partial_outage", deliverNotifications: false },
  );
  await reconcileStatusPages();
  await setMonitor("pending");
  expect(await state()).toEqual({ component: "partial_outage", outage: "investigating" });
  expect((await updateIncidentStatus({ incidentId: posted.success ? posted.incident.id : "", statusPageId: pageId, status: "resolved", body: "Done.", deliverNotifications: false, restoreComponentStatus: true })).success).toBe(true);
  await reconcileStatusPages();
  expect((await state()).outage).toBe("investigating");
  expect((await state()).component).not.toBe("operational");
  await setMonitor("up");
  expect(await state()).toEqual({ component: "operational", outage: "resolved" });
});

it("keeps an automatic outage open when the component's monitors are changed while none has reported yet", async () => {
  const { setMonitor, state, page, userId } = await openAutomaticOutage();
  await setMonitor("pending");
  const [other] = await mockDatabase.insert(schema.monitors).values({ organizationId: page.organizationId, projectId: page.projectId!, name: "Second", type: "website", target: "https://example.test", status: "pending" }).returning();
  const ctx = { userId, organizationId: page.organizationId, projectId: page.projectId! };
  expect((await updateComponent(ctx, pageId, componentId, { monitorIds: [monitorId, other.id] })).ok).toBe(true);
  // At once, not only after a tick: a visitor must not see it green in between.
  expect(await state()).toEqual({ component: "major_outage", outage: "investigating" });
  await reconcileStatusPages();
  expect(await state()).toEqual({ component: "major_outage", outage: "investigating" });
  await setMonitor("up");
  expect(await state()).toEqual({ component: "operational", outage: "resolved" });
});

it("heals a component whose automatic incident was resolved by hand before its only monitor was deleted", async () => {
  await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
  await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
  await reconcileStatusPages();
  const automatic = await mockDatabase.query.incidents.findFirst();
  expect((await updateIncidentStatus({ incidentId: automatic!.id, statusPageId: pageId, status: "resolved", body: "Resolved manually while the monitor is still down.", deliverNotifications: false, restoreComponentStatus: false })).success).toBe(true);
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.status).toBe("major_outage");
  const page = (await mockDatabase.query.statusPages.findFirst())!;
  const requested = await requestMonitorDeletion({ id: monitorId, organizationId: page.organizationId, projectId: page.projectId!, userId: (await mockDatabase.query.user.findFirst())!.id });
  expect(requested.status).toBe("requested");
  await reconcileStatusPages();
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.status).toBe("operational");
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.autoIncidentSuppressed).toBe(false);
});

it("keeps a status set by hand after a manual resolve, even once the component has no monitors", async () => {
  await mockDatabase.update(schema.statusPageComponents).set({ autoCreateIncidents: true, updatedAt: new Date() }).where(eq(schema.statusPageComponents.id, componentId));
  await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date() }).where(eq(schema.monitors.id, monitorId));
  await reconcileStatusPages();
  const automatic = await mockDatabase.query.incidents.findFirst();
  expect((await updateIncidentStatus({ incidentId: automatic!.id, statusPageId: pageId, status: "resolved", body: "Resolved manually while the monitor is still down.", deliverNotifications: false, restoreComponentStatus: false })).success).toBe(true);
  const page = (await mockDatabase.query.statusPages.findFirst())!;
  const ctx = { userId: (await mockDatabase.query.user.findFirst())!.id, organizationId: page.organizationId, projectId: page.projectId! };
  // The form always sends the status: an unchanged one keeps the suppression.
  expect((await updateComponent(ctx, pageId, componentId, { name: "API", status: "major_outage" })).ok).toBe(true);
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.autoIncidentSuppressed).toBe(true);
  expect((await updateComponent(ctx, pageId, componentId, { monitorIds: [], status: "partial_outage" })).ok).toBe(true);
  await reconcileStatusPages();
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.status).toBe("partial_outage");
  // A follow-up note on the resolved incident does not reclaim the status set by hand.
  expect((await updateIncidentStatus({ incidentId: automatic!.id, statusPageId: pageId, status: "resolved", body: "Follow-up note.", deliverNotifications: false, restoreComponentStatus: false })).success).toBe(true);
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.autoIncidentSuppressed).toBe(false);
  await reconcileStatusPages();
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.status).toBe("partial_outage");
});

it("restores component status when an open public incident is deleted", async () => {
  const page = (await mockDatabase.query.statusPages.findFirst())!;
  await mockDatabase.delete(schema.statusPageComponentMonitors);
  const posted = await createStatusPageIncident(
    { userId: (await mockDatabase.query.user.findFirst())!.id, organizationId: page.organizationId, orgPendingDeletion: false, project: { id: page.projectId!, userRole: "org_owner" } },
    { statusPageId: pageId, name: "API down", status: "investigating", impact: "major", body: "Looking", affectedComponentIds: [componentId], componentStatus: "major_outage", deliverNotifications: false },
  );
  expect(posted).toMatchObject({ success: true });
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.status).toBe("major_outage");
  expect(await deleteIncident(posted.success ? posted.incident.id : "", pageId)).toMatchObject({ success: true });
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.status).toBe("operational");
});

it("leaves a component at the remaining open incident's status when another is deleted, then restores it", async () => {
  const page = (await mockDatabase.query.statusPages.findFirst())!;
  await mockDatabase.delete(schema.statusPageComponentMonitors);
  const actor = { userId: (await mockDatabase.query.user.findFirst())!.id, organizationId: page.organizationId, orgPendingDeletion: false, project: { id: page.projectId!, userRole: "org_owner" } };
  const post = (name: string, componentStatus: "partial_outage" | "major_outage") =>
    createStatusPageIncident(actor, { statusPageId: pageId, name, status: "investigating", impact: "major", body: name, affectedComponentIds: [componentId], componentStatus, deliverNotifications: false });
  const first = await post("A", "partial_outage");
  const second = await post("B", "major_outage");
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.status).toBe("major_outage");
  expect(await deleteIncident(second.success ? second.incident.id : "", pageId)).toMatchObject({ success: true });
  // A is still open: the component shows A's status, as reconciliation would set it.
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.status).toBe("partial_outage");
  expect(await deleteIncident(first.success ? first.incident.id : "", pageId)).toMatchObject({ success: true });
  expect((await mockDatabase.query.statusPageComponents.findFirst())?.status).toBe("operational");
});

describe("a page with many newer incidents", () => {
  const day = 86_400_000;
  const addResolved = (count: number) => mockDatabase.insert(schema.incidents).values(Array.from({ length: count }, (_, i) => ({
    statusPageId: pageId, name: `Short ${i}`, status: "resolved" as const, impact: "minor" as const, createdAt: new Date(Date.now() - i * 1000), resolvedAt: new Date(Date.now() - i * 1000),
  })));

  it("still lists an outage that is going on, newest first", async () => {
    const [open] = await mockDatabase.insert(schema.incidents).values({ statusPageId: pageId, name: "Long outage", status: "investigating", impact: "critical", createdAt: new Date(Date.now() - 40 * day) }).returning();
    await addResolved(501);
    const { incidents: listed } = await getPublicIncidents(pageId);
    expect(listed).toHaveLength(500);
    expect(listed.at(-1)!.id).toBe(open.id);
    expect(listed[0].name).toBe("Short 0");
  });

  it("keeps planned maintenance in the calendar", async () => {
    const [planned] = await mockDatabase.insert(schema.incidents).values({
      statusPageId: pageId, name: "Database upgrade", status: "scheduled", impact: "none", createdAt: new Date(Date.now() - 20 * day), scheduledFor: new Date(Date.now() + 10 * day), scheduledUntil: new Date(Date.now() + 10 * day + 3_600_000),
    }).returning();
    await addResolved(51);
    const response = await getCalendar({} as never, { params: Promise.resolve({ id: pageId }) });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`UID:${planned.id}@`);
  });
});

it("refuses to reopen an automatic incident while a newer one is open for its component", async () => {
  const automatic = { statusPageId: pageId, impact: "major" as const, sourceComponentId: componentId };
  const [old] = await mockDatabase.insert(schema.incidents).values({ ...automatic, name: "First outage", status: "resolved", resolvedAt: new Date() }).returning();
  await mockDatabase.insert(schema.incidents).values({ ...automatic, name: "Second outage", status: "investigating" });
  const result = await updateIncidentStatus({ incidentId: old.id, statusPageId: pageId, status: "monitoring", body: "Again", deliverNotifications: false, restoreComponentStatus: false });
  expect(result).toMatchObject({ success: false, message: "A newer automatic incident is already open for this component. Update that one instead." });
  // Subscribers got nothing, so a refused post must not use up the page's allowance.
  expect(refund).not.toHaveBeenCalled();
  expect((await updateIncidentStatus({ incidentId: old.id, statusPageId: pageId, status: "monitoring", body: "Again", deliverNotifications: true, restoreComponentStatus: false })).success).toBe(false);
  expect(refund).toHaveBeenCalledTimes(1);
  expect(httpStatusForIncidentFailure(result as never)).toBe(409);
});

it("keeps when an incident ended when a follow-up note is posted as resolved", async () => {
  const [incident] = await mockDatabase.insert(schema.incidents).values({ statusPageId: pageId, name: "Errors", status: "investigating", impact: "major" }).returning();
  // Every post starts with its first update, as createStatusPageIncident writes it.
  await mockDatabase.insert(schema.incidentUpdates).values({ incidentId: incident.id, status: "investigating", body: "Looking" });
  const update = (body: string) => updateIncidentStatus({ incidentId: incident.id, statusPageId: pageId, status: "resolved", body, deliverNotifications: false, restoreComponentStatus: false });
  expect((await update("Fixed")).success).toBe(true);
  const ended = (await mockDatabase.query.incidents.findFirst())!.resolvedAt!;
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect((await update("Root cause: an expired certificate")).success).toBe(true);
  expect((await mockDatabase.query.incidents.findFirst())!.resolvedAt!.getTime()).toBe(ended.getTime());

  // Reopened and resolved again: it ends at the new resolution.
  await updateIncidentStatus({ incidentId: incident.id, statusPageId: pageId, status: "investigating", body: "Back", deliverNotifications: false, restoreComponentStatus: false });
  expect((await mockDatabase.query.incidents.findFirst())!.resolvedAt).toBeNull();
  await update("Fixed again");
  expect((await mockDatabase.query.incidents.findFirst())!.resolvedAt!.getTime()).toBeGreaterThan(ended.getTime());

  // The public list carries both open periods, split at the first resolution.
  const listed = await getPublicIncidents(pageId);
  const intervals = listed.incidents.find((entry) => entry.id === incident.id)!.openIntervals;
  expect(intervals).toHaveLength(2);
  expect(intervals.every(([, end]) => end !== null)).toBe(true);
});
