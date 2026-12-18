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
}));
jest.mock("@/lib/cloudflare-custom-hostnames", () => ({
  removeCustomHostnameQuietly: jest.fn(),
  ensureCustomHostname: jest.fn(),
  isCloudflareSaasEnabled: () => false,
  sweepOrphanCustomHostnames: jest.fn(),
}));
jest.mock("@/lib/status-page-domain", () => ({
  getStatusPageCustomDomainConfigError: () => null,
  getEffectiveStatusPageCnameTarget: () => "cname.example.test",
  getEffectiveStatusPageDomain: () => "status.example.test",
  isReservedStatusPageHostname: () => false,
}));
// No real DNS: the ownership lookup answers from this variable.
let proof: "present" | "absent" | "unknown" = "absent";
// Records per page id for the takeover lookups; a page not listed falls back to `proof`.
const proofByPage = new Map<string, "present" | "absent" | "unknown">();
const lookupProofs = jest.fn(async (_domain: unknown, ids: unknown) =>
  Object.fromEntries((ids as string[]).map((id) => [id, proofByPage.get(id) ?? proof])),
);
jest.mock("@/lib/status-page-domain-check", () => ({
  lookupStatusPageDomainProofs: (d: unknown, ids: unknown) => lookupProofs(d, ids),
  MISSING_PROOF_CHECKS_BEFORE_RELEASE: 7,
}));
jest.mock("bullmq", () => ({ Queue: jest.fn(), Worker: jest.fn() }));
jest.mock("@/lib/queue", () => ({ getRedisConnection: jest.fn() }));
jest.mock("@/lib/status-page-reconciliation", () => ({ reconcileStatusPages: jest.fn() }));
jest.mock("@/lib/consumer-watchdog", () => ({ watchConsumer: jest.fn() }));
jest.mock("@/lib/sentry-lazy", () => ({ checkedTick: jest.fn() }));
jest.mock("@/lib/incident-notifications/delivery-worker", () => ({ enqueuePendingDeliveries: jest.fn(), processDelivery: jest.fn() }));
jest.mock("@/lib/maintenance/windows", () => ({ advanceMaintenanceWindows: jest.fn() }));
jest.mock("@/lib/maintenance/status-page-posts", () => ({ publishMaintenanceOccurrences: jest.fn(), sendMaintenanceReminders: jest.fn() }));
import { updateStatusPageSettings } from "./service";
import { recordDomainCheck } from "@/lib/status-page-scheduler";

const execFileAsync = promisify(execFile);
const name = `status_claim_${randomUUID().replaceAll("-", "")}`;
const DAY = 24 * 60 * 60 * 1000;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let ctx: { userId: string; organizationId: string; projectId: string };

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
  const [organization] = await mockDatabase.insert(schema.organization).values({ name: "Test", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: organization.id, name: "Project" }).returning();
  const [user] = await mockDatabase.insert(schema.user).values({ name: "U", email: `${randomUUID()}@example.com` }).returning();
  ctx = { userId: user.id, organizationId: organization.id, projectId: project.id };
}, 100000);

afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

beforeEach(() => {
  proof = "absent";
  proofByPage.clear();
  logAudit.mockClear();
});

async function page(values: Partial<typeof schema.statusPages.$inferInsert> = {}) {
  const [row] = await mockDatabase
    .insert(schema.statusPages)
    .values({
      organizationId: ctx.organizationId,
      projectId: ctx.projectId,
      name: "Status",
      subdomain: randomUUID().replaceAll("-", ""),
      status: "published",
      ...values,
    })
    .returning();
  return row;
}
const reload = async (id: string) =>
  (await mockDatabase.select().from(schema.statusPages).where(eq(schema.statusPages.id, id)))[0];
const host = () => `s${randomUUID().slice(0, 8)}.example.org`;

