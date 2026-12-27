/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`). Whether the app offers "Report incident", by the plan the organization is on.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
let mockOrganizationId: string;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
jest.mock("@/lib/mobile/device", () => ({ requireMobileDevice: async () => ({ user: { id: "u" }, device: {} }), deviceForApp: () => ({}) }));
jest.mock("@/lib/session", () => ({
  getSelectableOrganizations: async () => [{ id: mockOrganizationId }],
  getSelectableProjects: async () => [{ id: "p", role: "org_owner", organizationId: mockOrganizationId }],
}));

import { lapsedWriteBlock } from "@/lib/sre/lapsed-org-gate";
import { GET } from "./route";

const name = `mobile_me_${randomUUID().replaceAll("-", "")}`;
const savedEnv = { ...process.env };
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let billing: jest.SpyInstance;
const DAY = 86_400_000;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot, env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" }, timeout: 90_000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
  Reflect.deleteProperty(process.env, "SELF_HOSTED");
  process.env.POLAR_ACCESS_TOKEN = "test-token";
  process.env.POLAR_WEBHOOK_SECRET = "test-secret";
  process.env.POLAR_SERVER = "sandbox";
}, 100_000);

afterAll(async () => {
  process.env = savedEnv;
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

beforeEach(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  billing = jest.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 200 }));
});
afterEach(() => jest.restoreAllMocks());

type Org = Partial<typeof schema.organization.$inferInsert>;
const paid = { polarCustomerId: "cus", subscriptionPlan: "plus", subscriptionStatus: "active" } as const;

it.each<[string, Org, { trialEndsIn?: number; customerGone?: boolean }, boolean]>([
  ["no plan and no trial", {}, {}, false],
  ["a running trial", {}, { trialEndsIn: DAY }, true],
  ["a trial that ended", {}, { trialEndsIn: -DAY }, false],
  ["a cancelled plan that ran out", { ...paid, subscriptionStatus: "canceled", subscriptionEndsAt: new Date(Date.now() - DAY) }, {}, false],
  ["an active plan", paid, {}, true],
  ["a plan that billing does not know", paid, { customerGone: true }, false],
])("offers to report an incident exactly when the report route takes it: %s", async (_name, org, { trialEndsIn, customerGone }, allowed) => {
  const [row] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date(), ...org, ...(org.polarCustomerId ? { polarCustomerId: randomUUID() } : {}) }).returning();
  mockOrganizationId = row!.id;
  if (trialEndsIn) await mockDatabase.insert(schema.executionEntitlements).values({ organizationId: row!.id, expiresAt: new Date(Date.now() + trialEndsIn) } as never);
  if (customerGone) billing.mockImplementation(async () => new Response("{}", { status: 404 }));
  const { projects } = (await (await GET()).json()) as { projects: { can: { createIncidents: boolean } }[] };
  expect(projects[0]!.can.createIncidents).toBe(allowed);
  expect((await lapsedWriteBlock(row!.id)) === null).toBe(allowed);
  expect(billing).toHaveBeenCalledTimes(org.subscriptionStatus ? 1 : 0);
});
