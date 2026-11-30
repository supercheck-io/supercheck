import MonitorDetailsPage, { generateMetadata } from "./page";

const mockSelect = jest.fn();
const mockNotFound = jest.fn(() => {
  throw new Error("NEXT_NOT_FOUND");
});

jest.mock("@/utils/db", () => ({
  db: { select: (...args: unknown[]) => mockSelect(...args) },
}));
jest.mock("next/navigation", () => ({ notFound: () => mockNotFound() }));
const mockHasPermission = jest.fn(async () => true);
jest.mock("@/lib/rbac/middleware", () => ({ hasPermissionForUser: (...a: unknown[]) => mockHasPermission(...(a as [])) }));
jest.mock("@/lib/project-context", () => ({
  requireProjectContext: async () => ({ userId: "u1", organizationId: "o1", project: { id: "p-active" } }),
}));
jest.mock("@/lib/monitor-result-retention", () => ({ getRawResultRetention: async () => null }));
jest.mock("@/components/monitors/monitor-detail-client", () => ({ MonitorDetailClient: () => null }));
jest.mock("@/components/page-breadcrumbs", () => ({ PageBreadcrumbs: () => null }));

const params = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  jest.clearAllMocks();
});

it.each(["abc", "0"])("treats %p as not found without querying the database", async (id) => {
  await expect(generateMetadata(params(id))).resolves.toEqual({ title: "Monitor Not Found | Supercheck" });
  await expect(MonitorDetailsPage(params(id))).rejects.toThrow("NEXT_NOT_FOUND");
  expect(mockNotFound).toHaveBeenCalled();
  expect(mockSelect).not.toHaveBeenCalled();
});

describe("a monitor outside the active project (SC-369)", () => {
  const MONITOR_ID = "018f0000-0000-7000-8000-000000000001";
  // A drizzle query chain: every builder method returns the chain, and awaiting it yields `rows`.
  const chain = (rows: unknown[]) => {
    const c: Record<string, unknown> = {};
    for (const m of ["from", "leftJoin", "where", "orderBy", "limit"]) c[m] = () => c;
    c.then = (resolve: (v: unknown) => unknown) => resolve(rows);
    return c;
  };

  beforeEach(() => {
    mockSelect
      .mockReturnValueOnce(chain([{ id: MONITOR_ID, name: "Other project's API", organizationId: "o1", projectId: "p-other", type: "http_request" }]))
      .mockReturnValueOnce(chain([]));
  });

  it("renders not found and never checks permissions", async () => {
    await expect(MonitorDetailsPage(params(MONITOR_ID))).rejects.toThrow("NEXT_NOT_FOUND");
    expect(mockHasPermission).not.toHaveBeenCalled();
  });
});
