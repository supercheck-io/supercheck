/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`). The plan catalog (public pricing source) must equal the
// plan_limits / overage_pricing rows the migrations leave behind, so a fresh install and the catalog never disagree.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";
import catalog from "./plan-catalog.json";

const name = `catalog_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let database: ReturnType<typeof drizzle<typeof schema>>;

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
  client = postgres(target.toString(), { max: 2, onnotice: () => {} });
  database = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

// Scope: a fresh install. An empty database is seeded from the catalog (the pricing migrations only update
// existing stock rows), so this guards seed and schema drift, not the upgrade path of already-priced rows.
describe.each(["plus", "pro"] as const)("%s catalog matches the migrated rows", (plan) => {
  it("plan limits", async () => {
    const [row] = await database.select().from(schema.planLimits).where(eq(schema.planLimits.plan, plan));
    const { limits } = catalog[plan];
    for (const [key, value] of Object.entries(limits)) {
      expect({ key, value: (row as Record<string, unknown>)[key] }).toEqual({ key, value });
    }
  });

  it("overage rates", async () => {
    const [row] = await database.select().from(schema.overagePricing).where(eq(schema.overagePricing.plan, plan));
    const { overageCents } = catalog[plan];
    expect(row.playwrightMinutePriceCents).toBe(overageCents.playwrightMinutes);
    expect(row.k6VuMinutePriceCentsOverride ?? row.k6VuMinutePriceCents).toBe(overageCents.k6VuMinutes);
    expect(row.sreInvestigationUnitPriceCents).toBe(overageCents.sreInvestigationUnits);
    expect(row.aiCreditPriceCents).toBe(overageCents.aiCredits);
  });
});

describe("0123 Pro member limit", () => {
  const migrate = () => client.unsafe(readFileSync(path.join(__dirname, "../../db/migrations/0123_pro_member_limit.sql"), "utf8"));
  const members = async (plan: "plus" | "pro") =>
    (await database.select().from(schema.planLimits).where(eq(schema.planLimits.plan, plan)))[0].maxTeamMembers;
  afterEach(async () => {
    await client`UPDATE plan_limits SET max_team_members = 10, max_projects = 50 WHERE plan = 'pro'`;
    await client`UPDATE overage_pricing SET playwright_minute_price_cents = 0.5 WHERE plan = 'pro'`;
  });

  it("moves a stock Pro row to the catalog value, also when run twice, and leaves Plus alone", async () => {
    await client`UPDATE plan_limits SET max_team_members = 25 WHERE plan = 'pro'`;
    await migrate();
    await migrate();
    expect(await members("pro")).toBe(catalog.pro.limits.maxTeamMembers);
    expect(await members("plus")).toBe(catalog.plus.limits.maxTeamMembers);
  });

  it("keeps a custom contract", async () => {
    await client`UPDATE plan_limits SET max_team_members = 25, max_projects = 80 WHERE plan = 'pro'`;
    await migrate();
    expect(await members("pro")).toBe(25);
    await client`UPDATE plan_limits SET max_projects = 50 WHERE plan = 'pro'`;
    await client`UPDATE overage_pricing SET playwright_minute_price_cents = 0.4 WHERE plan = 'pro'`;
    await migrate();
    expect(await members("pro")).toBe(25);
    await client`UPDATE overage_pricing SET playwright_minute_price_cents = 0.5 WHERE plan = 'pro'`;
    await client`UPDATE plan_limits SET max_team_members = 40 WHERE plan = 'pro'`;
    await migrate();
    expect(await members("pro")).toBe(40);
  });
});

describe("0124 Plus phone calls", () => {
  const migrate = () => client.unsafe(readFileSync(path.join(__dirname, "../../db/migrations/0124_plus_phone_calls.sql"), "utf8"));
  const calls = async (plan: "plus" | "pro") =>
    (await database.select().from(schema.planLimits).where(eq(schema.planLimits.plan, plan)))[0].maxOnCallCalls;
  afterEach(async () => {
    await client`UPDATE plan_limits SET max_on_call_calls = 10, max_projects = 10 WHERE plan = 'plus'`;
  });

  it("moves a stock Plus row to the catalog value, also when run twice, and leaves Pro alone", async () => {
    await client`UPDATE plan_limits SET max_on_call_calls = 0 WHERE plan = 'plus'`;
    await migrate();
    await migrate();
    expect(await calls("plus")).toBe(catalog.plus.limits.maxOnCallCalls);
    expect(await calls("pro")).toBe(catalog.pro.limits.maxOnCallCalls);
  });

  it("keeps a custom contract", async () => {
    await client`UPDATE plan_limits SET max_on_call_calls = 0, max_projects = 80 WHERE plan = 'plus'`;
    await migrate();
    expect(await calls("plus")).toBe(0);
    await client`UPDATE plan_limits SET max_on_call_calls = 40, max_projects = 10 WHERE plan = 'plus'`;
    await migrate();
    expect(await calls("plus")).toBe(40);
  });
});

