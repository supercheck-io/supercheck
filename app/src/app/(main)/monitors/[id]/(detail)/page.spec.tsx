import type { ReactElement, ReactNode } from "react";
import { MonitorDetailClient, type MonitorWithResults } from "@/components/monitors/monitor-detail-client";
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

const MONITOR_ID = "018f0000-0000-7000-8000-000000000001";
// A drizzle query chain: every builder method returns the chain, and awaiting it yields `rows`.
const chain = (rows: unknown[]) => {
  const c: Record<string, unknown> = {};
  for (const m of ["from", "leftJoin", "where", "orderBy", "limit"]) c[m] = () => c;
  c.then = (resolve: (v: unknown) => unknown) => resolve(rows);
  return c;
};

describe("a monitor outside the active project (SC-369)", () => {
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

/** The element the page renders for the client, wherever it sits in the layout. */
function findClient(node: ReactNode): ReactElement<{ monitor: MonitorWithResults }> | undefined {
  if (Array.isArray(node)) return node.map(findClient).find(Boolean);
  const element = node as ReactElement<{ children?: ReactNode }> | null;
  if (!element?.props) return undefined;
  if (element.type === MonitorDetailClient) return element as never;
  return findClient(element.props.children);
}

// The client averages the latest check cycle across locations, which it finds by this id.
it("passes each result's check cycle to the client", async () => {
  const result = (id: string, executionGroupId: string | null, location: string) => ({
    id, monitorId: MONITOR_ID, checkedAt: new Date("2026-12-01T00:00:00Z"), status: "up", responseTimeMs: 100, details: null,
    isUp: true, isStatusChange: false, executionGroupId, testExecutionId: null, testReportS3Url: null, location,
  });
  mockSelect
    .mockReturnValueOnce(chain([{ id: MONITOR_ID, name: "API", target: "https://example.com", organizationId: "o1", projectId: "p-active", type: "http_request", status: "up", config: null }]))
    .mockReturnValueOnce(chain([result("r1", "cycle-1", "eu-central"), result("r2", "cycle-1", "us-east"), result("r3", null, "eu-central")]));
  const client = findClient(await MonitorDetailsPage(params(MONITOR_ID)));
  expect(client?.props.monitor.recentResults?.map((r) => [r.id, r.executionGroupId, r.location])).toEqual([
    ["r1", "cycle-1", "eu-central"],
    ["r2", "cycle-1", "us-east"],
    ["r3", undefined, "eu-central"],
  ]);
});
