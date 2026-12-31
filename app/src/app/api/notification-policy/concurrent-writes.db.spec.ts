/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). Real migrations and Postgres: two people read the policy, then both save it.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { NextRequest } from "next/server";
import postgres from "postgres";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
let mockContext: { userId: string; organizationId: string; isCliAuth: boolean; project: { id: string } };
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/auth-context", () => ({ requireAuthContext: async () => mockContext, isAuthError: () => false }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));

import { GET, PUT } from "./route";

const name = `policy_concurrent_${randomUUID().replaceAll("-", "")}`;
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
    timeout: 90_000,
  });
  client = postgres(target.toString(), { max: 4, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100_000);

beforeEach(async () => {
  const [organization] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: organization.id, name: "P" }).returning();
  mockContext = { userId: randomUUID(), organizationId: organization.id, isCliAuth: true, project: { id: project.id } };
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

const read = async () => (await (await GET()).json()) as { policy: Record<string, unknown>; updatedAt: string | null };
const save = async (body: object) => (await PUT(new NextRequest("http://app.test/api/notification-policy", { method: "PUT", body: JSON.stringify(body) }))).status;

it.each([["the first save of a project", false], ["a saved policy", true]])("of two overlapping changes to %s, one is saved and the other refused", async (_name, saved) => {
  if (saved) expect(await save({ ...(await read()).policy, renotifyUnackedMinutes: 10 })).toBe(200);
  const loaded = await read();
  expect(loaded.updatedAt).toEqual(saved ? expect.any(String) : null);
  const statuses = await Promise.all([
    save({ ...loaded.policy, renotifyUnackedMinutes: 15, expectedUpdatedAt: loaded.updatedAt }),
    save({ ...loaded.policy, emailServiceOwnersOnSev12: true, expectedUpdatedAt: loaded.updatedAt }),
  ]);
  expect([...statuses].sort()).toEqual([200, 409]);
  const first = await read();
  expect(first.policy).toEqual({ ...loaded.policy, ...(statuses[0] === 200 ? { renotifyUnackedMinutes: 15 } : { emailServiceOwnersOnSev12: true }) });
  // Read again, the refused change goes through and keeps the other one.
  const change = statuses[0] === 200 ? { emailServiceOwnersOnSev12: true } : { renotifyUnackedMinutes: 15 };
  expect(await save({ ...first.policy, ...change, expectedUpdatedAt: first.updatedAt })).toBe(200);
  expect((await read()).policy).toMatchObject({ renotifyUnackedMinutes: 15, emailServiceOwnersOnSev12: true });
});

it("saves without a version, as older CLIs send it, over a newer policy", async () => {
  const loaded = await read();
  expect(await save({ ...loaded.policy, renotifyUnackedMinutes: 10 })).toBe(200);
  expect(await save({ ...loaded.policy, renotifyUnackedMinutes: 20 })).toBe(200);
  expect((await read()).policy).toMatchObject({ renotifyUnackedMinutes: 20 });
});

it("says that the policy changed, not that the old escalation channel is off", async () => {
  const { organizationId, project } = mockContext;
  const [a, b] = await mockDatabase.insert(schema.notificationProviders).values(["A", "B"].map((name) => ({ organizationId, projectId: project.id, name, type: "email" as const, config: {} }))).returning();
  expect(await save({ ...(await read()).policy, escalateAfterMinutes: 15, escalateChannelId: a.id })).toBe(200);
  const loaded = await read();
  expect(await save({ ...loaded.policy, escalateChannelId: b.id })).toBe(200);
  await mockDatabase.update(schema.notificationProviders).set({ isEnabled: false }).where(eq(schema.notificationProviders.id, a.id));
  expect(await save({ ...loaded.policy, renotifyUnackedMinutes: 15, expectedUpdatedAt: loaded.updatedAt })).toBe(409);
});