it("0098 corrects historical organization limits and AI credit rates", async () => {
  await client`UPDATE plan_limits SET max_organizations = CASE plan WHEN 'plus' THEN 2 ELSE 10 END, max_team_members = CASE plan WHEN 'plus' THEN 5 ELSE 25 END WHERE plan IN ('plus', 'pro')`;
  await client`UPDATE overage_pricing SET ai_credit_price_cents = CASE plan WHEN 'plus' THEN 5 ELSE 3 END WHERE plan IN ('plus', 'pro')`;
  const sql = readFileSync(path.join(__dirname, "../../db/migrations/0098_stale_plan_values.sql"), "utf8");
  for (const statement of sql.split("--> statement-breakpoint")) await client.unsafe(statement);
  for (const plan of ["plus", "pro"] as const) {
    const [limits] = await database.select().from(schema.planLimits).where(eq(schema.planLimits.plan, plan));
    const [rates] = await database.select().from(schema.overagePricing).where(eq(schema.overagePricing.plan, plan));
    expect(limits.maxOrganizations).toBe(catalog[plan].limits.maxOrganizations);
    expect(rates.aiCreditPriceCents).toBe(catalog[plan].overageCents.aiCredits);
  }
});

it("0098 leaves custom (non-stock) contract values alone", async () => {
  await client`UPDATE plan_limits SET max_organizations = 25 WHERE plan = 'pro'`;
  await client`UPDATE overage_pricing SET ai_credit_price_cents = 7 WHERE plan = 'plus'`;
  const sql = readFileSync(path.join(__dirname, "../../db/migrations/0098_stale_plan_values.sql"), "utf8");
  for (const statement of sql.split("--> statement-breakpoint")) await client.unsafe(statement);
  const [limits] = await database.select().from(schema.planLimits).where(eq(schema.planLimits.plan, "pro"));
  const [rates] = await database.select().from(schema.overagePricing).where(eq(schema.overagePricing.plan, "plus"));
  expect(limits.maxOrganizations).toBe(25);
  expect(rates.aiCreditPriceCents).toBe(7);
});

it("0098 leaves a custom contract alone even when it shares an old stock value", async () => {
  // Custom Plus: its own Playwright rate, but the historical AI rate (5) and organization limit (2).
  await client`UPDATE plan_limits SET max_organizations = 2 WHERE plan = 'plus'`;
  await client`UPDATE overage_pricing SET ai_credit_price_cents = 5, playwright_minute_price_cents = 4 WHERE plan = 'plus'`;
  const sql = readFileSync(path.join(__dirname, "../../db/migrations/0098_stale_plan_values.sql"), "utf8");
  for (const statement of sql.split("--> statement-breakpoint")) await client.unsafe(statement);
  const [limits] = await database.select().from(schema.planLimits).where(eq(schema.planLimits.plan, "plus"));
  const [rates] = await database.select().from(schema.overagePricing).where(eq(schema.overagePricing.plan, "plus"));
  expect(limits.maxOrganizations).toBe(2);
  expect(rates.aiCreditPriceCents).toBe(5);
});

it("0098 leaves a custom contract alone when only an unchecked plan column differs", async () => {
  // Stock Plus in every respect (legacy organizations 2, AI rate 5) except its own data retention.
  await client`UPDATE plan_limits SET max_organizations = 2, data_retention_days = 14 WHERE plan = 'plus'`;
  await client`UPDATE overage_pricing SET ai_credit_price_cents = 5, playwright_minute_price_cents = 1,
    k6_vu_minute_price_cents_override = 0.2, sre_investigation_unit_price_cents = 25 WHERE plan = 'plus'`;
  const sql = readFileSync(path.join(__dirname, "../../db/migrations/0098_stale_plan_values.sql"), "utf8");
  for (const statement of sql.split("--> statement-breakpoint")) await client.unsafe(statement);
  const [limits] = await database.select().from(schema.planLimits).where(eq(schema.planLimits.plan, "plus"));
  const [rates] = await database.select().from(schema.overagePricing).where(eq(schema.overagePricing.plan, "plus"));
  expect(limits.maxOrganizations).toBe(2);
  expect(rates.aiCreditPriceCents).toBe(5);
});

it("0098 zeroes the AI rate of a stock row whose organization limit is already 1", async () => {
  await client`UPDATE plan_limits SET max_organizations = 1, data_retention_days = 7 WHERE plan = 'plus'`;
  await client`UPDATE overage_pricing SET ai_credit_price_cents = 5, playwright_minute_price_cents = 1,
    k6_vu_minute_price_cents_override = 0.2, sre_investigation_unit_price_cents = 25 WHERE plan = 'plus'`;
  const sql = readFileSync(path.join(__dirname, "../../db/migrations/0098_stale_plan_values.sql"), "utf8");
  for (const statement of sql.split("--> statement-breakpoint")) await client.unsafe(statement);
  const [limits] = await database.select().from(schema.planLimits).where(eq(schema.planLimits.plan, "plus"));
  const [rates] = await database.select().from(schema.overagePricing).where(eq(schema.overagePricing.plan, "plus"));
  expect(limits.maxOrganizations).toBe(1);
  expect(rates.aiCreditPriceCents).toBe(0);
});
