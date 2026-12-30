/** @jest-environment node */
const mockFindConnector = jest.fn();
const mockSet = jest.fn();
const mockWhere = jest.fn();
let mockUpdated: Array<{ id: string }> = [{ id: "c1" }];
let mockExpiresAt: Date | null = null;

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
jest.mock("@/lib/sre/sre-rate-limiter", () => ({
  ...jest.requireActual("@/lib/sre/sre-rate-limiter"),
  checkSreConnectorValidationRateLimit: jest.fn(async () => ({ allowed: true })),
}));
jest.mock("@/lib/sre/connectors", () => ({
  ...jest.requireActual("@/lib/sre/connectors"),
  assertEndpointAllowedForExecution: jest.fn(async () => undefined),
  decryptConnectorCredential: jest.fn(() => ({ type: "api_key", value: { secret: "x" } })),
  createDirectConnector: jest.fn(() => ({
    validate: async () => ({ status: "unreachable", message: "401 Bearer sk-secret-token-value-123456" }),
  })),
}));
jest.mock("@/utils/db", () => {
  const chain = { set: (...a: unknown[]) => { mockSet(...a); return chain; }, where: (...a: unknown[]) => { mockWhere(...a); return chain; }, values: () => chain, returning: async () => mockUpdated };
  const tx = { update: () => chain, insert: () => chain };
  return {
    db: {
      query: {
        externalConnectors: { findFirst: (...a: unknown[]) => mockFindConnector(...a) },
        externalConnectorCredentials: { findFirst: jest.fn(async () => ({ encryptedCredential: "enc", expiresAt: mockExpiresAt })) },
      },
      transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    },
  };
});

import { PgDialect } from "drizzle-orm/pg-core";
import { createSreConnector, getSreConnectors, rotateSreConnectorCredential, validateSreConnector } from "./sre-connectors";

describe("validateSreConnector with a row of a removed type", () => {
  it("blocks it without sending a request", async () => {
    const fetchSpy = jest.spyOn(global, "fetch");
    mockFindConnector.mockResolvedValue({
      id: "018f0000-0000-7000-8000-000000000004",
      type: "webhook",
      status: "configured",
      privateAgentId: null,
      config: { endpointUrl: "https://hooks.example.com/x" },
      outputLimits: {},
    });

    await validateSreConnector({ id: "018f0000-0000-7000-8000-000000000004" });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockSet).toHaveBeenCalledWith(
      expect.objectContaining({
        lastValidationStatus: "policy_blocked",
        lastValidationError: "This integration type is not supported",
      }),
    );
  });
});

describe("validateSreConnector failure text", () => {
  it("redacts secrets before persisting lastValidationError", async () => {
    mockSet.mockClear();
    mockFindConnector.mockResolvedValue({
      id: "018f0000-0000-7000-8000-000000000004",
      type: "sentry",
      status: "configured",
      privateAgentId: null,
      config: { endpointUrl: "https://sentry.io" },
      outputLimits: {},
    });
    await validateSreConnector({ id: "018f0000-0000-7000-8000-000000000004" });
    const persisted = mockSet.mock.calls.find(([v]) => v.lastValidationStatus)?.[0];
    expect(persisted.lastValidationError).toContain("[REDACTED]");
    expect(persisted.lastValidationError).not.toContain("sk-secret-token-value");
  });
});

describe("validateSreConnector with an expired credential", () => {
  it.each([null, "018f0000-0000-7000-8000-0000000000a1"])("reports it without contacting the source (agent %s)", async (privateAgentId) => {
    mockSet.mockClear();
    const { createDirectConnector } = jest.requireMock("@/lib/sre/connectors");
    createDirectConnector.mockClear();
    mockExpiresAt = new Date(Date.now() - 1000);
    mockFindConnector.mockResolvedValue({
      id: "018f0000-0000-7000-8000-000000000004",
      type: "sentry",
      status: "valid",
      privateAgentId,
      config: { endpointUrl: "https://sentry.io" },
      outputLimits: {},
    });
    await validateSreConnector({ id: "018f0000-0000-7000-8000-000000000004" });
    mockExpiresAt = null;
    expect(createDirectConnector).not.toHaveBeenCalled();
    expect(mockSet).toHaveBeenCalledWith(
      expect.objectContaining({
        lastValidationStatus: "invalid_credentials",
        lastValidationError: "Integration credential expired. Rotate it and try again.",
      }),
    );
  });
});

