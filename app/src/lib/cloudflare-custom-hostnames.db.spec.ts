/** @jest-environment node */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import * as schema from "@/db/schema";

let mockDatabase: PostgresJsDatabase<typeof schema>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
jest.mock("@/lib/feature-flags", () => ({ isCloudHosted: () => true }));
jest.mock("@/lib/status-page-domain", () => ({ getEffectiveStatusPageDomain: () => "supercheck.io" }));

import { resetCloudflareZoneCacheForTests, sweepOrphanCustomHostnames } from "./cloudflare-custom-hostnames";

const execFileAsync = promisify(execFile);
const name = `custom_hostnames_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let owner: { organizationId: string; projectId: string };
const originalFetch = global.fetch;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../..");
  await execFileAsync(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
  const [organization] = await mockDatabase.insert(schema.organization).values({ name: "Test", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: organization.id, name: "Project" }).returning();
  owner = { organizationId: organization.id, projectId: project.id };
  process.env.CLOUDFLARE_SAAS_API_TOKEN = "test-token";
  resetCloudflareZoneCacheForTests();
}, 100000);

afterAll(async () => {
  global.fetch = originalFetch;
  delete process.env.CLOUDFLARE_SAAS_API_TOKEN;
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

async function page(customDomain: string, customDomainVerified: boolean) {
  const [row] = await mockDatabase
    .insert(schema.statusPages)
    .values({ ...owner, name: "Status", subdomain: randomUUID().replaceAll("-", ""), status: "published", customDomain, customDomainVerified })
    .returning();
  return row;
}

/** Cloudflare with these hostnames, all past the grace period. Returns the hostnames deleted by the sweep. */
function cloudflare(hostnames: string[], onDelete: (hostname: string) => Promise<void> = async () => {}) {
  const deleted: string[] = [];
  const created_at = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
    let result: unknown;
    if (url.includes("/zones?")) result = [{ id: "zone" }];
    else if (init?.method === "DELETE") {
      const hostname = decodeURIComponent(url.split("/").pop()!);
      deleted.push(hostname);
      await onDelete(hostname);
      result = { id: hostname };
    } else result = hostnames.map((hostname) => ({ id: hostname, hostname, created_at }));
    return { ok: true, status: 200, json: async () => ({ success: true, result }) };
  }) as never;
  return deleted;
}

it("removes a released domain's hostname and one no page has, and keeps a verified one", async () => {
  await page("verified.acme.test", true);
  await page("released.acme.test", false);
  const deleted = cloudflare(["verified.acme.test", "released.acme.test", "unknown.acme.test"]);
  await expect(sweepOrphanCustomHostnames()).resolves.toBe(2);
  expect(deleted).toEqual(["released.acme.test", "unknown.acme.test"]);
});

it("keeps a hostname whose page verified after it was listed", async () => {
  const returning = await page("returning.acme.test", false);
  const deleted = cloudflare(["first.acme.test", "returning.acme.test"], async () => {
    await mockDatabase.update(schema.statusPages).set({ customDomainVerified: true }).where(eq(schema.statusPages.id, returning.id));
  });
  await expect(sweepOrphanCustomHostnames()).resolves.toBe(1);
  expect(deleted).toEqual(["first.acme.test"]);
});
