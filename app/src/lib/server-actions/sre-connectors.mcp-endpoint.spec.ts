/** @jest-environment node */
process.env.SECRET_ENCRYPTION_KEY = "a".repeat(64);

const mockInserted: Array<Record<string, unknown>> = [];
let mockSelectRows: unknown[] = [];
const mockConnectorUpdates: Array<Record<string, unknown>> = [];
let mockConnector: unknown;
const mockLocked: string[] = [];
const mockSnapshot = new Date("2026-01-01T00:00:00Z");
let mockLockedUpdatedAt = mockSnapshot;
jest.mock("server-only", () => ({}));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/project-context", () => ({
  requireProjectContext: jest.fn(async () => ({ userId: "u1", organizationId: "o1", project: { id: "p1", userRole: "org_owner" } })),
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));
jest.mock("@/utils/db", () => {
  const tx = {
    select: () => {
      const chain: Record<string, unknown> = {};
      for (const m of ["from", "where", "orderBy", "limit"]) chain[m] = () => chain;
      chain.then = (r: (x: unknown) => unknown) => Promise.resolve(mockSelectRows).then(r);
      chain.for = async () => {
        mockLocked.push("connector");
        return [{ id: "c1", updatedAt: mockLockedUpdatedAt }];
      };
      return chain;
    },
    delete: () => ({ where: async () => undefined }),
    update: () => ({ set: (v: Record<string, unknown>) => (mockConnectorUpdates.push(v), { where: async () => undefined }) }),
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        mockInserted.push(v);
        const result = [{ id: "c1", ...v }];
        return { returning: async () => result, then: (r: (x: unknown) => unknown) => Promise.resolve(undefined).then(r) };
      },
    }),
  };
  return {
    db: {
      query: {
        privateAgents: { findFirst: jest.fn(async () => ({ id: "a1", status: "online", supportsSreConnectors: true })) },
        externalConnectors: { findFirst: jest.fn(async () => mockConnector) },
      },
      select: () => {
        const chain: Record<string, unknown> = {};
        for (const m of ["from", "leftJoin", "where", "orderBy", "limit"]) chain[m] = () => chain;
        chain.then = (r: (x: unknown) => unknown) => Promise.resolve(mockSelectRows).then(r);
        return chain;
      },
      transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
    },
  };
});

import { createSreConnector, rotateSreConnectorCredential } from "./sre-connectors";
import { encryptConnectorCredential } from "@/lib/sre/connectors";
import { decryptConnectorCredential } from "@/lib/sre/connectors";

const base = {
  name: "Hosted MCP",
  type: "mcp" as const,
  serviceIds: [],
  riskLevel: "low" as const,
  privateAgentId: "018f0000-0000-7000-8000-000000000009",
  defaultTimeWindowMinutes: 60,
  outputLimits: { maxRows: 100, maxBytes: 1_048_576, maxSeconds: 10 },
};

beforeEach(() => {
  mockInserted.length = 0;
  mockConnectorUpdates.length = 0;
  mockLocked.length = 0;
  mockSelectRows = [];
  mockLockedUpdatedAt = mockSnapshot;
});

it("keeps a key in an MCP endpoint query only in the encrypted credential", async () => {
  const result = await createSreConnector({ ...base, endpointUrl: "https://mcp.example.com/mcp?apiKey=s3cret" });
  expect(result).toMatchObject({ success: true });

  const connectorRow = mockInserted.find((row) => "config" in row) as { config: { endpointUrl: string } };
  const credentialRow = mockInserted.find((row) => "encryptedCredential" in row) as { encryptedCredential: string };
  expect(connectorRow.config.endpointUrl).toBe("https://mcp.example.com/mcp?…");
  expect(JSON.stringify(mockInserted.filter((row) => row !== credentialRow))).not.toContain("s3cret");
  expect(credentialRow.encryptedCredential).not.toContain("s3cret");
  expect(
    decryptConnectorCredential(credentialRow.encryptedCredential, { organizationId: "o1", projectId: "p1", connectorId: "c1" }),
  ).toEqual({ endpointUrl: "https://mcp.example.com/mcp?apiKey=s3cret" });
});

