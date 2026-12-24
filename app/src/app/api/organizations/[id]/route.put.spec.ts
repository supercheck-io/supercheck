/** @jest-environment node */
import { NextRequest } from "next/server";

const mockReturning = jest.fn();
const mockSet = jest.fn();
jest.mock("@/lib/auth-context", () => ({ requireUserAuthContext: jest.fn(async () => ({ userId: "u1", isCliAuth: false })), isAuthError: jest.fn(() => false), authErrorStatus: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({ getUserOrgRole: jest.fn(async () => "org_owner"), isImpersonatedSession: jest.fn(async () => false) }));
jest.mock("@/lib/session-security", () => ({ checkAdminRateLimit: jest.fn(async () => ({ allowed: true })) }));
jest.mock("@/utils/db", () => ({ db: { update: () => ({ set: (values: unknown) => { mockSet(values); return ({ where: () => ({ returning: () => mockReturning() }) }); } }) } }));
jest.mock("@/lib/deletion/org-state", () => ({
  isOrgPendingDeletion: jest.fn(async () => false),
  pendingDeletionResponse: jest.fn(() => new Response(JSON.stringify({ code: "ORG_PENDING_DELETION" }), { status: 403 })),
}));
jest.mock("@/lib/deletion/organization", () => ({ OrganizationMembershipChangedError: class extends Error {}, requestOrganizationDeletion: jest.fn() }));

jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));

import { logAuditEvent } from "@/lib/audit-logger";
import { isOrgPendingDeletion } from "@/lib/deletion/org-state";
import { PUT } from "./route";

const ORG_ID = "267cc333-3242-5fc2-821c-51a1a17b9580";
const put = (extra: Record<string, unknown> = {}) => PUT(new NextRequest(`https://app.supercheck.io/api/organizations/${ORG_ID}`, {
  method: "PUT", headers: { origin: "https://app.supercheck.io" }, body: JSON.stringify({ name: "Renamed", ...extra }),
}), { params: Promise.resolve({ id: ORG_ID }) });

describe("organization update while a deletion is requested", () => {
  beforeEach(() => jest.clearAllMocks());

  it("updates an active organization", async () => {
    mockReturning.mockResolvedValue([{ id: ORG_ID, name: "Renamed" }]);
    expect((await put()).status).toBe(200);
    expect(logAuditEvent).toHaveBeenCalledTimes(1);
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      userId: "u1", organizationId: ORG_ID, action: "organization_updated",
      metadata: { organizationName: "Renamed", updatedFields: ["name"] },
    }));
  });

  it("refuses with the pending code when the deletion committed after the first check", async () => {
    mockReturning.mockResolvedValue([]); // the UPDATE's non-pending predicate matched nothing
    (isOrgPendingDeletion as jest.Mock).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const response = await put();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ code: "ORG_PENDING_DELETION" });
  });

  it("answers 404 when the organization is gone", async () => {
    mockReturning.mockResolvedValue([]);
    expect((await put()).status).toBe(404);
    expect(logAuditEvent).not.toHaveBeenCalled();
  });

  it("answers 409, not 500, when the slug is already taken (wrapped driver error)", async () => {
    mockReturning.mockRejectedValue(Object.assign(new Error("Failed query"), { cause: { code: "23505" } }));
    expect((await put()).status).toBe(409);
    mockReturning.mockRejectedValue(new Error("boom"));
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await put()).status).toBe(500);
  });
});

describe("optional organization fields", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReturning.mockResolvedValue([{ id: ORG_ID, name: "Renamed" }]);
  });

  it.each([
    ["a slug with spaces", { slug: "My Team" }, "Slug"],
    ["a slug that is too long", { slug: "a".repeat(101) }, "Slug"],
    ["a slug that is not text", { slug: 5 }, "Slug"],
    ["a script URL as logo", { logo: "javascript:alert(1)" }, "Logo"],
    ["an http logo", { logo: "http://example.com/a.png" }, "Logo"],
    ["a logo that is not a URL", { logo: "logo.png" }, "Logo"],
    ["text as metadata", { metadata: "x" }, "Metadata"],
    ["a list as metadata", { metadata: [1] }, "Metadata"],
    ["oversized metadata", { metadata: { note: "x".repeat(10_001) } }, "Metadata"],
  ])("answers 400 for %s and changes nothing", async (_label, extra, field) => {
    const response = await put(extra);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(new RegExp(`^${field}`));
    expect(mockSet).not.toHaveBeenCalled();
  });

  it("stores valid values, clears with null or an empty string, and leaves omitted fields alone", async () => {
    expect((await put({ slug: "my-team-2", logo: "https://example.com/a.png", metadata: { tier: 1 } })).status).toBe(200);
    expect(mockSet).toHaveBeenLastCalledWith({ name: "Renamed", slug: "my-team-2", logo: "https://example.com/a.png", metadata: { tier: 1 } });
    await put({ slug: " ", logo: "", metadata: null });
    expect(mockSet).toHaveBeenLastCalledWith({ name: "Renamed", slug: null, logo: null, metadata: null });
    await put();
    expect(mockSet).toHaveBeenLastCalledWith({ name: "Renamed" });
  });
});
