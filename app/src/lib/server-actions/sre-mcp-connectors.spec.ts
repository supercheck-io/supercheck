/** @jest-environment node */
const mockCan = jest.fn();
const mockFindConnector = jest.fn();
const mockUpdateWhere = jest.fn();
const mockQueue = jest.fn();
const mockWait = jest.fn();
const mockRelease = jest.fn();
const mockForUpdate = jest.fn();
const mockLockedWhere = jest.fn();
let mockLockedConfig: Record<string, unknown> | undefined;
let mockLockedStatus = "configured";
const mockServer = jest.fn();

jest.mock("server-only", () => ({}));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/project-context", () => ({
  requireProjectContext: jest.fn(async () => ({
    userId: "u1",
    organizationId: "o1",
    project: { id: "p1", userRole: "org_owner" },
  })),
}));
jest.mock("@/lib/rbac/middleware", () => ({
  checkPermissionWithContext: (...a: unknown[]) => mockCan(...a),
}));
jest.mock("@/utils/db", () => ({
  db: {
    query: { externalConnectors: { findFirst: (...a: unknown[]) => mockFindConnector(...a) } },
    select: () => ({ from: () => ({ where: async () => [] }) }),
    update: () => ({ set: (values: unknown) => ({ where: (...a: unknown[]) => mockUpdateWhere(values, ...a) }) }),
    transaction: async (fn: (tx: unknown) => unknown) =>
      fn({
        select: () => ({
          from: () => ({
            where: (predicate: unknown) => ({
              for: async (...a: unknown[]) => {
                mockForUpdate(...a);
                mockLockedWhere(predicate);
                return [{ config: mockLockedConfig ?? (await mockFindConnector()).config, status: mockLockedStatus }];
              },
            }),
          }),
        }),
        update: () => ({ set: (values: unknown) => ({ where: (...a: unknown[]) => mockUpdateWhere(values, ...a) }) }),
      }),
  },
}));
jest.mock("@/lib/sre/connectors", () => ({
  ...jest.requireActual("@/lib/sre/connectors"),
  assertEndpointAllowedForExecution: jest.fn(),
}));
jest.mock("@/lib/sre/connectors/mcp-endpoint-secret", () => ({
  ...jest.requireActual("@/lib/sre/connectors/mcp-endpoint-secret"),
  currentMcpServer: (...a: unknown[]) => mockServer(...a),
}));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({
  checkSreConnectorValidationRateLimit: jest.fn(async () => ({ allowed: true, remaining: 1 })),
}));
jest.mock("@/lib/sre/mcp-private-agent-job", () => ({
  ...jest.requireActual("@/lib/sre/mcp-private-agent-job"),
  queueMcpPrivateAgentJob: (...a: unknown[]) => mockQueue(...a),
  loadMcpJob: () => jest.fn(),
}));
jest.mock("@/lib/sre/private-agent-job-cancel", () => ({
  releasePrivateAgentJobWaiter: (...a: unknown[]) => mockRelease(...a),
}));
jest.mock("@/lib/sre/private-agent-job-waiter", () => ({
  waitForPrivateAgentConnectorJob: (...a: unknown[]) => mockWait(...a),
}));

import { PgDialect } from "drizzle-orm/pg-core";
import { PrivateAgentRouteError, PrivateAgentUnavailableError } from "@/lib/private-agents/agent-registry";
import {
  discoverSreMcpTools,
  getSreMcpToolState,
  saveSreMcpToolAllowlist,
} from "./sre-mcp-connectors";

const id = "018f0000-0000-7000-8000-000000000004";
const schema = { type: "object", properties: { q: { type: "string" } }, additionalProperties: false };
const connector = (overrides: Record<string, unknown> = {}) => ({
  id,
  type: "mcp",
  status: "configured",
  privateAgentId: "018f0000-0000-7000-8000-000000000009",
  config: { endpointUrl: "https://mcp.internal/mcp" },
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockLockedConfig = undefined;
  mockLockedStatus = "configured";
  mockCan.mockReturnValue(true);
  mockFindConnector.mockResolvedValue(connector());
  mockServer.mockImplementation(async (_tx, row: { config: { endpointUrl: string } }) => row.config.endpointUrl.split("?")[0]);
});