it("merges the URL into a supplied credential and stores a plain URL as before", async () => {
  await createSreConnector({
    ...base,
    endpointUrl: "https://mcp.example.com/mcp?apiKey=s3cret",
    credential: { credentialType: "bearer_token", value: { token: "t0k" } },
  });
  const credentialRow = mockInserted.find((row) => "encryptedCredential" in row) as { encryptedCredential: string; credentialType: string };
  expect(credentialRow.credentialType).toBe("bearer_token");
  expect(
    decryptConnectorCredential(credentialRow.encryptedCredential, { organizationId: "o1", projectId: "p1", connectorId: "c1" }),
  ).toEqual({ token: "t0k", endpointUrl: "https://mcp.example.com/mcp?apiKey=s3cret" });

  mockInserted.length = 0;
  await createSreConnector({ ...base, endpointUrl: "https://mcp.example.com/mcp" });
  expect(mockInserted.some((row) => "encryptedCredential" in row)).toBe(false);
  expect((mockInserted.find((row) => "config" in row) as { config: unknown }).config).toEqual({ endpointUrl: "https://mcp.example.com/mcp" });
});

it("keeps the encrypted endpoint URL when the credential is rotated", async () => {
  const context = { organizationId: "o1", projectId: "p1", connectorId: "018f0000-0000-7000-8000-0000000000c1" };
  mockConnector = { updatedAt: mockSnapshot,
    id: context.connectorId, organizationId: "o1", projectId: "p1", type: "mcp", status: "configured",
    config: { endpointUrl: "https://mcp.example.com/mcp?…" },
  };
  mockSelectRows = [{ id: "cr1", ...encryptConnectorCredential({ token: "old", endpointUrl: "https://mcp.example.com/mcp?apiKey=s3cret" }, context) }];

  await rotateSreConnectorCredential({ id: context.connectorId, credentialType: "bearer_token", value: { token: "new" } });

  const credentialRow = mockInserted.find((row) => "encryptedCredential" in row) as { encryptedCredential: string };
  expect(decryptConnectorCredential(credentialRow.encryptedCredential, context)).toEqual({
    token: "new",
    endpointUrl: "https://mcp.example.com/mcp?apiKey=s3cret",
  });
  expect(mockConnectorUpdates.find((u) => "config" in u)).toMatchObject({ config: { endpointUrl: "https://mcp.example.com/mcp?…" } });
});

it("asks for the full endpoint URL when it is redacted and no credential holds it, and accepts it on rotate", async () => {
  const context = { organizationId: "o1", projectId: "p1", connectorId: "018f0000-0000-7000-8000-0000000000c1" };
  mockConnector = { updatedAt: mockSnapshot,
    id: context.connectorId, organizationId: "o1", projectId: "p1", type: "mcp", status: "configured",
    config: { endpointUrl: "https://mcp.example.com/mcp?…" },
  };
  mockSelectRows = [{ id: "cr1", ...encryptConnectorCredential({ token: "old" }, context) }];

  const refused = await rotateSreConnectorCredential({ id: context.connectorId, credentialType: "bearer_token", value: { token: "new" } });
  expect(refused).toMatchObject({ success: false, error: expect.stringContaining("Enter the full endpoint URL") });
  expect(mockInserted).toHaveLength(0);

  await rotateSreConnectorCredential({
    id: context.connectorId, credentialType: "bearer_token", value: { token: "new" },
    endpointUrl: "https://mcp.example.com/mcp?apiKey=again",
  });
  const credentialRow = mockInserted.find((row) => "encryptedCredential" in row) as { encryptedCredential: string };
  expect(decryptConnectorCredential(credentialRow.encryptedCredential, context)).toEqual({
    token: "new",
    endpointUrl: "https://mcp.example.com/mcp?apiKey=again",
  });
});

