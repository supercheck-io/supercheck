/** @jest-environment node */
const mockSearch = jest.fn();
const mockInsertValues = jest.fn();
const mockAudit = jest.fn();
const mockAssertEndpoint = jest.fn(async () => undefined);
const mockCredentialRow = jest.fn(async (): Promise<unknown> => undefined);
const mockDecrypt = jest.fn(() => ({ credentialType: "api_key", apiKey: "Zq81-opaque-source-tok" }));
const mockConnector: { search: typeof mockSearch; lastSearchTruncated?: boolean } = { search: mockSearch };

const CONNECTOR_ID = "018f0000-0000-7000-8000-000000000004";
const SERVICE_ID = "018f0000-0000-7000-8000-000000000005";

jest.mock("server-only", () => ({}));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: (...args: unknown[]) => mockAudit(...args) }));
jest.mock("@/lib/project-context", () => ({
  requireProjectContext: jest.fn(async () => ({
    userId: "u1",
    organizationId: "o1",
    project: { id: "p1", userRole: "org_owner" },
  })),
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({
  ...jest.requireActual("@/lib/sre/sre-rate-limiter"),
  checkSreConnectorSearchRateLimit: jest.fn(async () => ({ allowed: true })),
}));
jest.mock("@/lib/sre/connectors", () => ({
  ...jest.requireActual("@/lib/sre/connectors"),
  assertEndpointAllowedForExecution: () => mockAssertEndpoint(),
  decryptConnectorCredential: () => mockDecrypt(),
  createDirectConnector: () => mockConnector,
}));
jest.mock("@/utils/db", () => ({
  db: {
    query: {
      externalConnectors: {
        findFirst: jest.fn(async () => ({
          id: CONNECTOR_ID,
          type: "gcp_monitoring",
          name: "GCP",
          status: "configured",
          riskLevel: "low",
          permissionLevel: "read",
          sideEffectLevel: "none",
          defaultTimeWindowMinutes: 60,
          privateAgentId: null,
          config: {},
          outputLimits: { maxRows: 100, maxBytes: 1_048_576, maxSeconds: 10 },
        })),
      },
      externalConnectorCredentials: { findFirst: () => mockCredentialRow() },
      sreServices: { findFirst: jest.fn(async () => ({ id: SERVICE_ID })) },
    },
    select: () => ({ from: () => ({ where: async () => [] }) }),
    insert: () => ({ values: async (...args: unknown[]) => mockInsertValues(...args) }),
  },
}));

import { inspect } from "node:util";

import { ConnectorCredentialUnreadableError, HostResolutionError } from "@/lib/sre/connectors";
import { searchSreConnectorEvidence } from "./sre-connectors";

describe("searchSreConnectorEvidence", () => {
  it.each([true, false])("reports whether the provider left results unread (%s)", async (truncated) => {
    mockInsertValues.mockClear();
    mockAudit.mockClear();
    mockSearch.mockImplementation(async () => {
      mockConnector.lastSearchTruncated = truncated;
      return [];
    });

    const result = await searchSreConnectorEvidence({
      id: CONNECTOR_ID,
      serviceId: SERVICE_ID,
      query: "severity>=ERROR",
      timeWindowMinutes: 60,
      filters: {},
    });

    expect(result).toMatchObject({ success: true, truncated });
    expect(mockInsertValues.mock.calls[0][0].outputSummary).toBe(
      `Returned 0 evidence item(s)${truncated ? " (truncated)" : ""}`,
    );
    expect(mockAudit.mock.calls[0][0].metadata.truncated).toBe(truncated);
  });

  const search = () =>
    searchSreConnectorEvidence({ id: CONNECTOR_ID, serviceId: SERVICE_ID, query: "severity>=ERROR", timeWindowMinutes: 60, filters: {} });

  it("passes on why the source refused the query, without the connector's credential", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    mockCredentialRow.mockResolvedValueOnce({ encryptedCredential: {} });
    mockSearch.mockRejectedValue(new Error("credentials rejected with HTTP 401 for Zq81-opaque-source-tok"));

    expect(await search()).toEqual({ success: false, error: "The query failed: credentials rejected with HTTP 401 for [REDACTED]" });
    expect(inspect(log.mock.calls, { depth: 9 })).not.toContain("Zq81-opaque-source-tok");
    log.mockRestore();
  });

  it("does not use a credential that has expired", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    mockSearch.mockClear();
    mockCredentialRow.mockResolvedValueOnce({ encryptedCredential: {}, expiresAt: new Date(Date.now() - 1000) });
    expect(await search()).toEqual({ success: false, error: "Integration credential expired. Rotate it and try again." });
    expect(mockSearch).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("asks for the credential again when the stored one cannot be decrypted", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    mockCredentialRow.mockResolvedValueOnce({ encryptedCredential: {} });
    mockDecrypt.mockImplementationOnce(() => { throw new ConnectorCredentialUnreadableError(); });
    expect(await search()).toEqual({ success: false, error: "The stored integration credential cannot be read. Enter it again." });
    log.mockRestore();
  });

  it("says when the endpoint host does not resolve", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    mockAssertEndpoint.mockRejectedValueOnce(new HostResolutionError("Could not resolve host prom.example"));

    expect(await search()).toEqual({ success: false, error: "The query failed: Could not resolve host prom.example" });
    log.mockRestore();
  });
});