describe("claiming a hostname held by another page", () => {
  it("expires an unverified claim from when it was made, not from later edits", async () => {
    const domain = host();
    // Squatter keeps editing (fresh updatedAt) but claimed the hostname long ago.
    const squatter = await page({ customDomain: domain, customDomainClaimedAt: new Date(Date.now() - 8 * DAY), updatedAt: new Date() });
    const owner = await page();
    const result = await updateStatusPageSettings(ctx, owner.id, { customDomain: domain });
    expect(result.ok).toBe(true);
    expect((await reload(squatter.id)).customDomain).toBeNull();
    expect((await reload(owner.id)).customDomain).toBe(domain);
    expect((await reload(owner.id)).customDomainClaimedAt).not.toBeNull();
  });

  it("keeps a recent unverified claim", async () => {
    const domain = host();
    const holder = await page({ customDomain: domain, customDomainClaimedAt: new Date() });
    const claimant = await page();
    expect(await updateStatusPageSettings(ctx, claimant.id, { customDomain: domain })).toMatchObject({ ok: false, code: "conflict" });
    expect((await reload(holder.id)).customDomain).toBe(domain);
  });

  it("treats a claim with no claimed_at as claimed at its last edit", async () => {
    const stale = host();
    const old = await page({ customDomain: stale, updatedAt: new Date(Date.now() - 8 * DAY) });
    expect((await updateStatusPageSettings(ctx, (await page()).id, { customDomain: stale })).ok).toBe(true);
    expect((await reload(old.id)).customDomain).toBeNull();
    const fresh = host();
    await page({ customDomain: fresh, updatedAt: new Date() });
    expect(await updateStatusPageSettings(ctx, (await page()).id, { customDomain: fresh })).toMatchObject({ ok: false, code: "conflict" });
  });

  it("does not take a hostname whose holder's own TXT record is still there (stale record of a former owner)", async () => {
    const domain = host();
    const holder = await page({ customDomain: domain, customDomainVerified: true, customDomainClaimedAt: new Date() });
    const former = await page();
    proofByPage.set(former.id, "present");
    proofByPage.set(holder.id, "present");
    expect(await updateStatusPageSettings(ctx, former.id, { customDomain: domain })).toMatchObject({ ok: false, code: "conflict" });
    expect((await reload(holder.id)).customDomainVerified).toBe(true);
  });

  it("rolls the release back when the claimant page was deleted during the lookup", async () => {
    const domain = host();
    const holder = await page({ customDomain: domain, customDomainVerified: true, customDomainClaimedAt: new Date() });
    const claimant = await page();
    proofByPage.set(claimant.id, "present");
    proofByPage.set(holder.id, "absent");
    lookupProofs.mockImplementationOnce(async () => {
      await mockDatabase.delete(schema.statusPages).where(eq(schema.statusPages.id, claimant.id));
      return { [claimant.id]: "present", [holder.id]: "absent" };
    });
    expect(await updateStatusPageSettings(ctx, claimant.id, { customDomain: domain })).toMatchObject({ ok: false, code: "not_found" });
    expect((await reload(holder.id)).customDomain).toBe(domain);
    expect((await reload(holder.id)).customDomainVerified).toBe(true);
  });

  it("builds the ownership proof from the stored page id, not the raw route param", async () => {
    const domain = host();
    await page({ customDomain: domain, customDomainVerified: true, customDomainClaimedAt: new Date() });
    const claimant = await page();
    await updateStatusPageSettings(ctx, claimant.id.toUpperCase(), { customDomain: domain });
    expect(lookupProofs).toHaveBeenLastCalledWith(domain, [claimant.id, expect.any(String)]);
  });

  it("does not take a hostname when the proof lookup is inconclusive", async () => {
    const domain = host();
    await page({ customDomain: domain, customDomainVerified: true, customDomainClaimedAt: new Date() });
    proof = "unknown";
    expect(await updateStatusPageSettings(ctx, (await page()).id, { customDomain: domain })).toMatchObject({ ok: false, code: "conflict" });
  });

  it("does not take a verified hostname without ownership proof", async () => {
    const domain = host();
    const holder = await page({ customDomain: domain, customDomainVerified: true, customDomainClaimedAt: new Date(Date.now() - 30 * DAY) });
    const claimant = await page();
    expect(await updateStatusPageSettings(ctx, claimant.id, { customDomain: domain })).toMatchObject({ ok: false, code: "conflict" });
    expect((await reload(holder.id)).customDomainVerified).toBe(true);
  });

  it("lets a claimant whose TXT proof resolves take a verified hostname", async () => {
    const domain = host();
    const holder = await page({ customDomain: domain, customDomainVerified: true, customDomainClaimedAt: new Date() });
    const claimant = await page();
    proofByPage.set(claimant.id, "present");
    proofByPage.set(holder.id, "absent");
    expect((await updateStatusPageSettings(ctx, claimant.id, { customDomain: domain })).ok).toBe(true);
    expect(lookupProofs).toHaveBeenCalledWith(domain, [claimant.id, holder.id]); // one lookup for both pages
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "status_page_domain_released", resourceId: holder.id, organizationId: ctx.organizationId }));
    const released = await reload(holder.id);
    expect(released.customDomain).toBeNull();
    expect(released.customDomainVerified).toBe(false);
    expect((await reload(claimant.id)).customDomain).toBe(domain);
    expect((await reload(claimant.id)).customDomainVerified).toBe(false);
  });
});

