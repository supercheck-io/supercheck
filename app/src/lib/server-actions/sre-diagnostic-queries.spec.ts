/** @jest-environment node */
const mockSelectResults: unknown[][] = [];
const mockInsert = jest.fn();

jest.mock("server-only", () => ({}));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/deletion/org-state", () => ({ permissionDeniedResult: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/project-context", () => ({
  requireProjectContext: jest.fn(async () => ({ userId: "u1", organizationId: "o1", project: { id: "p1", userRole: "org_owner" } })),
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));
jest.mock("@/utils/db", () => {
  const chain = () => {
    const n: Record<string, unknown> = {};
    n.from = () => n;
    n.where = () => n;
    n.limit = async () => mockSelectResults.shift() ?? [];
    return n;
  };
  return { db: { select: () => chain(), insert: (...a: unknown[]) => mockInsert(...a) } };
});

import { createSreDiagnosticQuery } from "./sre-diagnostic-queries";

const input = {
  connectorId: "018f0000-0000-7000-8000-0000000000c1",
  name: "Checkout errors",
  queryType: "promql" as const,
  template: 'sum(rate(http_requests_total{service="$service"}[5m]))',
  parameterSchema: { service: "string" },
  allowlist: { service: ["checkout"] },
  maxRows: 10,
  maxBytes: 256_000,
  maxSeconds: 10,
};

it("rejects a second active saved query with the same name on a connector", async () => {
  mockSelectResults.push([{ id: input.connectorId, type: "prometheus", status: "valid" }], [{ id: "existing" }]);
  const result = await createSreDiagnosticQuery(input);
  expect(result).toMatchObject({ success: false, error: expect.stringContaining("already has a saved query") });
  expect(mockInsert).not.toHaveBeenCalled();
});

it.each([{ maxRows: 11 }, { maxBytes: 256_001 }, { maxSeconds: 16 }])(
  "rejects a budget above the agent's effective limits: %j",
  async (over) => {
    mockSelectResults.push([{ id: input.connectorId, type: "prometheus", status: "valid" }]);
    const result = await createSreDiagnosticQuery({ ...input, ...over });
    expect(result).toMatchObject({ success: false, error: "Invalid diagnostic query definition" });
    expect(mockInsert).not.toHaveBeenCalled();
  },
);

it("runs both pattern validators on one time budget and returns its error", async () => {
  mockSelectResults.push([{ id: input.connectorId, type: "prometheus", status: "valid" }]);
  // 20 ms per clock read: each check alone fits in 500 ms (9 and 19 pattern tests), but not both together,
  // so the save fails only if the template check shares the schema check's deadline.
  let now = 0;
  const clock = jest.spyOn(performance, "now").mockImplementation(() => (now += 20));
  try {
    const result = await createSreDiagnosticQuery({
      ...input,
      template: "up > $service",
      parameterSchema: { service: { type: "string", pattern: "^[a-z]+$" } },
      // An empty list leaves the parameter unconstrained, so the template check runs its token canaries.
      allowlist: { service: [] },
    });
    expect(result).toEqual({ success: false, error: "Diagnostic query patterns took too long to check" });
  } finally {
    clock.mockRestore();
  }
  expect(mockInsert).not.toHaveBeenCalled();
});
