jest.mock("@/utils/db", () => ({ db: { query: { statusPages: { findFirst: jest.fn() } }, update: jest.fn() } }));
jest.mock("@/lib/project-context", () => ({ requireProjectContext: jest.fn(async () => ({ userId: "user", organizationId: "org", project: { id: "project" } })) }));
const hasPermission = jest.fn(async () => true);
jest.mock("@/lib/rbac/middleware", () => ({ hasPermission: () => hasPermission() }));
jest.mock("@/lib/deletion/org-state", () => ({ permissionDeniedResult: async (_org: string, message: string) => ({ success: false, error: message, message }) }));
const checkFeatureAvailability = jest.fn();
jest.mock("@/lib/middleware/plan-enforcement", () => ({ checkFeatureAvailability: (...args: unknown[]) => checkFeatureAvailability(...args) }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("node:dns/promises", () => ({ resolve4: jest.fn(async () => ["8.8.8.8"]), resolve6: jest.fn(async () => []), resolveCname: jest.fn(async () => ["cname.example.com"]), resolveTxt: jest.fn() }));
jest.mock("@/lib/status-page-domain", () => ({ getStatusPageCustomDomainConfigError: () => null, getEffectiveStatusPageCnameTarget: () => "cname.example.com", getEffectiveStatusPageDomain: () => "example.com", getStatusPageDomainVerificationTargets: () => ["cname.example.com"], isReservedStatusPageHostname: () => false }));
const isCloudHosted = jest.fn(() => false);
jest.mock("@/lib/feature-flags", () => ({ isCloudHosted: () => isCloudHosted() }));
const ensureCustomHostname = jest.fn();
const isCloudflareSaasEnabled = jest.fn(() => true);
const removeCustomHostnameQuietly = jest.fn();
jest.mock("@/lib/cloudflare-custom-hostnames", () => ({ certificateState: jest.requireActual("@/lib/cloudflare-custom-hostnames").certificateState, ensureCustomHostname: (...args: unknown[]) => ensureCustomHostname(...args), isCloudflareSaasEnabled: () => isCloudflareSaasEnabled(), removeCustomHostnameQuietly: (...args: unknown[]) => removeCustomHostnameQuietly(...args) }));
import { verifyStatusPageDomain } from "./verify-status-page-domain";
import { db } from "@/utils/db";
import { resolve4, resolveCname, resolveTxt } from "node:dns/promises";
const pageId = "00000000-0000-4000-8000-000000000001";
describe("custom domain ownership proof", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    checkFeatureAvailability.mockResolvedValue({ available: true });
    jest.mocked(db.query.statusPages.findFirst).mockResolvedValue({ id: pageId, customDomain: "status.customer.test" } as never);
    jest.mocked(db.update).mockReturnValue({ set: () => ({ where: () => ({ returning: async () => [{ id: pageId }] }) }) } as never);
  });
  it.each([{ records: [] }, { records: [["supercheck-domain-verification=deleted-page-id"]] }])("rejects a dangling CNAME without this page's TXT proof", async ({ records }) => {
    jest.mocked(resolveTxt).mockResolvedValue(records);
    expect((await verifyStatusPageDomain(pageId)).success).toBe(false);
    expect(db.update).not.toHaveBeenCalled();
  });
  it("accepts a matching TXT proof, including DNS chunking", async () => {
    jest.mocked(resolveTxt).mockResolvedValue([["supercheck-domain-", `verification=${pageId}`]]);
    expect((await verifyStatusPageDomain(pageId)).success).toBe(true);
    expect(resolveTxt).toHaveBeenCalledWith("_supercheck-challenge.status.customer.test");
    expect(db.update).toHaveBeenCalledTimes(1);
  });
  it("tells a viewer that the role is the reason, before any lookup", async () => {
    hasPermission.mockResolvedValueOnce(false);
    expect(await verifyStatusPageDomain(pageId)).toMatchObject({ success: false, message: "Insufficient permissions to verify status page domains" });
    expect(resolveTxt).not.toHaveBeenCalled();
  });
  it("refuses to verify a custom domain on a plan without the feature, before any DNS lookup", async () => {
    checkFeatureAvailability.mockResolvedValue({ available: false, error: "Custom domains are not available on your free trial." });
    const result = await verifyStatusPageDomain(pageId);
    expect(result).toEqual({ success: false, message: "Custom domains are not available on your free trial." });
    expect(resolveTxt).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });
  describe("Supercheck Cloud", () => {
    beforeEach(() => {
      isCloudHosted.mockReturnValue(true);
      isCloudflareSaasEnabled.mockReturnValue(true);
      jest.mocked(resolveTxt).mockResolvedValue([[`supercheck-domain-verification=${pageId}`]]);
    });
    afterEach(() => isCloudHosted.mockReturnValue(false));
    it("registers the hostname with Cloudflare before marking it verified", async () => {
      ensureCustomHostname.mockResolvedValue({ status: "pending", sslStatus: "pending_validation" });
      const result = await verifyStatusPageDomain(pageId);
      expect(result.success).toBe(true);
      expect(result.message).toMatch(/certificate is being issued/);
      expect(ensureCustomHostname).toHaveBeenCalledWith("status.customer.test");
      expect(db.update).toHaveBeenCalledTimes(1);
    });
    it("reports plain success once the certificate is active", async () => {
      ensureCustomHostname.mockResolvedValue({ status: "active", sslStatus: "active" });
      expect(await verifyStatusPageDomain(pageId)).toEqual({ success: true, message: "Domain verified successfully!" });
    });
    it("leaves the domain unverified when Cloudflare registration fails", async () => {
      ensureCustomHostname.mockRejectedValue(new Error("Cloudflare API POST failed (500)"));
      const result = await verifyStatusPageDomain(pageId);
      expect(result.success).toBe(false);
      expect(result.message).toMatch(/HTTPS setup could not start/);
      expect(db.update).not.toHaveBeenCalled();
    });
    it("drops the new registration when the domain changed during verification", async () => {
      ensureCustomHostname.mockResolvedValue({ status: "pending", sslStatus: "initializing" });
      jest.mocked(db.update).mockReturnValue({ set: () => ({ where: () => ({ returning: async () => [] }) }) } as never);
      const result = await verifyStatusPageDomain(pageId);
      expect(result).toEqual({ success: false, message: "Domain configuration changed. Verify again." });
      expect(removeCustomHostnameQuietly).toHaveBeenCalledWith("status.customer.test");
    });
    it("refuses to verify when Cloudflare for SaaS is not configured", async () => {
      isCloudflareSaasEnabled.mockReturnValue(false);
      expect((await verifyStatusPageDomain(pageId)).success).toBe(false);
      expect(ensureCustomHostname).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    });
  });
  it("never calls Cloudflare on self-hosted installs", async () => {
    jest.mocked(resolveTxt).mockResolvedValue([[`supercheck-domain-verification=${pageId}`]]);
    expect((await verifyStatusPageDomain(pageId)).success).toBe(true);
    expect(ensureCustomHostname).not.toHaveBeenCalled();
  });
});

