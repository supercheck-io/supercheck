/** @jest-environment node */
import { NextRequest } from "next/server";
import { DELETE } from "./route";

const id = "019a0000-0000-7000-8000-000000000001";
const mockSelect = jest.fn();
const mockDelete = jest.fn();
const mockAudit = jest.fn();
jest.mock("@/utils/db", () => ({ db: { select: (...a: unknown[]) => mockSelect(...a), delete: (...a: unknown[]) => mockDelete(...a) } }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: async () => ({ userId: "user-1", organizationId: "org-1", project: { id, name: "Proj" } }), isAuthError: () => false,
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: (...a: unknown[]) => mockAudit(...a) }));

const request = () => new NextRequest(`https://example.com/api/notification-providers/${id}`, { method: "DELETE" });
const provider = { id, name: "Ops", type: "webhook", config: { url: "https://example.com/private-secret" } };

describe("DELETE /api/notification-providers/[id] audit", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    let call = 0;
    // 1st select loads the provider, then the monitor, job and on-call policy counts.
    mockSelect.mockImplementation(() => {
      const rows = call++ === 0 ? [provider] : [{ usageCount: 0 }];
      const chain: Record<string, unknown> = { from: () => chain, innerJoin: () => chain, where: async () => rows };
      return chain;
    });
    mockDelete.mockReturnValue({ where: () => ({ returning: async () => [provider] }) });
  });

  it("audits a deletion with name and type but never the config", async () => {
    const response = await DELETE(request(), { params: Promise.resolve({ id }) });
    expect(response.status).toBe(200);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({
      userId: "user-1", organizationId: "org-1", action: "notification_provider_deleted",
      resource: "notification_provider", resourceId: id, success: true,
      metadata: { providerName: "Ops", providerType: "webhook", projectId: id, projectName: "Proj" },
    }));
    expect(JSON.stringify(mockAudit.mock.calls)).not.toContain("private-secret");
  });

  it("does not audit when the provider is still in use", async () => {
    let call = 0;
    mockSelect.mockImplementation(() => {
      const rows = call++ === 0 ? [provider] : [{ usageCount: 1 }];
      const chain: Record<string, unknown> = { from: () => chain, innerJoin: () => chain, where: async () => rows };
      return chain;
    });
    expect((await DELETE(request(), { params: Promise.resolve({ id }) })).status).toBe(400);
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it("keeps a channel that an on-call policy pages", async () => {
    let call = 0;
    mockSelect.mockImplementation(() => {
      const rows = [[provider], [{ usageCount: 0 }], [{ usageCount: 0 }], [{ usageCount: 1 }]][call++];
      const chain: Record<string, unknown> = { from: () => chain, innerJoin: () => chain, where: async () => rows };
      return chain;
    });
    const response = await DELETE(request(), { params: Promise.resolve({ id }) });
    expect(response.status).toBe(400);
    expect((await response.json()).details).toMatch(/on-call policy/);
    expect(mockDelete).not.toHaveBeenCalled();
  });
});
