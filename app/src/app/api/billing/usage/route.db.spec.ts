/** @jest-environment node */
// The real usage and spending services against PostgreSQL: what the overage cap notice reads.
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";
let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
let mockOrganizationId: string;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/logger/index", () => ({ createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }) }));
jest.mock("@/lib/auth-context", () => ({
  requireUserAuthContext: async () => ({ userId: "user_1", organizationId: mockOrganizationId, isCliAuth: false }),
  isAuthError: () => false,
  authErrorStatus: () => 401,
}));
jest.mock("@/lib/rbac/middleware", () => ({ getUserOrgRole: async () => "org_owner" }));
import { GET } from "./route";

const name = `billing_usage_${randomUUID().replaceAll("-", "")}`;
const savedEnv = { ...process.env };
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required for disposable database");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL); target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot, env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" }, timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
  Object.assign(process.env, { SELF_HOSTED: "false", POLAR_ACCESS_TOKEN: "test", POLAR_WEBHOOK_SECRET: "test", POLAR_SERVER: "sandbox" });
  await mockDatabase.insert(schema.planLimits).values({
    plan: "plus", maxMonitors: 50, minCheckIntervalMinutes: 1, playwrightMinutesIncluded: 3000, k6VuMinutesIncluded: 30000, aiCreditsIncluded: 500,
    sreInvestigationUnitsIncluded: "100", defaultSpendingLimitCents: 7000, runningCapacity: 5, queuedCapacity: 50, maxTeamMembers: 5, maxOrganizations: 1,
    maxProjects: 10, maxStatusPages: 5, maxStatusPageSubscribers: 1000, customDomains: true, dataRetentionDays: 7, aggregatedDataRetentionDays: 30, jobDataRetentionDays: 30,
  }).onConflictDoNothing();
}, 100000);
beforeEach(() => {
  // The provider's customer check: a live customer. Nothing leaves the test.
  jest.spyOn(global, "fetch").mockImplementation(async () => new Response(JSON.stringify({ id: "cus_1" })));
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  process.env = savedEnv;
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

// 2,500 of 3,000 included minutes: no overage while subscribed, so none after the subscription ended either.
it.each([
  ["an active plan", { subscriptionPlan: "plus", subscriptionStatus: "active" }, 3000],
  ["a revoked subscription", { subscriptionPlan: null, subscriptionStatus: "none" }, 0],
  ["a cancelled subscription whose period is over", { subscriptionPlan: "plus", subscriptionStatus: "canceled", subscriptionEndsAt: new Date(Date.now() - 60_000) }, 0],
] as const)("reports no overage and no reached cap for usage inside the allowance with %s", async (_name, state, included) => {
  const [org] = await mockDatabase.insert(schema.organization).values({
    name: "Team", createdAt: new Date(), polarCustomerId: `cus_${randomUUID()}`, subscriptionId: `sub_${randomUUID()}`, playwrightMinutesUsed: 2500, ...state,
  }).returning();
  mockOrganizationId = org.id;
  await mockDatabase.insert(schema.billingSettings).values({
    organizationId: org.id, spendingLimitSource: "custom", enableSpendingLimit: true, monthlySpendingLimitCents: 2000, hardStopOnLimit: true,
  });

  const body = await (await GET()).json();

  expect(body.spending).toMatchObject({ currentDollars: 0, isAtLimit: false, percentageUsed: 0 });
  expect(body.usage.playwrightMinutes).toMatchObject({ used: 2500, included, overage: 0, overageCostCents: 0 });
  expect(body.usage.totalOverageCostCents).toBe(0);
});
