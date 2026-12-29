/** @jest-environment node */
import { NextRequest } from "next/server";
import { notificationPolicies, escalationPolicies } from "@/db/schema";
import { DELETE } from "./route";
import { GET as getUsage } from "./usage/route";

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

// The policy tables answer empty; every other select answers `rows`.
function countChain(rows: unknown[]) {
  let table: unknown;
  const chain: Record<string, unknown> = {
    from: (t: unknown) => { table = t; return chain; },
    innerJoin: () => chain,
    where: () => Object.assign(Promise.resolve(table === notificationPolicies || table === escalationPolicies ? [] : rows), { groupBy: async () => [] }),
  };
  return chain;
}

describe("DELETE /api/notification-providers/[id] audit", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    let call = 0;
    // 1st select loads the provider, then the monitor and job counts and the channel usage lookups.
    mockSelect.mockImplementation(() => {
      return countChain(call++ === 0 ? [provider] : [{ usageCount: 0 }]);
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
      return countChain(call++ === 0 ? [provider] : [{ usageCount: 1 }]);
    });
    expect((await DELETE(request(), { params: Promise.resolve({ id }) })).status).toBe(400);
    expect(mockAudit).not.toHaveBeenCalled();
  });

  const channelMock = (policy: unknown[], onCall: unknown[]) => () => {
    let table: unknown;
    const rows = async () =>
      table === notificationPolicies ? policy : table === escalationPolicies ? onCall : [];
    const chain: Record<string, unknown> = {
      from: (t: unknown) => { table = t; return chain; },
      innerJoin: () => chain,
      where: () => Object.assign(rows(), { groupBy: async () => [] }),
    };
    return chain;
  };
  const onCallStep = [{ steps: [{ targetType: "channel", targetId: id }] }];

  it.each([
    ["an on-call policy pages", [], onCallStep, /on-call policy/],
    ["the incident policy sends to", [{ channelIds: [id], escalateChannelId: null }], [], /incident policy first/],
    ["the incident policy escalates to", [{ channelIds: [], escalateChannelId: id }], [], /incident policy first/],
  ])("keeps a channel that %s", async (_name, policy, onCall, message) => {
    let first = true;
    const usage = channelMock(policy, onCall);
    mockSelect.mockImplementation(() => {
      if (!first) return usage();
      first = false;
      return { from: () => ({ where: async () => [provider] }) };
    });
    // The route's own monitor and job counts return no rows, which counts as zero.
    const response = await DELETE(request(), { params: Promise.resolve({ id }) });
    expect(response.status).toBe(400);
    expect((await response.json()).details).toMatch(message);
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it("reports the incident and on-call policy uses in the usage endpoint", async () => {
    let first = true;
    const usage = channelMock([{ channelIds: [id], escalateChannelId: null }], onCallStep);
    mockSelect.mockImplementation(() => {
      if (!first) return usage();
      first = false;
      return { from: () => ({ where: async () => [{ id }] }) };
    });
    const response = await getUsage(request(), { params: Promise.resolve({ id }) });
    expect(await response.json()).toEqual({
      isInUse: true,
      usage: { monitors: 0, jobs: 0, policy: true, onCall: true, details: { monitorIds: [], jobIds: [] } },
    });
  });
});
