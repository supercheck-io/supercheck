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
const mockLoadResults = jest.fn();
jest.mock("@/lib/test-last-result", () => ({ loadTestLastResults: (...a: unknown[]) => mockLoadResults(...a) }));
const mockSelect = jest.fn();
jest.mock("@/utils/db", () => ({ db: { select: (...a: unknown[]) => mockSelect(...a) } }));

const query = (result: unknown[]) => {
  const q: Record<string, unknown> = {};
  for (const m of ["from", "where", "orderBy", "innerJoin", "limit", "offset"]) q[m] = () => q;
  q.then = (resolve: (v: unknown[]) => unknown) => Promise.resolve(result).then(resolve);
  return q;
};

import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { GET } from "./route";

const rows = [
  { id: "t1", title: "A", priority: "medium", type: "browser", script: "", createdAt: null, updatedAt: null },
  { id: "t2", title: "B", priority: "medium", type: "browser", script: "", createdAt: null, updatedAt: null },
];
let dbCall = 0;
mockSelect.mockImplementation(() => query([[{ count: 2 }], rows, []][dbCall++ % 3]));
beforeEach(() => {
  dbCall = 0;
  mockLoadStats.mockReset();
  mockLoadResults.mockReset();
});

const list = async (search = "") => (await GET(new NextRequest(`http://localhost/api/tests${search}`))).json();
type Flaky = { flakyRuns?: number | null; flakyWindowRuns?: number | null };
const pairs = (body: { data: Flaky[] }) => body.data.map((t) => [t.flakyRuns, t.flakyWindowRuns]);

describe("GET /api/tests flaky stats", () => {
  it("adds the flaky counts per test with ?include=flaky, zero when a test has no recorded runs", async () => {
    mockLoadStats.mockResolvedValue(new Map([["t1", { runs: 10, flakyRuns: 3 }]]));

    const body = await list("?include=flaky");

    expect(mockLoadStats).toHaveBeenCalledWith("project-1", ["t1", "t2"]);
    expect(pairs(body)).toEqual([[3, 10], [0, 0]]);
  });

  it("skips the stats query without ?include=flaky", async () => {
    const body = await list();

    expect(mockLoadStats).not.toHaveBeenCalled();
    expect(body.data[0]).not.toHaveProperty("flakyRuns");
  });

  it("logs and returns null flaky fields when the stats query fails, keeping the list", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => undefined);
    mockLoadStats.mockRejectedValue(new Error("boom"));

    const body = await list("?include=flaky");

    expect(body.data).toHaveLength(2);
    expect(pairs(body)).toEqual([[null, null], [null, null]]);
    expect(log).toHaveBeenCalledWith("Error loading flaky stats:", expect.any(Error));
    log.mockRestore();
  });
});

describe("GET /api/tests last results", () => {
  const result = { jobs: ["Nightly"], monitors: [], used: true, latest: null };

  it("adds them only when asked, for what the viewer may see", async () => {
    mockLoadResults.mockResolvedValue(new Map([["t1", result]]));
    mockLoadStats.mockResolvedValue(new Map());
    jest.mocked(checkPermissionWithContext).mockImplementation((resource) => resource !== "run");

    const body = await list("?include=flaky,lastResult");

    jest.mocked(checkPermissionWithContext).mockImplementation(() => true);
    expect(mockLoadResults).toHaveBeenCalledWith({ organizationId: "org-1", projectId: "project-1" }, ["t1", "t2"], { viewJobs: true, viewRuns: false, viewMonitors: true });
    expect(body.data.map((test: { lastResult: unknown }) => test.lastResult)).toEqual([result, null]);
    expect(body.data[0]).toHaveProperty("flakyRuns", 0);
  });

  it.each(["", "?include=flaky"])("does not change the answer to %p", async (search) => {
    mockLoadStats.mockResolvedValue(new Map());
    expect((await list(search)).data[0]).not.toHaveProperty("lastResult");
    expect(mockLoadResults).not.toHaveBeenCalled();
  });

  it("keeps the list when they cannot be loaded", async () => {
    const log = jest.spyOn(console, "error").mockImplementation(() => undefined);
    mockLoadResults.mockRejectedValue(new Error("boom"));
    expect((await list("?include=lastResult")).data.map((test: { lastResult: unknown }) => test.lastResult)).toEqual([null, null]);
    log.mockRestore();
  });
});
