/** @jest-environment node */
// Needs TEST_DATABASE_URL (run with `npm run test:db`). Proves the plan-cap counting predicates and the
// lock-serialized resume against the real schema.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq, sql } from "drizzle-orm";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
jest.mock("@/lib/feature-flags", () => ({ isPolarEnabled: () => true }));
const mockPlan = { id: "plus", plan: "plus", maxMonitors: 2, maxStatusPages: 1 };
jest.mock("@/lib/services/subscription-service", () => ({
  subscriptionService: { getOrganizationPlan: async () => mockPlan },
}));
import { checkResumeWithinPlan, countPlanMonitors, withResumeWithinPlan } from "./plan-enforcement";

const name = `plan_enf_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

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
  client = postgres(target.toString(), { max: 10, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

async function seedOrg() {
  const [organization] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: organization.id, name: "P" }).returning();
  return { organization, project };
}

function monitor(organizationId: string, projectId: string, status: "up" | "paused" = "up") {
  return { organizationId, projectId, name: "M", type: "http_request" as const, target: "https://example.com", frequencyMinutes: 5, status };
}

function page(organizationId: string, projectId: string, status: "published" | "draft" | "archived") {
  return { organizationId, projectId, name: "S", subdomain: randomUUID().replaceAll("-", ""), status };
}

describe("monitor counting predicate", () => {
  it("counts only this organization's non-paused monitors in live projects", async () => {
    const { organization, project } = await seedOrg();
    const other = await seedOrg();
    const [deletedProject] = await mockDatabase.insert(schema.projects)
      .values({ organizationId: organization.id, name: "Gone", status: "deleted" }).returning();
    await mockDatabase.insert(schema.monitors).values([
      monitor(organization.id, project.id),
      monitor(organization.id, project.id, "paused"),
      monitor(organization.id, deletedProject.id),
      monitor(other.organization.id, other.project.id),
    ]);
    expect(await countPlanMonitors(mockDatabase, organization.id)).toBe(1);
  });
});

describe("checkResumeWithinPlan predicates", () => {
  it("allows a resume below the limit and denies at it, ignoring other orgs, deleted projects and paused monitors", async () => {
    const { organization, project } = await seedOrg();
    const other = await seedOrg();
    const [deletedProject] = await mockDatabase.insert(schema.projects)
      .values({ organizationId: organization.id, name: "Gone", status: "deleted" }).returning();
    await mockDatabase.insert(schema.monitors).values([
      monitor(other.organization.id, other.project.id),
      monitor(other.organization.id, other.project.id),
      monitor(organization.id, deletedProject.id),
      monitor(organization.id, project.id, "paused"),
      monitor(organization.id, project.id),
    ]);
    await expect(checkResumeWithinPlan(organization.id, "monitor")).resolves.toEqual({ allowed: true });

    await mockDatabase.insert(schema.monitors).values(monitor(organization.id, project.id));
    await expect(checkResumeWithinPlan(organization.id, "monitor")).resolves.toMatchObject({ allowed: false, limit: 2, upgrade: "pro" });
  });

  it("counts only published status pages of live projects in this organization", async () => {
    const { organization, project } = await seedOrg();
    const other = await seedOrg();
    const [deletedProject] = await mockDatabase.insert(schema.projects)
      .values({ organizationId: organization.id, name: "Gone", status: "deleted" }).returning();
    await mockDatabase.insert(schema.statusPages).values([
      page(other.organization.id, other.project.id, "published"),
      page(organization.id, deletedProject.id, "published"),
      page(organization.id, project.id, "draft"),
      page(organization.id, project.id, "archived"),
    ]);
    await expect(checkResumeWithinPlan(organization.id, "status_page")).resolves.toEqual({ allowed: true });

    await mockDatabase.insert(schema.statusPages).values(page(organization.id, project.id, "published"));
    await expect(checkResumeWithinPlan(organization.id, "status_page")).resolves.toMatchObject({ allowed: false, limit: 1 });
  });
});

describe("withResumeWithinPlan", () => {
  it("lets only one of several simultaneous resumes take the last monitor slot", async () => {
    const { organization, project } = await seedOrg();
    const rows = await mockDatabase.insert(schema.monitors).values([
      monitor(organization.id, project.id),
      monitor(organization.id, project.id, "paused"),
      monitor(organization.id, project.id, "paused"),
      monitor(organization.id, project.id, "paused"),
    ]).returning();
    const paused = rows.filter((row) => row.status === "paused");

    const results = await Promise.all(paused.map((row) =>
      withResumeWithinPlan(organization.id, "monitor", row.id, (tx) =>
        tx.update(schema.monitors).set({ status: "up" }).where(eq(schema.monitors.id, row.id)).returning())));

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    const denied = results.filter((result) => !result.ok);
    expect(denied).toHaveLength(2);
    expect(denied[0]).toMatchObject({ denied: { allowed: false, limit: 2 } });
    expect(await countPlanMonitors(mockDatabase, organization.id)).toBe(2);
  });

  it("re-anchors a resumed heartbeat to now, keeping its ping state, and leaves other monitors alone", async () => {
    const { organization, project } = await seedOrg();
    const old = "2026-01-01T00:00:00.000Z";
    const [heartbeat, http] = await mockDatabase.insert(schema.monitors).values([
      { ...monitor(organization.id, project.id, "paused"), type: "heartbeat" as const, target: "", heartbeatState: { anchorAt: old, lastPingAt: old, pingSeq: 5 } },
      { ...monitor(organization.id, project.id, "paused"), heartbeatState: { anchorAt: old } },
    ]).returning();
    for (const row of [heartbeat, http]) {
      const result = await withResumeWithinPlan(organization.id, "monitor", row.id, (tx) =>
        tx.update(schema.monitors).set({ status: "pending", enabled: true }).where(eq(schema.monitors.id, row.id)).returning());
      expect(result.ok).toBe(true);
    }
    const read = async (id: string) => (await mockDatabase.select({ state: schema.monitors.heartbeatState }).from(schema.monitors).where(eq(schema.monitors.id, id)))[0].state;
    const resumed = await read(heartbeat.id);
    expect(resumed).toMatchObject({ lastPingAt: old, pingSeq: 5 });
    expect(Date.now() - new Date(resumed!.anchorAt!).getTime()).toBeLessThan(60_000);
    expect(await read(http.id)).toEqual({ anchorAt: old });
  });

  it("waits for a first check after a resume, whatever status the caller sent, and never undoes a pause", async () => {
    const { organization, project } = await seedOrg();
    const [row] = await mockDatabase.insert(schema.monitors).values(monitor(organization.id, project.id, "paused")).returning();
    const write = (status: "up" | "down" | "paused") => withResumeWithinPlan(organization.id, "monitor", row.id, (tx) =>
      tx.update(schema.monitors).set({ status }).where(eq(schema.monitors.id, row.id)).returning());
    const stored = async () => (await mockDatabase.select({ status: schema.monitors.status }).from(schema.monitors).where(eq(schema.monitors.id, row.id)))[0].status;
    await expect(write("paused")).resolves.toMatchObject({ value: [{ status: "paused" }] });
    expect(await stored()).toBe("paused");
    await expect(write("up")).resolves.toMatchObject({ value: [{ status: "pending" }] });
    expect(await stored()).toBe("pending");
    // The same request again, after its schedule could not be updated: still no check.
    await expect(write("up")).resolves.toMatchObject({ value: [{ status: "pending" }] });
    expect(await stored()).toBe("pending");
    // A status set by hand before the first check is not a resume.
    await expect(write("down")).resolves.toMatchObject({ value: [{ status: "down" }] });
    expect(await stored()).toBe("down");
    // Already running: its result stays.
    await mockDatabase.update(schema.monitors).set({ status: "up" }).where(eq(schema.monitors.id, row.id));
    await write("up");
    expect(await stored()).toBe("up");
  });

  it("still waits for a first check when a pause lands while the resume reads the monitor", async () => {
    const { organization, project } = await seedOrg();
    const [row] = await mockDatabase.insert(schema.monitors).values(monitor(organization.id, project.id, "up")).returning();
    let resume: Promise<unknown> | undefined;
    await mockDatabase.transaction(async (tx) => {
      await tx.update(schema.monitors).set({ status: "paused" }).where(eq(schema.monitors.id, row.id));
      resume = withResumeWithinPlan(organization.id, "monitor", row.id, (inner) =>
        inner.update(schema.monitors).set({ status: "up" }).where(eq(schema.monitors.id, row.id)).returning());
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    await resume;
    expect((await mockDatabase.select({ status: schema.monitors.status }).from(schema.monitors).where(eq(schema.monitors.id, row.id)))[0].status).toBe("pending");
  });

  it("does not deadlock with a pause that already holds the monitor's status lock", async () => {
    const { organization, project } = await seedOrg();
    const [row] = await mockDatabase.insert(schema.monitors).values(monitor(organization.id, project.id, "up")).returning();
    const statusLock = sql`select pg_advisory_xact_lock(hashtext(${`monitor-status:${row.id}`}))`;
    let resume: Promise<unknown> | undefined;
    await mockDatabase.transaction(async (tx) => {
      await tx.execute(statusLock);
      resume = withResumeWithinPlan(organization.id, "monitor", row.id, async (inner) => {
        await inner.execute(statusLock);
        return inner.update(schema.monitors).set({ status: "up" }).where(eq(schema.monitors.id, row.id)).returning();
      });
      resume.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 500));
      await tx.update(schema.monitors).set({ status: "paused" }).where(eq(schema.monitors.id, row.id));
    });
    await expect(resume).resolves.toMatchObject({ ok: true });
  });

  it("lets only one of several simultaneous publishes take the last status page slot", async () => {
    const { organization, project } = await seedOrg();
    const rows = await mockDatabase.insert(schema.statusPages).values([
      page(organization.id, project.id, "draft"),
      page(organization.id, project.id, "draft"),
      page(organization.id, project.id, "archived"),
    ]).returning();

    const results = await Promise.all(rows.map((row) =>
      withResumeWithinPlan(organization.id, "status_page", row.id, (tx) =>
        tx.update(schema.statusPages).set({ status: "published" }).where(eq(schema.statusPages.id, row.id)).returning())));

    expect(results.filter((result) => result.ok)).toHaveLength(1);
    const published = await mockDatabase.select().from(schema.statusPages).where(eq(schema.statusPages.organizationId, organization.id));
    expect(published.filter((row) => row.status === "published")).toHaveLength(1);
  });

  it("does not write when the plan has no slot", async () => {
    const { organization, project } = await seedOrg();
    await mockDatabase.insert(schema.monitors).values([monitor(organization.id, project.id), monitor(organization.id, project.id)]);
    const write = jest.fn();
    const [target] = await mockDatabase.insert(schema.monitors).values(monitor(organization.id, project.id, "paused")).returning();
    await expect(withResumeWithinPlan(organization.id, "monitor", target.id, write)).resolves.toMatchObject({ ok: false });
    expect(write).not.toHaveBeenCalled();
  });

  it("does not refuse a duplicate resume of a monitor that is already on, even at the limit", async () => {
    const { organization, project } = await seedOrg();
    const [first] = await mockDatabase.insert(schema.monitors).values(monitor(organization.id, project.id)).returning();
    await mockDatabase.insert(schema.monitors).values(monitor(organization.id, project.id));
    const write = jest.fn(async () => "done");
    await expect(withResumeWithinPlan(organization.id, "monitor", first.id, write)).resolves.toEqual({ ok: true, value: "done" });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("does not refuse a duplicate publish of a status page that is already published, even at the limit", async () => {
    const { organization, project } = await seedOrg();
    const [published] = await mockDatabase.insert(schema.statusPages).values(page(organization.id, project.id, "published")).returning();
    const write = jest.fn(async () => "done");
    await expect(withResumeWithinPlan(organization.id, "status_page", published.id, write)).resolves.toEqual({ ok: true, value: "done" });
  });
});
