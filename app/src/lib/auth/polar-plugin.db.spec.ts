/** @jest-environment node */
// A signed HTTP delivery, through the real Better Auth endpoint and handlers, to the organization row in PostgreSQL.
// polar-webhooks.db.spec.ts covers the handlers' rules; this covers what sits in front of them.
import { execFile } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { betterAuth } from "better-auth";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));

import { getPolarPlugin } from "./polar-plugin";

const SECRET = "local-webhook-secret";
const CUSTOMER = "cus_1";
const databaseName = `polar_http_${randomUUID().replaceAll("-", "")}`;
const env = {
  SELF_HOSTED: "false",
  POLAR_ACCESS_TOKEN: "local-token",
  POLAR_SERVER: "sandbox",
  POLAR_WEBHOOK_SECRET: SECRET,
  POLAR_PLUS_PRODUCT_ID: "prod_plus",
  POLAR_PRO_PRODUCT_ID: "prod_pro",
};
const previousEnv = { ...process.env };
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let handle: (request: Request) => Promise<Response>;
let organizationId: string;

const at = (minutes: number) =>
  new Date(Date.now() + minutes * 60_000).toISOString();

function subscription(over: Record<string, unknown> = {}) {
  return {
    id: "sub_1",
    status: "active",
    customer_id: CUSTOMER,
    product_id: "prod_plus",
    product: { id: "prod_plus" },
    current_period_start: at(-60),
    current_period_end: at(30 * 24 * 60),
    cancel_at_period_end: false,
    ended_at: null,
    metadata: { referenceId: organizationId },
    customer: { id: CUSTOMER, metadata: {} },
    ...over,
  };
}

/** Signs a delivery the way the provider does (Standard Webhooks) and posts it to the endpoint. */
async function deliver(
  type: string,
  data: Record<string, unknown>,
  {
    timestamp = at(0),
    id = randomUUID(),
    secret = SECRET,
    sentAt = Date.now(),
    tamper = (body: string) => body,
  } = {},
) {
  const body = JSON.stringify({ type, timestamp, data });
  const seconds = String(Math.floor(sentAt / 1000));
  const signature = createHmac("sha256", secret)
    .update(`${id}.${seconds}.${body}`)
    .digest("base64");
  const response = await handle(
    new Request("http://localhost:3000/api/auth/polar/webhooks", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": id,
        "webhook-timestamp": seconds,
        "webhook-signature": `v1,${signature}`,
      },
      body: tamper(body),
    }),
  );
  return response.status;
}

async function plan() {
  const [org] = await mockDatabase
    .select()
    .from(schema.organization)
    .where(eq(schema.organization.id, organizationId));
  return [org.subscriptionPlan, org.subscriptionStatus, org.subscriptionId];
}

beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL required for disposable database");
  maintenance = postgres(url, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const target = new URL(url);
  target.pathname = `/${databaseName}`;
  const appRoot = path.resolve(__dirname, "../../..");
  await promisify(execFile)(
    process.execPath,
    [path.join(appRoot, "scripts/db-migrate.js")],
    {
      cwd: appRoot,
      env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
      timeout: 90_000,
    },
  );
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
  Object.assign(process.env, env);
  const auth = betterAuth({
    baseURL: "http://localhost:3000",
    secret: "a-local-secret-that-is-only-used-in-this-test",
    logger: { disabled: true },
    plugins: [getPolarPlugin()!],
  });
  handle = auth.handler;
}, 100_000);

afterAll(async () => {
  process.env = previousEnv;
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

beforeEach(async () => {
  for (const method of ["log", "warn", "error"] as const)
    jest.spyOn(console, method).mockImplementation(() => undefined);
  await client`TRUNCATE organization, "user" CASCADE`;
  await client`TRUNCATE webhook_idempotency, audit_logs`;
  [{ id: organizationId }] = await mockDatabase
    .insert(schema.organization)
    .values({ name: "Team", createdAt: new Date(), polarCustomerId: CUSTOMER })
    .returning();
});
afterEach(() => jest.restoreAllMocks());

const noPlan = [null, "none", null];

it.each([
  ["signed with another secret", { secret: "someone-else" }],
  ["changed after signing", { tamper: (body: string) => body.replaceAll("prod_plus", "prod_pro") }],
  ["replayed an hour later", { sentAt: Date.now() - 3_600_000 }],
])("refuses a delivery %s and grants nothing", async (_name, options) => {
  expect(await deliver("subscription.active", subscription(), options)).toBe(403);
  expect(await plan()).toEqual(noPlan);
});

it("accepts every copy of an event delivered several times at once and records it once", async () => {
  const same = { id: randomUUID(), timestamp: at(-5) };
  const data = subscription();
  const statuses = await Promise.all(
    Array.from({ length: 5 }, () => deliver("subscription.active", data, same)),
  );
  expect(statuses).toEqual([200, 200, 200, 200, 200]);
  expect(await plan()).toEqual(["plus", "active", "sub_1"]);
  // "success", not "skipped": no later copy got as far as writing the claim again.
  const claims = await client`SELECT event_type, result_status FROM webhook_idempotency`;
  expect(claims.map((claim) => ({ ...claim }))).toEqual([{ event_type: "subscription.active", result_status: "success" }]);
});

it("follows a subscription from purchase to upgrade, renewal, failed payment, end and a new purchase", async () => {
  const day = 24 * 60;
  const firstPeriod = { current_period_start: at(-31 * day), current_period_end: at(-day) };
  const nextPeriod = { current_period_start: firstPeriod.current_period_end, current_period_end: at(29 * day) };
  const pro = subscription({ product_id: "prod_pro", product: { id: "prod_pro" }, ...firstPeriod });
  const steps: Array<[string, Record<string, unknown>, unknown[]]> = [
    ["subscription.active", subscription(firstPeriod), ["plus", "active", "sub_1"]],
    ["subscription.updated", pro, ["pro", "active", "sub_1"]],
    ["subscription.updated", { ...pro, ...nextPeriod }, ["pro", "active", "sub_1"]],
    // A failed payment keeps access while the provider retries it.
    ["subscription.past_due", { ...pro, ...nextPeriod, status: "past_due" }, ["pro", "past_due", "sub_1"]],
    ["subscription.revoked", { ...pro, ...nextPeriod, status: "canceled", ended_at: at(0) }, [null, "none", "sub_1"]],
    ["subscription.active", subscription({ id: "sub_2" }), ["plus", "active", "sub_2"]],
  ];
  for (const [index, [type, data, expected]] of steps.entries()) {
    expect(await deliver(type, data, { timestamp: at(index - 10) })).toBe(200);
    expect(await plan()).toEqual(expected);
    const [period] = await client`SELECT subscription_ends_at FROM organization`;
    if (expected[0]) expect(new Date(period.subscription_ends_at).toISOString()).toBe(data.current_period_end);
  }
  // The first purchase, delivered again late, neither replaces the new one nor fails the endpoint.
  expect(await deliver("subscription.active", subscription(firstPeriod), { timestamp: at(-10) })).toBe(200);
  expect(await plan()).toEqual(["plus", "active", "sub_2"]);
});

it("accepts a purchase of an unknown product without granting a plan, and keeps a record", async () => {
  // A failed answer would make the provider switch the endpoint off for every customer.
  expect(await deliver("subscription.active", subscription({ product_id: "prod_x", product: { id: "prod_x" } }))).toBe(200);
  expect(await plan()).toEqual(noPlan);
  const records = await mockDatabase.select().from(schema.auditLogs);
  expect(records).toMatchObject([
    { organizationId, action: "polar_webhook_unrecoverable" },
  ]);
});
