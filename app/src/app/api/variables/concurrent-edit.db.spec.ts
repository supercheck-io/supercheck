/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). Real migrations, real row locks and real encryption.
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
let mockProjectId: string;
let mockUserId: string;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: async () => ({ userId: mockUserId, organizationId: "org", isCliAuth: true, project: { id: mockProjectId } }),
  requireUserAuthContext: async () => ({ userId: mockUserId, isCliAuth: true }),
  isAuthError: () => false,
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true, resolveProjectPermissionContext: async () => ({ organizationId: "org" }) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
import { logAuditEvent } from "@/lib/audit-logger";
import { decryptValue } from "@/lib/encryption";
import { PUT as projectUpdate } from "@/app/api/projects/[id]/variables/[variableId]/route";
import { PUT as cliUpdate } from "./[id]/route";

const name = `variable_edit_${randomUUID().replaceAll("-", "")}`;
const previousKey = process.env.SECRET_ENCRYPTION_KEY;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let variableId: string;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  process.env.SECRET_ENCRYPTION_KEY = "test-only-key-for-concurrent-variable-edits";
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot, env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" }, timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Team", createdAt: new Date() }).returning();
  mockProjectId = (await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "Project" }).returning())[0].id;
  mockUserId = (await mockDatabase.insert(schema.user).values({ name: "Editor", email: "editor@example.com" }).returning())[0].id;
}, 100000);

afterAll(async () => {
  if (previousKey === undefined) delete process.env.SECRET_ENCRYPTION_KEY;
  else process.env.SECRET_ENCRYPTION_KEY = previousKey;
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

beforeEach(async () => {
  jest.clearAllMocks();
  await mockDatabase.delete(schema.projectVariables);
  const [row] = await mockDatabase.insert(schema.projectVariables).values({ projectId: mockProjectId, key: "TOKEN", value: "old-value", isSecret: false, type: "variable", createdByUserId: mockUserId }).returning();
  variableId = row.id;
});

const routes = {
  cli: (request: NextRequest) => cliUpdate(request, { params: Promise.resolve({ id: variableId }) }),
  project: (request: NextRequest) => projectUpdate(request, { params: Promise.resolve({ id: mockProjectId, variableId }) }),
};
const stored = async () => (await mockDatabase.select().from(schema.projectVariables).where(eq(schema.projectVariables.id, variableId)))[0];

/** Until this many connections of this database wait for a lock. */
async function waitForLockWaits(count: number) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const [{ waiting }] = await client<{ waiting: number }[]>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (waiting >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Fewer than ${count} edits waited for the variable`);
}

/** Sends the edits at once: the row is held until all of them wait for it, and they then run in the order given. */
async function editAtOnce(route: keyof typeof routes, bodies: object[]) {
  const edits: Promise<Response>[] = [];
  await mockDatabase.transaction(async (tx) => {
    await tx.select().from(schema.projectVariables).where(eq(schema.projectVariables.id, variableId)).for("update");
    for (const body of bodies) {
      edits.push(routes[route](new NextRequest("http://localhost/variable", { method: "PUT", body: JSON.stringify(body) })));
      await waitForLockWaits(edits.length);
    }
  });
  return Promise.all(edits);
}

describe.each(["cli", "project"] as const)("two edits at once through the %s route", (route) => {
  it.each([
    ["marked secret first", [{ isSecret: true }, { value: "new-value" }]],
    ["value changed first", [{ value: "new-value" }, { isSecret: true }]],
  ])("keep the new value, encrypted: %s", async (_order, bodies) => {
    const responses = await editAtOnce(route, bodies);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);

    const row = await stored();
    expect(row).toMatchObject({ isSecret: true, type: "secret", value: "[ENCRYPTED]" });
    expect(decryptValue(row.encryptedValue ?? "", mockProjectId)).toBe("new-value");
    expect(await responses[1].text()).not.toContain("new-value");
  });

  it("refuse to make a secret plain without a value, also when it became a secret a moment ago", async () => {
    const responses = await editAtOnce(route, [{ isSecret: true }, { isSecret: false }]);
    expect(responses.map((response) => response.status)).toEqual([200, 400]);
    const row = await stored();
    expect(row).toMatchObject({ isSecret: true, type: "secret", value: "[ENCRYPTED]" });
    expect(decryptValue(row.encryptedValue ?? "", mockProjectId)).toBe("old-value");
  });

  it("refuse to rename a secret that a monitor uses, also when it became a secret a moment ago", async () => {
    const [{ organizationId }] = await mockDatabase.select().from(schema.projects);
    await mockDatabase.insert(schema.monitors).values({ organizationId, projectId: mockProjectId, name: "Chat", type: "http_request", target: "https://example.com", config: { auth: { type: "bearer", secretKey: "TOKEN" } } });
    try {
      const responses = await editAtOnce(route, [{ isSecret: true }, { key: "RENAMED" }]);
      expect(responses.map((response) => response.status)).toEqual([200, 409]);
      expect((await stored()).key).toBe("TOKEN");
    } finally {
      await mockDatabase.delete(schema.monitors);
    }
  });

  it("keep both changes when they touch different fields", async () => {
    await editAtOnce(route, [{ description: "Used by checkout" }, { value: "new-value" }]);
    expect(await stored()).toMatchObject({ description: "Used by checkout", value: "new-value", isSecret: false });
  });

  it("record the state that each edit replaced", async () => {
    await editAtOnce(route, [{ key: "SECOND" }, { key: "THIRD" }]);
    expect(jest.mocked(logAuditEvent).mock.calls.map(([event]) => event.metadata)).toEqual([
      expect.objectContaining({ key: "SECOND", previousKey: "TOKEN" }),
      expect.objectContaining({ key: "THIRD", previousKey: "SECOND" }),
    ]);
  });
});

describe.each(["cli", "project"] as const)("edits that the %s route refuses on the stored row", (route) => {
  const edit = async (body: object) => (await routes[route](new NextRequest("http://localhost/variable", { method: "PUT", body: JSON.stringify(body) }))).status;

  it("refuses a name that another variable has", async () => {
    await mockDatabase.insert(schema.projectVariables).values({ projectId: mockProjectId, key: "TAKEN", value: "x", createdByUserId: mockUserId });
    expect(await edit({ key: "TAKEN" })).toBe(route === "cli" ? 409 : 400);
    expect((await stored()).key).toBe("TOKEN");
  });

  it.each([
    ["a JSON edit of a file", { type: "file" as const, value: "" }, { description: "new" }],
    ["marking an empty variable as secret", { value: "" }, { isSecret: true }],
  ])("refuses %s", async (_case, row, body) => {
    await mockDatabase.update(schema.projectVariables).set(row).where(eq(schema.projectVariables.id, variableId));
    const before = await stored();
    expect(await edit(body)).toBe(400);
    expect(await stored()).toEqual(before);
  });
});
