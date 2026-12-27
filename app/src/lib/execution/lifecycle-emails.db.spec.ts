/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`). Proves who gets a setup reminder, and that it goes out once.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { and, eq } from "drizzle-orm";
import * as schema from "@/db/schema";
import { sendSetupNudges } from "./lifecycle-emails";
import { sendTrialReminders, type TrialReminderDelivery } from "./trial-lifecycle";
import { saveSetupEmailChoice } from "@/lib/setup/setup-email-choice";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
// Real @react-email/render needs a dynamic import Jest cannot run.
jest.mock("@react-email/render", () => {
  const { renderToStaticMarkup } = jest.requireActual("react-dom/server");
  return { plainTextSelectors: [], render: async (el: React.ReactElement) => renderToStaticMarkup(el) };
});
const mockSend = jest.fn();
jest.mock("@/lib/email-service", () => ({
  isEmailConfigured: () => true,
  EmailService: { getInstance: () => ({ sendEmail: (options: unknown) => mockSend(options) }) },
}));

const name = `nudges_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const NOW = new Date();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = new Date(NOW.getTime() - 30 * DAY).toISOString();
const env = { ...process.env };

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
  process.env = env;
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

beforeEach(async () => {
  // Earlier cases' trials stop being candidates; their organizations can stay.
  await mockDatabase.delete(schema.executionEntitlements);
  await mockDatabase.delete(schema.lifecycleEmails);
  jest.clearAllMocks();
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  process.env.SELF_HOSTED = "false";
  process.env.LIFECYCLE_NUDGES_START_AT = START;
  process.env.SECRET_ENCRYPTION_KEY = "a".repeat(64);
  process.env.NEXT_PUBLIC_APP_URL = "https://app.test.io";
  mockSend.mockResolvedValue({ success: true });
});

interface Seed {
  user?: Partial<typeof schema.user.$inferInsert>;
  org?: Partial<typeof schema.organization.$inferInsert>;
  expired?: boolean;
  ownerId?: string;
  /** Their answer at signup; null when they were never asked. */
  choice?: boolean | null;
}

/** A trial `age` old, with one project and one owner who did not say no to setup emails. */
async function trial(age: number, seed: Seed = {}) {
  const [org] = await mockDatabase.insert(schema.organization)
    .values({ name: "Acme", createdAt: new Date(), subscriptionStatus: "none", ...seed.org }).returning();
  const email = `${randomUUID()}@acme.io`;
  const userId = seed.ownerId ?? (await mockDatabase.insert(schema.user)
    .values({ name: "Owner", email, emailVerified: true, ...seed.user }).returning())[0].id;
  if (!seed.ownerId && seed.choice !== null) await saveSetupEmailChoice(userId, seed.choice ?? true);
  await mockDatabase.insert(schema.member).values({ organizationId: org.id, userId, role: "org_owner", createdAt: new Date() });
  const started = new Date(NOW.getTime() - age);
  await mockDatabase.insert(schema.executionEntitlements).values({
    organizationId: org.id, trialStartedAt: started, expiresAt: seed.expired ? new Date(NOW.getTime() - HOUR) : new Date(started.getTime() + 30 * DAY),
  } as never);
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  const [row] = await mockDatabase.select({ email: schema.user.email }).from(schema.user).where(eq(schema.user.id, userId));
  return { orgId: org.id, projectId: project.id, userId, email: row.email };
}
type Trial = Awaited<ReturnType<typeof trial>>;

const monitor = (at: Trial, values: Partial<typeof schema.monitors.$inferInsert> = {}) =>
  mockDatabase.insert(schema.monitors).values({
    organizationId: at.orgId, projectId: at.projectId, name: "M", type: "http_request", target: "https://example.com", frequencyMinutes: 5, ...values,
  });
