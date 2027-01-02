/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). Two people edit the same monitor or requirement: the second save is refused.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { NextRequest } from "next/server";
import postgres from "postgres";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
let mockContext = { userId: "", organizationId: "", project: { id: "", name: "P" } };
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/auth-context", () => ({ requireAuthContext: jest.fn(async () => mockContext), isAuthError: () => false }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/s3-cleanup", () => ({ createS3CleanupService: jest.fn() }));
jest.mock("@/lib/execution/trial-interval-response", () => ({
  trialIntervalErrorResponse: jest.fn(async () => null),
  monitorResumeBlockedResponse: jest.fn(async () => null),
}));
jest.mock("@/lib/queue", () => ({ addMonitorExecutionJobToQueue: jest.fn(), queueLogger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock("@/lib/monitor-scheduler", () => ({ scheduleMonitor: jest.fn(async () => "s"), deleteScheduledMonitor: jest.fn(), removeScheduledMonitor: jest.fn(async () => true) }));
import { PUT } from "@/app/api/monitors/[id]/route";
import { scheduleMonitor } from "@/lib/monitor-scheduler";
import { recordSchedulingFailure } from "@/lib/monitor-scheduling-failure";
import { PROJECT_RESTRICTED_LOCATIONS_DISABLED_ERROR } from "@/lib/location-registry";
import { updateRequirementRecord } from "@/lib/requirements/service";

const name = `stale_save_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot, env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" }, timeout: 90000,
  });
  client = postgres(target.toString(), { max: 6, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
  const [user] = await mockDatabase.insert(schema.user).values({ name: "U", email: "u@example.test" }).returning();
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  mockContext = { userId: user.id, organizationId: org.id, project: { id: project.id, name: "P" } };
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

const scope = () => ({ organizationId: mockContext.organizationId, projectId: mockContext.project.id });

describe("monitor", () => {
  const seed = async (updatedAt: Date | null = new Date()) =>
    (await mockDatabase.insert(schema.monitors).values({
      ...scope(), name: "M", type: "http_request", target: "https://example.com", frequencyMinutes: 5, status: "up", enabled: true, scheduledJobId: "s", updatedAt,
    }).returning())[0];
  const read = async (id: string) => (await mockDatabase.select().from(schema.monitors).where(eq(schema.monitors.id, id)))[0];
  const put = (id: string, body: object) =>
    PUT(new NextRequest(`http://localhost/api/monitors/${id}`, { method: "PUT", body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
  const version = async (id: string) => (await read(id)).updatedAt?.toISOString() ?? null;

  it.each([["edited before", new Date()], ["never edited", null]])("refuses the second save of a monitor %s and keeps the first", async (_name, updatedAt) => {
    const { id } = await seed(updatedAt);
    const loaded = await version(id);
    expect((await put(id, { name: "Anna", expectedUpdatedAt: loaded })).status).toBe(200);
    const second = await put(id, { name: "Ben", expectedUpdatedAt: loaded });
    expect(second.status).toBe(409);
    expect((await second.json()).error).toBe("Monitor changed since you opened it — reload");
    expect((await read(id)).name).toBe("Anna");
    expect((await put(id, { name: "Ben", expectedUpdatedAt: await version(id) })).status).toBe(200);
  });

  it("lets exactly one of two simultaneous saves through", async () => {
    const { id } = await seed();
    const loaded = await version(id);
    const statuses = (await Promise.all(["Anna", "Ben"].map((n) => put(id, { name: n, expectedUpdatedAt: loaded })))).map((r) => r.status);
    expect(statuses.sort()).toEqual([200, 409]);
  });

  it("compares a stored time with microseconds as the milliseconds a client can read", async () => {
    const { id } = await seed();
    await client`UPDATE monitors SET updated_at = '2026-01-02T03:04:05.678912Z' WHERE id = ${id}`;
    expect((await put(id, { name: "Anna", expectedUpdatedAt: "2026-01-02T03:04:05.678Z" })).status).toBe(200);
  });

  it("does not take checks that ran meanwhile for an edit, even ones that found no location to run in", async () => {
    const { id } = await seed();
    const loaded = await version(id);
    // What a check writes (worker/src/monitor/monitor-evaluator.ts).
    await mockDatabase.update(schema.monitors).set({ status: "down", lastCheckAt: new Date(), lastStatusChangeAt: new Date(), config: { sslLastCheckedAt: "t" } }).where(eq(schema.monitors.id, id));
    await recordSchedulingFailure(id, PROJECT_RESTRICTED_LOCATIONS_DISABLED_ERROR);
    expect((await read(id)).status).toBe("down");
    expect((await put(id, { name: "Anna", expectedUpdatedAt: loaded })).status).toBe(200);
  });

  it.each([["was up", "up"], ["was never checked", "pending"]] as const)("counts no failure for a monitor that %s and finds no location to run in, and keeps its status before that", async (_name, before) => {
    const { id } = await seed();
    await mockDatabase.update(schema.monitors).set({ status: before, config: { locationConfig: { enabled: true, locations: ["eu-central"], threshold: 50, strategy: "majority" } } }).where(eq(schema.monitors.id, id));
    if (before === "up") await mockDatabase.insert(schema.monitorResults).values({ monitorId: id, checkedAt: new Date(Date.now() - 60_000), status: "up", isUp: true });
    await recordSchedulingFailure(id, PROJECT_RESTRICTED_LOCATIONS_DISABLED_ERROR);
    await recordSchedulingFailure(id, PROJECT_RESTRICTED_LOCATIONS_DISABLED_ERROR);
    const rows = await mockDatabase.select().from(schema.monitorResults)
      .where(and(eq(schema.monitorResults.monitorId, id), eq(schema.monitorResults.isUp, false))).orderBy(schema.monitorResults.checkedAt);
    const unchecked = { consecutiveFailureCount: 0, alertsSentForFailure: 0, details: expect.objectContaining({ notChecked: true, superseded: true, statusBefore: before }) };
    expect(rows).toEqual([expect.objectContaining({ ...unchecked, isStatusChange: true }), expect.objectContaining({ ...unchecked, isStatusChange: false })]);
    // The same time in both says that this row set the status.
    expect(await read(id)).toMatchObject({ status: "down", lastCheckAt: rows[1].checkedAt });
  });

  it("lets the same save be retried after its schedule could not be updated", async () => {
    const { id } = await seed();
    (scheduleMonitor as jest.Mock).mockRejectedValueOnce(new Error("redis down"));
    const first = await put(id, { name: "Anna", frequencyMinutes: 10, expectedUpdatedAt: await version(id) });
    expect(first.status).toBe(503);
    const { updatedAt } = await first.json();
    expect((await put(id, { name: "Anna", frequencyMinutes: 10, expectedUpdatedAt: updatedAt })).status).toBe(200);
  });

  it("keeps saving for clients that do not send what they loaded", async () => {
    const { id } = await seed();
    expect((await put(id, { name: "Anna" })).status).toBe(200);
    expect((await put(id, { name: "CLI" })).status).toBe(200);
    expect((await read(id)).name).toBe("CLI");
  });
});

describe("requirement", () => {
  const seed = async () => (await mockDatabase.insert(schema.requirements).values({ ...scope(), title: "R" }).returning())[0].id;
  const read = async (id: string) => (await mockDatabase.select().from(schema.requirements).where(eq(schema.requirements.id, id)))[0];
  const save = (id: string, title: string, expectedUpdatedAt?: string | null) =>
    updateRequirementRecord({ userId: mockContext.userId, organizationId: mockContext.organizationId, projectId: mockContext.project.id, projectName: "P" }, { id, title, expectedUpdatedAt });

  it("refuses the second save, keeps the first, and accepts a save over what the first returned", async () => {
    const id = await seed();
    const first = await save(id, "Anna", null);
    expect(first).toMatchObject({ success: true, updatedAt: (await read(id)).updatedAt?.toISOString() });
    expect(await save(id, "Ben", null)).toMatchObject({ success: false, code: "conflict", error: "Requirement changed since you opened it — reload" });
    expect((await read(id)).title).toBe("Anna");
    expect(await save(id, "Anna 2", first.updatedAt)).toMatchObject({ success: true });
    expect(await save(id, "Ben", first.updatedAt)).toMatchObject({ success: false, code: "conflict" });
  });

  it("still says not found for a requirement that is gone", async () => {
    expect(await save(randomUUID(), "x", null)).toMatchObject({ success: false, code: "not_found" });
  });

  it("keeps saving for clients that do not send what they loaded", async () => {
    const id = await seed();
    await save(id, "Anna");
    expect(await save(id, "MCP")).toMatchObject({ success: true });
    expect((await read(id)).title).toBe("MCP");
  });
});
