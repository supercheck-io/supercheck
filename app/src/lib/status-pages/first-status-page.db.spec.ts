/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). The status page of the setup step: one per project, and never someone's own draft.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("server-only", () => ({}));
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/session-security", () => ({ checkStatusPageAddressChangeRateLimit: async () => ({ allowed: true }) }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
const mockLimit = jest.fn();
jest.mock("@/lib/middleware/plan-enforcement", () => ({ checkStatusPageLimit: () => mockLimit() }));

import { getOrCreateFirstStatusPage, updateStatusPageSettings, type StatusPageServiceContext } from "./service";

const name = `first_page_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let ctx: StatusPageServiceContext;
let monitorId: string;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 4, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

const addMonitor = async () => {
  const [monitor] = await mockDatabase.insert(schema.monitors).values({ organizationId: ctx.organizationId, projectId: ctx.projectId, name: "Shop website", type: "website", target: "https://www.shop.example/", frequencyMinutes: 5 } as never).returning();
  return monitor.id;
};
const newProject = async () => {
  const [organization] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: organization.id, name: "P" }).returning();
  const [person] = await mockDatabase.insert(schema.user).values({ name: "Una", email: `${randomUUID()}@example.com`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() }).returning();
  ctx = { userId: person.id, organizationId: organization.id, projectId: project.id };
  monitorId = await addMonitor();
  await mockDatabase.insert(schema.projectSetupState).values({ organizationId: organization.id, projectId: project.id, status: "completed", draft: { created: { "first-run": monitorId } } } as never);
};
const pages = () => client`SELECT id, name, status FROM status_pages WHERE project_id = ${ctx.projectId}`;
const components = (pageId: string) => client`SELECT c.name, l.monitor_id FROM status_page_components c LEFT JOIN status_page_component_monitors l ON l.component_id = c.id WHERE c.status_page_id = ${pageId}`;
const addDraft = async () => (await client`INSERT INTO status_pages (id, organization_id, project_id, name, subdomain, status) VALUES (${randomUUID()}, ${ctx.organizationId}, ${ctx.projectId}, 'Mine', ${randomUUID()}, 'draft') RETURNING id`)[0].id as string;
const get = async (id = monitorId) => {
  const result = await getOrCreateFirstStatusPage(ctx, id);
  if (!result.ok) throw new Error(result.message);
  return result.data;
};

beforeEach(async () => {
  mockLimit.mockResolvedValue({ allowed: true, limit: 3 });
  await newProject();
});

it.each([
  ["with a plan limit", { allowed: true, limit: 3 }],
  ["without one", { allowed: true }],
])("gives two tabs the same page with the site on it once, %s", async (_name, limit) => {
  mockLimit.mockResolvedValue(limit);
  const [a, b] = await Promise.all([get(), get()]);
  expect(a).toEqual({ id: expect.any(String), review: false });
  expect(b).toEqual(a);
  expect(await pages()).toEqual([expect.objectContaining({ name: "shop.example status", status: "draft" })]);
  expect(await components(a.id)).toEqual([{ name: "Shop website", monitor_id: monitorId }]);
  // The monitor noted by the form stays noted next to the page.
  expect((await client`SELECT draft FROM project_setup_state WHERE project_id = ${ctx.projectId}`)[0].draft.created).toEqual({ "first-run": monitorId, "first-status-page": a.id });
  expect(await get()).toEqual(a);
});

it("gives the new page the chosen address, and makes nothing when that is taken", async () => {
  process.env.STATUS_PAGE_DOMAIN = "example.test";
  const address = `n${randomUUID().slice(0, 8)}`;
  const made = await getOrCreateFirstStatusPage(ctx, monitorId, address);
  expect(made).toMatchObject({ ok: true, data: { review: false } });
  // Asked again with another address, for example from a second tab: the page that is there stays as it is, and is looked at before it goes public.
  expect(await getOrCreateFirstStatusPage(ctx, monitorId, address)).toEqual(made);
  expect(await getOrCreateFirstStatusPage(ctx, monitorId, `${address}-2`)).toMatchObject({ ok: true, data: { ...(made.ok && made.data), review: true } });
  expect((await client`SELECT address FROM status_pages WHERE project_id = ${ctx.projectId}`).map((row) => row.address)).toEqual([address]);

  await newProject();
  expect(await getOrCreateFirstStatusPage(ctx, monitorId, address)).toMatchObject({ ok: false, code: "conflict", field: "address" });
  expect(await pages()).toEqual([]);
  expect((await client`SELECT draft FROM project_setup_state WHERE project_id = ${ctx.projectId}`)[0].draft.created).toEqual({ "first-run": monitorId });
});

it.each(["an empty draft", "a draft with only this site"])("leaves %s of someone else for review and unchanged", async (kind) => {
  const id = await addDraft();
  if (kind !== "an empty draft") {
    const [component] = await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (${randomUUID()}, ${id}, 'Theirs') RETURNING id`;
    await client`INSERT INTO status_page_component_monitors (component_id, monitor_id) VALUES (${component.id}, ${monitorId})`;
  }
  const before = await components(id);
  expect(await get()).toEqual({ id, review: true });
  expect(await pages()).toHaveLength(1);
  expect(await components(id)).toEqual(before);
});

it("prefers its own page over an older draft, and asks for review once that shows more", async () => {
  const own = await get();
  await client`UPDATE status_pages SET created_at = now() + interval '1 day', updated_at = now() + interval '1 day' WHERE id = ${own.id}`;
  await addDraft();
  expect(await get()).toEqual(own);
  const [component] = await client`INSERT INTO status_page_components (id, status_page_id, name) VALUES (${randomUUID()}, ${own.id}, 'Internal') RETURNING id`;
  expect(await get()).toEqual({ ...own, review: true });
  await client`INSERT INTO status_page_component_monitors (component_id, monitor_id) VALUES (${component.id}, ${await addMonitor()})`;
  expect(await get()).toEqual({ ...own, review: true });
});

it.each([
  ["its text was edited", async (id: string) => expect(await updateStatusPageSettings(ctx, id, { headline: "Internal notes" })).toMatchObject({ ok: true })],
  ["its component was renamed", async (id: string) => void (await client`UPDATE status_page_components SET name = 'Secret project' WHERE status_page_id = ${id}`)],
  ["its component got a description", async (id: string) => void (await client`UPDATE status_page_components SET description = 'Internal' WHERE status_page_id = ${id}`)],
  ["another person made it", async () => {
    const [other] = await mockDatabase.insert(schema.user).values({ name: "Sam", email: `${randomUUID()}@example.com`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() }).returning();
    ctx = { ...ctx, userId: other.id };
  }],
])("asks for review when %s", async (_name, change) => {
  const own = await get();
  await change(own.id);
  expect(await get()).toEqual({ id: own.id, review: true });
  expect(await pages()).toHaveLength(1);
});

it("makes a new page after its own was deleted", async () => {
  const first = await get();
  await client`DELETE FROM status_pages WHERE id = ${first.id}`;
  const second = await get();
  expect(second.review).toBe(false);
  expect(second.id).not.toBe(first.id);
});

it("refuses a monitor of another organization and saves nothing", async () => {
  const foreign = monitorId;
  await newProject();
  expect(await getOrCreateFirstStatusPage(ctx, foreign)).toMatchObject({ ok: false, code: "validation" });
  expect(await pages()).toHaveLength(0);
});