const run = (now = NOW) => sendSetupNudges({ now });
const recipients = () => mockSend.mock.calls.map(([options]) => options.to as string).sort();
const choice = (at: Trial) => mockDatabase.select().from(schema.setupEmailChoices).where(eq(schema.setupEmailChoices.userId, at.userId));
const rows = (at: Trial) => mockDatabase.select().from(schema.lifecycleEmails).where(eq(schema.lifecycleEmails.userId, at.userId));

it("sends the nudge only to a trial with nothing set up, once per owner", async () => {
  const empty = await trial(3 * DAY);
  const second = await mockDatabase.insert(schema.user).values({ name: "Two", email: `${randomUUID()}@acme.io`, emailVerified: true }).returning();
  await saveSetupEmailChoice(second[0].id, true);
  await mockDatabase.insert(schema.member).values({ organizationId: empty.orgId, userId: second[0].id, role: "org_owner", createdAt: new Date() });
  const deletedMonitor = await trial(3 * DAY);
  await monitor(deletedMonitor, { deletingAt: NOW });
  const withMonitor = await trial(3 * DAY);
  await monitor(withMonitor);
  const withTest = await trial(3 * DAY);
  await mockDatabase.insert(schema.tests).values({ organizationId: withTest.orgId, projectId: withTest.projectId, title: randomUUID() });
  const withJob = await trial(3 * DAY);
  await mockDatabase.insert(schema.jobs).values({ organizationId: withJob.orgId, projectId: withJob.projectId, name: randomUUID() });
  const withStatusPage = await trial(3 * DAY);
  await mockDatabase.insert(schema.statusPages).values({ organizationId: withStatusPage.orgId, projectId: withStatusPage.projectId, name: "S", subdomain: randomUUID().replaceAll("-", ""), status: "draft" });
  const inOtherProject = await trial(3 * DAY);
  const [other] = await mockDatabase.insert(schema.projects).values({ organizationId: inOtherProject.orgId, name: "Q" }).returning();
  await monitor({ ...inOtherProject, projectId: other.id });

  const counts = await run();
  await run();
  expect(recipients()).toEqual([empty.email, second[0].email, deletedMonitor.email].sort());
  expect(counts).toEqual({ sent: 3, skipped: 0, failed: 0, unknown: 0 });
});

it("reminds an owner whose only monitor, test, job and status page are in a deleted project", async () => {
  const at = await trial(3 * DAY);
  const scope = { organizationId: at.orgId, projectId: at.projectId };
  await monitor(at);
  await mockDatabase.insert(schema.tests).values({ ...scope, title: randomUUID() });
  await mockDatabase.insert(schema.jobs).values({ ...scope, name: randomUUID() });
  await mockDatabase.insert(schema.statusPages).values({ ...scope, name: "S", subdomain: randomUUID().replaceAll("-", ""), status: "draft" });
  await mockDatabase.update(schema.projects).set({ status: "deleted" }).where(eq(schema.projects.id, at.projectId));

  await run();
  expect(recipients()).toEqual([at.email]);
});

it.each([
  ["a paid subscription", { org: { subscriptionId: "sub-1", subscriptionPlan: "plus" as const, subscriptionStatus: "active" as const } }],
  ["a revoked subscription", { org: { subscriptionId: "sub-2" } }],
  ["a retired subscription", { org: { polarRetiredSubscriptionIds: ["sub-3"] } }],
  ["a pending deletion", { org: { deletionRequestedAt: NOW } }],
  ["a banned owner", { user: { banned: true } }],
  ["an unverified owner", { user: { emailVerified: false } }],
  ["a platform administrator", { user: { role: "super_admin" } }],
  ["an expired trial", { expired: true }],
  ["an owner who said no at signup", { choice: false }],
  ["an owner who was never asked", { choice: null }],
])("sends nothing for %s", async (_label, seed: Seed) => {
  await trial(3 * DAY, seed);
  await run();
  expect(mockSend).not.toHaveBeenCalled();
});

it("sends nothing for a trial from before the start date", async () => {
  process.env.LIFECYCLE_NUDGES_START_AT = new Date(NOW.getTime() - 2.5 * DAY).toISOString();
  await trial(3 * DAY);
  await run();
  expect(mockSend).not.toHaveBeenCalled();
});

