/** @jest-environment node */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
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
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
import { writeStatusPageIncidentUpdate } from "@/lib/status-page-incident-update";
import { setStatusPagePublished, updateComponent, updateStatusPageSettings } from "./service";

const execFileAsync = promisify(execFile);
const name = `status_svc_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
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
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

it("keeps a surviving monitor's weight when monitorIds change without new weights", async () => {
  const [organization] = await mockDatabase
    .insert(schema.organization)
    .values({ name: "Test", createdAt: new Date() })
    .returning();
  const [project] = await mockDatabase
    .insert(schema.projects)
    .values({ organizationId: organization.id, name: "Project" })
    .returning();
  const [user] = await mockDatabase
    .insert(schema.user)
    .values({ name: "Test User", email: `${randomUUID()}@example.com` })
    .returning();
  const [page] = await mockDatabase
    .insert(schema.statusPages)
    .values({
      organizationId: organization.id,
      projectId: project.id,
      name: "Status",
      subdomain: randomUUID().replaceAll("-", ""),
      status: "published",
    })
    .returning();
  const [a, b] = await mockDatabase
    .insert(schema.monitors)
    .values(
      ["A", "B"].map((n) => ({
        organizationId: organization.id,
        projectId: project.id,
        name: n,
        type: "http_request" as const,
        target: "https://example.com",
        status: "up" as const,
      })),
    )
    .returning();
  const [component] = await mockDatabase
    .insert(schema.statusPageComponents)
    .values({ statusPageId: page.id, name: "API" })
    .returning();
  const ctx = { userId: user.id, organizationId: organization.id, projectId: project.id };

  const first = await updateComponent(ctx, page.id, component.id, {
    monitorIds: [a.id, b.id],
    monitorWeights: { [a.id]: 3, [b.id]: 5 },
  });
  expect(first.ok).toBe(true);

  const second = await updateComponent(ctx, page.id, component.id, { monitorIds: [b.id] });
  expect(second.ok).toBe(true);

  const links = await mockDatabase
    .select()
    .from(schema.statusPageComponentMonitors)
    .where(eq(schema.statusPageComponentMonitors.componentId, component.id));
  expect(links.map((l) => [l.monitorId, l.weight])).toEqual([[b.id, 5]]);
});

it("keeps the status an open incident gave the component when its monitors change", async () => {
  const [organization] = await mockDatabase.insert(schema.organization).values({ name: "Test", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: organization.id, name: "Project" }).returning();
  const [user] = await mockDatabase.insert(schema.user).values({ name: "Test User", email: `${randomUUID()}@example.com` }).returning();
  const [page] = await mockDatabase
    .insert(schema.statusPages)
    .values({ organizationId: organization.id, projectId: project.id, name: "Status", subdomain: randomUUID().replaceAll("-", ""), status: "published" })
    .returning();
  const [monitor] = await mockDatabase
    .insert(schema.monitors)
    .values({ organizationId: organization.id, projectId: project.id, name: "A", type: "http_request", target: "https://example.com", status: "up" })
    .returning();
  const [component] = await mockDatabase
    .insert(schema.statusPageComponents)
    .values({ statusPageId: page.id, name: "API", status: "partial_outage" })
    .returning();
  const [incident] = await mockDatabase
    .insert(schema.incidents)
    .values({ statusPageId: page.id, name: "Slow logins", status: "investigating", impact: "major" })
    .returning();
  await mockDatabase
    .insert(schema.incidentComponents)
    .values({ incidentId: incident.id, componentId: component.id, oldStatus: "operational", newStatus: "partial_outage" });
  const ctx = { userId: user.id, organizationId: organization.id, projectId: project.id };
  const save = () => updateComponent(ctx, page.id, component.id, { monitorIds: [monitor.id] });

  expect(await save()).toMatchObject({ ok: true, data: { component: { status: "partial_outage" } } });

  await mockDatabase.update(schema.incidents).set({ status: "resolved" }).where(eq(schema.incidents.id, incident.id));
  expect(await save()).toMatchObject({ ok: true, data: { component: { status: "operational" } } });
});

describe("two people editing the settings", () => {
  const setup = async () => {
    const [organization] = await mockDatabase.insert(schema.organization).values({ name: "Test", createdAt: new Date() }).returning();
    const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: organization.id, name: "Project" }).returning();
    const [user] = await mockDatabase.insert(schema.user).values({ name: "Test User", email: `${randomUUID()}@example.com` }).returning();
    const [page] = await mockDatabase
      .insert(schema.statusPages)
      .values({ organizationId: organization.id, projectId: project.id, name: "Status", headline: "Old", subdomain: randomUUID().replaceAll("-", ""), status: "draft" })
      .returning();
    const ctx = { userId: user.id, organizationId: organization.id, projectId: project.id };
    return {
      ctx,
      page,
      save: (input: unknown) => updateStatusPageSettings(ctx, page.id, input),
      stored: async () => (await mockDatabase.select().from(schema.statusPages).where(eq(schema.statusPages.id, page.id)))[0],
    };
  };
  const stale = { ok: false, code: "stale", message: expect.stringMatching(/changed by someone else.*reload the page/i) };

  it("refuses to overwrite a field that changed after it was loaded, and saves nothing", async () => {
    const { save, stored } = await setup();
    expect((await save({ headline: "A", expected: { headline: "Old" } })).ok).toBe(true);
    expect(await save({ headline: "B", name: "Renamed", expected: { headline: "Old", name: "Status" } })).toEqual(stale);
    expect(await stored()).toMatchObject({ headline: "A", name: "Status" });
  });

  it("lets only one of two simultaneous saves of a field through", async () => {
    const { save } = await setup();
    const results = await Promise.all(["A", "B", "C"].map((headline) => save({ headline, expected: { headline: "Old" } })));
    expect(results.filter((result) => result.ok)).toHaveLength(1);
  });

  it("keeps both changes when they touch different fields", async () => {
    const { save, stored } = await setup();
    expect((await save({ headline: "A", expected: { headline: "Old" } })).ok).toBe(true);
    expect((await save({ pageDescription: "B", expected: { pageDescription: null } })).ok).toBe(true);
    expect(await stored()).toMatchObject({ headline: "A", pageDescription: "B" });
  });

  it("does not refuse an honest save", async () => {
    const { ctx, page, save, stored } = await setup();
    // Archiving and an upload move updatedAt, not the field being edited.
    expect((await setStatusPagePublished(ctx, page.id, "archived")).ok).toBe(true);
    await mockDatabase.update(schema.statusPages).set({ transactionalLogo: "logo.png", updatedAt: new Date() }).where(eq(schema.statusPages.id, page.id));
    expect((await save({ headline: "New", allowRssFeed: false, expected: { headline: "Old", allowRssFeed: page.allowRssFeed } })).ok).toBe(true);
    // The same save again, because the first answer was lost.
    expect((await save({ headline: "New", allowRssFeed: false, expected: { headline: "Old", allowRssFeed: page.allowRssFeed } })).ok).toBe(true);
    // Cleared, then filled again: an empty field is stored as null.
    expect((await save({ headline: "", expected: { headline: "New" } })).ok).toBe(true);
    expect((await save({ headline: "Again", expected: { headline: null } })).ok).toBe(true);
    expect(await stored()).toMatchObject({ headline: "Again", allowRssFeed: false, status: "archived" });
  });

  it("says a page is gone when someone deletes it during the save", async () => {
    const { ctx, page, save } = await setup();
    const read = jest.spyOn(mockDatabase.query.statusPages, "findFirst").mockResolvedValue(page);
    await mockDatabase.delete(schema.statusPages).where(eq(schema.statusPages.id, page.id));
    const gone = { ok: false, code: "not_found" };
    expect(await save({ headline: "A" })).toMatchObject(gone);
    expect(await setStatusPagePublished(ctx, page.id, "archived")).toMatchObject(gone);
    read.mockRestore();
  });

  it("writes nothing for an incident that someone deleted meanwhile", async () => {
    const { page } = await setup();
    const incident = { id: randomUUID(), statusPageId: page.id, status: "investigating" as const, sourceComponentId: null };
    const update = { incidentId: incident.id, statusPageId: page.id, status: "identified" as const, body: "x", deliverNotifications: false, restoreComponentStatus: false };
    await expect(mockDatabase.transaction((tx) => writeStatusPageIncidentUpdate(tx as never, incident, update, null))).resolves.toBeNull();
  });

  it("overwrites as before for a client that does not send what it loaded", async () => {
    const { save, stored } = await setup();
    expect((await save({ headline: "A" })).ok).toBe(true);
    expect((await save({ headline: "B" })).ok).toBe(true);
    expect((await stored()).headline).toBe("B");
  });
});