describe("validateSreConnector with a credential that cannot be decrypted", () => {
  it("asks for the credential again instead of failing without a reason", async () => {
    mockSet.mockClear();
    const { ConnectorCredentialUnreadableError, decryptConnectorCredential } = jest.requireMock("@/lib/sre/connectors");
    decryptConnectorCredential.mockImplementationOnce(() => { throw new ConnectorCredentialUnreadableError(); });
    mockFindConnector.mockResolvedValue({ id: "018f0000-0000-7000-8000-000000000004", type: "sentry", status: "valid", privateAgentId: null, config: { endpointUrl: "https://sentry.io" }, outputLimits: {} });
    const message = "The stored integration credential cannot be read. Enter it again.";
    await validateSreConnector({ id: "018f0000-0000-7000-8000-000000000004" });
    expect(mockSet).toHaveBeenCalledWith(expect.objectContaining({ status: "missing_credentials", lastValidationStatus: "invalid_credentials", lastValidationError: message }));
  });
});

describe("validateSreConnector DNS failures", () => {
  it("records an unresolvable host as unreachable with a plain message", async () => {
    mockSet.mockClear();
    const { assertEndpointAllowedForExecution, HostResolutionError } = jest.requireMock("@/lib/sre/connectors");
    assertEndpointAllowedForExecution.mockRejectedValueOnce(new HostResolutionError("Could not resolve host nope.example.com"));
    mockFindConnector.mockResolvedValue({
      id: "018f0000-0000-7000-8000-000000000004",
      type: "sentry",
      status: "configured",
      privateAgentId: null,
      config: { endpointUrl: "https://nope.example.com" },
      outputLimits: {},
    });
    await validateSreConnector({ id: "018f0000-0000-7000-8000-000000000004" });
    const persisted = mockSet.mock.calls.find(([v]) => v.lastValidationStatus)?.[0];
    expect(persisted).toMatchObject({ lastValidationStatus: "unreachable", lastValidationError: "Could not resolve host nope.example.com" });
  });
});

describe("validateSreConnector while someone disables the connector", () => {
  it("leaves it disabled and says so", async () => {
    mockWhere.mockClear();
    mockUpdated = [];
    mockFindConnector.mockResolvedValue({
      id: "018f0000-0000-7000-8000-000000000004",
      type: "sentry",
      status: "configured",
      privateAgentId: null,
      config: { endpointUrl: "https://sentry.io" },
      outputLimits: {},
    });
    const result = await validateSreConnector({ id: "018f0000-0000-7000-8000-000000000004" });
    mockUpdated = [{ id: "c1" }];
    expect(result).toEqual({ success: false, error: "Disabled integrations cannot be validated" });
    const { sql, params } = new PgDialect().sqlToQuery(mockWhere.mock.calls[0]![0] as never);
    expect(sql).toContain('"status" <> ');
    expect(params).toContain("disabled");
  });
});

describe("expectedProjectId guard", () => {
  it("refuses validate and create for another project before any lookup or write", async () => {
    mockFindConnector.mockClear();
    mockSet.mockClear();
    const v = await validateSreConnector({ id: "018f0000-0000-7000-8000-000000000004" }, "other-project");
    expect(v.success).toBe(false);
    const c = await createSreConnector(
      { name: "GH", type: "github", endpointUrl: "https://api.github.com", riskLevel: "low", serviceIds: [], defaultTimeWindowMinutes: 60, outputLimits: { maxRows: 100, maxBytes: 1_048_576, maxSeconds: 10 } },
      "other-project",
    );
    expect(c.success).toBe(false);
    const l = await getSreConnectors(undefined, "other-project");
    expect(l).toMatchObject({ success: false, connectors: [] });
    const r = await rotateSreConnectorCredential({ id: "018f0000-0000-7000-8000-000000000004", credentialType: "api_key", value: { secret: "x" } }, "other-project");
    expect(r.success).toBe(false);
    expect(mockFindConnector).not.toHaveBeenCalled();
    expect(mockSet).not.toHaveBeenCalled();
  });
});
