/** @jest-environment node */
const mockFindConnector = jest.fn();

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
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));
jest.mock("@/utils/db", () => ({
  db: {
    query: { externalConnectors: { findFirst: (...a: unknown[]) => mockFindConnector(...a) } },
    transaction: jest.fn(),
  },
}));

import { inspect } from "node:util";

import { ConnectorPolicyError, HostResolutionError } from "@/lib/sre/connectors";
import { ConnectorQueryRejectedError } from "@/lib/sre/connectors/providers/provider-query-guards";
import { ConnectorSourceError, connectorSearchErrorMessage, createSreConnector, searchSreConnectorEvidence } from "./sre-connectors";

const { db } = jest.requireMock("@/utils/db");
const base = {
  name: "Internal MCP",
  type: "mcp" as const,
  endpointUrl: "https://mcp.internal/mcp",
  serviceIds: [],
  riskLevel: "low" as const,
  defaultTimeWindowMinutes: 60,
  outputLimits: { maxRows: 100, maxBytes: 1_048_576, maxSeconds: 10 },
};

describe("MCP connector creation and search guards", () => {
  beforeEach(() => jest.clearAllMocks());

  it("rejects direct execution for MCP connectors server-side", async () => {
    const result = await createSreConnector({ ...base, privateAgentId: null });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("Private Agent") });
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("requires an endpoint URL", async () => {
    const result = await createSreConnector({
      ...base,
      endpointUrl: "",
      privateAgentId: "018f0000-0000-7000-8000-000000000009",
    });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("endpoint") });
  });

  it("accepts a query string for MCP only and still rejects a fragment", async () => {
    const privateAgentId = "018f0000-0000-7000-8000-000000000009";
    const webhook = await createSreConnector({
      ...base, type: "prometheus" as never, endpointUrl: "https://prom.example.com/x?key=1", privateAgentId,
    });
    expect(webhook).toMatchObject({ success: false, error: expect.stringContaining("query string") });
    const frag = await createSreConnector({ ...base, endpointUrl: "https://mcp.internal/mcp?key=1#x", privateAgentId });
    expect(frag).toMatchObject({ success: false, error: expect.stringContaining("fragment") });
    const mcp = await createSreConnector({ ...base, endpointUrl: "https://mcp.internal/mcp?key=1", privateAgentId });
    expect(JSON.stringify(mcp)).not.toContain("query string");
  });

  it("rejects the built-in Supercheck source, which is not addable", async () => {
    const result = await createSreConnector({ ...base, type: "supercheck_native" as never, endpointUrl: "", privateAgentId: null });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("built in") });
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("rejects MCP protocol headers the Private Agent reserves", async () => {
    for (const headerName of ["Mcp-Method", "mcp-name"]) {
      const result = await createSreConnector({
        ...base,
        privateAgentId: "018f0000-0000-7000-8000-000000000009",
        credential: { credentialType: "api_key", value: { secret: "x", headerName } },
      });
      expect(result).toMatchObject({ success: false });
      expect(db.transaction).not.toHaveBeenCalled();
    }
  });

  it("rejects reserved credential header names", async () => {
    const result = await createSreConnector({
      ...base,
      privateAgentId: "018f0000-0000-7000-8000-000000000009",
      credential: { credentialType: "api_key", value: { secret: "x", headerName: "Host" } },
    });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("reserved") });
  });

  it("does not expose MCP connectors to free-form evidence search", async () => {
    mockFindConnector.mockResolvedValue({
      id: "018f0000-0000-7000-8000-000000000004",
      type: "mcp",
      status: "valid",
      privateAgentId: "018f0000-0000-7000-8000-000000000009",
    });
    const result = await searchSreConnectorEvidence({
      id: "018f0000-0000-7000-8000-000000000004",
      serviceId: "018f0000-0000-7000-8000-000000000003",
      query: "anything",
      timeWindowMinutes: 60,
      filters: {},
    });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("not searchable") });
  });
});

describe("connectorSearchErrorMessage", () => {
  it("explains a time window above the connector policy", () => {
    const error = new ConnectorPolicyError({
      allowed: false,
      code: "time_window_exceeded",
      reason: "Integration query time window exceeds integration policy",
    });
    expect(connectorSearchErrorMessage(error)).toBe("The time window is longer than this integration allows. Use a shorter window.");
  });

  it("keeps unknown errors generic", () => {
    expect(connectorSearchErrorMessage(new Error("boom"))).toBe("Failed to search integration evidence");
  });

  it.each([
    ["a refused query", new ConnectorQueryRejectedError("request rejected with HTTP 400; check the query syntax for this connector type", 400), "The query failed: request rejected with HTTP 400; check the query syntax for this connector type"],
    ["refused credentials", new Error("credentials rejected with HTTP 401"), "The query failed: credentials rejected with HTTP 401"],
    ["a refused connection", Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 10.0.0.9:9090"), { code: "ECONNREFUSED" }) }), "The query failed: Connection refused: nothing is accepting connections at the endpoint host and port (ECONNREFUSED)"],
    ["a timeout", Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }), "The query failed: Request timed out before the endpoint responded"],
    ["an unknown host", new HostResolutionError("Could not resolve host prom.example"), "The query failed: Could not resolve host prom.example"],
    ["a fault of this process", Object.assign(new Error("connect EMFILE 10.0.0.9:9090 - Local (undefined:undefined)"), { code: "EMFILE" }), "Failed to search integration evidence"],
    ["a raw parser error", Object.assign(new Error("Parse Error: Expected HTTP/"), { code: "HPE_INVALID_CONSTANT" }), "Failed to search integration evidence"],
    ["a code fault", new TypeError("Cannot read properties of undefined"), "Failed to search integration evidence"],
    ["a fetch failure without a known code", new TypeError("fetch failed"), "Failed to search integration evidence"],
  ])("explains %s reported by the source", (_name, cause, expected) => {
    expect(connectorSearchErrorMessage(new ConnectorSourceError(cause))).toBe(expected);
  });

  it("removes the connector's own credential, also when no pattern recognises it", () => {
    const secret = "Zq81-opaque-splunk-tok";
    const error = new ConnectorSourceError(new Error(`Splunk rejected the search: cannot use session ${secret}`), [secret]);
    expect(connectorSearchErrorMessage(error)).toBe("The query failed: Splunk rejected the search: cannot use session [REDACTED]");
    // The error is logged, so the raw text must not travel along as its cause.
    expect(inspect(error)).not.toContain(secret);
  });
});
