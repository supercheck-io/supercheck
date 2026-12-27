/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`). The Free plan: what keeps running, what is slowed, and what an upgrade puts back.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { asc, eq } from "drizzle-orm";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
const deleteScheduledMonitor = jest.fn(async () => true);
const scheduleMonitor = jest.fn(async () => "sched-new");
jest.mock("@/lib/monitor-scheduler", () => ({ deleteScheduledMonitor: (...args: []) => deleteScheduledMonitor(...args), scheduleMonitor: (...args: []) => scheduleMonitor(...args) }));
import { endExpiredTrials, reconcilePaidTrialSuspensions, restoreTrialSuspensions, suspendLapsedOrganizations } from "@/lib/execution/trial-lifecycle";
import { freeMonitorErrorResponse, trialIntervalErrorResponse } from "@/lib/execution/trial-interval-response";
import { withResumeWithinPlan } from "@/lib/middleware/plan-enforcement";
import { subscriptionService } from "@/lib/services/subscription-service";
import { restoreProjectRows } from "@/lib/deletion/project";
import { usageTracker } from "@/lib/services/usage-tracker";
import { FREE_UPGRADE_MESSAGE, isOnFreePlan, stillPausedMonitors } from "./free-plan";

const name = `free_${randomUUID().replaceAll("-", "")}`;
const savedEnv = { ...process.env };
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const DAY = 86_400_000;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
  Reflect.deleteProperty(process.env, "SELF_HOSTED");
  process.env.POLAR_ACCESS_TOKEN = "test-token";
}, 100000);

afterAll(async () => {
  process.env = savedEnv;
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

beforeEach(() => jest.clearAllMocks());

type Org = Partial<typeof schema.organization.$inferInsert> & { trialEndsAt?: Date };
type Monitor = Partial<typeof schema.monitors.$inferInsert>;

async function seed({ trialEndsAt, ...org }: Org, monitors: Monitor[] = [], pages: Array<Partial<typeof schema.statusPages.$inferInsert>> = []) {
  const [row] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date(), polarCustomerId: `cus-${randomUUID()}`, ...org }).returning();
  if (trialEndsAt) await mockDatabase.insert(schema.executionEntitlements).values({ organizationId: row.id, expiresAt: trialEndsAt } as never);
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: row.id, name: "P" }).returning();
  const at = (index: number) => new Date(Date.now() - (100 - index) * DAY);
  if (monitors.length) await mockDatabase.insert(schema.monitors).values(monitors.map((monitor, index) => ({
    organizationId: row.id, projectId: project.id, name: `M${index + 1}`, type: "http_request" as const, target: "https://example.com",
    frequencyMinutes: 5, status: "up" as const, scheduledJobId: `sched-${index + 1}`, createdAt: at(index), ...monitor,
  })));
  if (pages.length) await mockDatabase.insert(schema.statusPages).values(pages.map((page, index) => ({
    organizationId: row.id, projectId: project.id, name: `S${index + 1}`, subdomain: randomUUID().replaceAll("-", ""), status: "published" as const, createdAt: at(index), ...page,
  })));
  return row.id;
}
const monitorsOf = (id: string) => mockDatabase.select().from(schema.monitors).where(eq(schema.monitors.organizationId, id)).orderBy(asc(schema.monitors.createdAt));
const pagesOf = (id: string) => mockDatabase.select().from(schema.statusPages).where(eq(schema.statusPages.organizationId, id)).orderBy(asc(schema.statusPages.createdAt));
const upgrade = (id: string) => mockDatabase.update(schema.organization).set({ subscriptionStatus: "active", subscriptionPlan: "plus" }).where(eq(schema.organization.id, id));
const regions = (locations: string[]) => ({ locationConfig: { enabled: true, locations, threshold: 50 } });
const proEnded = { subscriptionStatus: "canceled" as const, subscriptionPlan: "pro" as const, subscriptionEndsAt: new Date(Date.now() - DAY) };

it("keeps the 3 oldest monitors and the oldest page running when a trial ends, and an upgrade brings the rest back", async () => {
  const id = await seed({ trialEndsAt: new Date(Date.now() - DAY) }, [{}, {}, {}, {}, {}], [{}, {}]);
  expect(await endExpiredTrials()).toEqual({ organizations: 1, monitorsPaused: 2, statusPagesArchived: 1 });
  const before = await monitorsOf(id);
  expect(before.map((monitor) => monitor.status)).toEqual(["up", "up", "up", "paused", "paused"]);
  // The kept ones are not touched at all, so no check is missed.
  expect(before.slice(0, 3).map((monitor) => monitor.scheduledJobId)).toEqual(["sched-1", "sched-2", "sched-3"]);
  expect(deleteScheduledMonitor.mock.calls.flat()).not.toEqual(expect.arrayContaining(["sched-1"]));
  expect((await pagesOf(id)).map((page) => page.status)).toEqual(["published", "archived"]);
  expect(await isOnFreePlan(id)).toBe(true);

  await upgrade(id);
  expect(await isOnFreePlan(id)).toBe(false);
  expect(await restoreTrialSuspensions(id)).toEqual({ monitorsResumed: 2, statusPagesRestored: 1 });
  expect((await monitorsOf(id)).map((monitor) => monitor.status)).toEqual(["up", "up", "up", "pending", "pending"]);
  expect((await pagesOf(id)).map((page) => page.status)).toEqual(["published", "published"]);
});

it("slows what an ended Pro plan keeps, drops browser monitors and the custom domain, and restores all of it once", async () => {
  const fast = { frequencyMinutes: 1, config: { method: "GET", ...regions(["eu", "us", "apac"]) } as never };
  const domain = `status-${randomUUID()}.example.com`;
  const id = await seed(proEnded, [{ type: "synthetic_test" }, fast, fast, { type: "heartbeat", target: "", frequencyMinutes: 1 }, fast], [{ customDomain: domain, customDomainVerified: true }]);
  expect(await suspendLapsedOrganizations()).toMatchObject({ organizations: 1, monitorsPaused: 2, statusPagesArchived: 0 });
  const rows = await monitorsOf(id);
  expect(rows.map((monitor) => [monitor.status, monitor.frequencyMinutes])).toEqual([["paused", 5], ["up", 5], ["up", 5], ["up", 1], ["paused", 1]]);
  expect(rows[1].config).toMatchObject({ method: "GET", locationConfig: { enabled: true, locations: ["eu"], threshold: 50 } });
  expect(scheduleMonitor).toHaveBeenCalledWith(expect.objectContaining({ monitorId: rows[1].id, frequencyMinutes: 5 }));
  expect((await pagesOf(id))[0]).toMatchObject({ status: "published", customDomain: domain, customDomainVerified: false });

  // A healthy Free account is not picked again.
  expect(await suspendLapsedOrganizations()).toMatchObject({ organizations: 0 });

  await upgrade(id);
  await restoreTrialSuspensions(id);
  const restored = await monitorsOf(id);
  expect(restored.map((monitor) => [monitor.status, monitor.frequencyMinutes])).toEqual([["pending", 5], ["up", 1], ["up", 1], ["up", 1], ["pending", 1]]);
  expect(restored[1].config).toMatchObject({ method: "GET", locationConfig: { locations: ["eu", "us", "apac"] } });
  expect((await pagesOf(id))[0].customDomainVerified).toBe(true);
  expect(await restoreTrialSuspensions(id)).toEqual({ monitorsResumed: 0, statusPagesRestored: 0 });
});

it("does not overwrite an interval or location the owner changed on Free", async () => {
  const id = await seed(proEnded, [{ frequencyMinutes: 1, config: regions(["eu", "us"]) as never }]);
  await suspendLapsedOrganizations();
  await mockDatabase.update(schema.monitors).set({ frequencyMinutes: 30, config: regions(["apac"]) as never }).where(eq(schema.monitors.organizationId, id));
  await upgrade(id);
  await restoreTrialSuspensions(id);
  expect((await monitorsOf(id))[0]).toMatchObject({ frequencyMinutes: 30, config: regions(["apac"]) });
});

it("reaches an organization over the limits behind many healthy Free ones", async () => {
  const healthy = [];
  for (let i = 0; i < 52; i++) healthy.push(await seed({}, [{}], [{}]));
  const over = await seed({}, [{}, {}, {}, {}]);
  expect(await suspendLapsedOrganizations()).toMatchObject({ organizations: 1, monitorsPaused: 1 });
  expect((await monitorsOf(over)).map((monitor) => monitor.status)).toEqual(["up", "up", "up", "paused"]);
  expect((await monitorsOf(healthy[0]))[0].status).toBe("up");
});

it("lets the owner swap which monitors run, slows a resumed one, and refuses a fourth and a browser monitor", async () => {
  const id = await seed({ trialEndsAt: new Date(Date.now() - DAY) }, [{}, {}, {}, { frequencyMinutes: 1, config: regions(["eu", "us"]) as never }, { type: "synthetic_test" }]);
  await endExpiredTrials();
  const [first, , , fourth, browser] = await monitorsOf(id);
  const resume = (monitorId: string) => withResumeWithinPlan(id, "monitor", monitorId, async (tx) =>
    (await tx.update(schema.monitors).set({ status: "pending" }).where(eq(schema.monitors.id, monitorId)).returning())[0]);
  expect(await resume(fourth.id)).toMatchObject({ ok: false, denied: { limit: 3, upgrade: "plus" } });

  await mockDatabase.update(schema.monitors).set({ status: "paused" }).where(eq(schema.monitors.id, first.id));
  expect(await resume(browser.id)).toMatchObject({ ok: false, denied: { upgrade: "plus" } });
  expect(await resume(fourth.id)).toMatchObject({ ok: true, value: { status: "pending", frequencyMinutes: 5, config: regions(["eu"]) } });

  // An upgrade restores what the plan end changed, and leaves the owner's own pause alone.
  await upgrade(id);
  // Said on the page after paying, the same before and after the restore has run.
  expect(await stillPausedMonitors(id)).toEqual({ count: 1, names: ["M1"] });
  await restoreTrialSuspensions(id);
  expect(await stillPausedMonitors(id)).toEqual({ count: 1, names: ["M1"] });
  expect((await monitorsOf(id)).map((monitor) => [monitor.status, monitor.frequencyMinutes])).toEqual([["paused", 5], ["up", 5], ["up", 5], ["pending", 1], ["pending", 5]]);
});

it("refuses runs, AI, fast checks and more locations on Free, and allows the rest", async () => {
  const id = await seed({});
  await expect(subscriptionService.blockUntilSubscribed(id)).rejects.toThrow(FREE_UPGRADE_MESSAGE);
  await expect(subscriptionService.blockUntilSubscribed(id, { allowFree: true })).resolves.toBeUndefined();
  await expect(subscriptionService.requireValidPolarCustomer(id, { allowFree: true })).resolves.toBeUndefined();
  expect(await subscriptionService.getOrganizationPlan(id)).toMatchObject({ plan: "free", maxMonitors: 3, customDomains: false });
  expect(await subscriptionService.getOrganizationPlanSafe(id)).toMatchObject({ plan: "free" });
  expect(await usageTracker.consumeAICredit(id, "ai_fix")).toMatchObject({ allowed: false, reason: FREE_UPGRADE_MESSAGE });
  expect((await trialIntervalErrorResponse(id, 1))?.status).toBe(400);
  expect(await trialIntervalErrorResponse(id, 5)).toBeNull();
  expect(await trialIntervalErrorResponse(id, 1, "heartbeat")).toBeNull();
  expect((await freeMonitorErrorResponse(id, { type: "synthetic_test" }))?.status).toBe(403);
  expect((await freeMonitorErrorResponse(id, { config: regions(["eu", "us"]) }))?.status).toBe(403);
  expect(await freeMonitorErrorResponse(id, { type: "http_request", config: regions(["eu"]) })).toBeNull();
});

it("leaves an active or past due organization with a billing problem alone when its trial ends, and looks again later", async () => {
  const id = await seed({ subscriptionStatus: "active", subscriptionPlan: null, trialEndsAt: new Date(Date.now() - DAY) }, [{}, {}, {}, {}], [{}, {}]);
  expect(await endExpiredTrials()).toMatchObject({ organizations: 0, monitorsPaused: 0 });
  expect((await monitorsOf(id)).map((monitor) => monitor.status)).toEqual(["up", "up", "up", "up"]);
  await mockDatabase.update(schema.organization).set({ subscriptionStatus: "none" }).where(eq(schema.organization.id, id));
  expect(await endExpiredTrials()).toMatchObject({ organizations: 1, monitorsPaused: 1, statusPagesArchived: 1 });
});

it("brings an organization that never paid back within Free after its trial end was handled", async () => {
  const id = await seed({ polarCustomerId: null, trialEndsAt: new Date(Date.now() - DAY) }, [{}, {}, {}]);
  await endExpiredTrials();
  const [first] = await monitorsOf(id);
  await mockDatabase.update(schema.monitors).set({ frequencyMinutes: 1, config: regions(["eu", "us"]) as never }).where(eq(schema.monitors.id, first.id));
  expect(await suspendLapsedOrganizations()).toMatchObject({ organizations: 1 });
  expect((await monitorsOf(id))[0]).toMatchObject({ frequencyMinutes: 5, config: regions(["eu"]) });
});

it("restores a deleted project within the Free plan", async () => {
  const fast = { status: "paused" as const, updatedAt: new Date(), frequencyMinutes: 1, config: regions(["eu", "us"]) as never };
  const domain = `status-${randomUUID()}.example.com`;
  const id = await seed(proEnded, [{ ...fast, type: "synthetic_test" }, fast, fast, fast, fast], [{ status: "archived", customDomain: domain, customDomainVerified: true }]);
  const deletedAt = new Date(Date.now() - DAY);
  const [project] = await mockDatabase.update(schema.projects).set({ status: "deleted", deletedAt, purgeAfter: new Date(Date.now() + DAY) }).where(eq(schema.projects.organizationId, id)).returning();
  const [page] = await pagesOf(id);
  await mockDatabase.insert(schema.deletionJobs).values({ scope: "project", targetId: project.id, organizationId: id, cursor: { archivedPages: [{ id: page.id, status: "published" }] } } as never);
  const outcome = await restoreProjectRows({ projectId: project.id, actorUserId: randomUUID() });
  expect(outcome.skipped).toEqual({ monitors: 2, statusPages: 0 });
  const rows = await monitorsOf(id);
  expect(rows[0].status).toBe("paused");
  const running = rows.filter((monitor) => monitor.status !== "paused");
  expect(running).toHaveLength(3);
  for (const monitor of running) expect(monitor).toMatchObject({ frequencyMinutes: 5, config: regions(["eu"]) });
  expect((await pagesOf(id))[0]).toMatchObject({ status: "published", customDomainVerified: false });
});

/** Marks the organization's project deleted a day ago, as the delete does to its rows. */
async function deleteProjectOf(id: string, publishedPageIds: string[] = []) {
  const [project] = await mockDatabase.update(schema.projects)
    .set({ status: "deleted", deletedAt: new Date(Date.now() - DAY), purgeAfter: new Date(Date.now() + DAY) }).where(eq(schema.projects.organizationId, id)).returning();
  await mockDatabase.insert(schema.deletionJobs).values({
    scope: "project", targetId: project.id, organizationId: id, cursor: { archivedPages: publishedPageIds.map((pageId) => ({ id: pageId, status: "published" })) },
  } as never);
  return () => restoreProjectRows({ projectId: project.id, actorUserId: randomUUID() });
}

it("keeps the oldest of a restored project running, and an upgrade brings back what did not fit", async () => {
  const stopped = { status: "paused" as const, updatedAt: new Date() };
  // Inserted newest first, so the order of the rows does not help.
  const ages = [1, 2, 3, 4, 5].map((days) => ({ ...stopped, createdAt: new Date(Date.now() - days * DAY) }));
  const id = await seed(proEnded, ages, [{ status: "archived", createdAt: new Date(Date.now() - DAY) }, { status: "archived", createdAt: new Date(Date.now() - 2 * DAY) }]);
  const pages = await pagesOf(id);
  const restore = await deleteProjectOf(id, [pages[1].id, pages[0].id]);
  expect((await restore()).skipped).toEqual({ monitors: 2, statusPages: 1 });
  expect((await monitorsOf(id)).map((monitor) => monitor.status)).toEqual(["pending", "pending", "pending", "paused", "paused"]);
  expect((await pagesOf(id)).map((page) => page.status)).toEqual(["published", "archived"]);
  await upgrade(id);
  expect(await restoreTrialSuspensions(id)).toEqual({ monitorsResumed: 2, statusPagesRestored: 1 });
});

it("does not lose what Free paused when the organization upgrades while its project is deleted", async () => {
  const id = await seed(proEnded, [{}, {}, {}, {}], [{}, {}]);
  await suspendLapsedOrganizations();
  const restore = await deleteProjectOf(id);
  await upgrade(id);
  expect(await restoreTrialSuspensions(id)).toEqual({ monitorsResumed: 0, statusPagesRestored: 0 });
  await restore();
  // The next lifecycle run finds the records that were kept.
  await reconcilePaidTrialSuspensions();
  expect((await monitorsOf(id))[3].status).toBe("pending");
  expect((await pagesOf(id))[1].status).toBe("published");
  expect(await mockDatabase.select().from(schema.trialSuspensions).where(eq(schema.trialSuspensions.organizationId, id))).toEqual([]);
});

it("restores nothing when the subscription ended after the restore was decided", async () => {
  const id = await seed(proEnded, [{}, {}, {}, {}]);
  await suspendLapsedOrganizations();
  await upgrade(id);
  let cancel!: () => void;
  const ready = new Promise<void>((resolve) => { cancel = resolve; });
  let locked!: () => void;
  const started = new Promise<void>((resolve) => { locked = resolve; });
  const cancelling = client.begin(async (tx) => {
    await tx`UPDATE organization SET subscription_status = 'none' WHERE id = ${id}`;
    locked();
    await ready;
  });
  await started;
  const restoring = restoreTrialSuspensions(id);
  await new Promise((resolve) => setTimeout(resolve, 200));
  cancel();
  await cancelling;
  expect(await restoring).toEqual({ monitorsResumed: 0, statusPagesRestored: 0 });
  expect((await monitorsOf(id))[3].status).toBe("paused");
  await upgrade(id);
  expect(await restoreTrialSuspensions(id)).toMatchObject({ monitorsResumed: 1 });
});

it("does not overwrite an edit the owner saves while the plan end is applied", async () => {
  const id = await seed(proEnded, [{ frequencyMinutes: 1 }], [{}, {}]);
  const [monitor] = await monitorsOf(id);
  const [, second] = await pagesOf(id);
  let save!: () => void;
  const ready = new Promise<void>((resolve) => { save = resolve; });
  let locked!: () => void;
  const started = new Promise<void>((resolve) => { locked = resolve; });
  const editing = client.begin(async (tx) => {
    await tx`UPDATE monitors SET frequency_minutes = 30 WHERE id = ${monitor.id}`;
    await tx`UPDATE status_pages SET status = 'draft' WHERE id = ${second.id}`;
    locked();
    await ready;
  });
  await started;
  const ending = suspendLapsedOrganizations();
  await new Promise((resolve) => setTimeout(resolve, 300));
  save();
  await editing;
  await ending;
  expect((await monitorsOf(id))[0].frequencyMinutes).toBe(30);
  await upgrade(id);
  await restoreTrialSuspensions(id);
  expect((await monitorsOf(id))[0].frequencyMinutes).toBe(30);
  expect((await pagesOf(id))[1].status).toBe("draft");
});

it("is Free only with no subscription in force and no active trial", async () => {
  const future = new Date(Date.now() + DAY);
  for (const [org, free] of [
    [{}, true],
    [{ polarCustomerId: null }, true],
    [proEnded, true],
    [{ ...proEnded, subscriptionEndsAt: future }, false],
    [{ trialEndsAt: future }, false],
    [{ subscriptionStatus: "active", subscriptionPlan: "plus" }, false],
    // A billing problem, not a Free account.
    [{ subscriptionStatus: "active", subscriptionPlan: null }, false],
    [{ subscriptionStatus: "past_due", subscriptionPlan: "plus" }, false],
    [{ subscriptionPlan: "unlimited" }, false],
  ] as Array<[Org, boolean]>) {
    expect({ org, free: await isOnFreePlan(await seed(org)) }).toEqual({ org, free });
  }
});