describe("a CNAME hidden by a proxy", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    checkFeatureAvailability.mockResolvedValue({ available: true });
    jest.mocked(db.query.statusPages.findFirst).mockResolvedValue({ id: pageId, customDomain: "status.customer.test" } as never);
    jest.mocked(resolveCname).mockRejectedValueOnce(Object.assign(new Error("no data"), { code: "ENODATA" }));
  });
  afterEach(() => isCloudHosted.mockReturnValue(false));

  it("on Cloud, says to keep the record DNS only", async () => {
    isCloudHosted.mockReturnValue(true);
    const { message } = await verifyStatusPageDomain(pageId);
    expect(message).toMatch(/keep it that way/);
    expect(message).toMatch(/root domain/);
    expect(message).not.toMatch(/proxy back on/);
  });

  it("self-hosted, allows turning the proxy back on after verifying", async () => {
    expect((await verifyStatusPageDomain(pageId)).message).toMatch(/turn the proxy back on/);
  });

  it("names the target when no CNAME or address exists", async () => {
    jest.mocked(resolve4).mockRejectedValueOnce(new Error("ENOTFOUND"));
    expect((await verifyStatusPageDomain(pageId)).message).toBe(
      "No CNAME record found for status.customer.test. Add a CNAME to cname.example.com, wait for DNS to update, then verify again.",
    );
  });
});
