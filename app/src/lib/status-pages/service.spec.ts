/** @jest-environment node */

const chainResult = { value: [] as unknown };
const makeChain = (): Record<string, unknown> => {
  const chain: Record<string, unknown> = {};
  for (const m of ["from", "where", "set", "values", "returning", "innerJoin", "limit", "orderBy", "for"]) {
    chain[m] = jest.fn(() => chain);
  }
  chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
    Promise.resolve(chainResult.value).then(resolve, reject);
  return chain;
};

const pageFindFirst = jest.fn();
const componentFindFirst = jest.fn();
const componentFindMany = jest.fn();
const serviceFindFirst = jest.fn();
const select = jest.fn((..._a: unknown[]) => makeChain());
const insert = jest.fn(() => makeChain());
const update = jest.fn(() => makeChain());
const del = jest.fn(() => makeChain());
const txSelect = jest.fn((..._a: unknown[]) => makeChain());
const transaction = jest.fn(async (run: (tx: unknown) => unknown) =>
  run({
    // Open automatic incidents of a deleted component (resolved in the same transaction; covered by the DB spec).
    query: { statusPages: { findFirst: (...a: unknown[]) => pageFindFirst(...a) }, incidents: { findMany: async () => [] } },
    select: (...a: unknown[]) => (txSelect as jest.Mock)(...a),
    update: (...a: unknown[]) => (update as jest.Mock)(...a),
    insert: (...a: unknown[]) => (insert as jest.Mock)(...a),
    delete: (...a: unknown[]) => (del as jest.Mock)(...a),
  })
);

const notifyStatusPageClosed = jest.fn();
jest.mock("@/lib/incident-notifications/notify-status-page-closed", () => ({ notifyStatusPageClosed: (...a: unknown[]) => notifyStatusPageClosed(...a) }));
jest.mock("@/utils/db", () => ({
  db: {
    query: {
      statusPages: { findFirst: (...a: unknown[]) => pageFindFirst(...a) },
      statusPageComponents: {
        findFirst: (...a: unknown[]) => componentFindFirst(...a),
        findMany: (...a: unknown[]) => componentFindMany(...a),
      },
      sreServices: { findFirst: (...a: unknown[]) => serviceFindFirst(...a) },
    },
    select: (...a: unknown[]) => (select as jest.Mock)(...a),
    insert: (...a: unknown[]) => (insert as jest.Mock)(...a),
    update: (...a: unknown[]) => (update as jest.Mock)(...a),
    delete: (...a: unknown[]) => (del as jest.Mock)(...a),
    transaction: (...a: unknown[]) => (transaction as jest.Mock)(...a),
  },
}));
const logAuditEvent = jest.fn();
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: (...a: unknown[]) => logAuditEvent(...a) }));
const insertWithinPlanLimit = jest.fn();
jest.mock("@/lib/middleware/plan-limit-lock", () => ({
  insertWithinPlanLimit: (...a: unknown[]) => insertWithinPlanLimit(...a),
  notInDeletedProject: () => "live-project-predicate",
  PlanLimitBusyError: class extends Error {},
}));
const checkStatusPageLimit = jest.fn();
const publishedPage = jest.fn((..._a: unknown[]) => "published-page-predicate");
jest.mock("@/lib/billing/plan-caps", () => ({ publishedPage: (...a: unknown[]) => publishedPage(...a) }));
const checkFeatureAvailability = jest.fn();
const checkResumeWithinPlan = jest.fn(async (): Promise<{ allowed: boolean; error?: string }> => ({ allowed: true }));
jest.mock("@/lib/middleware/plan-enforcement", () => ({
  checkStatusPageLimit: (...a: unknown[]) => checkStatusPageLimit(...a),
  checkFeatureAvailability: (...a: unknown[]) => checkFeatureAvailability(...a),
  checkResumeWithinPlan: (...a: unknown[]) => checkResumeWithinPlan(...(a as [])),
}));
const updateComponentStatus = jest.fn();
jest.mock("@/lib/status-aggregation.service", () => ({
  statusAggregationService: { updateComponentStatus: (...a: unknown[]) => updateComponentStatus(...a) },
}));
const configError = jest.fn();
jest.mock("@/lib/status-page-domain", () => ({
  getStatusPageCustomDomainConfigError: () => configError(),
  getEffectiveStatusPageCnameTarget: () => "cname.example.test",
  getEffectiveStatusPageDomain: () => "status.example.test",
  isReservedStatusPageHostname: (host: string, base: string) => host === base || host.endsWith(`.${base}`),
}));
const blockUntilSubscribed = jest.fn();
jest.mock("@/lib/services/subscription-service", () => {
  class SubscriptionAccessDeniedError extends Error {
    constructor(message: string, readonly reason?: string) {
      super(message);
    }
  }
  return {
    SubscriptionAccessDeniedError,
    subscriptionService: {
      blockUntilSubscribed: (...a: unknown[]) => blockUntilSubscribed(...a),
      requireValidPolarCustomer: jest.fn(),
    },
  };
});
const retireOrphanedSubscribers = jest.fn();
jest.mock("@/lib/incident-notifications/retire-orphaned-subscribers", () => ({
  retireOrphanedSubscribers: (...a: unknown[]) => retireOrphanedSubscribers(...a),
}));
const removeCustomHostnameQuietly = jest.fn();
jest.mock("@/lib/cloudflare-custom-hostnames", () => ({ removeCustomHostnameQuietly: (...a: unknown[]) => removeCustomHostnameQuietly(...a) }));
jest.mock("@/lib/status-page-domain-check", () => ({ lookupStatusPageDomainProofs: async (_d: string, ids: string[]) => Object.fromEntries(ids.map((id) => [id, "absent"])) }));
jest.mock("@/lib/asset-proxy", () => ({ generateProxyUrl: (v: string | null) => v }));

