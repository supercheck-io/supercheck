/** @jest-environment node */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { NextRequest } from "next/server";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
jest.mock("@/lib/deletion/org-state");
const mockAuth = jest.fn();
jest.mock("../auth", () => ({ authenticatePrivateAgent: () => mockAuth(), unauthorized: jest.fn() }));

import { POST } from "./route";

const execFileAsync = promisify(execFile);
const name = `agent_lease_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let agent: typeof schema.privateAgents.$inferSelect;
let connector: typeof schema.externalConnectors.$inferSelect;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../../../../..");
  await execFileAsync(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

beforeEach(async () => {
  jest.requireMock("@/lib/deletion/org-state").isOrgPendingDeletion.mockReset().mockResolvedValue(false);
  await client`TRUNCATE organization, "user" CASCADE`;
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  [agent] = await mockDatabase
    .insert(schema.privateAgents)
    .values({ organizationId: org.id, name: "edge", status: "connected", supportsSreConnectors: true })
    .returning();
  const [credential] = await mockDatabase
    .insert(schema.privateAgentCredentials)
    .values({ privateAgentId: agent.id, organizationId: org.id, keyId: randomUUID(), secretHash: "hash" })
    .returning();
  [connector] = await mockDatabase
    .insert(schema.externalConnectors)
    .values({ organizationId: org.id, projectId: project.id, name: "Prom", type: "prometheus", privateAgentId: agent.id })
    .returning();
  mockAuth.mockResolvedValue({ agent, credential });
});

const queueJob = async (filters?: Record<string, unknown>) =>
  (await mockDatabase
    .insert(schema.privateAgentJobs)
    .values({
      organizationId: agent.organizationId,
      projectId: connector.projectId!,
      privateAgentId: agent.id,
      connectorId: connector.id,
      jobClass: "sre_connector_query",
      authorizedBy: "agent",
      jobSpec: { connectorType: "prometheus", budget: { maxRows: 5, maxBytes: 1000, maxSeconds: 10, maxCost: 0 }, ...(filters && { filters }) },
      jobSpecHash: "a".repeat(64),
      policyDecisionHash: "b".repeat(64),
      idempotencyKey: randomUUID(),
    })
    .returning())[0];
const stored = async (id: string) => (await mockDatabase.select().from(schema.privateAgentJobs).where(eq(schema.privateAgentJobs.id, id)))[0];
const lease = (waitMs = 0, signal?: AbortSignal) =>
  POST(new NextRequest("http://localhost/api/private-agents/jobs/lease", { method: "POST", body: JSON.stringify({ waitMs }), signal }));

it("holds a lease only as long as the query can take, so a lost agent does not block it for minutes", async () => {
  const { id } = await queueJob();
  expect((await (await lease()).json()).job.id).toBe(id);
  const job = await stored(id);
  const seconds = (job.leaseExpiresAt!.getTime() - job.startedAt!.getTime()) / 1000;
  expect(seconds).toBeGreaterThanOrEqual(60);
  expect(seconds).toBeLessThanOrEqual(90);
});

it("does not run an MCP tool a second time when the agent was lost, unless the call was limited to read-only tools", async () => {
  const lost = { status: "leased" as const, leaseTokenHash: "old", startedAt: new Date(0), leaseExpiresAt: new Date(0) };
  const manual = await queueJob({ mcp: { kind: "call_tool", tool: "restart", arguments: {} } });
  await mockDatabase.update(schema.privateAgentJobs).set(lost);
  expect(await (await lease()).json()).toEqual({ job: null });
  expect(await stored(manual.id)).toMatchObject({ status: "failed", errorCode: "mcp_result_unknown", completedAt: expect.any(Date) });

  for (const filters of [{ mcp: { kind: "call_tool", tool: "get", arguments: {}, automatic: true } }, { mcp: { kind: "list_tools" } }]) {
    const { id } = await queueJob(filters);
    await mockDatabase.update(schema.privateAgentJobs).set(lost).where(eq(schema.privateAgentJobs.id, id));
    expect((await (await lease()).json()).job.id).toBe(id);
  }
});

it("hands no job to a poll whose agent has gone", async () => {
  const gone = new AbortController();
  const poll = lease(4_000, gone.signal);
  await new Promise((resolve) => setTimeout(resolve, 200));
  gone.abort();
  const { id } = await queueJob();
  expect(await (await poll).json()).toEqual({ job: null });
  expect((await stored(id)).status).toBe("queued");
  // The dead connection is no sign of life.
  const [row] = await mockDatabase.select().from(schema.privateAgents).where(eq(schema.privateAgents.id, agent.id));
  expect(row.lastHeartbeatAt).toBeNull();
});

it("puts a job back when the agent goes away while it is being leased", async () => {
  const { id } = await queueJob();
  const gone = new AbortController();
  jest.requireMock("@/lib/deletion/org-state").isOrgPendingDeletion.mockImplementation(async () => {
    gone.abort();
    return false;
  });
  expect(await (await lease(0, gone.signal)).json()).toEqual({ job: null });
  expect(await stored(id)).toMatchObject({ status: "queued", leaseTokenHash: null, leaseExpiresAt: null, startedAt: null });
});

it("fails a job whose stored credential cannot be decrypted, and leases the next one", async () => {
  const broken = await queueJob();
  await mockDatabase.insert(schema.externalConnectorCredentials).values({ connectorId: connector.id, credentialType: "api_key", encryptedCredential: "{}" });
  const response = await lease();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ job: null });
  expect(await stored(broken.id)).toMatchObject({ status: "failed", errorCode: "connector_credential_unreadable" });
  await mockDatabase.delete(schema.externalConnectorCredentials);
  const next = await queueJob();
  expect((await (await lease()).json()).job.id).toBe(next.id);
});

it("does not count the poll of a rotated credential as a heartbeat", async () => {
  await mockDatabase.update(schema.privateAgentCredentials).set({ revokedAt: new Date() });
  expect(await (await lease()).json()).toEqual({ job: null });
  const [row] = await mockDatabase.select().from(schema.privateAgents).where(eq(schema.privateAgents.id, agent.id));
  expect(row.lastHeartbeatAt).toBeNull();
});

it("does not fail a job that another poll took over and finished while this one was still reading the credential", async () => {
  const { id } = await queueJob();
  jest.spyOn(mockDatabase.query.externalConnectorCredentials, "findFirst").mockImplementationOnce((async () => {
    await mockDatabase.update(schema.privateAgentJobs).set({ status: "completed", leaseTokenHash: "newer" }).where(eq(schema.privateAgentJobs.id, id));
    return { expiresAt: new Date(0) };
  }) as never);
  expect(await (await lease()).json()).toEqual({ job: null });
  expect(await stored(id)).toMatchObject({ status: "completed", errorCode: null });

  const own = await queueJob();
  jest.spyOn(mockDatabase.query.externalConnectorCredentials, "findFirst").mockImplementationOnce((async () => ({ expiresAt: new Date(0) })) as never);
  await lease();
  expect(await stored(own.id)).toMatchObject({ status: "failed", errorCode: "connector_credential_expired" });
});
