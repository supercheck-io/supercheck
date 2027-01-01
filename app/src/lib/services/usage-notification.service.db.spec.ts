/** @jest-environment node */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";
let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/logger/index", () => ({ createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }) }));
const mockSendEmail = jest.fn();
jest.mock("@/lib/email-service", () => ({ EmailService: { getInstance: () => ({ sendEmail: (...args: unknown[]) => mockSendEmail(...args) }) } }));
jest.mock("@/lib/email-renderer", () => ({ renderUsageNotificationEmail: async () => ({ subject: "s", html: "h", text: "t" }) }));
import { usageNotificationService } from "./usage-notification.service";

const name = `usage_mail_${randomUUID().replaceAll("-", "")}`;
const savedEnv = { ...process.env };
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required for disposable database");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL); target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot, env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" }, timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
  Object.assign(process.env, { SELF_HOSTED: "false", POLAR_ACCESS_TOKEN: "test", POLAR_WEBHOOK_SECRET: "test", POLAR_SERVER: "sandbox" });
}, 100000);
afterAll(async () => {
  process.env = savedEnv;
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

const start = new Date(Date.now() - 86_400_000);
const end = new Date(Date.now() + 86_400_000);

beforeEach(async () => {
  mockSendEmail.mockReset().mockResolvedValue({ success: true });
  // The provider's customer check: a live customer. Nothing leaves the test.
  jest.spyOn(global, "fetch").mockImplementation(async () => new Response(JSON.stringify({ id: "cus_1" })));
  await client`TRUNCATE organization, "user", plan_limits CASCADE`;
  await mockDatabase.insert(schema.planLimits).values({
    plan: "plus", maxMonitors: 50, minCheckIntervalMinutes: 1, playwrightMinutesIncluded: 3000, k6VuMinutesIncluded: 30000, aiCreditsIncluded: 500,
    sreInvestigationUnitsIncluded: "100", runningCapacity: 5, queuedCapacity: 50, maxTeamMembers: 5, maxOrganizations: 1, maxProjects: 10, maxStatusPages: 5,
    maxStatusPageSubscribers: 1000, customDomains: true, dataRetentionDays: 7, aggregatedDataRetentionDays: 30, jobDataRetentionDays: 30,
  });
});
afterEach(() => jest.restoreAllMocks());

async function organizationWith(usage: { aiCreditsUsed?: number; k6VuMinutesUsed?: number }) {
  const [org] = await mockDatabase.insert(schema.organization).values({
    name: "Team", createdAt: new Date(), polarCustomerId: "cus_1", subscriptionId: "sub_1", subscriptionPlan: "plus", subscriptionStatus: "active",
    usagePeriodStart: start, usagePeriodEnd: end, ...usage,
  }).returning();
  // No spending cap, so the only alert is the usage one.
  await mockDatabase.insert(schema.billingSettings).values({ organizationId: org.id, spendingLimitSource: "custom", notificationEmails: ["finance@example.com"] });
  return org.id;
}
const notices = (organizationId: string) =>
  mockDatabase.select().from(schema.usageNotifications).where(eq(schema.usageNotifications.organizationId, organizationId));

it("emails usage alerts to owners, admins and extra recipients, but not to suspended people", async () => {
  const organizationId = await organizationWith({ aiCreditsUsed: 500 });
  const people = [
    { email: "owner@example.com", role: "org_owner" as const },
    { email: "suspended@example.com", role: "org_admin" as const, banned: true },
    { email: "suspended-for-now@example.com", role: "org_admin" as const, banned: true, banExpires: end },
    { email: "back@example.com", role: "org_admin" as const, banned: true, banExpires: start },
    { email: "editor@example.com", role: "project_editor" as const },
  ];
  for (const { role, ...person } of people) {
    const [user] = await mockDatabase.insert(schema.user).values({ name: person.email, ...person }).returning();
    await mockDatabase.insert(schema.member).values({ userId: user.id, organizationId, role, createdAt: new Date() });
  }

  await usageNotificationService.checkAndNotify(organizationId);

  const expected = ["back@example.com", "finance@example.com", "owner@example.com"];
  expect(mockSendEmail.mock.calls.map(([mail]) => mail.to).sort()).toEqual(expected);
  expect([...(await notices(organizationId))[0].sentTo].sort()).toEqual(expected);
});

it("sends an alert once when usage is a million units or more", async () => {
  const organizationId = await organizationWith({ k6VuMinutesUsed: 1_200_000 });

  await usageNotificationService.checkAndNotify(organizationId);
  await usageNotificationService.checkAndNotify(organizationId);

  expect(mockSendEmail).toHaveBeenCalledTimes(1);
  expect(await notices(organizationId)).toMatchObject([{ notificationType: "usage_100_percent", resourceType: "k6", deliveryStatus: "sent", usageAmount: "999999.9999" }]);
});

it("does not send an alert again when its history entry cannot be saved", async () => {
  const organizationId = await organizationWith({ aiCreditsUsed: 500 });
  const log = jest.spyOn(console, "error").mockImplementation(() => undefined);
  await client`ALTER TABLE usage_notifications ADD CONSTRAINT no_history CHECK (false) NOT VALID`;
  try {
    await usageNotificationService.checkAndNotify(organizationId);
    await usageNotificationService.checkAndNotify(organizationId);
  } finally {
    await client`ALTER TABLE usage_notifications DROP CONSTRAINT no_history`;
  }
  expect(mockSendEmail).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalled();
});
