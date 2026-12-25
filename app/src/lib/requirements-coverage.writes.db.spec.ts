/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). Real migrations and Postgres: the writes that change what covers a requirement.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
let mockContext: { userId: string; organizationId: string; orgPendingDeletion: boolean; project: { id: string; name: string; userRole: string } };
const mockTrigger = jest.fn();
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/project-context", () => ({ PROJECT_MISMATCH_MESSAGE: "Project changed", requireProjectContext: async () => mockContext }));
jest.mock("@/lib/auth-context", () => ({ requireAuthContext: async () => mockContext, isAuthError: () => false, authErrorStatus: () => 401 }));
jest.mock("@/lib/security/same-origin", () => ({ requireSessionSameOrigin: () => null }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));
jest.mock("@/lib/services/subscription-service", () => ({
  SubscriptionAccessDeniedError: class extends Error {},
  subscriptionService: { blockUntilSubscribed: jest.fn(), requireValidPolarCustomer: jest.fn() },
}));
jest.mock("@/lib/job-scheduler", () => ({ scheduleJob: jest.fn(), deleteScheduledJob: jest.fn() }));
jest.mock("@/lib/monitor-scheduler", () => ({ deleteScheduledMonitor: jest.fn() }));
jest.mock("@/lib/cancellation-service", () => ({ RUN_CANCELLATION_MARKER: "Cancellation requested by user", setCancellationSignal: jest.fn() }));
jest.mock("@/lib/deletion/queue", () => ({ triggerDeletion: (...args: unknown[]) => mockTrigger(...args) }));

import { deleteTest } from "@/actions/delete-test";
import { saveTest } from "@/actions/save-test";
import { DELETE } from "@/app/api/tests/[id]/route";
import { requestJobDeletion } from "@/lib/deletion/request";
import { updateJob } from "@/lib/server-actions/update-job";
import { updateCoverageSnapshot } from "@/lib/requirements-internal";

const name = `coverage_writes_${randomUUID().replaceAll("-", "")}`;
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
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 4, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
  const [organization] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: organization.id, name: "P" }).returning();
  mockContext = { userId: randomUUID(), organizationId: organization.id, orgPendingDeletion: false, project: { id: project.id, name: "P", userRole: "project_admin" } };
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

beforeEach(() => mockTrigger.mockReset().mockResolvedValue(undefined));

const owned = () => ({ organizationId: mockContext.organizationId, projectId: mockContext.project.id });

async function seedTest() {
  const [test] = await mockDatabase.insert(schema.tests).values({ ...owned(), title: `T ${randomUUID()}`, type: "browser" }).returning();
  return test.id;
}
/** A job of these tests with one finished run that recorded their outcomes. */
async function seedJob(outcomes: Record<string, "passed" | "failed">) {
  const [job] = await mockDatabase.insert(schema.jobs).values({ ...owned(), name: `J ${randomUUID()}` }).returning();
  await mockDatabase.insert(schema.jobTests).values(Object.keys(outcomes).map((testId, orderPosition) => ({ jobId: job.id, testId, orderPosition })));
  await mockDatabase.insert(schema.runs).values({
    jobId: job.id, projectId: mockContext.project.id, trigger: "manual", completedAt: new Date(),
    status: Object.values(outcomes).includes("failed") ? "failed" : "passed", metadata: { testStatuses: outcomes },
  } as never);
  return job;
}
async function seedRequirement(testIds: string[]) {
  const [requirement] = await mockDatabase.insert(schema.requirements).values({ ...owned(), title: `R ${randomUUID()}` }).returning();
  await mockDatabase.insert(schema.requirementCoverageSnapshots).values({ requirementId: requirement.id }).onConflictDoNothing();
  await mockDatabase.insert(schema.testRequirements).values(testIds.map((testId) => ({ testId, requirementId: requirement.id })));
  await updateCoverageSnapshot(requirement.id);
  return requirement.id;
}
async function coverage(requirementId: string) {
  const [row] = await mockDatabase.select().from(schema.requirementCoverageSnapshots).where(eq(schema.requirementCoverageSnapshots.requirementId, requirementId));
  return { status: row.status, linked: row.linkedTestCount, passed: row.passedTestCount, failed: row.failedTestCount };
}

describe.each([
  ["the deleteTest action", async (id: string) => expect(await deleteTest(id)).toMatchObject({ success: true })],
  ["DELETE /api/tests/[id]", async (id: string) => {
    const response = await DELETE(new Request(`http://app.test/api/tests/${id}`, { method: "DELETE" }) as never, { params: Promise.resolve({ id }) });
    expect(response.status).toBe(200);
  }],
])("%s", (_name, remove) => {
  it("recomputes the requirements the deleted test was linked to", async () => {
    const [failing, passing] = [await seedTest(), await seedTest()];
    await seedJob({ [passing]: "passed" });
    const job = await seedJob({ [failing]: "failed" });
    const both = await seedRequirement([failing, passing]);
    const only = await seedRequirement([failing]);
    expect(await coverage(both)).toEqual({ status: "failing", linked: 2, passed: 1, failed: 1 });
    await mockDatabase.delete(schema.jobTests).where(eq(schema.jobTests.jobId, job.id)); // a test still in a job cannot be deleted

    await remove(failing);

    expect(await coverage(both)).toEqual({ status: "covered", linked: 1, passed: 1, failed: 0 });
    expect(await coverage(only)).toEqual({ status: "missing", linked: 0, passed: 0, failed: 0 });
  });
});