it("drops reviewed tools when rotation points to another server, and keeps them for a new key on the same one", async () => {
  const id = "018f0000-0000-7000-8000-0000000000c1";
  const mcp = { discovered: [], allowlist: [{ name: "logs" }] };
  mockConnector = { updatedAt: mockSnapshot,
    id, organizationId: "o1", projectId: "p1", type: "mcp", status: "valid",
    config: { endpointUrl: "https://mcp.example.com/mcp?…", mcp },
  };
  mockSelectRows = [{ id: "cr1", ...encryptConnectorCredential({ endpointUrl: "https://mcp.example.com/mcp?apiKey=old" }, { organizationId: "o1", projectId: "p1", connectorId: id }) }];
  const rotate = (endpointUrl: string) =>
    rotateSreConnectorCredential({ id, credentialType: "bearer_token", value: { token: "new" }, endpointUrl });
  const savedConfig = () => mockConnectorUpdates.splice(0).find((u) => "config" in u)?.config as { mcp: unknown };

  await rotate("https://mcp.example.com/mcp?apiKey=again");
  expect(savedConfig().mcp).toEqual(mcp);
  mockSelectRows = [];
  mockConnector = { ...(mockConnector as object), config: { endpointUrl: "https://mcp.example.com/mcp", mcp } };
  for (const moved of ["https://other.example.com/mcp?apiKey=again", "https://mcp.example.com/other"]) {
    expect(await rotate(moved)).toMatchObject({ success: true, message: expect.stringContaining("allow its tools again") });
    expect(savedConfig().mcp).toEqual({});
  }
  // The old address cannot be read, so it may have been another server.
  mockConnector = { ...(mockConnector as object), config: { endpointUrl: "https://mcp.example.com/mcp?…", mcp } };
  await rotate("https://mcp.example.com/mcp?apiKey=again");
  expect(savedConfig().mcp).toEqual({});
});

it("keeps the custom header name when only the key is changed, and drops it for another server", async () => {
  const context = { organizationId: "o1", projectId: "p1", connectorId: "018f0000-0000-7000-8000-0000000000c1" };
  mockConnector = { updatedAt: mockSnapshot, id: context.connectorId, organizationId: "o1", projectId: "p1", type: "mcp", status: "valid", config: { endpointUrl: "https://mcp.example.com/mcp" } };
  mockSelectRows = [{ id: "cr1", ...encryptConnectorCredential({ secret: "old", headerName: "X-Api-Key" }, context) }];
  const saved = async (extra: { endpointUrl?: string; headerName?: string }) => {
    mockInserted.length = 0;
    const { headerName, ...input } = extra;
    await rotateSreConnectorCredential({ id: context.connectorId, credentialType: "api_key", value: { secret: "new", ...(headerName !== undefined && { headerName }) }, ...input });
    return decryptConnectorCredential((mockInserted.find((row) => "encryptedCredential" in row) as { encryptedCredential: string }).encryptedCredential, context);
  };
  expect(await saved({})).toEqual({ secret: "new", headerName: "X-Api-Key" });
  expect(await saved({ headerName: "X-Other" })).toEqual({ secret: "new", headerName: "X-Other" });
  // An empty name means the standard Authorization header.
  expect((await saved({ headerName: "" })).headerName).toBeFalsy();
  expect(await saved({ endpointUrl: "https://other.example.com/mcp" })).toEqual({ secret: "new" });
});

it("locks the connector row before replacing credentials on rotate", async () => {
  const context = { organizationId: "o1", projectId: "p1", connectorId: "018f0000-0000-7000-8000-0000000000c1" };
  mockConnector = { updatedAt: mockSnapshot, id: context.connectorId, organizationId: "o1", projectId: "p1", type: "mcp", status: "configured", config: { endpointUrl: "https://mcp.example.com/mcp" } };
  await rotateSreConnectorCredential({ id: context.connectorId, credentialType: "bearer_token", value: { token: "new" } });
  expect(mockLocked).toEqual(["connector"]);
});

it("returns the specific message for a rotate endpoint with a fragment or a non-http scheme", async () => {
  const context = { connectorId: "018f0000-0000-7000-8000-0000000000c1" };
  mockConnector = { updatedAt: mockSnapshot, id: context.connectorId, organizationId: "o1", projectId: "p1", type: "mcp", status: "configured", config: { endpointUrl: "https://mcp.example.com/mcp" } };
  const rotate = (endpointUrl: string) =>
    rotateSreConnectorCredential({ id: context.connectorId, credentialType: "bearer_token", value: { token: "new" }, endpointUrl });
  expect(await rotate("https://mcp.example.com/mcp?k=1#frag")).toMatchObject({ success: false, error: "The endpoint URL must not include a fragment" });
  expect(await rotate("ftp://mcp.example.com/mcp")).toMatchObject({ success: false, error: "Integration endpoint must use http or https" });
});

