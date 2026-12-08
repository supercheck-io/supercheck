jest.mock("@/utils/db", () => ({ db: { query: { statusPages: { findFirst: jest.fn() } } } }));
jest.mock("@/lib/project-context", () => ({ requireProjectContext: jest.fn(async () => ({ organizationId: "org", project: { id: "project" } })) }));
jest.mock("@/lib/rbac/middleware", () => ({ requirePermissions: jest.fn() }));
const getCustomHostnameStatus = jest.fn();
const isCloudflareSaasEnabled = jest.fn(() => true);
jest.mock("@/lib/cloudflare-custom-hostnames", () => ({
  certificateState: jest.requireActual("@/lib/cloudflare-custom-hostnames").certificateState,
  getCustomHostnameStatus: (...a: unknown[]) => getCustomHostnameStatus(...a),
  isCloudflareSaasEnabled: () => isCloudflareSaasEnabled(),
}));
import { getStatusPageCertificateStatus } from "./get-status-page-certificate-status";
import { db } from "@/utils/db";
import { requirePermissions } from "@/lib/rbac/middleware";

const pageId = "00000000-0000-4000-8000-000000000001";

describe("getStatusPageCertificateStatus", () => {
  let n = 0;
  beforeEach(() => {
    jest.clearAllMocks();
    n += 1;
    isCloudflareSaasEnabled.mockReturnValue(true);
    jest.mocked(db.query.statusPages.findFirst).mockResolvedValue({ customDomain: `status${n}.customer.test`, customDomainVerified: true } as never);
  });

  it("answers repeated polls from the cache", async () => {
    getCustomHostnameStatus.mockResolvedValue({ status: "active", sslStatus: "active" });
    await getStatusPageCertificateStatus(pageId);
    expect(await getStatusPageCertificateStatus(pageId)).toEqual({ status: "active" });
    expect(getCustomHostnameStatus).toHaveBeenCalledTimes(1);
  });

  it("checks view permission on the caller's project", async () => {
    getCustomHostnameStatus.mockResolvedValue({ status: "active", sslStatus: "active" });
    await getStatusPageCertificateStatus(pageId);
    expect(requirePermissions).toHaveBeenCalledWith({ status_page: ["view"] }, { organizationId: "org", projectId: "project" });
  });

  it.each([
    [{ status: "active", sslStatus: "active" }, "active"],
    [{ status: "active", sslStatus: "pending_validation" }, "pending"],
    [{ status: "pending", sslStatus: null }, "pending"],
    [null, "missing"],
    [{ status: "moved", sslStatus: "active" }, "missing"],
    [{ status: "blocked", sslStatus: null }, "missing"],
  ])("maps Cloudflare %j to %s", async (edge, expected) => {
    getCustomHostnameStatus.mockResolvedValue(edge);
    expect(await getStatusPageCertificateStatus(pageId)).toEqual({ status: expected });
  });

  it("does not cache a pending certificate, so the next poll sees it become active", async () => {
    getCustomHostnameStatus.mockResolvedValueOnce({ status: "pending", sslStatus: "pending_validation" }).mockResolvedValueOnce({ status: "active", sslStatus: "active" });
    await getStatusPageCertificateStatus(pageId);
    expect(await getStatusPageCertificateStatus(pageId)).toEqual({ status: "active" });
  });

  it("reports unavailable when Cloudflare cannot be reached", async () => {
    getCustomHostnameStatus.mockRejectedValue(new Error("timeout"));
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await getStatusPageCertificateStatus(pageId)).toEqual({ status: "unavailable" });
  });

  it("returns null for unverified domains, self-hosted installs and bad ids", async () => {
    jest.mocked(db.query.statusPages.findFirst).mockResolvedValueOnce({ customDomain: "status.customer.test", customDomainVerified: false } as never);
    expect(await getStatusPageCertificateStatus(pageId)).toEqual({ status: null });
    isCloudflareSaasEnabled.mockReturnValue(false);
    expect(await getStatusPageCertificateStatus(pageId)).toEqual({ status: null });
    expect(await getStatusPageCertificateStatus("not-a-uuid")).toEqual({ status: null });
    expect(getCustomHostnameStatus).not.toHaveBeenCalled();
  });
});
