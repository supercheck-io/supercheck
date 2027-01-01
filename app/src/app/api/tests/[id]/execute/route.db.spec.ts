/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`).
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { NextRequest } from "next/server";
import postgres from "postgres";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
let mockContext: Record<string, unknown>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: async () => mockContext,
  isAuthError: () => false,
  authErrorStatus: () => 401,
}));
jest.mock("@/lib/execution/execution-policy", () => ({
  getExecutionPolicy: async () => ({ tier: "free" }),
  ExecutionWorkloadError: class extends Error {},
}));
jest.mock("@/lib/services/subscription-service", () => ({ SubscriptionAccessDeniedError: class extends Error {} }));
jest.mock("@/lib/services/polar-usage.service", () => ({ polarUsageService: { shouldBlockUsage: jest.fn() } }));
jest.mock("@/lib/execution-rate-limiter", () => ({ checkExecutionRateLimit: async () => ({ allowed: true }) }));
jest.mock("@/lib/location-registry", () => ({
  assertProjectSupportsBrowser: async () => undefined,
  LocationWorkloadUnavailableError: class extends Error {},
  resolveProjectK6Location: async () => "global",
}));
jest.mock("@/lib/variable-resolver", () => ({ resolveProjectVariables: async () => ({ variables: {}, secrets: {}, files: [] }) }));
jest.mock("@/lib/k6-validator", () => ({ validateK6Script: () => ({ valid: true, errors: [], warnings: [] }) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: async () => undefined }));
const mockQueue = jest.fn();
jest.mock("@/lib/queue", () => ({
  addTestToQueue: (...args: unknown[]) => mockQueue(...args),
  addK6TestToQueue: (...args: unknown[]) => mockQueue(...args),
}));

import { POST } from "./route";

const name = `execute_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const testIds: Record<"browser" | "performance", string> = { browser: "", performance: "" };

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
    timeout: 90_000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "Project" }).returning();
  const [user] = await mockDatabase.insert(schema.user)
    .values({ name: "Editor", email: "editor@example.test", emailVerified: true, createdAt: new Date(), updatedAt: new Date() }).returning();
  for (const type of ["browser", "performance"] as const) {
    const [test] = await mockDatabase.insert(schema.tests)
      .values({ organizationId: org.id, projectId: project.id, title: type, type, script: "code" }).returning();
    testIds[type] = test.id;
  }
  mockContext = {
    userId: user.id, organizationId: org.id, orgPendingDeletion: false, isCliAuth: true,
    project: { id: project.id, name: "Project", userRole: "project_editor" },
  };
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

const execute = async (type: "browser" | "performance") => {
  const response = await POST(
    new NextRequest(`http://localhost/api/tests/${testIds[type]}/execute`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } }),
    { params: Promise.resolve({ id: testIds[type] }) },
  );
  expect(response.status).toBe(200);
  const { runId } = (await response.json()) as { runId: string };
  const [run] = await mockDatabase.select({ status: schema.runs.status }).from(schema.runs).where(eq(schema.runs.id, runId));
  return run.status;
};

describe("POST /api/tests/[id]/execute and a worker that is faster than the response", () => {
  it.each(["browser", "performance"] as const)("keeps a %s run running when it started before the queue answered", async (type) => {
    mockQueue.mockImplementation(async ({ runId }: { runId: string }) => {
      await mockDatabase.update(schema.runs).set({ status: "running" }).where(eq(schema.runs.id, runId));
      return { runId, status: "queued", position: 1 };
    });
    expect(await execute(type)).toBe("running");
  });

  it("keeps a run that already finished", async () => {
    mockQueue.mockImplementation(async ({ runId }: { runId: string }) => {
      await mockDatabase.update(schema.runs).set({ status: "passed" }).where(eq(schema.runs.id, runId));
      return { runId, status: "running" };
    });
    expect(await execute("browser")).toBe("passed");
  });

  it.each(["queued", "running"] as const)("stores %s for a run the worker has not touched", async (status) => {
    mockQueue.mockImplementation(async ({ runId }: { runId: string }) => ({ runId, status }));
    expect(await execute("browser")).toBe(status);
  });
});
