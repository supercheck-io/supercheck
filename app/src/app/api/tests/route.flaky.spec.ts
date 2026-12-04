/** @jest-environment node */
import { NextRequest } from "next/server";

jest.mock("@/lib/name-conflict", () => ({ duplicateNameError: async () => null }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn().mockResolvedValue({
    organizationId: "org-1",
    project: { id: "project-1" },
  }),
  isAuthError: jest.fn(() => false),
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: jest.fn(() => true) }));
jest.mock("@/lib/creators", () => ({ loadCreators: jest.fn(async () => () => ({})) }));
jest.mock("@/lib/services/subscription-service", () => ({
  subscriptionService: {},
  SubscriptionAccessDeniedError: class extends Error {},
}));
const mockLoadStats = jest.fn();
jest.mock("@/lib/test-flaky-rate", () => ({ loadTestFlakyStats: (...a: unknown[]) => mockLoadStats(...a) }));
jest.mock("@/utils/db", () => {
  const query = (rows: unknown[]) => {
    const q: Record<string, unknown> = {};
    for (const m of ["from", "where", "orderBy", "innerJoin", "limit", "offset"]) q[m] = () => q;
    q.then = (resolve: (v: unknown[]) => unknown) => Promise.resolve(rows).then(resolve);
    return q;
  };
  let call = 0;
  const results = [
    [{ count: 2 }],
    [
      { id: "t1", title: "A", priority: "medium", type: "browser", script: "", createdAt: null, updatedAt: null },
      { id: "t2", title: "B", priority: "medium", type: "browser", script: "", createdAt: null, updatedAt: null },
    ],
    [],
  ];
  return { db: { select: jest.fn(() => query(results[call++] ?? [])) } };
});

import { GET } from "./route";

describe("GET /api/tests flaky stats", () => {
  it("adds the flaky counts per test, zero when a test has no recorded runs", async () => {
    mockLoadStats.mockResolvedValue(new Map([["t1", { runs: 10, flakyRuns: 3 }]]));

    const body = await (await GET(new NextRequest("http://localhost/api/tests"))).json();

    expect(mockLoadStats).toHaveBeenCalledWith("project-1", ["t1", "t2"]);
    expect(body.data.map((t: { flakyRuns: number; flakyWindowRuns: number }) => [t.flakyRuns, t.flakyWindowRuns])).toEqual([
      [3, 10],
      [0, 0],
    ]);
  });
});
