/** @jest-environment node */

const mockSelect = jest.fn();
const mockCanView = jest.fn(() => true);

jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/project-context", () => ({
  PROJECT_MISMATCH_MESSAGE: "Project changed",
  requireProjectContext: jest.fn(async () => ({ userId: "u1", organizationId: "o1", project: { id: "p1", userRole: "project_viewer" } })),
}));
jest.mock("@/lib/rbac/middleware", () => ({
  checkPermissionWithContext: (...args: unknown[]) => (mockCanView as (...a: unknown[]) => boolean)(...args),
}));
jest.mock("@/utils/db", () => ({ db: { select: (...a: unknown[]) => mockSelect(...a) } }));

import { getSreServiceMap } from "./sre-services";

// Each select resolves at the end of its chain; `orderBy` is only used by the services query.
function selectReturning(rows: unknown[]) {
  const where = jest.fn(() => Object.assign(Promise.resolve(rows), { orderBy: async () => rows }));
  return { from: () => ({ where }), where };
}

describe("getSreServiceMap", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCanView.mockReturnValue(true);
  });

  it("rejects before reading when the active project is not the expected one", async () => {
    expect(await getSreServiceMap("other-project")).toEqual({ success: false, error: "Project changed", graph: null });
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("denies callers without service view permission before reading", async () => {
    mockCanView.mockReturnValue(false);
    expect(await getSreServiceMap("p1")).toEqual({
      success: false,
      error: "Insufficient permissions to view services",
      graph: null,
    });
    expect(mockCanView).toHaveBeenCalledWith("sre_service", "view", expect.objectContaining({ organizationId: "o1" }));
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("builds the graph from the project's services, approved dependencies and open incidents", async () => {
    const services = selectReturning([
      { id: "s1", name: "checkout-api", tier: "1", ownerTeam: "payments" },
      { id: "s2", name: "payments-db", tier: "2", ownerTeam: null },
    ]);
    const dependencies = selectReturning([
      { id: "d1", sourceServiceId: "s1", targetServiceId: "s2", status: "active", approvedAt: new Date() },
    ]);
    const incidents = selectReturning([{ id: "i1", incidentNumber: 7, severity: "sev2", primaryServiceId: "s2" }]);
    mockSelect.mockReturnValueOnce(services).mockReturnValueOnce(dependencies).mockReturnValueOnce(incidents);

    const result = await getSreServiceMap("p1");

    expect(result.success && result.graph.edges).toEqual([{ id: "d1", source: "s1", target: "s2" }]);
    expect(result.success && result.graph.nodes[1].incident).toEqual({ id: "i1", incidentNumber: 7, severity: "sev2", openCount: 1 });
    expect(mockSelect).toHaveBeenCalledTimes(3);
  });

  it("returns a safe error when the query fails", async () => {
    mockSelect.mockImplementation(() => {
      throw new Error("connection reset");
    });
    expect(await getSreServiceMap()).toEqual({ success: false, error: "Failed to load the service map", graph: null });
  });
});
