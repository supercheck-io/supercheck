/** @jest-environment node */
const mockSearch = jest.fn();
const mockInsertValues = jest.fn();
const mockAudit = jest.fn();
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
  assertEndpointAllowedForExecution: jest.fn(async () => undefined),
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
      externalConnectorCredentials: { findFirst: jest.fn(async () => undefined) },
      sreServices: { findFirst: jest.fn(async () => ({ id: SERVICE_ID })) },
    },
    select: () => ({ from: () => ({ where: async () => [] }) }),
    insert: () => ({ values: async (...args: unknown[]) => mockInsertValues(...args) }),
  },
}));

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

  it("passes on why the source refused the query", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    mockSearch.mockRejectedValue(new Error("credentials rejected with HTTP 401"));

    const result = await searchSreConnectorEvidence({
      id: CONNECTOR_ID,
      serviceId: SERVICE_ID,
      query: "severity>=ERROR",
      timeWindowMinutes: 60,
      filters: {},
    });

    expect(result).toEqual({ success: false, error: "The query failed: credentials rejected with HTTP 401" });
  });
});
