/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). Real Postgres and permission check: which trigger keys may start a job.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { NextRequest } from "next/server";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/session-cache", () => ({ getCachedAuthSession: jest.fn() }));
jest.mock("@/lib/queue", () => ({
  addJobToQueue: jest.fn(async () => ({ status: "queued" })),
  addK6JobToQueue: jest.fn(),
  assertExecutionQueueReady: jest.fn(),
}));
jest.mock("@/lib/execution/execution-policy", () => ({
  ExecutionWorkloadError: class extends Error {},
  getExecutionPolicy: jest.fn(async () => ({ tier: "free" })),
}));
jest.mock("@/lib/services/polar-usage.service", () => ({ polarUsageService: { shouldBlockUsage: jest.fn() } }));
jest.mock("@/lib/api-key-rate-limiter", () => ({
  apiKeyRateLimiter: { checkAndIncrement: jest.fn(async () => ({ allowed: true })) },
  parseRateLimitConfig: jest.fn(),
  createRateLimitHeaders: jest.fn(),
}));
jest.mock("@/lib/location-registry", () => ({
  assertProjectSupportsBrowser: jest.fn(),
  resolveProjectK6Location: jest.fn(),
  LocationWorkloadUnavailableError: class extends Error {},
}));

import { addJobToQueue } from "@/lib/queue";
import { hashApiKey } from "@/lib/security/api-key-hash";
import { POST } from "./route";

const name = `trigger_keys_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../../../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 4, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

beforeEach(() => jest.clearAllMocks());

/** A one-test job of a new organization, owned by an editor of its project. */
async function seedJob() {
  const [owner] = await mockDatabase.insert(schema.user).values({ name: "Owner", email: `${randomUUID()}@example.test` }).returning();
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  await mockDatabase.insert(schema.member).values({ organizationId: org.id, userId: owner.id, role: "project_editor", createdAt: new Date() });
  await mockDatabase.insert(schema.projectMembers).values({ projectId: project.id, userId: owner.id, role: "project_editor" });
  const owned = { organizationId: org.id, projectId: project.id };
  const [test] = await mockDatabase.insert(schema.tests).values({ ...owned, title: "T", type: "browser", script: "test('t', () => {})" }).returning();
  const [job] = await mockDatabase.insert(schema.jobs).values({ ...owned, name: "J" }).returning();
  await mockDatabase.insert(schema.jobTests).values({ jobId: job.id, testId: test.id });
  return { jobId: job.id, ownerId: owner.id, orgId: org.id, projectId: project.id };
}

async function seedKey(job: { jobId: string; ownerId: string }, overrides: Partial<typeof schema.apikey.$inferInsert> = {}) {
  const key = `sck_trigger_${randomUUID().replaceAll("-", "")}`;
  const now = new Date();
  await mockDatabase.insert(schema.apikey).values({ name: "CI", key: hashApiKey(key), referenceId: job.ownerId, jobId: job.jobId, createdAt: now, updatedAt: now, ...overrides });
  return key;
}

const trigger = (jobId: string, key: string) =>
  POST(
    new NextRequest(`http://localhost/api/jobs/${jobId}/trigger`, { method: "POST", headers: { authorization: `Bearer ${key}` } }),
    { params: Promise.resolve({ id: jobId }) },
  );

async function expectNoRun(jobId: string) {
  expect(await mockDatabase.select().from(schema.runs).where(eq(schema.runs.jobId, jobId))).toEqual([]);
  expect(addJobToQueue).not.toHaveBeenCalled();
}

const fromNow = (seconds: number) => new Date(Date.now() + seconds * 1000);

it("starts the job for its own key that has not expired yet", async () => {
  const job = await seedJob();
  const response = await trigger(job.jobId, await seedKey(job, { expiresAt: fromNow(60) }));
  expect(response.status).toBe(200);
  const runs = await mockDatabase.select().from(schema.runs).where(eq(schema.runs.jobId, job.jobId));
  expect(runs).toEqual([expect.objectContaining({ status: "queued", trigger: "remote", triggeredByUserId: job.ownerId })]);
  expect(addJobToQueue).toHaveBeenCalledTimes(1);
});

it("shows the job as running while its run waits for a free slot", async () => {
  const job = await seedJob();
  await mockDatabase.update(schema.jobs).set({ status: "passed" }).where(eq(schema.jobs.id, job.jobId));
  expect((await trigger(job.jobId, await seedKey(job))).status).toBe(200);
  const [row] = await mockDatabase.select({ status: schema.jobs.status }).from(schema.jobs).where(eq(schema.jobs.id, job.jobId));
  expect(row.status).toBe("running");
});

it("shows the job as failed, not as its earlier result, when its run could not be queued", async () => {
  const job = await seedJob();
  await mockDatabase.update(schema.jobs).set({ status: "passed" }).where(eq(schema.jobs.id, job.jobId));
  jest.mocked(addJobToQueue).mockRejectedValueOnce(new Error("queue down"));
  expect((await trigger(job.jobId, await seedKey(job))).status).toBe(500);
  const [row] = await mockDatabase.select({ status: schema.jobs.status }).from(schema.jobs).where(eq(schema.jobs.id, job.jobId));
  expect(row.status).toBe("failed");
});

type Job = Awaited<ReturnType<typeof seedJob>>;
it.each([
  ["an expired key", (job: Job) => seedKey(job, { expiresAt: fromNow(-60) })],
  ["a disabled key", (job: Job) => seedKey(job, { enabled: false })],
  ["a key of another organization's job", async () => seedKey(await seedJob())],
  ["the owner's key of another job in the same project", async (job: Job) => {
    const [other] = await mockDatabase.insert(schema.jobs).values({ organizationId: job.orgId, projectId: job.projectId, name: "Other" }).returning();
    return seedKey({ ...job, jobId: other.id });
  }],
  ["an unknown key", async () => `sck_trigger_${randomUUID().replaceAll("-", "")}`],
])("answers 401 to %s and starts nothing", async (_name, makeKey) => {
  const job = await seedJob();
  await seedKey(job); // the job also has a working key of its own
  const response = await trigger(job.jobId, await makeKey(job));
  expect(response.status).toBe(401);
  await expectNoRun(job.jobId);
});

it("answers 403 to a key whose owner left the organization and starts nothing", async () => {
  const job = await seedJob();
  const key = await seedKey(job);
  await mockDatabase.delete(schema.member).where(eq(schema.member.userId, job.ownerId));
  const response = await trigger(job.jobId, key);
  expect(response.status).toBe(403);
  await expectNoRun(job.jobId);
});