it("keeps to the 48 to 96 hour window", async () => {
  const sent = [];
  for (const hours of [47, 48, 96, 97]) {
    const at = await trial(hours * HOUR);
    sent.push(at);
  }
  await run();
  expect(recipients()).toEqual([sent[1].email, sent[2].email].sort());
});

it("sends one email when two runs overlap on a slow send", async () => {
  await trial(3 * DAY);
  mockSend.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ success: true }), 300)));
  await Promise.all([run(), run()]);
  expect(mockSend).toHaveBeenCalledTimes(1);
});

it("sends an owner of two empty organizations one email, even from two runs", async () => {
  const first = await trial(3 * DAY);
  await trial(3 * DAY, { ownerId: first.userId });
  mockSend.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve({ success: true }), 200)));
  await Promise.all([run(), run()]);
  await run();
  expect(mockSend).toHaveBeenCalledTimes(1);
});

it("keeps to one email when two runs claim different organizations of one owner at the same moment", async () => {
  // Each run sees only one of the two: the first is past the window for the later run, the second too new for the earlier.
  for (let i = 0; i < 5; i++) {
    const first = await trial(95 * HOUR);
    await trial(49 * HOUR, { ownerId: first.userId });
    mockSend.mockClear();
    await Promise.all([run(new Date(NOW.getTime() - 2 * HOUR)), run(new Date(NOW.getTime() + 2 * HOUR))]);
    expect(recipients()).toEqual([first.email]);
    await mockDatabase.delete(schema.executionEntitlements);
  }
});

it("counts a trial email sent in the last day", async () => {
  const at = await trial(3 * DAY);
  await mockDatabase.update(schema.executionEntitlements).set({ welcomeNotifiedAt: new Date(NOW.getTime() - 23 * HOUR) })
    .where(eq(schema.executionEntitlements.organizationId, at.orgId));
  await run();
  expect(mockSend).not.toHaveBeenCalled();
  await run(new Date(NOW.getTime() + 2 * HOUR));
  expect(mockSend).toHaveBeenCalledTimes(1);
});

it("re-checks the account under the claim, after candidates were picked", async () => {
  const first = await trial(3.5 * DAY);
  const second = await trial(3 * DAY);
  // The second account sets something up while the first email is going out.
  mockSend.mockImplementationOnce(async () => {
    await monitor(second);
    return { success: true };
  });
  await run();
  expect(recipients()).toEqual([first.email]);
  expect(await rows(second)).toEqual([]);
});

it("retries a send that certainly failed up to three times, and reaches the other owner", async () => {
  const failing = await trial(3 * DAY);
  const fine = await trial(3 * DAY);
  mockSend.mockImplementation(async ({ to }) => (to === failing.email ? { success: false, notDelivered: true } : { success: true }));
  for (let i = 0; i < 5; i++) await run();
  expect(recipients().filter((to) => to === failing.email)).toHaveLength(3);
  expect(recipients().filter((to) => to === fine.email)).toHaveLength(1);
  expect(await rows(failing)).toMatchObject([{ status: "failed", attempts: 3, sentAt: null }]);
});

it.each([
  ["refuses connections", true, "failed", 2],
  ["drops the connection mid-send", false, "claimed", 1],
])("stops the run when the mail server %s, and reaches the others later", async (_label, notDelivered, status, sends) => {
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  const first = await trial(3.5 * DAY);
  const second = await trial(3 * DAY);
  mockSend.mockResolvedValue({ success: false, notDelivered, serverFailed: true });
  await run();
  expect(recipients()).toEqual([first.email]);
  expect(await rows(first)).toMatchObject([{ status, sentAt: null }]);
  expect(await rows(second)).toEqual([]);
  // A long outage does not use up the attempts.
  if (notDelivered) for (let i = 0; i < 4; i++) await run();
  mockSend.mockClear();
  mockSend.mockResolvedValue({ success: true });
  await run();
  expect(mockSend).toHaveBeenCalledTimes(sends);
  expect(await rows(second)).toMatchObject([{ status: "sent" }]);
});

