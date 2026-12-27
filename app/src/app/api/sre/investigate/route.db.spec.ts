/** @jest-environment node */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { drizzle } from "drizzle-orm/postgres-js";
import { NextRequest } from "next/server";
import postgres from "postgres";
import * as schema from "@/db/schema";
import type { AuthContext } from "@/lib/auth-context";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
jest.mock("@/lib/session", () => ({}));
const mockContexts: AuthContext[] = [];
jest.mock("@/lib/auth-context", () => ({ requireAuthContext: async () => mockContexts.shift(), isAuthError: () => false }));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkSreInvestigationRateLimit: async () => ({ allowed: true }) }));
let mockTokensUsed = "0";
jest.mock("@/lib/queue", () => ({ getRedisConnection: async () => ({ get: async () => mockTokensUsed }) }));
const mockAudit = jest.fn();
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: (...args: unknown[]) => mockAudit(...args) }));
// The AI part never runs: the work after the answer is only counted.
const mockAfter = jest.fn();
jest.mock("next/server", () => ({ ...jest.requireActual("next/server"), after: (task: unknown) => mockAfter(task) }));

import { getMobileIncident } from "@/lib/mobile/incident";
import { POST } from "./route";

const dbName = `investigate_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let organizationId: string;
let projectId: string;
let incidentId: string;
let maya: string;
let sam: string;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${dbName}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${dbName}`;
  const appRoot = path.resolve(__dirname, "../../../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90_000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100_000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

const selfHosted = process.env.SELF_HOSTED;
beforeEach(async () => {
  process.env.SELF_HOSTED = "true"; // No billing; its own spec covers it.
  jest.clearAllMocks();
  mockContexts.length = 0;
  mockTokensUsed = "0";
  await client`TRUNCATE organization, "user" CASCADE`;
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Shop", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "Storefront" }).returning();
  const [incident] = await mockDatabase.insert(schema.sreIncidents).values({ organizationId: org.id, projectId: project.id, incidentNumber: 1, title: "Down", severity: "sev1" }).returning();
  const people = await mockDatabase.insert(schema.user).values(["Maya", "Sam"].map((name) => ({ name, email: `${randomUUID()}@example.com` }))).returning();
  [organizationId, projectId, incidentId, maya, sam] = [org.id, project.id, incident.id, people[0].id, people[1].id];
});
afterAll(() => {
  if (selfHosted === undefined) delete process.env.SELF_HOSTED;
  else process.env.SELF_HOSTED = selfHosted;
});

const context = (userId: string, userRole = "project_editor", organization = organizationId, project = projectId) =>
  ({ userId, organizationId: organization, orgPendingDeletion: false, isCliAuth: false, project: { id: project, name: "p", organizationId: organization, isDefault: true, userRole } }) as AuthContext;
/** As the mobile app sends it. */
const start = (as: AuthContext) => {
  mockContexts.push(as);
  return POST(new NextRequest("http://localhost/api/sre/investigate", { method: "POST", body: JSON.stringify({ incidentId }) }));
};
const runs = () => mockDatabase.select().from(schema.sreInvestigationRuns);
const seen = async (as: AuthContext) => (await getMobileIncident(as, incidentId))?.investigation;

it("starts only one when two people start at the same moment, and both see it", async () => {
  const answers = await Promise.all([start(context(maya)), start(context(sam))]);

  expect(answers.map((answer) => answer.status).sort()).toEqual([202, 409]);
  const [run, ...others] = await runs();
  expect(others).toEqual([]);
  expect(run).toMatchObject({ status: "running", origin: "manual", promptInput: { liveConnectorsEnabled: false } });
  for (const person of [maya, sam]) expect(await seen(context(person))).toEqual({ id: run.id, status: "running", partial: false, errorCode: null });
  expect(mockAfter).toHaveBeenCalledTimes(1);
  expect(mockAudit).toHaveBeenCalledTimes(1);
});

it("starts nothing for a viewer, for another organization or once the daily allowance is used", async () => {
  expect((await start(context(maya, "project_viewer"))).status).toBe(403);

  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Other", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "Other" }).returning();
  expect((await start(context(sam, "org_owner", org.id, project.id))).status).toBe(404);

  mockTokensUsed = "999999999";
  const refused = await start(context(maya));
  expect(refused.status).toBe(429);
  expect(await refused.json()).toMatchObject({ code: "daily_ai_limit" });

  expect(await runs()).toEqual([]);
  expect(mockAfter).not.toHaveBeenCalled();
});

it("shows a failed one and lets it be tried again", async () => {
  await start(context(maya));
  await mockDatabase.update(schema.sreInvestigationRuns).set({ status: "failed", completedAt: new Date(), agentStateSnapshot: { errorCode: "provider_error" } });
  expect(await seen(context(sam))).toMatchObject({ status: "failed", errorCode: "provider_error" });

  expect((await start(context(sam))).status).toBe(202);
  expect(await seen(context(maya))).toMatchObject({ status: "running" });
});

it("does not show one that died as running, nor one from before the incident was reopened", async () => {
  await start(context(maya));
  await mockDatabase.update(schema.sreInvestigationRuns).set({ startedAt: new Date(Date.now() - 10 * 60_000) });
  expect(await seen(context(maya))).toMatchObject({ status: "failed", errorCode: "stale_run" });

  await mockDatabase.update(schema.sreIncidents).set({ reopenedAt: new Date(Date.now() + 60_000) });
  expect(await seen(context(maya))).toBeNull();
});

it("does not take a running triage for an investigation", async () => {
  await mockDatabase.insert(schema.sreInvestigationRuns).values({ organizationId, projectId, incidentId, agentType: "triage", status: "running", modelId: "m" });
  expect(await seen(context(maya))).toBeNull();
});
