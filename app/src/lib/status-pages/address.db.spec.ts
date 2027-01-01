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
const mockAudit = jest.fn();
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: (...args: unknown[]) => mockAudit(...args) }));
const mockLimit = jest.fn(async (..._args: unknown[]) => ({ allowed: true }));
jest.mock("@/lib/status-page-assets", () => ({ deleteStatusPageAssetsQuietly: jest.fn() }));
jest.mock("@/lib/session-security", () => ({ checkStatusPageAddressRateLimit: (...args: unknown[]) => mockLimit(...args) }));
import { getPublicStatusPageBySubdomain } from "@/actions/get-public-status-page-by-subdomain";
import { deleteStatusPageWithLinks } from "@/lib/resource-deletion/linked-records";
import { checkStatusPageAddress, createStatusPage, getOrCreateFirstStatusPage, updateStatusPageSettings, type StatusPageServiceContext } from "./service";

const name = `status_address_${randomUUID().replaceAll("-", "")}`;
const envBefore = { ...process.env };
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let harbor: StatusPageServiceContext;
let rival: StatusPageServiceContext;

async function team(title: string): Promise<StatusPageServiceContext> {
  const [organization] = await mockDatabase.insert(schema.organization).values({ name: title, createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: organization!.id, name: "Project" }).returning();
  const [user] = await mockDatabase.insert(schema.user).values({ name: title, email: `${randomUUID()}@example.com` }).returning();
  return { userId: user!.id, organizationId: organization!.id, projectId: project!.id };
}

async function pageOf(ctx: StatusPageServiceContext, address?: string) {
  const made = await createStatusPage(ctx, { name: "Status", address });
  if (!made.ok) throw new Error(made.message);
  return made.data.statusPage;
}
const publish = (id: string) => mockDatabase.update(schema.statusPages).set({ status: "published" }).where(eq(schema.statusPages.id, id));
const opens = async (address: string) => {
  const { statusPage } = await getPublicStatusPageBySubdomain(address);
  return statusPage?.id ?? null;
};
const addressOf = async (id: string) => (await mockDatabase.query.statusPages.findFirst({ where: eq(schema.statusPages.id, id) }))?.address;
const TAKEN = { ok: false, code: "address_taken", message: "This address is taken. Choose another one." };

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  Object.assign(process.env, { SELF_HOSTED: "true", STATUS_PAGE_DOMAIN: "pages.example.com", APP_URL: "https://console.pages.example.com" });
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  process.env = envBefore;
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

beforeEach(async () => {
  await client`TRUNCATE organization, status_page_address_holds CASCADE`;
  harbor = await team("Harbor Goods");
  rival = await team("Rival");
  mockAudit.mockClear();
  mockLimit.mockClear().mockResolvedValue({ allowed: true });
});

it("opens a published page under its chosen and its generated address, and writes the choice to the audit log", async () => {
  const page = await pageOf(harbor, " Harbor-Goods ");
  expect(page).toMatchObject({ address: "harbor-goods", subdomain: expect.stringMatching(/^[0-9a-f]{32}$/) });
  expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "status_page_created", metadata: expect.objectContaining({ address: "harbor-goods" }) }));
  await publish(page.id);
  expect(await opens("harbor-goods")).toBe(page.id);
  expect(await opens(page.subdomain)).toBe(page.id);
});

it("leaves a page without an address as it was", async () => {
  const page = await pageOf(harbor);
  await publish(page.id);
  expect(page.address).toBeNull();
  expect(await opens(page.subdomain)).toBe(page.id);
  expect(mockLimit).not.toHaveBeenCalled();
});

it("answers the same for an unknown name and another organization's draft, but does not give the name away", async () => {
  await pageOf(rival, "harbor-goods");
  const unknown = await getPublicStatusPageBySubdomain("nobody-has-this");
  expect(await getPublicStatusPageBySubdomain("harbor-goods")).toEqual(unknown);
  expect(await createStatusPage(harbor, { name: "Status", address: "harbor-goods" })).toEqual(TAKEN);
  // The refused page is not left behind without its address.
  expect(await mockDatabase.$count(schema.statusPages, eq(schema.statusPages.organizationId, harbor.organizationId))).toBe(0);
  expect(await checkStatusPageAddress(harbor, "harbor-goods")).toEqual({ ok: true, data: { available: false, message: "This address is taken", suggestion: "harbor-goods-status" } });
});

