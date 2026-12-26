/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`). Proves the trial reminders match the account they are sent to.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";
import { sendTrialReminders, type TrialReminderDelivery } from "./trial-lifecycle";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));

const name = `reminders_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const NOW = new Date();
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
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

beforeEach(async () => {
  // Earlier cases' trials stop being due; their organizations can stay.
  await mockDatabase.delete(schema.executionEntitlements);
});

/** A trial `elapsed` days old out of 30, with one verified owner who did not say no to tips. */
async function trial(elapsed: number, options: { owner?: Partial<typeof schema.user.$inferInsert>; deleting?: boolean } = {}) {
  const [org] = await mockDatabase.insert(schema.organization)
    .values({ name: "Trial", createdAt: new Date(), deletionRequestedAt: options.deleting ? NOW : null }).returning();
  const [owner] = await mockDatabase.insert(schema.user)
    .values({ name: "Owner", email: `${randomUUID()}@acme.io`, emailVerified: true, ...options.owner }).returning();
  await mockDatabase.insert(schema.setupEmailChoices).values({ userId: owner.id, allowed: true });
  await mockDatabase.insert(schema.member).values({ organizationId: org.id, userId: owner.id, role: "org_owner", createdAt: new Date() });
  const started = new Date(NOW.getTime() - elapsed * DAY);
  await mockDatabase.insert(schema.executionEntitlements).values({
    organizationId: org.id, trialStartedAt: started, expiresAt: new Date(started.getTime() + 30 * DAY),
    lifecycleEndedAt: elapsed > 30 ? NOW : null,
  } as never);
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  return { orgId: org.id, projectId: project.id };
}
type Trial = Awaited<ReturnType<typeof trial>>;

async function monitor(at: Trial, values: Partial<typeof schema.monitors.$inferInsert> = {}) {
  const [row] = await mockDatabase.insert(schema.monitors).values({
    organizationId: at.orgId, projectId: at.projectId, name: "M", type: "http_request", target: "https://example.com",
    frequencyMinutes: 5, status: "up", ...values,
  }).returning();
  return row;
}
const statusPage = async (at: Trial, status: "published" | "draft" | "archived") =>
  (await mockDatabase.insert(schema.statusPages).values({
    organizationId: at.orgId, projectId: at.projectId, name: "S", subdomain: randomUUID().replaceAll("-", ""), status,
  }).returning())[0];
const test = (at: Trial) =>
  mockDatabase.insert(schema.tests).values({ organizationId: at.orgId, projectId: at.projectId, title: randomUUID() });

const job = (at: Trial) =>
  mockDatabase.insert(schema.jobs).values({ organizationId: at.orgId, projectId: at.projectId, name: randomUUID() });

async function run() {
  const sent: TrialReminderDelivery[] = [];
  await sendTrialReminders({ now: NOW, deliver: async (delivery) => { sent.push(delivery); return { done: true }; } });
  return sent;
}
const sentTo = (sent: TrialReminderDelivery[], at: Trial) => sent.filter((d) => d.organizationId === at.orgId).map((d) => d.kind);
const entitlement = async (at: Trial) =>
  (await mockDatabase.select().from(schema.executionEntitlements).where(eq(schema.executionEntitlements.organizationId, at.orgId)))[0];

it("sends nothing about an organization that is being deleted, and does not mark it sent", async () => {
  const deleting = await trial(28, { deleting: true });
  expect(sentTo(await run(), deleting)).toEqual([]);
  expect((await entitlement(deleting)).endingNotifiedAt).toBeNull();
});

it("sends nothing to a banned owner, and does once the ban has expired", async () => {
  const banned = await trial(28, { owner: { banned: true } });
  const expired = await trial(28, { owner: { banned: true, banExpires: new Date(NOW.getTime() - DAY) } });
  const sent = await run();
  expect(sentTo(sent, banned)).toEqual([]);
  expect(sentTo(sent, expired)).toEqual(["ending"]);
});