describe("MCP connector actions", () => {
  it("requires configure permission and a Private Agent MCP connector", async () => {
    mockCan.mockReturnValue(false);
    expect(await getSreMcpToolState({ id })).toMatchObject({ success: false });
    mockCan.mockReturnValue(true);

    mockFindConnector.mockResolvedValue(connector({ privateAgentId: null }));
    const direct = await discoverSreMcpTools({ id });
    expect(direct).toMatchObject({ success: false, error: expect.stringContaining("Private Agent") });
    expect(mockQueue).not.toHaveBeenCalled();

    mockFindConnector.mockResolvedValue(connector({ type: "prometheus" }));
    expect(await discoverSreMcpTools({ id })).toMatchObject({ success: false });
    expect(await discoverSreMcpTools({ id: "nope" })).toMatchObject({ success: false });
  });

  it("says why the Private Agent cannot list the tools", async () => {
    mockQueue.mockRejectedValue(new PrivateAgentRouteError("Upgrade it to the latest version."));
    expect(await discoverSreMcpTools({ id })).toMatchObject({ success: false, error: "Upgrade it to the latest version." });
  });

  it("discovers tools through a Private Agent job and stores them without allowlisting any", async () => {
    mockQueue.mockResolvedValue({ jobId: "job-1", privateAgentId: "agent-1", route: {} });
    mockWait.mockResolvedValue({
      state: "completed",
      job: {
        resultSummary: {
          evidence: [
            {
              id: "t1",
              sourceUri: "https://mcp.internal/mcp#tool=search",
              title: "MCP tool: search",
              summary: JSON.stringify({ d: "Search", s: schema, a: { readOnlyHint: true } }),
              evidenceType: "artifact",
              observedAt: "2026-10-27T10:00:00.000Z",
              resultHash: "a".repeat(64),
            },
          ],
        },
      },
    });
    const result = await discoverSreMcpTools({ id });
    expect(mockQueue.mock.calls[0][0]).toMatchObject({
      serviceId: "mcp-discovery",
      operation: { kind: "discover" },
      authorizedBy: "user",
    });
    expect(result).toMatchObject({
      success: true,
      state: { discovered: [{ name: "search", readOnlyHint: true }], allowlist: [] },
    });
    expect(mockUpdateWhere.mock.calls[0][0]).toMatchObject({ status: "valid" });
  });

  it("remembers that the server has more tools than were listed, until a full discovery", async () => {
    mockQueue.mockResolvedValue({ jobId: "job-1", privateAgentId: "agent-1", route: {} });
    mockWait.mockResolvedValue({ state: "completed", job: { resultSummary: { evidence: [], truncated: true } } });
    expect(await discoverSreMcpTools({ id })).toMatchObject({ success: true, state: { discoveryTruncated: true } });

    const stored = (mockUpdateWhere.mock.calls[0][0] as { config: Record<string, unknown> }).config;
    mockFindConnector.mockResolvedValue(connector({ config: stored }));
    expect(await getSreMcpToolState({ id })).toMatchObject({ success: true, state: { discoveryTruncated: true } });

    mockWait.mockResolvedValue({ state: "completed", job: { resultSummary: { evidence: [], truncated: false } } });
    expect(await discoverSreMcpTools({ id })).toMatchObject({ success: true, state: { discoveryTruncated: false } });
  });

  it("keeps a connector disabled when it was disabled during discovery", async () => {
    mockQueue.mockResolvedValue({ jobId: "job-1", privateAgentId: "agent-1", route: {} });
    mockWait.mockResolvedValue({ state: "completed", job: { resultSummary: { evidence: [] } } });
    mockLockedStatus = "disabled";
    expect(await discoverSreMcpTools({ id })).toEqual({ success: false, error: "MCP integration not found or disabled" });
    expect(mockUpdateWhere).not.toHaveBeenCalled();
  });

  it("returns a safe error when discovery fails or is still queued", async () => {
    mockQueue.mockResolvedValue({ jobId: "job-1", privateAgentId: "agent-1", route: {} });
    mockWait.mockResolvedValue({ state: "failed", job: { errorCode: "mcp_http_500 secret-detail" } });
    const failed = await discoverSreMcpTools({ id });
    expect(failed).toMatchObject({ success: false });
    expect(JSON.stringify(failed)).not.toContain("secret-detail");
    expect(mockRelease).not.toHaveBeenCalled();
    mockWait.mockResolvedValue({ state: "pending", job: {} });
    expect(await discoverSreMcpTools({ id })).toMatchObject({ success: false });
    // An abandoned discovery gives up its wait, so the job is cancelled instead of running later.
    expect(mockRelease).toHaveBeenCalledWith(expect.objectContaining({ jobId: "job-1" }));
    // A polling error gives up the wait too.
    mockRelease.mockClear();
    mockWait.mockRejectedValueOnce(new Error("db down"));
    expect(await discoverSreMcpTools({ id })).toMatchObject({ success: false });
    expect(mockRelease).toHaveBeenCalledWith(expect.objectContaining({ jobId: "job-1" }));
  });

  it("says how to fix a discovery that an offline agent or an unreadable credential stopped", async () => {
    mockQueue.mockRejectedValueOnce(new PrivateAgentUnavailableError());
    expect(await discoverSreMcpTools({ id })).toEqual({ success: false, error: "The integration's Private Agent is not connected. Check that it is running, then try again." });
    mockQueue.mockResolvedValue({ jobId: "job-1", privateAgentId: "agent-1", route: {} });
    mockWait.mockResolvedValue({ state: "failed", job: { errorCode: "connector_credential_unreadable" } });
    expect(await discoverSreMcpTools({ id })).toEqual({ success: false, error: "The stored integration credential cannot be read. Enter it again." });
  });

  it("saves only discovered, supported tools", async () => {
    mockFindConnector.mockResolvedValue(
      connector({
        config: {
          endpointUrl: "https://mcp.internal/mcp",
          mcp: {
            discovered: [
              { name: "search", description: "Search", inputSchema: schema, unsupportedReason: null },
              { name: "wild", description: "", inputSchema: null, unsupportedReason: "unsupported keyword oneOf" },
            ],
          },
        },
      }),
    );
    expect(await saveSreMcpToolAllowlist({ id, tools: [{ name: "ghost" }] })).toMatchObject({ success: false });
    expect(await saveSreMcpToolAllowlist({ id, tools: [{ name: "wild" }] })).toMatchObject({ success: false });
    expect(mockUpdateWhere).not.toHaveBeenCalled();

    const ok = await saveSreMcpToolAllowlist({ id, tools: [{ name: "search" }] });
    expect(ok).toMatchObject({ success: true, state: { allowlist: [{ name: "search" }] } });
    const saved = mockUpdateWhere.mock.calls[0][0] as { config: { endpointUrl: string; mcp: { allowlist: unknown[] } } };
    expect(saved.config.endpointUrl).toBe("https://mcp.internal/mcp");
    expect(saved.config.mcp.allowlist).toHaveLength(1);
  });

  it("merges only its own keys into the locked, freshly read config", async () => {
    mockQueue.mockResolvedValue({ jobId: "job-1", privateAgentId: "agent-1", route: {} });
    mockWait.mockResolvedValue({ state: "completed", job: { resultSummary: { evidence: [] } } });
    // The key in the endpoint was rotated after the connector was loaded for this request.
    mockLockedConfig = { endpointUrl: "https://mcp.internal/mcp?…", mcp: { discovered: [], allowlist: [] } };
    await discoverSreMcpTools({ id });
    expect(mockForUpdate).toHaveBeenCalledWith("update");
    expect((mockUpdateWhere.mock.calls[0][0] as { config: { endpointUrl: string } }).config.endpointUrl).toBe("https://mcp.internal/mcp?…");

    mockUpdateWhere.mockClear();
    mockForUpdate.mockClear();
    mockLockedConfig = {
      endpointUrl: "https://mcp.internal/mcp?…",
      mcp: { discovered: [{ name: "search", description: "Search", inputSchema: schema, unsupportedReason: null }] },
    };
    expect(await saveSreMcpToolAllowlist({ id, tools: [{ name: "search" }] })).toMatchObject({ success: true });
    expect(mockForUpdate).toHaveBeenCalledWith("update");
    const saved = mockUpdateWhere.mock.calls[0][0] as { config: { endpointUrl: string; mcp: { allowlist: unknown[] } } };
    expect(saved.config.endpointUrl).toBe("https://mcp.internal/mcp?…");
    expect(saved.config.mcp.allowlist).toHaveLength(1);
  });

  it("does not store the old server's tools when the connector moved to another server during discovery", async () => {
    mockQueue.mockResolvedValue({ jobId: "job-1", privateAgentId: "agent-1", route: {} });
    mockWait.mockResolvedValue({ state: "completed", job: { resultSummary: { evidence: [] } } });
    mockLockedConfig = { endpointUrl: "https://other.internal/mcp", mcp: {} };
    expect(await discoverSreMcpTools({ id })).toMatchObject({ success: false, error: expect.stringContaining("Discover them again") });
    // Both saved addresses read "mcp?…"; only the encrypted query says that the server is another one.
    mockLockedConfig = { endpointUrl: "https://mcp.internal/mcp?…", mcp: {} };
    mockServer.mockResolvedValueOnce("https://mcp.internal/mcp?server=logs").mockResolvedValueOnce("https://mcp.internal/mcp?server=admin");
    expect(await discoverSreMcpTools({ id })).toMatchObject({ success: false, error: expect.stringContaining("Discover them again") });
    expect(mockUpdateWhere).not.toHaveBeenCalled();
  });

  it("refuses to allow tools from a list that was discovered again since it was reviewed", async () => {
    const at = "2026-12-01T00:00:00.000Z";
    mockLockedConfig = { endpointUrl: "https://mcp.internal/mcp", mcp: { discoveredAt: at, discovered: [{ name: "search", description: "Search", inputSchema: schema, unsupportedReason: null }] } };
    for (const discoveredAt of ["2026-11-01T00:00:00.000Z", null, undefined]) {
      expect(await saveSreMcpToolAllowlist({ id, discoveredAt, tools: [{ name: "search" }] })).toMatchObject({ success: false, error: expect.stringContaining("changed while you were reviewing") });
    }
    expect(mockUpdateWhere).not.toHaveBeenCalled();
    expect(await saveSreMcpToolAllowlist({ id, discoveredAt: at, tools: [{ name: "search" }] })).toMatchObject({ success: true });
  });

  it("scopes both locked reads to the connector id, organization and project", async () => {
    mockQueue.mockResolvedValue({ jobId: "job-1", privateAgentId: "agent-1", route: {} });
    mockWait.mockResolvedValue({ state: "completed", job: { resultSummary: { evidence: [] } } });
    mockLockedConfig = {
      endpointUrl: "https://mcp.internal/mcp",
      mcp: { discovered: [{ name: "search", description: "Search", inputSchema: schema, unsupportedReason: null }] },
    };
    const dialect = new PgDialect();
    const expectScoped = () => {
      expect(mockLockedWhere).toHaveBeenCalledTimes(1);
      const { sql, params } = dialect.sqlToQuery(mockLockedWhere.mock.calls[0][0] as never);
      expect(sql).toContain('"id"');
      expect(sql).toContain('"organization_id"');
      expect(sql).toContain('"project_id"');
      expect(params).toEqual(expect.arrayContaining([id, "o1", "p1"]));
      mockLockedWhere.mockClear();
    };
    await discoverSreMcpTools({ id });
    expectScoped();
    await saveSreMcpToolAllowlist({ id, tools: [{ name: "search" }] });
    expectScoped();
  });
});
