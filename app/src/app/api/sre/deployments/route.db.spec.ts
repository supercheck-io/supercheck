/** @jest-environment node */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
type Ctx = { userId: string; organizationId: string; orgPendingDeletion: boolean; isCliAuth: boolean; cliTokenId?: string; project: { id: string; userRole: string } };
let mockContext: Ctx;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn(async () => mockContext),
  isAuthError: jest.fn(() => false),
  authErrorStatus: jest.fn(() => 401),
}));
// The real permission matrix decides; the session-bound impersonation lookup is stubbed (it boots Better Auth).
jest.mock("@/lib/rbac/middleware", () => {
  const { hasPermission } = jest.requireActual("@/lib/rbac/permissions");
  const { normalizeRole } = jest.requireActual("@/lib/rbac/role-normalizer");
  return {
    checkPermissionWithContext: (resource: string, action: string, c: Ctx) =>
      hasPermission({ userId: c.userId, role: normalizeRole(c.project.userRole), organizationId: c.organizationId, projectId: c.project.id, assignedProjectIds: [c.project.id], orgPendingDeletion: c.orgPendingDeletion }, resource, action),
    isImpersonatedSession: jest.fn(async () => false),
  };
});
const mockRateLimit = jest.fn();
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkSreDeploymentRateLimit: (...args: unknown[]) => mockRateLimit(...args) }));
const mockAudit = jest.fn();
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: (...args: unknown[]) => mockAudit(...args) }));

import { GET, POST } from "./route";

