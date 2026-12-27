/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). Real migrations and Postgres: two people send the first setup form at once.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { NextRequest } from "next/server";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
let mockContext: { userId: string; organizationId: string; project: { id: string; name: string } };
jest.mock("server-only", () => ({}));
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/auth-context", () => ({ requireAuthContext: async () => mockContext, isAuthError: () => false }));
jest.mock("@/lib/security/same-origin", () => ({ requireSessionSameOrigin: () => null }));
jest.mock("@/lib/session-security", () => ({ checkMonitorApiRateLimit: async () => ({ allowed: true }) }));
jest.mock("@/lib/services/subscription-service", () => ({ subscriptionService: { blockUntilSubscribed: jest.fn(), requireValidPolarCustomer: jest.fn() }, SubscriptionAccessDeniedError: class extends Error {} }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true, isImpersonatedSession: async () => false }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/execution/trial-interval-response", () => ({ monitorResumeBlockedResponse: async () => null, trialIntervalErrorResponse: async () => null }));
const mockCheckMonitorLimit = jest.fn();
jest.mock("@/lib/middleware/plan-enforcement", () => ({ checkMonitorLimit: () => mockCheckMonitorLimit(), countPlanMonitors: async () => 0, ResumeRefusedError: class extends Error {}, resumeRefusalResponse: jest.fn() }));
jest.mock("@/lib/location-registry", () => ({
  ...jest.requireActual("@/lib/location-registry"),
  getProjectAvailableLocationCodes: async () => ["us-east"],
  getWorkloadCapableLocationCodes: async () => ["us-east"],
  getDefaultLocationCodes: async () => ["us-east"],
}));
jest.mock("@/lib/sre/connectors/endpoint-policy", () => ({ lookupBounded: async () => [{ address: "93.184.216.34", family: 4 }] }));
jest.mock("@/lib/monitor-scheduler", () => ({ scheduleMonitor: async () => "s", deleteScheduledMonitor: async () => true }));
jest.mock("@/lib/queue", () => ({ addMonitorExecutionJobToQueue: async () => "job", assertExecutionQueueReady: async () => undefined }));

import { POST } from "./route";

const name = `first_monitor_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 6, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

beforeEach(async () => {
  const [organization] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: organization.id, name: "P" }).returning();
  const [person] = await mockDatabase.insert(schema.user).values({ name: "Una", email: `${randomUUID()}@example.com`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() }).returning();
  mockContext = { userId: person.id, organizationId: organization.id, project: { id: project.id, name: "P" } };
});

const create = async (extra: object = {}) =>
  (await POST(new NextRequest("http://app.test/api/monitors", { method: "POST", body: JSON.stringify({ name: "Site", type: "website", target: "https://example.com/", frequencyMinutes: 5, ...extra }) }))).status;
const monitorCount = async () => (await client`SELECT id FROM monitors WHERE project_id = ${mockContext.project.id}`).length;

it.each([
  ["without a plan limit", { allowed: true }],
  ["with a plan limit", { allowed: true, limit: 10 }],
])("makes one first monitor when two are sent at once, %s", async (_name, limit) => {
  mockCheckMonitorLimit.mockResolvedValue(limit);
  const statuses = await Promise.all([create({ onlyInEmptyProject: true }), create({ onlyInEmptyProject: true })]);
  expect(statuses.sort()).toEqual([201, 409]);
  expect(await monitorCount()).toBe(1);
});

it("does not change a normal create, also in a project in use", async () => {
  mockCheckMonitorLimit.mockResolvedValue({ allowed: true });
  expect(await create()).toBe(201);
  expect(await create({ onlyInEmptyProject: true })).toBe(409);
  expect(await create()).toBe(201);
  expect(await monitorCount()).toBe(2);
});