it("stops on a failing mail server even when the outcome cannot be saved", async () => {
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  const first = await trial(3.5 * DAY);
  await trial(3 * DAY);
  mockSend.mockResolvedValue({ success: false, notDelivered: true, serverFailed: true });
  const update = () => { throw new Error("database lost"); };
  await sendSetupNudges({ now: NOW, database: Object.create(mockDatabase, { update: { value: update } }) });
  expect(recipients()).toEqual([first.email]);
});

it("leaves alone someone who already uses Supercheck in another organization", async () => {
  const mine = await trial(3 * DAY);
  const team = await trial(20 * DAY);
  await mockDatabase.insert(schema.member).values({ organizationId: team.orgId, userId: mine.userId, role: "project_viewer", createdAt: new Date() });
  await run(new Date(NOW.getTime() - HOUR));
  expect(recipients()).toEqual([mine.email]); // The other organization is empty too.
  await mockDatabase.delete(schema.lifecycleEmails);
  mockSend.mockClear();
  await monitor(team);
  await run();
  expect(mockSend).not.toHaveBeenCalled();
});

it("never sends again when the outcome is unknown or the process died after claiming", async () => {
  const unknown = await trial(3 * DAY);
  mockSend.mockResolvedValueOnce({ success: false, notDelivered: false });
  await run();
  const stale = await trial(3 * DAY);
  await mockDatabase.insert(schema.lifecycleEmails).values({
    userId: stale.userId, organizationId: stale.orgId, kind: "setupNudge", status: "claimed", claimedAt: new Date(NOW.getTime() - 2 * DAY),
  });
  await run(new Date(NOW.getTime() + 20 * HOUR));
  expect(recipients()).toEqual([unknown.email]);
  expect(await rows(unknown)).toMatchObject([{ status: "claimed", reason: "outcome unknown" }]);
});

it("records an undeliverable address as skipped", async () => {
  const at = await trial(3 * DAY);
  mockSend.mockResolvedValue({ success: true, skipped: true });
  await run();
  await run();
  expect(mockSend).toHaveBeenCalledTimes(1);
  expect(await rows(at)).toMatchObject([{ status: "skipped", reason: "undeliverable address" }]);
});

