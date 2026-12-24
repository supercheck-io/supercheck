import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("next/server", () => ({ after: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true, resolveProjectPermissionContext: jest.fn() }));
jest.mock("@/app/api/sre/_auth", () => ({ requireSreSubscription: async () => null }));
jest.mock("./context", () => ({ ...jest.requireActual("./context"), assertCanView: jest.fn() }));
jest.mock("./sre-tools", () => ({ ...jest.requireActual("./sre-tools"), registerSreTools: jest.fn() }));
jest.mock("@/lib/notification-providers/channel-health", () => ({ loadProviderHealth: jest.fn() }));
jest.mock("@/lib/notification-providers/crypto", () => ({ decryptNotificationProviderConfig: jest.fn() }));
jest.mock("@/lib/sre/service-health", () => ({ getServiceHealth: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerMcpTools } from "./tools";

type Runs = { isError?: boolean; structuredContent: { runs: { id: string }[]; nextCursor: string | null } };
const name = `mcp_tools_${randomUUID().replaceAll("-", "")}`;
const org = randomUUID(), project = randomUUID();
let admin: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let listRuns: (args: Record<string, unknown>) => Promise<Runs>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  admin = postgres(process.env.TEST_DATABASE_URL, { max: 1 });
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  const url = new URL(process.env.TEST_DATABASE_URL); url.pathname = `/${name}`;
  client = postgres(url.toString(), { max: 1 });
  mockDatabase = drizzle(client, { schema });
  // Only the columns list_runs reads.
  await client.unsafe(`CREATE TABLE projects (id uuid PRIMARY KEY, organization_id uuid NOT NULL);
    CREATE TABLE jobs (id uuid PRIMARY KEY, deleting_at timestamptz);
    CREATE TABLE runs (id uuid PRIMARY KEY, project_id uuid, job_id uuid, status text, trigger text, location text, duration_ms integer, started_at timestamptz, completed_at timestamptz, created_at timestamptz, error_details text, metadata jsonb)`);
  await client`INSERT INTO projects VALUES (${project}, ${org})`;
  const server = { registerTool: (tool: string, _config: unknown, handler: typeof listRuns) => { if (tool === "list_runs") listRuns = handler; } } as unknown as McpServer;
  registerMcpTools(server, { userId: "u", clientId: "c", organizationId: org, projectId: project, role: "project_viewer", orgPendingDeletion: false, scopes: ["mcp:read"] });
});
afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (admin) { await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); await admin.end({ timeout: 5 }); }
});

it("list_runs pages through every run once, newest first, even for runs created in the same millisecond", async () => {
  // Newest first: the last three differ only in microseconds.
  const created = ["2026-12-01T00:00:02Z", "2026-12-01T00:00:01.000900Z", "2026-12-01T00:00:01.000500Z", "2026-12-01T00:00:01.000100Z"];
  const ids = created.map(() => randomUUID());
  for (const [index, at] of created.entries()) await client`INSERT INTO runs (id, project_id, status, trigger, created_at) VALUES (${ids[index]}, ${project}, 'passed', 'manual', ${at}::text::timestamptz)`;

  const seen: string[] = [];
  let cursor: string | null | undefined;
  do {
    const page = await listRuns({ limit: 1, ...(cursor ? { cursor } : {}) });
    expect(page.isError).toBeFalsy();
    seen.push(...page.structuredContent.runs.map((run) => run.id));
    cursor = page.structuredContent.nextCursor;
  } while (cursor && seen.length < 10);
  expect(seen).toEqual(ids);
});
