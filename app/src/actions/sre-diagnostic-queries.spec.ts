/** @jest-environment node */

jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));

jest.mock("@/lib/project-context", () => ({
  requireProjectContext: jest.fn(),
}));

jest.mock("@/lib/rbac/middleware", () => ({
  checkPermissionWithContext: jest.fn(() => true),
}));

jest.mock("@/lib/deletion/org-state", () => ({ permissionDeniedResult: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));

jest.mock("@/utils/db", () => ({
  db: {
    select: jest.fn(),
    insert: jest.fn(),
  },
}));

import { requireProjectContext } from "@/lib/project-context";
import { db } from "@/utils/db";
import { createSreDiagnosticQuery } from "./sre-diagnostic-queries";

describe("SRE diagnostic query actions", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(requireProjectContext).mockResolvedValue({
      userId: "018f0000-0000-7000-8000-000000000001",
      organizationId: "018f0000-0000-7000-8000-000000000002",
      project: {
        id: "018f0000-0000-7000-8000-000000000003",
        name: "Production",
        organizationId: "018f0000-0000-7000-8000-000000000002",
      },
    } as never);
  });

  it("rejects a recipe for a disabled connector", async () => {
    const limit = jest.fn().mockResolvedValue([
      {
        id: "018f0000-0000-7000-8000-000000000004",
        type: "prometheus",
        status: "disabled",
      },
    ]);
    const where = jest.fn().mockReturnValue({ limit });
    const from = jest.fn().mockReturnValue({ where });
    jest.mocked(db.select).mockReturnValue({ from } as never);

    const result = await createSreDiagnosticQuery({
      connectorId: "018f0000-0000-7000-8000-000000000004",
      name: "Checkout latency",
      queryType: "promql",
      template: "up",
      parameterSchema: {},
      allowlist: { metrics: ["up"] },
      maxRows: 10,
      maxBytes: 256_000,
      maxSeconds: 10,
    });

    expect(result).toEqual({
      success: false,
      error: "Enable or replace this integration before adding a saved query",
    });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it("rejects allowParens on a non-Azure http_get connector", async () => {
    const limit = jest.fn().mockResolvedValue([
      { id: "018f0000-0000-7000-8000-000000000004", type: "elasticsearch", status: "connected" },
    ]);
    const where = jest.fn().mockReturnValue({ limit });
    const from = jest.fn().mockReturnValue({ where });
    jest.mocked(db.select).mockReturnValue({ from } as never);

    const result = await createSreDiagnosticQuery({
      connectorId: "018f0000-0000-7000-8000-000000000004",
      name: "Search",
      queryType: "http_get",
      template: "q=$term",
      parameterSchema: { term: { type: "string", pattern: "^[a-z()]+$", allowParens: true } },
      allowlist: { paths: ["/_search"] },
      maxRows: 10,
      maxBytes: 256_000,
      maxSeconds: 10,
    });

    expect(result).toEqual({ success: false, error: "allowParens is only supported for Azure Monitor integrations" });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it("rejects allowParens in an Azure logs: template", async () => {
    const limit = jest.fn().mockResolvedValue([
      { id: "018f0000-0000-7000-8000-000000000004", type: "azure_monitor", status: "connected" },
    ]);
    const where = jest.fn().mockReturnValue({ limit });
    const from = jest.fn().mockReturnValue({ where });
    jest.mocked(db.select).mockReturnValue({ from } as never);

    const result = await createSreDiagnosticQuery({
      connectorId: "018f0000-0000-7000-8000-000000000004",
      name: "Logs",
      queryType: "http_get",
      template: "logs: AppTraces | where Name == $term",
      parameterSchema: { term: { type: "string", pattern: "^[a-z()]+$", allowParens: true } },
      allowlist: { paths: ["/query"] },
      maxRows: 10,
      maxBytes: 256_000,
      maxSeconds: 10,
    });

    expect(result).toEqual({ success: false, error: "allowParens is only supported in Azure Monitor metrics: templates" });
    expect(db.insert).not.toHaveBeenCalled();
  });
});