// One daily check, a day after the previous one.
async function dailyCheck(id: string, domain: string, result: Parameters<typeof recordDomainCheck>[2]) {
  await mockDatabase.update(schema.statusPages).set({ customDomainLastCheckedAt: new Date(Date.now() - 2 * DAY) }).where(eq(schema.statusPages.id, id));
  return recordDomainCheck(id, domain, result);
}

describe("daily domain check", () => {
  it("releases the verification after seven consecutive missing-proof checks", async () => {
    const domain = host();
    const held = await page({ customDomain: domain, customDomainVerified: true });
    for (let day = 1; day <= 6; day++) {
      expect(await dailyCheck(held.id, domain, "unproven")).toEqual({ held: true, released: false });
    }
    expect((await reload(held.id)).customDomainMissingProofChecks).toBe(6);
    expect(await dailyCheck(held.id, domain, "unproven")).toEqual({ held: false, released: true });
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "status_page_domain_released", resourceId: held.id, metadata: expect.objectContaining({ reason: "ownership_proof_missing_7_days" }) }));
    const after = await reload(held.id);
    expect(after.customDomainVerified).toBe(false);
    expect(after.customDomainMissingProofChecks).toBe(0);
    expect(after.customDomain).toBe(domain);
  });

  it("resets on a good check and ignores an unavailable resolver", async () => {
    const domain = host();
    const held = await page({ customDomain: domain, customDomainVerified: true });
    for (let i = 0; i < 3; i++) await dailyCheck(held.id, domain, "unproven");
    await dailyCheck(held.id, domain, "unavailable");
    expect((await reload(held.id)).customDomainMissingProofChecks).toBe(3);
    await dailyCheck(held.id, domain, "valid");
    expect((await reload(held.id)).customDomainMissingProofChecks).toBe(0);
    expect((await reload(held.id)).customDomainVerified).toBe(true);
  });

  it("counts at most once a day and resets once the proof is back", async () => {
    const domain = host();
    const held = await page({ customDomain: domain, customDomainVerified: true });
    await recordDomainCheck(held.id, domain, "unproven");
    // A second replica's tick moments later is ignored: the row was just checked.
    expect(await recordDomainCheck(held.id, domain, "unproven")).toEqual({ held: false, released: false });
    expect((await reload(held.id)).customDomainMissingProofChecks).toBe(1);
    await mockDatabase.update(schema.statusPages).set({ customDomainLastCheckedAt: new Date(Date.now() - 2 * DAY) }).where(eq(schema.statusPages.id, held.id));
    await recordDomainCheck(held.id, domain, "unresolved"); // proof present, CNAME hidden by a proxy
    expect((await reload(held.id)).customDomainMissingProofChecks).toBe(0);
  });

  it("does nothing for a page that no longer holds the verified domain", async () => {
    const domain = host();
    const held = await page({ customDomain: domain, customDomainVerified: false });
    expect(await recordDomainCheck(held.id, domain, "unproven")).toEqual({ held: false, released: false });
  });
});
