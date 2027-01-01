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
const logAudit = jest.fn();
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: (...a: unknown[]) => logAudit(...a) }));
jest.mock("@/lib/middleware/plan-enforcement", () => ({
  checkFeatureAvailability: jest.fn(async () => ({ available: true })),
  checkStatusPageLimit: jest.fn(async () => ({ allowed: true, limit: 1000 })),
}));
const changeLimit = jest.fn(async () => ({ allowed: true }));
jest.mock("@/lib/session-security", () => ({ checkStatusPageAddressChangeRateLimit: () => changeLimit() }));
import { getPublicStatusPageBySubdomain } from "@/actions/get-public-status-page-by-subdomain";
import { purgeTelemetryTable, TELEMETRY_RETENTION_RULES } from "@/lib/telemetry-retention";
import { checkFeatureAvailability } from "@/lib/middleware/plan-enforcement";
import { ADDRESS_UNUSED_LIMIT } from "./address";
import { checkAddress } from "./address-claim";
import { createStatusPage, updateStatusPageSettings } from "./service";

const execFileAsync = promisify(execFile);
const name = `status_addr_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
type Ctx = { userId: string; organizationId: string; projectId: string };
let acme: Ctx;
let rival: Ctx;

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
  [acme, rival] = [await organization(), await organization()];
}, 100000);

afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});


async function organization(): Promise<Ctx> {
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Test", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "Project" }).returning();
  const [user] = await mockDatabase.insert(schema.user).values({ name: "U", email: `${randomUUID()}@example.com` }).returning();
  return { userId: user.id, organizationId: org.id, projectId: project.id };
}

beforeEach(() => {
  process.env.STATUS_PAGE_DOMAIN = "example.test";
  process.env.APP_URL = "https://tower.example.test";
  logAudit.mockClear();
  changeLimit.mockClear();
});

const fresh = () => `n${randomUUID().slice(0, 8)}`;
const create = (ctx: Ctx, address?: string) => createStatusPage(ctx, { name: "Acme", ...(address !== undefined && { address }) });
async function published(ctx: Ctx, address?: string) {
  const made = await create(ctx, address);
  if (!made.ok) throw new Error(made.message);
  await mockDatabase.update(schema.statusPages).set({ status: "published" }).where(eq(schema.statusPages.id, made.data.statusPage.id));
  return made.data.statusPage;
}
const move = (ctx: Ctx, id: string, address: string, expected?: { address: string | null }) => updateStatusPageSettings(ctx, id, { address, ...(expected && { expected }) });
const pageAt = async (name: string) => (await getPublicStatusPageBySubdomain(name)).statusPage?.id;
const remove = (id: string) => mockDatabase.delete(schema.statusPages).where(eq(schema.statusPages.id, id));
const age = (name: string, days: number) => client`UPDATE status_page_released_addresses SET released_at = now() - make_interval(days => ${days}) WHERE address = ${name}`;
const taken = { ok: false, code: "conflict", field: "address" };

it("opens a page by its address and by its random subdomain, and a page without an address as before", async () => {
  const name = fresh();
  const page = await published(acme, name);
  expect([await pageAt(name), await pageAt(name.toUpperCase()), await pageAt(page.subdomain)]).toEqual([page.id, page.id, page.id]);
  const plain = await published(acme);
  expect(plain.address).toBeNull();
  expect(await pageAt(plain.subdomain)).toBe(plain.id);
});

it("answers for another organization's draft exactly as for an unknown name", async () => {
  const name = fresh();
  await create(rival, name);
  expect(await getPublicStatusPageBySubdomain(name)).toEqual(await getPublicStatusPageBySubdomain(fresh()));
});

it.each(["Acme", "ab", "app", "tower", "cname"])("refuses %s", async (name) => {
  expect(await create(acme, name)).toMatchObject({ ok: false, code: "validation", field: "address" });
  const page = await published(acme);
  expect(await move(acme, page.id, name)).toMatchObject({ ok: false, code: "validation", field: "address" });
});

it("refuses a taken name for a new page and for a change, and leaves the page as it was", async () => {
  const name = fresh();
  await create(rival, name);
  const before = fresh();
  const page = await published(acme, before);
  expect(await create(acme, name)).toMatchObject(taken);
  expect(await move(acme, page.id, name)).toMatchObject(taken);
  expect(await pageAt(before)).toBe(page.id);
});

it("gives a name to one of two who take it at once", async () => {
  const name = fresh();
  const page = await published(rival);
  const results = await Promise.all([create(acme, name), move(rival, page.id, name), create(acme, name)]);
  expect(results.filter((result) => result.ok)).toHaveLength(1);
  for (const result of results.filter((r) => !r.ok)) expect(result).toMatchObject(taken);
});

it("does not hand a name to another organization that asks while it is being given up", async () => {
  const name = fresh();
  const page = await published(acme, name);
  let finish = () => {};
  const done = new Promise<void>((resolve) => (finish = resolve));
  let changed = () => {};
  const started = new Promise<void>((resolve) => (changed = resolve));
  const giveUp = client.begin(async (tx) => {
    await tx`UPDATE status_pages SET address = NULL WHERE id = ${page.id}`;
    changed();
    await done;
  });
  await started;
  const claim = create(rival, name);
  await new Promise((resolve) => setTimeout(resolve, 200));
  finish();
  await giveUp;
  expect(await claim).toMatchObject(taken);
});

describe("after a change or a deletion", () => {
  it("keeps the old address opening the page for 30 days, and for nobody else to take", async () => {
    const [old, next] = [fresh(), fresh()];
    const page = await published(acme, old);
    expect(await move(acme, page.id, next)).toEqual({ ok: true, data: null });
    expect([await pageAt(old), await pageAt(next), await pageAt(page.subdomain)]).toEqual([page.id, page.id, page.id]);
    expect(await create(rival, old)).toMatchObject(taken);
    expect(await checkAddress(old, rival.organizationId)).toEqual({ free: false, message: null, suggestion: `${old}-status` });
    await age(old, 31);
    expect(await pageAt(old)).toBeUndefined();
    expect(await create(rival, old)).toMatchObject({ ok: true });
  });

  it("gives the name back to its own organization, on any page", async () => {
    const [old, next] = [fresh(), fresh()];
    const page = await published(acme, old);
    await move(acme, page.id, next);
    expect(await move(acme, page.id, old)).toMatchObject({ ok: true });
    expect(await client`SELECT address FROM status_page_released_addresses WHERE status_page_id = ${page.id}`).toEqual([{ address: next }]);
    const other = await published(acme, next);
    expect([await pageAt(old), await pageAt(next)]).toEqual([page.id, other.id]);
  });

  it("holds the name of a deleted page, also when its project and organization go", async () => {
    const name = fresh();
    await remove((await published(acme, name)).id);
    expect(await pageAt(name)).toBeUndefined();
    expect(await create(rival, name)).toMatchObject(taken);

    const gone = await organization();
    const last = fresh();
    await published(gone, last);
    await mockDatabase.delete(schema.projects).where(eq(schema.projects.id, gone.projectId));
    await mockDatabase.delete(schema.organization).where(eq(schema.organization.id, gone.organizationId));
    expect(await create(rival, last)).toMatchObject(taken);
  });

  it("forgets a name after the hold, not before", async () => {
    const [kept, expired] = [fresh(), fresh()];
    for (const name of [kept, expired]) await remove((await published(acme, name)).id);
    await age(kept, 29);
    await age(expired, 32);
    const rule = TELEMETRY_RETENTION_RULES.find((r) => r.table === "status_page_released_addresses")!;
    await purgeTelemetryTable((statement) => client.unsafe(statement) as never, rule, { batchSize: 10, maxRecords: 100 });
    expect(await client`SELECT address FROM status_page_released_addresses WHERE address IN ${client([kept, expired])}`).toEqual([{ address: kept }]);
  });
});

it("goes back to the random subdomain with an empty address", async () => {
  const page = await published(acme, fresh());
  expect(await move(acme, page.id, "")).toMatchObject({ ok: true });
  const [row] = await mockDatabase.select().from(schema.statusPages).where(eq(schema.statusPages.id, page.id));
  expect(row.address).toBeNull();
});

it("writes a change to the audit log and counts it; saving the same address does neither", async () => {
  const [old, next] = [fresh(), fresh()];
  const page = await published(acme, old);
  changeLimit.mockClear();
  logAudit.mockClear();
  await move(acme, page.id, old);
  expect(changeLimit).not.toHaveBeenCalled();
  await move(acme, page.id, next);
  expect(changeLimit).toHaveBeenCalledTimes(1);
  const changes = logAudit.mock.calls.map(([event]) => event).filter((event) => event.action === "status_page_address_changed");
  expect(changes).toEqual([expect.objectContaining({ resourceId: page.id, metadata: expect.objectContaining({ from: old, to: next }) })]);
});

it("stops after too many changes", async () => {
  changeLimit.mockResolvedValueOnce({ allowed: false });
  expect(await create(acme, fresh())).toMatchObject({ ok: false, code: "busy", field: "address" });
});

it("does not overwrite an address someone else changed meanwhile", async () => {
  const page = await published(acme, fresh());
  await move(acme, page.id, fresh());
  expect(await move(acme, page.id, fresh(), { address: page.address })).toMatchObject({ ok: false, code: "stale" });
});

it("does not offer addresses without a status page domain, and everything else keeps working", async () => {
  process.env.SELF_HOSTED = "true";
  delete process.env.STATUS_PAGE_DOMAIN;
  try {
    expect(await create(acme, fresh())).toMatchObject({ ok: false, code: "validation", field: "address" });
    expect(await create(acme)).toMatchObject({ ok: true });
  } finally {
    delete process.env.SELF_HOSTED;
  }
});

it("checks a name: free, its own, reserved with a suggestion, or taken with a free suggestion", async () => {
  const name = fresh();
  const page = await published(acme, name);
  await create(rival, `${name}-status`);
  expect(await checkAddress(fresh(), acme.organizationId)).toEqual({ free: true });
  expect(await checkAddress(name, acme.organizationId, { projectId: acme.projectId, statusPageId: page.id })).toEqual({ free: true });
  expect(await checkAddress(name, acme.organizationId)).toEqual({ free: false, message: null, suggestion: `${name}-2` });
  expect(await checkAddress("portal", acme.organizationId)).toEqual({ free: false, message: "This address is reserved. Try another one.", suggestion: "portal-2" });
});

it("does not write back an address that someone else changed while this save looked up a domain", async () => {
  const before = fresh();
  const after = fresh();
  const page = await published(acme, before);
  jest.mocked(checkFeatureAvailability).mockImplementationOnce(async () => {
    await move(acme, page.id, after);
    return { available: true } as never;
  });
  expect(await updateStatusPageSettings(acme, page.id, { address: before, customDomain: `${fresh()}.example.org` })).toMatchObject({ ok: true });
  expect((await mockDatabase.query.statusPages.findFirst({ where: eq(schema.statusPages.id, page.id) }))?.address).toBe(after);
});

it("lets one organization keep only so many names without a published page", async () => {
  const hoarder = await organization();
  const page = await published(hoarder, fresh());
  await client`INSERT INTO status_page_released_addresses (address, status_page_id, organization_id, released_at)
    SELECT 'held-' || replace(${page.id}::text, '-', '') || n, ${page.id}, ${hoarder.organizationId}, now() FROM generate_series(1, ${ADDRESS_UNUSED_LIMIT - 1}) n`;
  expect(await move(hoarder, page.id, fresh())).toMatchObject({ ok: true });
  expect(await move(hoarder, page.id, fresh())).toMatchObject({ ok: false, code: "forbidden", field: "address" });
  expect(await move(hoarder, page.id, page.address!)).toMatchObject({ ok: true });
  expect(await create(hoarder, fresh())).toMatchObject({ ok: false, code: "forbidden", field: "address" });
  expect(await create(hoarder)).toMatchObject({ ok: true });
  expect(await move(hoarder, page.id, "")).toMatchObject({ ok: true });
  expect(await create(rival, fresh())).toMatchObject({ ok: true });
});

it("tells an editor nothing about a page of another project", async () => {
  const name = fresh();
  const page = await published(acme, name);
  expect(await checkAddress(name, acme.organizationId, { projectId: acme.projectId, statusPageId: page.id })).toEqual({ free: true });
  expect(await checkAddress(name, acme.organizationId, { projectId: rival.projectId, statusPageId: page.id })).toMatchObject({ free: false });
});
