/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). Real migrations and Postgres: something else writes the monitor between a request's read and its write.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
let mockContext: { userId: string; organizationId: string; project: { id: string; name: string } };
let mockMeanwhile: () => Promise<unknown>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/auth-context", () => ({ requireAuthContext: async () => mockContext, isAuthError: () => false }));
jest.mock("@/lib/security/same-origin", () => ({ requireSessionSameOrigin: () => null }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/monitor-scheduler", () => ({ scheduleMonitor: jest.fn(async () => "s"), deleteScheduledMonitor: jest.fn(async () => true), removeScheduledMonitor: jest.fn(async () => true) }));
jest.mock("@/lib/monitor-schedule-reconcile", () => ({ reconcileMonitorSchedule: jest.fn() }));
jest.mock("@/lib/queue", () => ({ addMonitorExecutionJobToQueue: jest.fn() }));
jest.mock("@/lib/s3-cleanup", () => ({ createS3CleanupService: jest.fn() }));
jest.mock("@/lib/execution/trial-interval-response", () => ({ freeMonitorErrorResponse: async () => null, monitorResumeBlockedResponse: async () => null, trialIntervalErrorResponse: async () => null }));
// Runs after the route has read the monitor and before it writes it.
jest.mock("@/lib/monitor-secret-refs", () => {
  const actual = jest.requireActual("@/lib/monitor-secret-refs");
  return { ...actual, validateMonitorSecretRefs: async (...args: unknown[]) => { await mockMeanwhile(); return actual.validateMonitorSecretRefs(...args); } };
});

import { mirrorProviderRowsToAlertConfig } from "@/lib/monitor-write";
import { PUT as COLLECTION_PUT } from "../route";
import { PATCH, PUT } from "./route";

const name = `monitor_concurrent_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 4, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
  const [organization] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: organization.id, name: "P" }).returning();
  mockContext = { userId: randomUUID(), organizationId: organization.id, project: { id: project.id, name: "P" } };
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

const LOADED = "2026-12-01T00:00:00.123Z";
const CONFLICT = { error: "Monitor changed since you opened it — reload" };
const alertConfig = { enabled: true, notificationProviders: [], incidentEnabled: true, alertOnFailure: true, alertOnRecovery: true, failureThreshold: 1, recoveryThreshold: 1 };

async function seed() {
  mockMeanwhile = async () => undefined;
  const [monitor] = await mockDatabase.insert(schema.monitors).values({
    organizationId: mockContext.organizationId, projectId: mockContext.project.id, name: "M", type: "http_request", target: "https://example.com",
    frequencyMinutes: 5, status: "up", config: { method: "GET", timeoutSeconds: 30 }, alertConfig, updatedAt: new Date(LOADED),
  } as never).returning();
  return monitor.id;
}
const row = async (id: string) => (await mockDatabase.select().from(schema.monitors).where(eq(schema.monitors.id, id)))[0];
async function call(handler: typeof PATCH | typeof PUT, id: string, body: object) {
  const response = await handler(new NextRequest(`http://app.test/api/monitors/${id}`, { method: "PATCH", body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
  return { status: response.status, body: await response.json() };
}
/** What another editor's save does to the row. */
const colleagueSaves = (id: string, values: object) => () => mockDatabase.update(schema.monitors).set({ ...values, updatedAt: new Date() }).where(eq(schema.monitors.id, id));

it.each([
  ["config", { config: { timeoutSeconds: 60 } }, { config: { method: "HEAD", timeoutSeconds: 30 } }],
  ["alertConfig", { alertConfig: { failureThreshold: 3 } }, { alertConfig: { ...alertConfig, customMessage: "Call the on-call phone" } }],
])("PATCH of part of %s is refused when the monitor was saved after it was read", async (field, body, saved) => {
  const id = await seed();
  mockMeanwhile = colleagueSaves(id, saved);
  expect(await call(PATCH, id, body)).toEqual({ status: 409, body: CONFLICT });
  expect(await row(id)).toMatchObject({ [field]: Object.values(saved)[0] });
});

const putInCollection = (async (request: NextRequest, { params }: { params: Promise<{ id: string }> }) =>
  COLLECTION_PUT(new NextRequest(request.url, { method: "PUT", body: JSON.stringify({ ...(await request.json()), id: (await params).id }) }))) as unknown as typeof PUT;

it.each([["PATCH", PATCH], ["PUT", PUT], ["PUT of the collection", putInCollection]])("%s of part of alertConfig does not undo a channel linked after it was read", async (_name, handler) => {
  const id = await seed();
  const [provider] = await mockDatabase.insert(schema.notificationProviders).values({
    organizationId: mockContext.organizationId, projectId: mockContext.project.id, name: "Ops", type: "email", config: { emails: "ops@example.test" },
  } as never).returning();
  mockMeanwhile = () => mockDatabase.transaction(async (tx) => {
    await tx.insert(schema.monitorNotificationSettings).values({ monitorId: id, notificationProviderId: provider.id });
    await mirrorProviderRowsToAlertConfig(tx, id);
  });
  expect(await call(handler, id, { alertConfig: { failureThreshold: 3 } })).toEqual({ status: 409, body: CONFLICT });
  expect((await row(id)).alertConfig?.notificationProviders).toEqual([provider.id]);
});

it.each([["PATCH", PATCH], ["PUT", PUT], ["PUT of the collection", putInCollection]])("%s of part of alertConfig is saved when nothing else changed the monitor", async (_name, handler) => {
  const id = await seed();
  expect((await call(handler, id, { alertConfig: { failureThreshold: 3 } })).status).toBe(200);
  expect((await row(id)).alertConfig).toMatchObject({ failureThreshold: 3, incidentEnabled: true });
});

it("PATCH that merges nothing still applies over another change", async () => {
  const id = await seed();
  mockMeanwhile = colleagueSaves(id, { config: { method: "HEAD", timeoutSeconds: 30 } });
  expect((await call(PATCH, id, { name: "Renamed" })).status).toBe(200);
  expect(await row(id)).toMatchObject({ name: "Renamed", config: { method: "HEAD" } });
});

it("a check result written meanwhile is not a conflict, and is kept", async () => {
  const id = await seed();
  // The columns the worker writes: status, check times and its own config keys, never updated_at.
  mockMeanwhile = () => mockDatabase.update(schema.monitors).set({
    status: "down", lastCheckAt: new Date(), lastStatusChangeAt: new Date(),
    config: sql`jsonb_set(${schema.monitors.config}, '{aggregatedAlertState}', '{"consecutiveFailureCount": 2}'::jsonb)`,
  }).where(eq(schema.monitors.id, id));
  expect((await call(PATCH, id, { config: { timeoutSeconds: 60 }, alertConfig: { failureThreshold: 3 } })).status).toBe(200);
  expect(await row(id)).toMatchObject({
    status: "down", config: { method: "GET", timeoutSeconds: 60, aggregatedAlertState: { consecutiveFailureCount: 2 } }, alertConfig: { failureThreshold: 3 },
  });
});

it("accepts a first edit of a monitor that was never updated", async () => {
  const id = await seed();
  await mockDatabase.update(schema.monitors).set({ updatedAt: null }).where(eq(schema.monitors.id, id));
  expect((await call(PATCH, id, { config: { timeoutSeconds: 60 } })).status).toBe(200);
});

it.each([
  ["PUT with the version it loaded", PUT, { name: "Renamed", expectedUpdatedAt: LOADED }],
  ["PUT that moves the target", PUT, { target: "https://example.org" }],
  ["PATCH of part of config", PATCH, { config: { timeoutSeconds: 60 } }],
  ["PATCH that moves the target", PATCH, { target: "https://example.org" }],
])("%s answers 404 when the monitor was deleted meanwhile", async (_name, handler, body) => {
  const id = await seed();
  mockMeanwhile = () => mockDatabase.update(schema.monitors).set({ deletingAt: new Date() }).where(eq(schema.monitors.id, id));
  expect((await call(handler, id, body)).status).toBe(404);
  expect(await row(id)).toMatchObject({ name: "M", target: "https://example.com", config: { timeoutSeconds: 30 } });
});

it("PUT with an outdated version is still a conflict while the monitor exists", async () => {
  const id = await seed();
  mockMeanwhile = colleagueSaves(id, { name: "Theirs" });
  expect(await call(PUT, id, { name: "Mine", expectedUpdatedAt: LOADED })).toEqual({ status: 409, body: CONFLICT });
});
