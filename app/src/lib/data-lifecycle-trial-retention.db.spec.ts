/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`). Proves that a new organization (subscription_status
// defaults to "none") on an active trial gets the trial job retention, and that a revoked one does not.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
jest.mock("@/lib/feature-flags", () => ({ isPolarEnabled: () => true }));
jest.mock("@/lib/monitor-aggregation-service", () => ({ monitorAggregationService: {} }));
import { TRIAL_RETENTION } from "@/lib/execution/trial-limits";
import { sql } from "drizzle-orm";
import { getOrganizationJobRetentionSettings, retentionStillApplies } from "./data-lifecycle-service";

const name = `trial_retention_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const FALLBACK = 999;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../..");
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

async function seedOrg(values: Partial<typeof schema.organization.$inferInsert>) {
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date(), ...values }).returning();
  await mockDatabase
    .insert(schema.executionEntitlements)
    .values({ organizationId: org.id, expiresAt: new Date(Date.now() + 86_400_000) } as never);
  return org.id;
}

it("gives job retention of the trial to a default ('none', no subscription) organization, and the default to a revoked one", async () => {
  // Cloud signup links a Polar customer at once, so a real trial has one but no subscription.
  const fresh = await seedOrg({ polarCustomerId: `cus_${randomUUID()}` });
  const revoked = await seedOrg({ polarCustomerId: `cus_${randomUUID()}`, subscriptionId: `sub_${randomUUID()}` });

  const org = await mockDatabase.query.organization.findFirst({ where: (o, { eq }) => eq(o.id, fresh) });
  expect(org?.subscriptionStatus).toBe("none");

  const days = new Map((await getOrganizationJobRetentionSettings(FALLBACK)).map((r) => [r.organizationId, r.jobRetentionDays]));
  expect(days.get(fresh)).toBe(TRIAL_RETENTION.jobDataRetentionDays);
  expect(days.get(revoked)).toBe(FALLBACK);
});

it("stops the trial retention as soon as a plan or subscription is recorded mid-sweep", async () => {
  const id = await seedOrg({ polarCustomerId: `cus_${randomUUID()}` });
  const [setting] = (await getOrganizationJobRetentionSettings(FALLBACK)).filter((r) => r.organizationId === id);
  expect(setting.trial).toBe(true);
  const applies = async () => (await mockDatabase.execute<{ ok: boolean }>(sql`select ${retentionStillApplies(setting)} as ok`))[0].ok;

  expect(await applies()).toBe(true);
  await mockDatabase.update(schema.organization).set({ subscriptionPlan: "pro" }).where(sql`id = ${id}`);
  expect(await applies()).toBe(false);
  await mockDatabase.update(schema.organization).set({ subscriptionPlan: null, subscriptionId: `sub_${randomUUID()}` }).where(sql`id = ${id}`);
  expect(await applies()).toBe(false);
});

it("stops a plan retention once the plan changes", async () => {
  const id = await seedOrg({ subscriptionPlan: "plus", subscriptionStatus: "active", subscriptionId: `sub_${randomUUID()}` });
  const guard = retentionStillApplies({ organizationId: id, plan: "plus" });
  const applies = async () => (await mockDatabase.execute<{ ok: boolean }>(sql`select ${guard} as ok`))[0].ok;
  expect(await applies()).toBe(true);
  await mockDatabase.update(schema.organization).set({ subscriptionPlan: "pro" }).where(sql`id = ${id}`);
  expect(await applies()).toBe(false);
});