it("gives a name to one of two people who take it at the same moment", async () => {
  const results = await Promise.all([createStatusPage(harbor, { name: "A", address: "shop" + "-one" }), createStatusPage(rival, { name: "B", address: "shop-one" })]);
  expect(results.filter(({ ok }) => ok)).toHaveLength(1);
  expect(results.find(({ ok }) => !ok)).toEqual(TAKEN);
});

it("moves to a new address, closes the old one, and keeps it for the organization for 30 days", async () => {
  const page = await pageOf(harbor, "harbor-old");
  await publish(page.id);
  mockAudit.mockClear();
  expect(await updateStatusPageSettings(harbor, page.id, { address: "harbor-new" })).toEqual({ ok: true, data: null });
  expect(await opens("harbor-new")).toBe(page.id);
  expect(await opens("harbor-old")).toBeNull();
  expect(await opens(page.subdomain)).toBe(page.id);
  expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "status_page_address_changed", resourceId: page.id, metadata: expect.objectContaining({ from: "harbor-old", to: "harbor-new" }) }));

  // Someone else has to wait. The organization itself can take it back.
  expect(await createStatusPage(rival, { name: "B", address: "harbor-old" })).toEqual(TAKEN);
  expect(await checkStatusPageAddress(rival, "harbor-old")).toMatchObject({ data: { available: false } });
  expect(await checkStatusPageAddress(harbor, "harbor-old")).toEqual({ ok: true, data: { available: true } });
  await client`UPDATE status_page_address_holds SET released_at = now() - interval '29 days'`;
  expect(await createStatusPage(rival, { name: "B", address: "harbor-old" })).toEqual(TAKEN);
  await client`UPDATE status_page_address_holds SET released_at = now() - interval '31 days'`;
  expect(await checkStatusPageAddress(rival, "harbor-old")).toEqual({ ok: true, data: { available: true } });
  expect((await pageOf(rival, "harbor-old")).address).toBe("harbor-old");
});

it("lets the organization take its old address back at once", async () => {
  const page = await pageOf(harbor, "harbor-old");
  await updateStatusPageSettings(harbor, page.id, { address: "harbor-new" });
  expect(await updateStatusPageSettings(harbor, page.id, { address: "harbor-old" })).toEqual({ ok: true, data: null });
  expect(await addressOf(page.id)).toBe("harbor-old");
});

it("keeps the name after the page, its project or its organization is deleted", async () => {
  const page = await pageOf(harbor, "gone-page");
  await deleteStatusPageWithLinks(page.id, harbor.organizationId, harbor.projectId);
  expect(await createStatusPage(rival, { name: "B", address: "gone-page" })).toEqual(TAKEN);
  await pageOf(harbor, "gone-team");
  await client`DELETE FROM projects WHERE id = ${harbor.projectId}`;
  await client`DELETE FROM organization WHERE id = ${harbor.organizationId}`;
  expect(await createStatusPage(rival, { name: "B", address: "gone-team" })).toEqual(TAKEN);
});