it("recomputes coverage when a job is deleted, before the purge can remove the job's tests", async () => {
  const test = await seedTest();
  const job = await seedJob({ [test]: "failed" });
  const requirement = await seedRequirement([test]);
  expect(await coverage(requirement)).toMatchObject({ status: "failing" });
  mockTrigger.mockImplementation(() => mockDatabase.delete(schema.jobTests).where(eq(schema.jobTests.jobId, job.id)));

  await requestJobDeletion({ id: job.id, projectId: mockContext.project.id, organizationId: mockContext.organizationId, userId: mockContext.userId });

  expect(mockTrigger).toHaveBeenCalledTimes(1);
  expect(await coverage(requirement)).toEqual({ status: "missing", linked: 1, passed: 0, failed: 0 });
});

it("recomputes the requirements of the tests a job edit removed and added", async () => {
  const [removed, kept, added] = [await seedTest(), await seedTest(), await seedTest()];
  const job = await seedJob({ [removed]: "failed", [kept]: "passed", [added]: "passed" });
  await mockDatabase.delete(schema.jobTests).where(eq(schema.jobTests.testId, added)); // it ran in this job before, and is not in it now
  const [ofRemoved, ofAdded] = [await seedRequirement([removed]), await seedRequirement([added])];
  expect([await coverage(ofRemoved), await coverage(ofAdded)]).toMatchObject([{ status: "failing" }, { status: "missing" }]);

  expect(await updateJob({ jobId: job.id, name: job.name, description: "", tests: [{ id: kept }, { id: added }] })).toMatchObject({ success: true });

  expect(await coverage(ofRemoved)).toEqual({ status: "missing", linked: 1, passed: 0, failed: 0 });
  expect(await coverage(ofAdded)).toEqual({ status: "covered", linked: 1, passed: 1, failed: 0 });
});

it.each(["another project", "another organization"])("refuses a job edit that adds a test of %s and keeps the job's tests", async (owner) => {
  const kept = await seedTest();
  const job = await seedJob({ [kept]: "passed" });
  const organizationId = owner === "another project" ? mockContext.organizationId
    : (await mockDatabase.insert(schema.organization).values({ name: "Other", createdAt: new Date() }).returning())[0].id;
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId, name: `Elsewhere ${randomUUID()}` }).returning();
  const [foreign] = await mockDatabase.insert(schema.tests).values({ organizationId, projectId: project.id, title: "Foreign", type: "browser" }).returning();

  expect(await updateJob({ jobId: job.id, name: `Renamed ${randomUUID()}`, description: "", tests: [{ id: kept }, { id: foreign.id }] })).toMatchObject({ success: false });

  expect(await mockDatabase.select({ testId: schema.jobTests.testId }).from(schema.jobTests).where(eq(schema.jobTests.jobId, job.id))).toEqual([{ testId: kept }]);
  expect(await mockDatabase.select({ name: schema.jobs.name }).from(schema.jobs).where(eq(schema.jobs.id, job.id))).toEqual([{ name: job.name }]);
});

it("leaves no test behind when linking a new test to its requirement fails, so a retry works", async () => {
  const requirement = await seedRequirement([await seedTest()]);
  const [user] = await mockDatabase.insert(schema.user).values({ name: "U", email: `${randomUUID()}@example.test`, createdAt: new Date(), updatedAt: new Date() }).returning();
  mockContext.userId = user.id;
  const title = `New ${randomUUID()}`;
  const save = () => saveTest({ title, type: "browser", priority: "medium", script: "", requirementId: requirement } as never);
  await client.unsafe(`
    CREATE FUNCTION refuse_link() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'link refused'; END $$;
    CREATE TRIGGER refuse_link BEFORE INSERT ON test_requirements FOR EACH ROW EXECUTE FUNCTION refuse_link();`);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    expect(await save()).toEqual({ id: "", success: false, error: "Failed to save test" });
  } finally {
    await client.unsafe(`DROP TRIGGER refuse_link ON test_requirements`);
  }
  expect(await mockDatabase.select().from(schema.tests).where(eq(schema.tests.title, title))).toEqual([]);

  expect(await save()).toMatchObject({ success: true });
  expect(await coverage(requirement)).toMatchObject({ linked: 2 });
});
