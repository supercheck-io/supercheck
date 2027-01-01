/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`).
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq, inArray } from "drizzle-orm";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));

const mockAuth = jest.fn();
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: () => mockAuth(),
  isAuthError: () => false,
  authErrorStatus: () => 401,
}));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));

import { DELETE as selfRevoke } from "@/app/api/cli-tokens/current/route";
import { DELETE as adminRevoke } from "@/app/api/cli-tokens/[id]/route";
import { NextRequest } from "next/server";
import { descendantKeyIds, issueCliApiKey, issueCliApiKeyAtomically, lockKeyTree } from "./cli-key-service";

const execFileAsync = promisify(execFile);
const dbName = `cli_key_tree_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${dbName}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${dbName}`;
  const appRoot = path.resolve(__dirname, "../../..");
  await execFileAsync(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

it("finds every key minted, directly or through other minted keys, and nothing else", async () => {
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  const [owner] = await mockDatabase.insert(schema.user).values({ name: "O", email: `${randomUUID()}@example.com` }).returning();
  await mockDatabase.insert(schema.member).values({ userId: owner.id, organizationId: org.id, role: "project_viewer", createdAt: new Date() });
  const mint = async (name: string, parentKeyId?: string) => {
    const issued = await issueCliApiKeyAtomically({ userId: owner.id, organizationId: org.id, projectId: project.id, name, parentKeyId });
    if (!issued.ok) throw new Error(issued.reason);
    return issued.key.id;
  };
  const root = await mint("root");
  const child = await mint("child", root);
  const grandchild = await mint("grandchild", child);
  const unrelated = await mint("unrelated");

  // A parent that was disabled (or deleted) mid-mint cannot gain a live child.
  await mockDatabase.update(schema.apikey).set({ enabled: false }).where(eq(schema.apikey.id, unrelated));
  await expect(mint("orphan", unrelated)).rejects.toThrow("parent_expired");
  await expect(mint("orphan2", randomUUID())).rejects.toThrow("parent_expired");

  expect((await descendantKeyIds(mockDatabase, root)).sort()).toEqual([child, grandchild].sort());
  expect(await descendantKeyIds(mockDatabase, child)).toEqual([grandchild]);
  // An upper-case spelling of the same UUID finds the same tree.
  expect((await descendantKeyIds(mockDatabase, root.toUpperCase())).sort()).toEqual([child, grandchild].sort());
  expect(await descendantKeyIds(mockDatabase, unrelated)).toEqual([]);
});

describe("mint and revoke serialise on the parent", () => {
  const setup = async () => {
    const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
    const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
    const [owner] = await mockDatabase.insert(schema.user).values({ name: "O", email: `${randomUUID()}@example.com` }).returning();
    await mockDatabase.insert(schema.member).values({ userId: owner.id, organizationId: org.id, role: "project_viewer", createdAt: new Date() });
    const base = { userId: owner.id, organizationId: org.id, projectId: project.id };
    const root = await issueCliApiKeyAtomically({ ...base, name: "root" });
    if (!root.ok) throw new Error(root.reason);
    const revoke = (id: string) =>
      mockDatabase.transaction(async (tx) => {
        const children = await lockKeyTree(tx, id);
        await tx.delete(schema.apikey).where(inArray(schema.apikey.id, [id, ...children]));
        return children;
      });
    return { base, rootId: root.key.id, revoke };
  };
  const exists = async (id: string) => (await mockDatabase.select({ id: schema.apikey.id }).from(schema.apikey).where(eq(schema.apikey.id, id))).length === 1;

  it("a mint that is in flight when the parent is revoked is revoked with it", async () => {
    const { base, rootId, revoke } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let minted!: string;
    const mintStarted = new Promise<void>((resolve) => {
      void mockDatabase.transaction(async (tx) => {
        const issued = await issueCliApiKey(tx, { ...base, name: "child", parentKeyId: rootId });
        if (!issued.ok) throw new Error(issued.reason);
        minted = issued.key.id;
        resolve();
        await gate; // the child is inserted but not yet committed
      });
    });
    await mintStarted;
    const revoking = revoke(rootId); // waits for the mint to commit
    await new Promise((r) => setTimeout(r, 300));
    release();
    expect(await revoking).toEqual([minted]);
    expect(await exists(minted)).toBe(false);
    expect(await exists(rootId)).toBe(false);
  });

  it("a mint that starts while the parent is being revoked is refused", async () => {
    const { base, rootId, revoke } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockHeld = new Promise<void>((resolve) => (locked = resolve));
    const revoking = mockDatabase.transaction(async (tx) => {
      await lockKeyTree(tx, rootId);
      locked();
      await gate;
      await tx.delete(schema.apikey).where(eq(schema.apikey.id, rootId));
    });
    await lockHeld;
    const minting = issueCliApiKeyAtomically({ ...base, name: "late", parentKeyId: rootId });
    await new Promise((r) => setTimeout(r, 300));
    release();
    await revoking;
    expect(await minting).toEqual({ ok: false, reason: "parent_expired" });
    expect(await revoke(rootId)).toEqual([]);
  });

  it("many concurrent mints against a revoke never leave a live child", async () => {
    const { base, rootId, revoke } = await setup();
    const mints = Array.from({ length: 8 }, (_, i) => issueCliApiKeyAtomically({ ...base, name: `c${i}`, parentKeyId: rootId }));
    const revoked = revoke(rootId);
    await Promise.allSettled([...mints, revoked]);
    expect(await descendantKeyIds(mockDatabase, rootId)).toEqual([]);
    expect(await exists(rootId)).toBe(false);
  });
});

describe("revoking a token through the routes", () => {
  const setup = async () => {
    const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
    const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
    const [owner] = await mockDatabase.insert(schema.user).values({ name: "O", email: `${randomUUID()}@example.com` }).returning();
    await mockDatabase.insert(schema.member).values({ userId: owner.id, organizationId: org.id, role: "project_viewer", createdAt: new Date() });
    const base = { userId: owner.id, organizationId: org.id, projectId: project.id };
    const mint = async (name: string, parentKeyId?: string) => {
      const issued = await issueCliApiKeyAtomically({ ...base, name, parentKeyId });
      if (!issued.ok) throw new Error(issued.reason);
      return issued.key.id;
    };
    const root = await mint("root");
    const child = await mint("child", root);
    const grandchild = await mint("grandchild", child);
    const authAs = (cliTokenId: string | null) =>
      mockAuth.mockResolvedValue({ userId: owner.id, organizationId: org.id, project: { id: project.id }, isCliAuth: cliTokenId !== null, cliTokenId });
    return { root, child, grandchild, authAs, org, project, owner };
  };
  const exists = async (id: string) => (await mockDatabase.select({ id: schema.apikey.id }).from(schema.apikey).where(eq(schema.apikey.id, id))).length === 1;

  it("a self-revoke (logout) removes only that token and leaves what it minted active", async () => {
    const { root, child, grandchild, authAs } = await setup();
    authAs(root);
    expect((await selfRevoke()).status).toBe(200);
    expect(await exists(root)).toBe(false);
    expect(await exists(child)).toBe(true);
    expect(await exists(grandchild)).toBe(true);
    const [row] = await mockDatabase.select().from(schema.apikey).where(eq(schema.apikey.id, child));
    expect(row.enabled).toBe(true);
    expect(row.projectId).toBeTruthy(); // still bound to its own project
    expect(row.permissions).toEqual(["cli:full"]);
  });

  it("a logout re-parents a trigger key and reports what it kept", async () => {
    const { root, child, authAs, org, project, owner } = await setup();
    const [job] = await mockDatabase.insert(schema.jobs).values({ organizationId: org.id, projectId: project.id, name: "J" }).returning();
    const old = new Date(Date.now() - 60_000);
    const [trigger] = await mockDatabase.insert(schema.apikey).values({
      id: randomUUID(), key: randomUUID(), referenceId: owner.id, createdAt: old, updatedAt: old,
      jobId: job.id, permissions: [`trigger:${job.id}`], metadata: { parentKeyId: root },
    }).returning();
    // An expired trigger key no longer works, so it is not reported as left active.
    await mockDatabase.insert(schema.apikey).values({
      id: randomUUID(), key: randomUUID(), referenceId: owner.id, createdAt: old, updatedAt: old, expiresAt: old,
      jobId: job.id, permissions: [`trigger:${job.id}`], metadata: { parentKeyId: root },
    });
    authAs(root);
    const response = await selfRevoke();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ kept: { tokens: 2, triggerKeys: 1 } }); // child, grandchild; trigger
    const [t] = await mockDatabase.select().from(schema.apikey).where(eq(schema.apikey.id, trigger.id));
    expect(t.metadata).not.toHaveProperty("parentKeyId");
    expect(t.updatedAt.getTime()).toBeGreaterThan(old.getTime());
    const [c] = await mockDatabase.select().from(schema.apikey).where(eq(schema.apikey.id, child));
    expect(c.metadata).not.toHaveProperty("parentKeyId");
  });

  it("a logout refuses, changing nothing, when a child sits outside the token's project", async () => {
    const { root, child, authAs, org, owner } = await setup();
    const [otherProject] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "Other" }).returning();
    const [stray] = await mockDatabase.insert(schema.apikey).values({
      id: randomUUID(), key: randomUUID(), referenceId: owner.id, createdAt: new Date(), updatedAt: new Date(),
      projectId: otherProject.id, metadata: { parentKeyId: root },
    }).returning();
    authAs(root);
    expect((await selfRevoke()).status).toBe(500);
    expect(await exists(root)).toBe(true);
    const [c] = await mockDatabase.select().from(schema.apikey).where(eq(schema.apikey.id, child));
    expect(c.metadata).toHaveProperty("parentKeyId", root);
    const [s] = await mockDatabase.select().from(schema.apikey).where(eq(schema.apikey.id, stray.id));
    expect(s.metadata).toEqual({ parentKeyId: root });
  });

  it("after a middle token logs out, revoking the top token still reaches the orphaned grandchild", async () => {
    const { root, child, grandchild, authAs } = await setup();
    authAs(child);
    expect((await selfRevoke()).status).toBe(200);
    expect(await exists(child)).toBe(false);
    expect(await exists(grandchild)).toBe(true);
    expect(await descendantKeyIds(mockDatabase, root)).toEqual([grandchild]);
    authAs(null);
    const request = new NextRequest(`https://app.example.com/api/cli-tokens/${root}`, { method: "DELETE" });
    expect((await adminRevoke(request, { params: Promise.resolve({ id: root }) })).status).toBe(200);
    expect(await exists(grandchild)).toBe(false);
  });

  it("an admin revoke still removes the token and everything minted under it", async () => {
    const { root, child, grandchild, authAs } = await setup();
    authAs(null);
    const request = new NextRequest(`https://app.example.com/api/cli-tokens/${root}`, { method: "DELETE" });
    expect((await adminRevoke(request, { params: Promise.resolve({ id: root }) })).status).toBe(200);
    expect(await exists(root)).toBe(false);
    expect(await exists(child)).toBe(false);
    expect(await exists(grandchild)).toBe(false);
  });
});