it("rejects the rotation when the connector changed after the snapshot, before resolving the endpoint", async () => {
  const context = { organizationId: "o1", projectId: "p1", connectorId: "018f0000-0000-7000-8000-0000000000c1" };
  mockConnector = {
    updatedAt: mockSnapshot, id: context.connectorId, organizationId: "o1", projectId: "p1", type: "mcp", status: "configured",
    config: { endpointUrl: "https://mcp.example.com/mcp?…" },
  };
  mockSelectRows = [{ id: "cr1", ...encryptConnectorCredential({ token: "old", endpointUrl: "https://mcp.example.com/mcp?apiKey=old" }, context) }];
  mockLockedUpdatedAt = new Date("2026-01-02T00:00:00Z");

  const result = await rotateSreConnectorCredential({ id: context.connectorId, credentialType: "bearer_token", value: { token: "new" } });

  expect(result).toMatchObject({ success: false, error: expect.stringContaining("retry") });
  expect(mockInserted).toHaveLength(0);
  expect(mockConnectorUpdates).toHaveLength(0);
});

it("refuses a non-MCP connector endpoint with a non-http scheme or a query string, and stores nothing", async () => {
  const prometheus = { ...base, type: "prometheus" as const, privateAgentId: undefined };
  expect(await createSreConnector({ ...prometheus, endpointUrl: "ftp://example.com" })).toMatchObject({
    success: false,
    error: "Integration endpoint must use http or https",
  });
  expect(await createSreConnector({ ...prometheus, endpointUrl: "https://user:pass@example.com/api" })).toMatchObject({
    success: false,
    error: expect.stringContaining("must not include a username or password"),
  });
  expect(await createSreConnector({ ...prometheus, endpointUrl: "https://example.com/api?token=secret123" })).toMatchObject({
    success: false,
    error: "The endpoint URL must not include a query string or fragment",
  });
  expect(mockInserted).toHaveLength(0);
});

it("refuses an endpoint hidden in the credential, on create and on rotate", async () => {
  const value = { token: "t", endpointUrl: "https://other.example.com/mcp" };
  mockConnector = { updatedAt: mockSnapshot, id: "018f0000-0000-7000-8000-0000000000c1", organizationId: "o1", projectId: "p1", type: "mcp", status: "configured", config: { endpointUrl: "https://mcp.example.com/mcp" } };
  expect(await createSreConnector({ ...base, endpointUrl: "https://mcp.example.com/mcp", credential: { credentialType: "bearer_token", value } })).toMatchObject({ success: false });
  expect(await rotateSreConnectorCredential({ id: "018f0000-0000-7000-8000-0000000000c1", credentialType: "bearer_token", value })).toMatchObject({ success: false });
  expect(mockInserted).toHaveLength(0);
});

it("drops reviewed tools when a query parameter that is not a key changes, since it can pick the server", async () => {
  const context = { organizationId: "o1", projectId: "p1", connectorId: "018f0000-0000-7000-8000-0000000000c1" };
  const mcp = { discovered: [], allowlist: [{ name: "logs" }] };
  mockConnector = { updatedAt: mockSnapshot, id: context.connectorId, organizationId: "o1", projectId: "p1", type: "mcp", status: "valid", config: { endpointUrl: "https://gw.example.com/mcp?…", mcp } };
  mockSelectRows = [{ id: "cr1", ...encryptConnectorCredential({ endpointUrl: "https://gw.example.com/mcp?server=logs&apiKey=one" }, context) }];
  const mcpAfter = async (endpointUrl: string) => {
    mockConnectorUpdates.length = 0;
    await rotateSreConnectorCredential({ id: context.connectorId, credentialType: "bearer_token", value: { token: "new" }, endpointUrl });
    return (mockConnectorUpdates.find((u) => "config" in u)?.config as { mcp: unknown }).mcp;
  };
  expect(await mcpAfter("https://gw.example.com/mcp?apiKey=two&server=logs")).toEqual(mcp);
  expect(await mcpAfter("https://gw.example.com/mcp?server=admin&apiKey=one")).toEqual({});
});

it("needs the address of every source that has no vendor address, and saves the others without one", async () => {
  for (const type of ["prometheus", "grafana", "loki", "kubernetes", "elasticsearch", "tempo", "sentry", "jaeger"] as const) {
    const result = await createSreConnector({ ...base, type, privateAgentId: null, endpointUrl: " " });
    expect(result).toMatchObject({ success: false, fieldErrors: { endpointUrl: [expect.any(String)] } });
  }
  expect(mockInserted).toHaveLength(0);
  expect(await createSreConnector({ ...base, type: "github", privateAgentId: null, endpointUrl: "" })).toMatchObject({ success: true });
});