import {
  checkPublishPreconditions,
  createComponent,
  createStatusPage,
  deleteComponent,
  findServerManagedKeyError,
  listComponents,
  setStatusPagePublished,
  toComponentDto,
  updateComponent,
  updateComponentFieldsSchema,
  updateStatusPageSettings,
} from "./service";
import { SubscriptionAccessDeniedError } from "@/lib/services/subscription-service";

const ctx = { userId: "user-1", organizationId: "org-1", projectId: "project-1", projectName: "P" };
const pageId = "00000000-0000-4000-8000-000000000001";
const compId = "00000000-0000-4000-8000-000000000002";
const monitorA = "00000000-0000-4000-8000-0000000000a1";

describe("status page service", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    chainResult.value = [];
    checkFeatureAvailability.mockResolvedValue({ available: true });
    configError.mockReturnValue(null);
    blockUntilSubscribed.mockResolvedValue(undefined);
  });

  describe("findServerManagedKeyError", () => {
    it("flags subdomain and customDomainVerified", () => {
      expect(findServerManagedKeyError({ subdomain: "x" })).toContain("subdomain");
      expect(findServerManagedKeyError({ customDomainVerified: true })).toContain("customDomainVerified");
      expect(findServerManagedKeyError({ name: "ok" })).toBeNull();
    });
  });

  describe("createStatusPage", () => {
    it("rejects an empty name", async () => {
      const result = await createStatusPage(ctx, { name: "" });
      expect(result).toMatchObject({ ok: false, code: "validation" });
      expect(insertWithinPlanLimit).not.toHaveBeenCalled();
    });

    it("maps a plan-limit rejection to forbidden with the original message", async () => {
      insertWithinPlanLimit.mockResolvedValue({ ok: false, busy: false, check: { error: "Limit reached" } });
      const result = await createStatusPage(ctx, { name: "Acme" });
      expect(result).toEqual({ ok: false, code: "forbidden", message: "Limit reached" });
    });

    it("rejects a whitespace-only name and an over-long description", async () => {
      expect(await createStatusPage(ctx, { name: "   " })).toMatchObject({ ok: false, code: "validation" });
      expect(await createStatusPage(ctx, { name: "ok", pageDescription: "x".repeat(2001) })).toMatchObject({
        ok: false,
        code: "validation",
      });
      expect(insertWithinPlanLimit).not.toHaveBeenCalled();
    });

    it("returns a generic message and never the raw database error", async () => {
      const spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
      insertWithinPlanLimit.mockRejectedValue(new Error('duplicate key value violates unique constraint "status_pages_subdomain_key"'));
      const result = await createStatusPage(ctx, { name: "Acme" });
      expect(result).toEqual({ ok: false, code: "internal", message: "Failed to create status page. Please try again." });
      expect(JSON.stringify(result)).not.toContain("duplicate key");
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
    });

    it("counts published pages only (drafts take no slot), as the usage card and publish do", async () => {
      const where = jest.fn(async () => [{ count: 2 }]);
      const tx = { select: () => ({ from: () => ({ where }) }) };
      insertWithinPlanLimit.mockImplementation(async (opts: { countRows: (t: unknown) => Promise<number> }) => {
        expect(await opts.countRows(tx)).toBe(2);
        return { ok: false, busy: false, check: { error: "x" } };
      });
      await createStatusPage(ctx, { name: "Acme" });
      expect(publishedPage).toHaveBeenCalledWith(ctx.organizationId);
      expect(where).toHaveBeenCalledWith("published-page-predicate");
    });

    it("lets an org at its published cap still create a draft (creation spends no published slot)", async () => {
      checkStatusPageLimit.mockResolvedValue({ allowed: true, limit: 2 });
      insertWithinPlanLimit.mockImplementation(async (opts: { check: (o: string, n: number) => Promise<unknown> }) => {
        // The lock passes the published count (2 = the cap); creation must still be allowed.
        expect(await opts.check("org-1", 2)).toMatchObject({ allowed: true });
        return { ok: false, busy: true };
      });
      await createStatusPage(ctx, { name: "Acme" });
      expect(checkStatusPageLimit).toHaveBeenCalledWith("org-1", 0);
    });

    describe("total page ceiling (drafts + published, not archived)", () => {
      // Runs the creation callbacks the way insertWithinPlanLimit does: check, then insert under the lock.
      const run = async (existing: number, limit: number | undefined) => {
        checkStatusPageLimit.mockResolvedValue({ allowed: true, limit });
        const insertRow = jest.fn(() => ({ values: () => ({ returning: async () => [{ id: "sp-1", subdomain: "s" }] }) }));
        const executor = {
          select: () => ({ from: () => ({ where: async () => [{ count: existing }] }) }),
          insert: insertRow,
        };
        insertWithinPlanLimit.mockImplementation(async (opts: {
          check: (o: string, n: number) => Promise<unknown>; insert: (e: unknown) => Promise<unknown>;
        }) => {
          await opts.check("org-1", 0);
          return { ok: true, row: await opts.insert(executor) };
        });
        return { result: await createStatusPage(ctx, { name: "Acme" }), insertRow };
      };

      it("refuses at 3x the plan cap with a clear message and inserts nothing", async () => {
        const { result, insertRow } = await run(6, 2);
        expect(result).toEqual({
          ok: false, code: "forbidden",
          message: "You have too many draft status pages. Delete unused drafts to create a new one.",
        });
        expect(insertRow).not.toHaveBeenCalled();
      });

      it("allows creation just below the ceiling", async () => {
        const { result, insertRow } = await run(5, 2);
        expect(result).toMatchObject({ ok: true });
        expect(insertRow).toHaveBeenCalled();
      });

      it("applies no ceiling when no plan limit applies", async () => {
        expect((await run(1000, undefined)).result).toMatchObject({ ok: true });
      });
    });

    it("maps a busy lock to busy", async () => {
      insertWithinPlanLimit.mockResolvedValue({ ok: false, busy: true });
      expect(await createStatusPage(ctx, { name: "Acme" })).toMatchObject({ ok: false, code: "busy" });
    });

    it("generates the subdomain on the server and audits", async () => {
      let inserted: Record<string, unknown> | undefined;
      insertWithinPlanLimit.mockImplementation(async (opts: { insert: (e: unknown) => Promise<unknown> }) => {
        const executor = {
          insert: () => ({
            values: (v: Record<string, unknown>) => {
              inserted = v;
              return { returning: async () => [{ id: pageId, subdomain: v.subdomain, name: v.name }] };
            },
          }),
        };
        return { ok: true, row: await opts.insert(executor) };
      });
      const result = await createStatusPage(ctx, { name: "Acme", subdomain: "evil" } as never);
      expect(result.ok).toBe(true);
      expect(inserted?.subdomain).toMatch(/^[0-9a-f]{32}$/);
      expect(inserted).toMatchObject({ projectId: "project-1", organizationId: "org-1", status: "draft" });
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "status_page_created" }));
    });
  });

  describe("updateStatusPageSettings", () => {
    beforeEach(() => {
      chainResult.value = [{ id: pageId }]; // the row the save wrote
    });

    it("returns not_found for a page outside the project", async () => {
      pageFindFirst.mockResolvedValue(undefined);
      expect(await updateStatusPageSettings(ctx, pageId, { name: "x" })).toMatchObject({ ok: false, code: "not_found" });
      expect(update).not.toHaveBeenCalled();
    });

    it("rejects an invalid hex colour", async () => {
      expect(await updateStatusPageSettings(ctx, pageId, { cssFontColor: "red" })).toMatchObject({
        ok: false,
        code: "validation",
      });
    });

    it("rejects a title made only of spaces", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId, customDomain: null });
      expect(await updateStatusPageSettings(ctx, pageId, { name: "   " })).toMatchObject({
        ok: false,
        code: "validation",
      });
      expect(update).not.toHaveBeenCalled();
    });

    it("rejects an unknown time zone and accepts a known one", async () => {
      expect(await updateStatusPageSettings(ctx, pageId, { timezone: "Not/AZone" })).toEqual({
        ok: false,
        code: "validation",
        message: "Unknown time zone",
      });

      pageFindFirst.mockResolvedValue({ id: pageId, customDomain: null });
      const chain = makeChain();
      update.mockReturnValueOnce(chain);
      expect((await updateStatusPageSettings(ctx, pageId, { timezone: "Europe/Berlin" })).ok).toBe(true);
      expect(chain.set).toHaveBeenCalledWith(expect.objectContaining({ timezone: "Europe/Berlin" }));
    });

    it("rejects a reserved custom domain host", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId, customDomain: null });
      const result = await updateStatusPageSettings(ctx, pageId, { customDomain: "foo.status.example.test" });
      expect(result).toMatchObject({ ok: false, code: "validation" });
      expect(update).not.toHaveBeenCalled();
    });

    it("rejects a custom domain without a dot", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId, customDomain: null });
      const result = await updateStatusPageSettings(ctx, pageId, { customDomain: "oc-qa" });
      expect(result).toMatchObject({ ok: false, code: "validation" });
      expect(update).not.toHaveBeenCalled();
    });

    it("refuses a language no page can be shown in, but not a saved one sent back unchanged", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId, language: "en" });
      expect(await updateStatusPageSettings(ctx, pageId, { language: "xx" })).toEqual({
        ok: false,
        code: "validation",
        message: 'Status pages are not available in the language "xx"',
      });
      expect(update).not.toHaveBeenCalled();
      for (const [saved, language] of [["en", "pt-BR"], ["en", "nb"], ["xx", "xx"]]) {
        pageFindFirst.mockResolvedValue({ id: pageId, language: saved });
        update.mockReturnValueOnce(makeChain());
        expect((await updateStatusPageSettings(ctx, pageId, { language })).ok).toBe(true);
      }
    });

    it("still saves other settings when an older one-word custom domain is unchanged", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId, customDomain: "intranet" });
      const chain = makeChain();
      update.mockReturnValueOnce(chain);
      expect((await updateStatusPageSettings(ctx, pageId, { customDomain: "intranet", headline: "Hi" })).ok).toBe(true);
    });

    it("maps an unavailable custom-domain feature to forbidden", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId, customDomain: null });
      checkFeatureAvailability.mockResolvedValue({ available: false, error: "Not on your plan" });
      expect(await updateStatusPageSettings(ctx, pageId, { customDomain: "status.acme.com" })).toEqual({
        ok: false,
        code: "forbidden",
        message: "Not on your plan",
      });
    });

    it("maps a domain already used by another page to conflict", async () => {
      pageFindFirst.mockResolvedValueOnce({ id: pageId, customDomain: null }).mockResolvedValueOnce({ id: "other" }).mockResolvedValueOnce({ id: "other" }); // holder lookup, then the in-transaction check
      expect(await updateStatusPageSettings(ctx, pageId, { customDomain: "status.acme.com" })).toMatchObject({
        ok: false,
        code: "conflict",
      });
    });

    it("runs the release, uniqueness check and update in one transaction and aborts it on conflict", async () => {
      transaction.mockClear();
      pageFindFirst.mockResolvedValueOnce({ id: pageId, customDomain: null }).mockResolvedValueOnce({ id: "other" }).mockResolvedValueOnce({ id: "other" }); // holder lookup, then the in-transaction check
      update.mockClear();
      const result = await updateStatusPageSettings(ctx, pageId, { customDomain: "status.acme.com" });
      expect(result).toMatchObject({ ok: false, code: "conflict" });
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledTimes(1); // only the release; the page update never ran, and the throw rolls the release back
    });

    it("releases a stale unverified reservation of the hostname before claiming it", async () => {
      pageFindFirst.mockResolvedValueOnce({ id: pageId, customDomain: null }).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
      chainResult.value = [{ id: pageId }];
      await updateStatusPageSettings(ctx, pageId, { customDomain: "status.acme.com" });
      const sets = update.mock.results.map((r) => (r.value as { set: jest.Mock }).set.mock.calls[0]?.[0]);
      expect(sets[0]).toEqual({ customDomain: null, customDomainVerified: false, customDomainClaimedAt: null, customDomainMissingProofChecks: 0 });
    });

    it("maps a unique-violation to conflict", async () => {
      pageFindFirst.mockResolvedValueOnce({ id: pageId, customDomain: null }).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
      update.mockImplementationOnce(() => makeChain()); // stale-reservation release
      update.mockImplementationOnce(() => {
        throw Object.assign(new Error("dup"), { code: "23505" });
      });
      expect(await updateStatusPageSettings(ctx, pageId, { customDomain: "status.acme.com" })).toMatchObject({
        ok: false,
        code: "conflict",
      });
    });

    it("resets verification when the domain changes and nulls an empty domain", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId, customDomain: "old.acme.com" });
      const chain = makeChain();
      update.mockReturnValueOnce(chain);
      const result = await updateStatusPageSettings(ctx, pageId, { customDomain: "" });
      expect(result.ok).toBe(true);
      expect(chain.set).toHaveBeenCalledWith(
        expect.objectContaining({ customDomain: null, customDomainVerified: false })
      );
      expect(removeCustomHostnameQuietly).toHaveBeenCalledWith("old.acme.com");
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "status_page_settings_updated" }));
    });
  });

  describe("setStatusPagePublished", () => {
    it("blocks publishing without subscription access", async () => {
      blockUntilSubscribed.mockRejectedValue(new SubscriptionAccessDeniedError("Trial ended", "subscription_required"));
      expect(await setStatusPagePublished(ctx, pageId, "published")).toEqual({
        ok: false,
        code: "forbidden",
        message: "Trial ended",
      });
    });

    it("requires a public component to publish", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId });
      componentFindFirst.mockResolvedValue(undefined);
      expect(await setStatusPagePublished(ctx, pageId, "published")).toMatchObject({ ok: false, code: "validation" });
    });

    it("archives via the unpublish path and audits as archived", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId });
      chainResult.value = [{ id: pageId, name: "n", subdomain: "s", status: "archived" }];
      const [notLive, chain] = [makeChain(), makeChain()];
      (notLive.returning as jest.Mock).mockResolvedValueOnce([]);
      update.mockReturnValueOnce(notLive).mockReturnValueOnce(chain);
      const result = await setStatusPagePublished(ctx, pageId, "archived");
      expect(result.ok).toBe(true);
      expect(chain.set).toHaveBeenCalledWith(expect.objectContaining({ status: "archived" }));
      expect(blockUntilSubscribed).not.toHaveBeenCalled();
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "status_page_archived" }));
      expect(notifyStatusPageClosed).not.toHaveBeenCalled(); // it was not live, so nobody is waiting on it
    });

    it("sends the closing notice when a published page is unpublished", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId, status: "published" });
      chainResult.value = [{ id: pageId, name: "n", subdomain: "s", status: "draft" }];
      update.mockReturnValueOnce(makeChain());
      expect((await setStatusPagePublished(ctx, pageId, "draft")).ok).toBe(true);
      expect(notifyStatusPageClosed).toHaveBeenCalledWith(pageId);
    });

    it("sends the closing notice for a page that was published after it was read", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId, status: "draft" });
      chainResult.value = [{ id: pageId, name: "n", subdomain: "s", status: "archived" }];
      update.mockReturnValueOnce(makeChain());
      expect((await setStatusPagePublished(ctx, pageId, "archived")).ok).toBe(true);
      expect(notifyStatusPageClosed).toHaveBeenCalledWith(pageId);
    });

    it("sends no closing notice when a concurrent unpublish already took the page offline", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId, status: "published" });
      chainResult.value = [{ id: pageId, name: "n", subdomain: "s", status: "draft" }];
      const lost = makeChain();
      (lost.returning as jest.Mock).mockResolvedValueOnce([]); // the guarded update matches no published row
      update.mockReturnValueOnce(lost).mockReturnValueOnce(makeChain());
      expect((await setStatusPagePublished(ctx, pageId, "draft")).ok).toBe(true);
      expect(notifyStatusPageClosed).not.toHaveBeenCalled();
    });
  });

  describe("checkPublishPreconditions", () => {
    it("fails without a public component and performs no write", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId });
      componentFindFirst.mockResolvedValue(undefined);
      expect(await checkPublishPreconditions(ctx, pageId)).toMatchObject({ ok: false, code: "validation" });
      expect(update).not.toHaveBeenCalled();
    });

    it("passes with ownership, subscription and a visible component", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId });
      componentFindFirst.mockResolvedValue({ id: compId });
      expect(await checkPublishPreconditions(ctx, pageId)).toMatchObject({ ok: true });
    });

    it("keeps an archived page offline while the plan's published pages are used up", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId, status: "archived" });
      componentFindFirst.mockResolvedValue({ id: compId });
      checkResumeWithinPlan.mockResolvedValueOnce({ allowed: false, error: "Your plus plan allows 5 published status pages." });
      expect(await checkPublishPreconditions(ctx, pageId)).toEqual({ ok: false, code: "forbidden", message: "Your plus plan allows 5 published status pages." });
      expect(checkResumeWithinPlan).toHaveBeenCalledWith("org-1", "status_page");
    });

    it("does not count a page against the cap when it is already published", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId, status: "published" });
      componentFindFirst.mockResolvedValue({ id: compId });
      checkResumeWithinPlan.mockClear();
      expect(await checkPublishPreconditions(ctx, pageId)).toMatchObject({ ok: true });
      expect(checkResumeWithinPlan).not.toHaveBeenCalled();
    });

    it("blocks without subscription access", async () => {
      blockUntilSubscribed.mockRejectedValue(new SubscriptionAccessDeniedError("Trial ended", "subscription_required"));
      expect(await checkPublishPreconditions(ctx, pageId)).toEqual({ ok: false, code: "forbidden", message: "Trial ended" });
    });
  });

  describe("components", () => {
    it("lists components with monitorIds", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId });
      componentFindMany.mockResolvedValue([
        { id: compId, name: "API", description: null, position: 1, monitors: [{ monitorId: monitorA }], status: "operational", aggregationMethod: "worst_case", failureThreshold: 1, autoCreateIncidents: false, serviceId: null },
      ]);
      const result = await listComponents(ctx, pageId);
      expect(result).toMatchObject({ ok: true, data: { components: [{ id: compId, monitorIds: [monitorA], position: 1 }] } });
    });

    it("404s a component create on another project's page", async () => {
      pageFindFirst.mockResolvedValue(undefined);
      expect(await createComponent(ctx, pageId, { name: "API" })).toMatchObject({ ok: false, code: "not_found" });
      expect(insert).not.toHaveBeenCalled();
    });

    it("rejects monitorIds that do not all belong to the project", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId });
      chainResult.value = []; // monitor lookup returns nothing
      const result = await createComponent(ctx, pageId, { name: "API", monitorIds: [monitorA] });
      expect(result).toEqual({
        ok: false,
        code: "validation",
        message: "One or more monitors not found or access denied",
      });
      expect(insert).not.toHaveBeenCalled();
    });

    it("creates a component, links monitors and aggregates status", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId });
      const compRow = { id: compId, name: "API", statusPageId: pageId };
      chainResult.value = [{ id: monitorA }];
      insert.mockImplementation(() => {
        const c = makeChain();
        (c.returning as jest.Mock).mockImplementation(() => Promise.resolve([compRow]));
        return c;
      });
      componentFindFirst.mockResolvedValue(compRow);
      const result = await createComponent(ctx, pageId, { name: "API", monitorIds: [monitorA] });
      expect(result).toMatchObject({ ok: true, data: { monitorIds: [monitorA] } });
      expect(insert).toHaveBeenCalledTimes(2);
      expect(transaction).toHaveBeenCalledTimes(1); // row and monitor links commit together
      expect(updateComponentStatus).toHaveBeenCalledWith(compId);
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "component_created" }));
    });

    it("collapses duplicate monitorIds before the ownership check", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId });
      chainResult.value = [{ id: monitorA }]; // one distinct monitor exists
      insert.mockImplementation(() => {
        const c = makeChain();
        (c.returning as jest.Mock).mockImplementation(() => Promise.resolve([{ id: compId, name: "API" }]));
        return c;
      });
      componentFindFirst.mockResolvedValue({ id: compId, name: "API" });
      const result = await createComponent(ctx, pageId, { name: "API", monitorIds: [monitorA, monitorA] });
      expect(result).toMatchObject({ ok: true, data: { monitorIds: [monitorA] } });
    });

    it("returns a failure and runs no aggregation when the monitor links cannot be written", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId });
      chainResult.value = [{ id: monitorA }];
      transaction.mockRejectedValueOnce(new Error("insert or update on table violates foreign key constraint"));
      const result = await createComponent(ctx, pageId, { name: "API", monitorIds: [monitorA] });
      expect(result).toMatchObject({ ok: false, code: "internal" });
      expect(JSON.stringify(result)).not.toContain("foreign key");
      expect(updateComponentStatus).not.toHaveBeenCalled();
      expect(logAuditEvent).not.toHaveBeenCalled();
    });

    it("rejects more than 100 monitorIds", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId });
      const many = Array.from({ length: 101 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
      expect(await createComponent(ctx, pageId, { name: "API", monitorIds: many })).toMatchObject({
        ok: false,
        code: "validation",
      });
    });

    it("replaces monitor links inside a transaction on update", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId });
      componentFindFirst.mockResolvedValue({ id: compId, name: "API" });
      chainResult.value = [{ id: monitorA }];
      const result = await updateComponent(ctx, pageId, compId, { monitorIds: [monitorA], status: "operational" });
      expect(result.ok).toBe(true);
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledTimes(1); // row update is inside the same transaction
      expect(del).toHaveBeenCalledTimes(1);
    });

    it("keeps existing monitor weights when monitorIds change without monitorWeights", async () => {
      const monitorB = "00000000-0000-4000-8000-0000000000b2";
      pageFindFirst.mockResolvedValue({ id: pageId });
      componentFindFirst.mockResolvedValue({ id: compId, name: "API" });
      chainResult.value = [{ id: monitorA }, { id: monitorB }];
      const weights = { from: () => weights, where: () => Promise.resolve([{ monitorId: monitorA, weight: 3 }]) };
      txSelect.mockReturnValueOnce(makeChain() as never); // the monitor lock comes first in the transaction
      txSelect.mockReturnValueOnce(weights as never);
      const insertChain = makeChain();
      insert.mockReturnValueOnce(insertChain as never);

      const result = await updateComponent(ctx, pageId, compId, { monitorIds: [monitorA, monitorB], status: "operational" });
      expect(result.ok).toBe(true);
      expect(insertChain.values).toHaveBeenCalledWith([
        expect.objectContaining({ monitorId: monitorA, weight: 3 }),
        expect.objectContaining({ monitorId: monitorB, weight: 1 }),
      ]);
    });

    it("uses explicit monitorWeights without reading the existing ones", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId });
      componentFindFirst.mockResolvedValue({ id: compId, name: "API" });
      chainResult.value = [{ id: monitorA }];
      const insertChain = makeChain();
      insert.mockReturnValueOnce(insertChain as never);

      await updateComponent(ctx, pageId, compId, { monitorIds: [monitorA], monitorWeights: { [monitorA]: 5 }, status: "operational" });
      expect(txSelect).toHaveBeenCalledTimes(1); // only the monitor lock, never the existing weights
      expect(insertChain.values).toHaveBeenCalledWith([expect.objectContaining({ monitorId: monitorA, weight: 5 })]);
    });

    it("answers not found when the component is deleted during the write, without linking monitors", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId });
      componentFindFirst.mockResolvedValue({ id: compId, name: "API" });
      chainResult.value = [{ id: monitorA }];
      const gone = makeChain();
      (gone.returning as jest.Mock).mockResolvedValue([]);
      update.mockReturnValueOnce(gone);
      expect(await updateComponent(ctx, pageId, compId, { monitorIds: [monitorA] })).toMatchObject({ ok: false, code: "not_found" });
      expect(insert).not.toHaveBeenCalled();
      expect(logAuditEvent).not.toHaveBeenCalled();
    });

    it("maps a monitor that began deleting during the write to a validation error, not a 500", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId });
      componentFindFirst.mockResolvedValue({ id: compId, name: "API" });
      chainResult.value = [{ id: monitorA }];
      transaction.mockRejectedValueOnce(Object.assign(new Error("monitor is being deleted"), { code: "DL001" }));
      expect(await updateComponent(ctx, pageId, compId, { monitorIds: [monitorA] })).toEqual({
        ok: false, code: "validation", message: "One or more monitors not found or access denied",
      });
      transaction.mockRejectedValueOnce(Object.assign(new Error("x"), { cause: { code: "DL001" } }));
      expect(await createComponent(ctx, pageId, { name: "API", monitorIds: [monitorA] })).toMatchObject({ ok: false, code: "validation" });
    });

    it("rejects the update when the locked monitor set no longer matches (monitor flagged after the first check)", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId });
      componentFindFirst.mockResolvedValue({ id: compId, name: "API" });
      chainResult.value = [{ id: monitorA }];
      const emptyLock = makeChain();
      emptyLock.then = (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve);
      txSelect.mockReturnValueOnce(emptyLock as never);
      expect(await updateComponent(ctx, pageId, compId, { monitorIds: [monitorA] })).toMatchObject({ ok: false, code: "validation" });
      expect(del).not.toHaveBeenCalled();
    });

    it("rejects a whitespace-only component name", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId });
      expect(await createComponent(ctx, pageId, { name: "   " })).toMatchObject({ ok: false, code: "validation" });
      expect(await updateComponent(ctx, pageId, compId, { name: " " })).toMatchObject({ ok: false, code: "validation" });
    });

    it("404s update of a component not on the page", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId });
      componentFindFirst.mockResolvedValue(undefined);
      expect(await updateComponent(ctx, pageId, compId, { name: "x" })).toMatchObject({ ok: false, code: "not_found" });
    });

    it("404s delete of a component on another page", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId });
      componentFindFirst.mockResolvedValue(undefined);
      expect(await deleteComponent(ctx, pageId, compId)).toMatchObject({ ok: false, code: "not_found" });
      expect(del).not.toHaveBeenCalled();
    });

    it("deletes a component and audits", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId });
      componentFindFirst.mockResolvedValue({ id: compId, name: "API" });
      expect(await deleteComponent(ctx, pageId, compId)).toEqual({ ok: true, data: null });
      expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "component_deleted" }));
    });

    it("retires subscribers scoped only to the component before the cascade removes their scope", async () => {
      pageFindFirst.mockResolvedValue({ id: pageId });
      componentFindFirst.mockResolvedValue({ id: compId, name: "API" });
      const order: string[] = [];
      retireOrphanedSubscribers.mockImplementation(async () => void order.push("retire"));
      del.mockImplementationOnce(() => (order.push("delete"), makeChain()));
      await deleteComponent(ctx, pageId, compId);
      expect(retireOrphanedSubscribers).toHaveBeenCalledWith({ componentId: compId }, expect.anything());
      expect(order).toEqual(["retire", "delete"]);
    });

    it("toComponentDto defaults nullable fields", () => {
      const dto = toComponentDto({ id: compId, name: "A", description: null, position: null } as never, []);
      expect(dto).toMatchObject({ id: compId, description: null, position: 0, monitorIds: [] });
    });
  });
});

describe("automatic incident settings", () => {
  it("accepts a real impact and a notify choice, and rejects none or an unknown impact", () => {
    expect(updateComponentFieldsSchema.parse({ autoIncidentImpact: "critical", autoIncidentNotify: false })).toEqual({ autoIncidentImpact: "critical", autoIncidentNotify: false });
    expect(updateComponentFieldsSchema.safeParse({ autoIncidentImpact: "none" }).success).toBe(false);
    expect(updateComponentFieldsSchema.safeParse({ autoIncidentNotify: "yes" }).success).toBe(false);
  });

  it("leaves both unset when a caller sends neither, so the stored defaults stand", () => {
    expect(updateComponentFieldsSchema.parse({ name: "API" })).toEqual({ name: "API" });
  });
});