it("sends the approved subject with a one-click unsubscribe header and the support reply address", async () => {
  await trial(3 * DAY);
  await run();
  expect(mockSend.mock.calls[0][0]).toMatchObject({
    subject: "[Supercheck] No monitor is running yet: Acme",
    headers: { "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    replyTo: "hello@supercheck.io",
  });
  expect(mockSend.mock.calls[0][0].headers["List-Unsubscribe"]).toMatch(/^<https:\/\/app\.test\.io\/api\/email\/unsubscribe\/[0-9a-f-]{36}\.[\w-]{43}>$/);
});

it.each([
  ["self-hosted", { SELF_HOSTED: "true" }],
  ["unset", { LIFECYCLE_NUDGES_START_AT: "" }],
  ["not an ISO date-time with a zone", { LIFECYCLE_NUDGES_START_AT: "5" }],
  ["a date that does not exist", { LIFECYCLE_NUDGES_START_AT: "2026-02-30T00:00:00Z" }],
])("touches nothing when %s", async (_label, values) => {
  Object.assign(process.env, values);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  const untouchable = new Proxy({}, { get: () => { throw new Error("database used"); } });
  await expect(sendSetupNudges({ database: untouchable as never })).resolves.toBeNull();
  expect(mockSend).not.toHaveBeenCalled();
});

async function tips(now = NOW) {
  const sent: TrialReminderDelivery[] = [];
  await sendTrialReminders({ now, deliver: async (delivery) => { sent.push(delivery); return { done: true }; } });
  return sent.filter((delivery) => delivery.kind === "day3Tip");
}

it("holds the day-3 tip for a day after a nudge, and drops it for someone who said no or was never asked", async () => {
  const nudged = await trial(3.5 * DAY);
  await run();
  await monitor(nudged);
  // A second owner who said no is left out; the first one still gets it.
  const [partner] = await mockDatabase.insert(schema.user).values({ name: "Partner", email: `${randomUUID()}@acme.io`, emailVerified: true }).returning();
  await saveSetupEmailChoice(partner.id, false);
  await mockDatabase.insert(schema.member).values({ organizationId: nudged.orgId, userId: partner.id, role: "org_owner", createdAt: new Date() });
  await monitor(await trial(3.5 * DAY, { choice: null }));
  const optedOut = await trial(3.5 * DAY, { choice: false });
  await monitor(optedOut);
  // Their admin does not get it in their place.
  const [admin] = await mockDatabase.insert(schema.user).values({ name: "Admin", email: `${randomUUID()}@acme.io`, emailVerified: true }).returning();
  await saveSetupEmailChoice(admin.id, true);
  await mockDatabase.insert(schema.member).values({ organizationId: optedOut.orgId, userId: admin.id, role: "org_admin", createdAt: new Date() });
  expect(await tips()).toEqual([]);
  expect(await tips(new Date(NOW.getTime() + 25 * HOUR))).toMatchObject([
    { organizationId: nudged.orgId, recipients: [nudged.email], optOutUserIds: { [nudged.email]: nudged.userId } },
  ]);
});

it("does not hold the day-3 tip because of an invitation email", async () => {
  const at = await trial(3.5 * DAY);
  await monitor(at);
  await mockDatabase.insert(schema.lifecycleEmails).values({ userId: at.userId, organizationId: at.orgId, kind: "memberJoined:x", status: "sent", claimedAt: NOW });
  expect(await tips()).toMatchObject([{ organizationId: at.orgId }]);
});

it("removes the send record and the choice with their user or organization", async () => {
  const at = await trial(3 * DAY);
  await run();
  await mockDatabase.delete(schema.executionEntitlements).where(eq(schema.executionEntitlements.organizationId, at.orgId));
  await mockDatabase.delete(schema.member).where(eq(schema.member.organizationId, at.orgId));
  await mockDatabase.delete(schema.projects).where(eq(schema.projects.organizationId, at.orgId));
  await mockDatabase.delete(schema.organization).where(eq(schema.organization.id, at.orgId));
  expect(await rows(at)).toEqual([]);
  await mockDatabase.delete(schema.user).where(and(eq(schema.user.id, at.userId)));
  expect(await choice(at)).toEqual([]);
});

it("opts out on an authentic link only, answers a deleted account the same, and refuses a status page token", async () => {
  const { unsubscribeFromNudges } = await import("@/actions/unsubscribe-from-nudges");
  const { signEmailOptOutToken, signUnsubscribeToken, verifyUnsubscribeToken } = await import("@/lib/subscriber-tokens");
  const at = await trial(3 * DAY);
  await expect(unsubscribeFromNudges(signUnsubscribeToken(at.userId))).resolves.toEqual({ success: false });
  expect(await choice(at)).toMatchObject([{ allowed: true }]);
  expect(verifyUnsubscribeToken(signEmailOptOutToken(at.userId))).toBeNull();
  await expect(unsubscribeFromNudges(signEmailOptOutToken(at.userId))).resolves.toEqual({ success: true });
  await expect(unsubscribeFromNudges(signEmailOptOutToken(at.userId))).resolves.toEqual({ success: true });
  expect(await choice(at)).toMatchObject([{ allowed: false }]);
  // Answering the signup question again, for example from an old tab, does not undo it.
  await saveSetupEmailChoice(at.userId, true);
  expect(await choice(at)).toMatchObject([{ allowed: false }]);
  await run();
  expect(mockSend).not.toHaveBeenCalled();
  await expect(unsubscribeFromNudges(signEmailOptOutToken(randomUUID()))).resolves.toEqual({ success: true });
});