it("sends the day-3 tip only to accounts with a monitor or test and no synthetic monitor, without marking the others", async () => {
  const empty = await trial(3.5);
  const withMonitor = await trial(3.5);
  await monitor(withMonitor);
  const withTest = await trial(3.5);
  await test(withTest);
  const synthetic = await trial(3.5);
  await monitor(synthetic, { type: "synthetic_test" });
  const deletedOnly = await trial(3.5);
  await monitor(deletedOnly, { deletingAt: NOW });
  const deletedProject = await trial(3.5);
  await monitor(deletedProject);
  await test(deletedProject);
  await mockDatabase.update(schema.projects).set({ status: "deleted" }).where(eq(schema.projects.id, deletedProject.projectId));
  const sent = await run();
  expect([empty, withMonitor, withTest, synthetic, deletedOnly, deletedProject].map((at) => sentTo(sent, at))).toEqual([[], ["day3Tip"], ["day3Tip"], [], [], []]);
  expect((await entitlement(empty)).day3TipNotifiedAt).toBeNull();
});

it("counts what the end of the trial will pause and archive", async () => {
  const active = await trial(28);
  for (let i = 0; i < 5; i++) await monitor(active); // 3 stay on Free
  await monitor(active, { status: "paused" });
  await monitor(active, { deletingAt: NOW });
  await statusPage(active, "published");
  await statusPage(active, "published"); // 1 stays on Free
  await statusPage(active, "draft");
  const empty = await trial(28);
  const testOnly = await trial(28);
  await test(testOnly);
  const jobOnly = await trial(28);
  await job(jobOnly);
  const idle = await trial(28);
  await monitor(idle, { status: "paused" });
  const sent = await run();
  const of = (at: Trial) => sent.find((d) => d.organizationId === at.orgId);
  expect(of(active)).toMatchObject({ monitorCount: 2, statusPageCount: 1, isEmpty: false });
  expect(of(empty)).toMatchObject({ monitorCount: 0, statusPageCount: 0, isEmpty: true });
  for (const at of [idle, testOnly, jobOnly]) expect(of(at)).toMatchObject({ monitorCount: 0, statusPageCount: 0, isEmpty: false });
});

it("counts what the end of the trial did pause from its records, ignoring resources since deleted", async () => {
  const ended = await trial(31);
  const paused = await monitor(ended, { status: "paused" });
  const page = await statusPage(ended, "archived");
  await mockDatabase.insert(schema.trialSuspensions).values([
    { organizationId: ended.orgId, resourceType: "monitor", resourceId: paused.id, previousStatus: "up" },
    { organizationId: ended.orgId, resourceType: "monitor", resourceId: randomUUID(), previousStatus: "up" },
    { organizationId: ended.orgId, resourceType: "status_page", resourceId: page.id, previousStatus: "published" },
  ]);
  // A deleted project's resources are not restored on subscribing, so they are not promised.
  const [gone] = await mockDatabase.insert(schema.projects).values({ organizationId: ended.orgId, name: "Gone", status: "deleted" }).returning();
  const inGone = { ...ended, projectId: gone.id };
  await mockDatabase.insert(schema.trialSuspensions).values([
    { organizationId: ended.orgId, resourceType: "monitor", resourceId: (await monitor(inGone, { status: "paused" })).id, previousStatus: "up" },
    { organizationId: ended.orgId, resourceType: "status_page", resourceId: (await statusPage(inGone, "archived")).id, previousStatus: "published" },
  ]);
  const empty = await trial(31);
  const testOnly = await trial(31);
  await test(testOnly);
  const jobOnly = await trial(31);
  await job(jobOnly);
  const sent = await run();
  for (const at of [testOnly, jobOnly]) expect(sent.find((d) => d.organizationId === at.orgId)).toMatchObject({ kind: "ended", isEmpty: false });
  expect(sent.find((d) => d.organizationId === ended.orgId)).toMatchObject({ kind: "ended", monitorCount: 1, statusPageCount: 1, isEmpty: false });
  expect(sent.find((d) => d.organizationId === empty.orgId)).toMatchObject({ kind: "ended", monitorCount: 0, statusPageCount: 0, isEmpty: true });
});

it("serves the newest ended trial first, so addresses that keep failing cannot hold up the rest", async () => {
  for (let i = 0; i < 50; i++) await trial(32 + i / 20);
  const newest = await trial(31);
  expect(sentTo(await run(), newest)).toEqual(["ended"]);
});

it("stops trying the ended email a week after the trial closed", async () => {
  const recent = await trial(36);
  const old = await trial(38);
  const sent = await run();
  expect(sentTo(sent, recent)).toEqual(["ended"]);
  expect(sentTo(sent, old)).toEqual([]);
});