const execFileAsync = promisify(execFile);
const dbName = `deployments_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let orgId: string;
let projectId: string;
let siblingProjectId: string;
let otherOrgId: string;
let otherOrgProjectId: string;
let userId: string;
let serviceId: string;

const ctx = (role: string, overrides: Partial<Ctx> = {}): Ctx => ({
  userId, organizationId: orgId, orgPendingDeletion: false, isCliAuth: false, project: { id: projectId, userRole: role }, ...overrides,
});
const record = (body: unknown, headers: Record<string, string> = {}) =>
  POST(new NextRequest("https://app.test/api/sre/deployments", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } }));
const list = (query = "") => GET(new NextRequest(`https://app.test/api/sre/deployments${query}`));
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${dbName}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${dbName}`;
  const appRoot = path.resolve(__dirname, "../../../../..");
  await execFileAsync(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 10, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });

  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [other] = await mockDatabase.insert(schema.organization).values({ name: "Other", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  const [sibling] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P2" }).returning();
  const [foreign] = await mockDatabase.insert(schema.projects).values({ organizationId: other.id, name: "F" }).returning();
  const [user] = await mockDatabase.insert(schema.user).values({ name: "U", email: `${randomUUID()}@example.test` }).returning();
  [orgId, projectId, siblingProjectId, otherOrgId, otherOrgProjectId, userId] = [org.id, project.id, sibling.id, other.id, foreign.id, user.id];
  const [service] = await mockDatabase.insert(schema.sreServices).values({ organizationId: orgId, projectId, name: "checkout-api" }).returning();
  serviceId = service.id;
  // Same name in another project and another org: never matched from this project.
  await mockDatabase.insert(schema.sreServices).values([
    { organizationId: orgId, projectId: siblingProjectId, name: "billing" },
    { organizationId: otherOrgId, projectId: otherOrgProjectId, name: "checkout-api" },
  ]);
}, 120000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

beforeEach(() => {
  mockContext = ctx("project_editor");
  mockRateLimit.mockResolvedValue({ allowed: true });
  mockAudit.mockReset();
});

describe("POST /api/sre/deployments", () => {
  it("records a deploy for a service named in any case and audits it", async () => {
    const res = await record({ service: "Checkout-API", version: "v1.4.2", commitSha: "ABCDEF1234567", author: "ci-bot" }, { "user-agent": "supercheck-cli/1.0" });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.deployment).toMatchObject({ serviceId, status: "succeeded" });
    const [row] = await mockDatabase.select().from(schema.sreServiceDeployments).where(eq(schema.sreServiceDeployments.id, body.deployment.id));
    expect(row).toMatchObject({ projectId, environment: "production", version: "v1.4.2", commitSha: "abcdef1234567", deployedBy: "ci-bot", source: "api" });
    expect(row.finishedAt).not.toBeNull();
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "sre_deployment_recorded", metadata: expect.objectContaining({ via: "cli" }) }));
  });

  it("start, finish, then a retried start keeps the finished deploy", async () => {
    const sourceRef = `run-${randomUUID()}`;
    const startedAt = minutesAgo(10);
    const start = await record({ service: "checkout-api", status: "in_progress", sourceRef, deployedAt: startedAt });
    expect(start.status).toBe(201);
    const finish = await record({ service: "checkout-api", status: "succeeded", sourceRef, finishedAt: minutesAgo(2) });
    expect(finish.status).toBe(200);
    const retry = await record({ service: "checkout-api", status: "in_progress", sourceRef, deployedAt: startedAt });
    expect(retry.status).toBe(200);
    expect((await retry.json()).deployment.status).toBe("succeeded");
    const rows = await mockDatabase.select().from(schema.sreServiceDeployments).where(eq(schema.sreServiceDeployments.sourceRef, sourceRef));
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("succeeded");
    expect(rows[0].deployedAt.toISOString()).toBe(startedAt);
    expect(rows[0].finishedAt!.getTime()).toBeGreaterThanOrEqual(rows[0].deployedAt.getTime());
  });

  it("a final status can still change (succeeded, then rolled back)", async () => {
    const sourceRef = `run-${randomUUID()}`;
    await record({ service: "checkout-api", status: "succeeded", sourceRef });
    const rolledBack = await record({ service: "checkout-api", status: "rolled_back", sourceRef });
    expect((await rolledBack.json()).deployment.status).toBe("rolled_back");
  });

  it("keeps the same ref as separate deploys per environment", async () => {
    const sourceRef = `run-${randomUUID()}`;
    await record({ service: "checkout-api", environment: "production", status: "succeeded", sourceRef });
    await record({ service: "checkout-api", environment: "staging", status: "in_progress", sourceRef });
    await record({ service: "checkout-api", environment: "staging", status: "failed", sourceRef });
    const rows = await mockDatabase.select().from(schema.sreServiceDeployments).where(eq(schema.sreServiceDeployments.sourceRef, sourceRef));
    expect(rows.map((r) => [r.environment, r.status]).sort()).toEqual([["production", "succeeded"], ["staging", "failed"]]);
  });

  it("a finish call without environment continues the one in-progress deploy with that ref", async () => {
    const sourceRef = `run-${randomUUID()}`;
    await record({ service: "checkout-api", environment: "staging", status: "in_progress", sourceRef });
    const finish = await record({ service: "checkout-api", status: "succeeded", sourceRef });
    expect(finish.status).toBe(200);
    const rows = await mockDatabase.select().from(schema.sreServiceDeployments).where(eq(schema.sreServiceDeployments.sourceRef, sourceRef));
    expect(rows.map((r) => [r.environment, r.status])).toEqual([["staging", "succeeded"]]);
  });

  it("a start call without environment is production even when another environment has that ref in progress", async () => {
    const sourceRef = `run-${randomUUID()}`;
    await record({ service: "checkout-api", environment: "staging", status: "in_progress", sourceRef });
    await record({ service: "checkout-api", status: "in_progress", sourceRef });
    const rows = await mockDatabase.select().from(schema.sreServiceDeployments).where(eq(schema.sreServiceDeployments.sourceRef, sourceRef));
    expect(rows.map((r) => r.environment).sort()).toEqual(["production", "staging"]);
  });

  it("a finish call without environment is production when several deploys with that ref are in progress", async () => {
    const sourceRef = `run-${randomUUID()}`;
    await record({ service: "checkout-api", environment: "staging", status: "in_progress", sourceRef });
    await record({ service: "checkout-api", environment: "qa", status: "in_progress", sourceRef });
    await record({ service: "checkout-api", status: "succeeded", sourceRef });
    const rows = await mockDatabase.select().from(schema.sreServiceDeployments).where(eq(schema.sreServiceDeployments.sourceRef, sourceRef));
    expect(rows.map((r) => [r.environment, r.status]).sort()).toEqual([["production", "succeeded"], ["qa", "in_progress"], ["staging", "in_progress"]]);
  });

  it("never moves the finish earlier or the start before the recorded one on an out-of-order call", async () => {
    const sourceRef = `run-${randomUUID()}`;
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    await record({ service: "checkout-api", status: "in_progress", sourceRef, deployedAt: at(60) });
    await record({ service: "checkout-api", status: "succeeded", sourceRef, finishedAt: at(50) });
    await record({ service: "checkout-api", status: "succeeded", sourceRef, finishedAt: at(55) }); // stale retry
    await record({ service: "checkout-api", status: "succeeded", sourceRef, finishedAt: at(90) }); // skewed runner
    const [row] = await mockDatabase.select().from(schema.sreServiceDeployments).where(eq(schema.sreServiceDeployments.sourceRef, sourceRef));
    expect(Math.round((Date.now() - row.deployedAt.getTime()) / 60_000)).toBe(60);
    expect(Math.round((Date.now() - row.finishedAt!.getTime()) / 60_000)).toBe(50);
  });

  it("rejects line separators and bidi marks in CI text", async () => {
    expect((await record({ service: "checkout-api", version: "v1\u2028## injected" })).status).toBe(400);
    expect((await record({ service: "checkout-api", author: "dev\u200Fx" })).status).toBe(400);
  });

  it("keeps tabs and newlines in a commit message", async () => {
    expect((await record({ service: "checkout-api", commitMessage: "Fix\n\n- item\tone" })).status).toBe(201);
  });

  it("prefers the exact-case service when names differ only in case", async () => {
    const [upper] = await mockDatabase.insert(schema.sreServices).values({ organizationId: orgId, projectId, name: "Search" }).returning();
    const [lower] = await mockDatabase.insert(schema.sreServices).values({ organizationId: orgId, projectId, name: "search" }).returning();
    expect((await (await record({ service: "search" })).json()).deployment.serviceId).toBe(lower.id);
    expect((await (await record({ service: "Search" })).json()).deployment.serviceId).toBe(upper.id);
  });

  it.each([
    ["a service in another project", { service: "billing" }],
    ["an unknown service", { service: "nope" }],
  ])("answers 404 for %s", async (_name, body) => {
    expect((await record(body)).status).toBe(404);
  });

  it("never matches a service from another org", async () => {
    mockContext = ctx("project_editor", { organizationId: otherOrgId });
    // The project is this org's; the other org's same-named service must not be found through it.
    expect((await record({ service: "checkout-api" })).status).toBe(404);
  });

  it.each([
    ["a future time", { deployedAt: new Date(Date.now() + 60 * 60_000).toISOString() }],
    ["a time over 30 days ago", { deployedAt: new Date(Date.now() - 31 * 24 * 60 * 60_000).toISOString() }],
    ["a finish before the start", { deployedAt: minutesAgo(5), finishedAt: minutesAgo(10) }],
    ["a finish on an in-progress deploy", { status: "in_progress", finishedAt: minutesAgo(1) }],
    ["a bad commit SHA", { commitSha: "not-a-sha" }],
    ["a non-http URL", { url: "javascript:alert(1)" }],
    ["an unknown field", { extra: 1 }],
    ["credentials in the URL", { url: "https://user:glpat-secret@gitlab.example/p/-/pipelines/1" }],
    ["a URL with no host", { url: "https://" }],
    ["a terminal escape in the version", { version: "v1\u001b]8;;https://evil.example\u0007x" }],
    ["a bidi override in the author", { author: "dev\u202Eevil" }],
  ])("rejects %s", async (_name, extra) => {
    expect((await record({ service: "checkout-api", ...extra })).status).toBe(400);
  });

  it("rejects a NUL byte", async () => {
    expect((await record({ service: "checkout-api", commitMessage: "a\u0000b" })).status).toBe(400);
  });

  it("refuses a viewer", async () => {
    mockContext = ctx("project_viewer");
    expect((await record({ service: "checkout-api" })).status).toBe(403);
  });

  it("refuses a cross-origin browser request", async () => {
    expect((await record({ service: "checkout-api" }, { origin: "https://evil.example" })).status).toBe(403);
  });

  it("answers 429 when the caller is over the limit, keyed by the CLI token", async () => {
    mockContext = ctx("project_editor", { isCliAuth: true, cliTokenId: "token-1" });
    mockRateLimit.mockResolvedValue({ allowed: false, resetTime: Date.now() + 30_000 });
    const res = await record({ service: "checkout-api" });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBeTruthy();
    expect(mockRateLimit).toHaveBeenCalledWith("token-1");
  });
});

describe("GET /api/sre/deployments", () => {
  it("lists only this project's deploys, newest first, with filters", async () => {
    await mockDatabase.insert(schema.sreServiceDeployments).values({
      serviceId: (await mockDatabase.select().from(schema.sreServices).where(eq(schema.sreServices.projectId, siblingProjectId)))[0].id,
      projectId: siblingProjectId,
      deployedAt: new Date(),
      source: "api",
    });
    await record({ service: "checkout-api", environment: "staging", version: "s1" });
    const all = await (await list()).json();
    expect(all.deployments.length).toBeGreaterThan(0);
    // Nothing from the sibling project's "billing" service.
    expect(all.deployments.some((d: { serviceId: string }) => d.serviceId === serviceId)).toBe(true);
    expect(all.deployments.every((d: { serviceName: string }) => d.serviceName !== "billing")).toBe(true);
    const times = all.deployments.map((d: { deployedAt: string }) => new Date(d.deployedAt).getTime());
    expect([...times].sort((a, b) => b - a)).toEqual(times);
    const staging = await (await list("?environment=staging")).json();
    expect(staging.deployments.every((d: { environment: string }) => d.environment === "staging")).toBe(true);
    expect(staging.deployments[0].version).toBe("s1");
    expect((await (await list("?service=billing")).json()).deployments).toEqual([]);
  });

  it("rejects control characters in filters with 400", async () => {
    expect((await list("?service=%00")).status).toBe(400);
    expect((await list("?environment=%00")).status).toBe(400);
    expect((await list("?beforeId=" + randomUUID())).status).toBe(400);
  });

  it("pages with before and beforeId without skipping deploys recorded at the same time", async () => {
    const at = new Date(Date.now() - 3 * 60_000).toISOString();
    for (const version of ["t1", "t2", "t3"]) await record({ service: "checkout-api", environment: "tie", version, deployedAt: at, finishedAt: at });
    const first = await (await list("?environment=tie&limit=2")).json();
    const last = first.deployments[1];
    const second = await (await list(`?environment=tie&limit=2&before=${encodeURIComponent(last.deployedAt)}&beforeId=${last.id}`)).json();
    const versions = [...first.deployments, ...second.deployments].map((d: { version: string }) => d.version).sort();
    expect(versions).toEqual(["t1", "t2", "t3"]);
  });

  it("lets a viewer read and rejects bad filters", async () => {
    mockContext = ctx("project_viewer");
    expect((await list("?limit=5")).status).toBe(200);
    expect((await list("?limit=500")).status).toBe(400);
    expect((await list("?since=yesterday")).status).toBe(400);
  });
});