it("does not let a name slip through while another page is giving it up", async () => {
  const page = await pageOf(rival, "slow-name");
  let finish!: () => void;
  const release = client.begin(async (tx) => {
    await tx`UPDATE status_pages SET address = NULL WHERE id = ${page.id}`;
    await new Promise<void>((resolve) => (finish = resolve));
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const claim = createStatusPage(harbor, { name: "A", address: "slow-name" });
  await new Promise((resolve) => setTimeout(resolve, 300));
  finish();
  await release;
  expect(await claim).toEqual(TAKEN);
});

it("goes back to the generated address alone", async () => {
  const page = await pageOf(harbor, "harbor-goods");
  await publish(page.id);
  expect(await updateStatusPageSettings(harbor, page.id, { address: "" })).toEqual({ ok: true, data: null });
  expect(await addressOf(page.id)).toBeNull();
  expect(await opens("harbor-goods")).toBeNull();
  expect(await opens(page.subdomain)).toBe(page.id);
});

it("changes nothing when the address is refused together with other settings", async () => {
  await pageOf(rival, "rival-page");
  const page = await pageOf(harbor, "harbor-goods");
  expect(await updateStatusPageSettings(harbor, page.id, { name: "New title", address: "rival-page" })).toEqual(TAKEN);
  expect(await mockDatabase.query.statusPages.findFirst({ where: eq(schema.statusPages.id, page.id) })).toMatchObject({ name: "Status", address: "harbor-goods" });
});

it("does not count or log a save that keeps the address", async () => {
  const page = await pageOf(harbor, "harbor-goods");
  mockLimit.mockClear();
  mockAudit.mockClear();
  await updateStatusPageSettings(harbor, page.id, { address: "harbor-goods", name: "New title" });
  expect(mockLimit).not.toHaveBeenCalled();
  expect(mockAudit).not.toHaveBeenCalledWith(expect.objectContaining({ action: "status_page_address_changed" }));
});

it.each([
  ["login", "reserved"],
  ["console", "reserved"],
  ["ab", "3 to 40"],
  ["-shop", "Start and end"],
  ["my_shop", "small letters"],
])("refuses %s on create, on change and in the check", async (address, reason) => {
  const message = expect.stringContaining(reason);
  const page = await pageOf(harbor);
  expect(await createStatusPage(harbor, { name: "A", address })).toEqual({ ok: false, code: "validation", message });
  expect(await updateStatusPageSettings(harbor, page.id, { address })).toEqual({ ok: false, code: "validation", message });
  expect(await checkStatusPageAddress(harbor, address)).toMatchObject({ data: { available: false, message } });
});

it("limits checks per person and changes per organization", async () => {
  const page = await pageOf(harbor);
  mockLimit.mockResolvedValue({ allowed: false });
  expect(await checkStatusPageAddress(harbor, "harbor-goods")).toMatchObject({ ok: false, code: "busy" });
  expect(await createStatusPage(harbor, { name: "A", address: "harbor-goods" })).toMatchObject({ ok: false, code: "busy" });
  expect(await updateStatusPageSettings(harbor, page.id, { address: "harbor-goods" })).toMatchObject({ ok: false, code: "busy" });
  expect(mockLimit.mock.calls).toEqual([["check", harbor.userId], ["change", harbor.organizationId], ["change", harbor.organizationId]]);
});

it("offers no address on an install without a status page domain", async () => {
  process.env.STATUS_PAGE_DOMAIN = "";
  try {
    expect(await createStatusPage(harbor, { name: "A", address: "harbor-goods" })).toMatchObject({ ok: false, code: "validation", message: expect.stringContaining("STATUS_PAGE_DOMAIN") });
    expect((await pageOf(harbor)).address).toBeNull();
  } finally {
    process.env.STATUS_PAGE_DOMAIN = "pages.example.com";
  }
});

describe("the page of the setup step", () => {
  const site = async () => {
    await mockDatabase.insert(schema.projectSetupState).values({ projectId: harbor.projectId, organizationId: harbor.organizationId });
    const [monitor] = await mockDatabase
      .insert(schema.monitors)
      .values({ organizationId: harbor.organizationId, projectId: harbor.projectId, name: "Shop", type: "website", target: "https://harborgoods.com" })
      .returning();
    return monitor!.id;
  };

  it("gets the address when it is made, and when a preview made it before", async () => {
    const monitorId = await site();
    const preview = await getOrCreateFirstStatusPage(harbor, monitorId);
    expect(preview).toMatchObject({ ok: true, data: { address: null, review: false } });
    const named = await getOrCreateFirstStatusPage(harbor, monitorId, "harborgoods");
    // Still not for a second look: nobody edited the page.
    expect(named).toMatchObject({ ok: true, data: { address: "harborgoods", review: false } });
    expect(await getOrCreateFirstStatusPage(harbor, monitorId, "harborgoods")).toEqual(named);
  });

  it("says when the address is taken or not valid, and makes no page", async () => {
    await pageOf(rival, "harborgoods");
    const monitorId = await site();
    expect(await getOrCreateFirstStatusPage(harbor, monitorId, "harborgoods")).toEqual(TAKEN);
    expect(await getOrCreateFirstStatusPage(harbor, monitorId, "login")).toMatchObject({ ok: false, code: "validation" });
    expect(await mockDatabase.$count(schema.statusPages, eq(schema.statusPages.organizationId, harbor.organizationId))).toBe(0);
    await getOrCreateFirstStatusPage(harbor, monitorId);
    expect(await getOrCreateFirstStatusPage(harbor, monitorId, "harborgoods")).toEqual(TAKEN);
    expect(await getOrCreateFirstStatusPage(harbor, monitorId, "login")).toMatchObject({ ok: false, code: "validation" });
  });

  it("leaves someone's own draft alone", async () => {
    const draft = await pageOf(harbor, "own-draft");
    expect(await getOrCreateFirstStatusPage(harbor, await site(), "harborgoods")).toEqual({ ok: true, data: { id: draft.id, address: "own-draft", review: true } });
  });
});
