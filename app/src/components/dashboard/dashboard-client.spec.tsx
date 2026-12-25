import type { ReactNode } from "react";
import { act, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useDashboard } from "@/hooks/use-dashboard";
import { DashboardClient } from "./dashboard-client";

jest.mock("@/hooks/use-dashboard", () => ({
  useDashboard: jest.fn(),
  getDashboardQueryKey: (id: string | null) => ["dashboard", id, "v3"],
  DASHBOARD_STALE_MS: 60_000,
}));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ currentProject: { id: "p1" } }) }));

let client: QueryClient;
const Wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
let mockRequirements: { data?: object; isLoading: boolean; isError: boolean };
jest.mock("@/hooks/use-requirements-stats", () => ({ useRequirementsStats: () => mockRequirements }));
jest.mock("@/hooks/use-open-incidents", () => ({ useOpenIncidents: () => ({ data: undefined, isLoading: false }) }));
jest.mock("@/components/page-breadcrumbs", () => ({ PageBreadcrumbs: () => <nav data-testid="breadcrumbs" /> }));

const seed = { userId: "u1", projectId: "p1", updatedAt: 1, data: {} as never };

describe("DashboardClient", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    client = new QueryClient();
    mockRequirements = { data: undefined, isLoading: false, isError: false };
    jest.mocked(useDashboard).mockReturnValue({
      data: undefined, isLoading: true, isRestoring: false, isRefetching: false, error: null,
      refetch: jest.fn(), invalidate: jest.fn(),
    } as unknown as ReturnType<typeof useDashboard>);
  });

  it("shows the skeleton without starting the data hook while the server data is on its way", async () => {
    render(<DashboardClient seed={new Promise(() => {})} />, { wrapper: Wrapper });
    expect(await screen.findByTestId("breadcrumbs")).toBeInTheDocument();
    expect(useDashboard).not.toHaveBeenCalled();
  });

  it("hands the server's data to the data hook once it arrives", async () => {
    await act(async () => { render(<DashboardClient seed={Promise.resolve(seed)} />, { wrapper: Wrapper }); });
    expect(useDashboard).toHaveBeenCalledWith(seed, { refreshOnMount: false });
  });

  it("falls back to the client request when the server had no data", async () => {
    await act(async () => { render(<DashboardClient seed={Promise.resolve(null)} />, { wrapper: Wrapper }); });
    expect(useDashboard).toHaveBeenCalledWith(null, { refreshOnMount: false });
  });

  it("renders fresh cached data at once instead of waiting for the server's read", () => {
    client.setQueryData(["dashboard", "p1", "v3"], { stats: {} });
    render(<DashboardClient seed={new Promise(() => {})} />, { wrapper: Wrapper });
    // Refreshed in the background by the browser, so a newer result replaces it.
    expect(useDashboard).toHaveBeenCalledWith(null, { refreshOnMount: true });
  });

  it("waits for the server's read when the cached data is stale", () => {
    client.setQueryData(["dashboard", "p1", "v3"], { stats: {} }, { updatedAt: Date.now() - 2 * 60_000 });
    render(<DashboardClient seed={new Promise(() => {})} />, { wrapper: Wrapper });
    expect(useDashboard).not.toHaveBeenCalled();
  });

  describe("requirements coverage card", () => {
    const dashboardData = {
      system: { healthy: true, issues: [] },
      stats: { tests: 1, monitors: 0, runs: 1 },
      monitors: { total: 0, up: 0, down: 0, maintenance: 0, availabilityTrend: [] },
      jobs: { total: 0, scheduled: 0, passedRuns30d: 0, failedRuns30d: 0, failedRuns7d: { manual: 0, scheduled: 0, remote: 0 }, triggerTrend: [], executionTime: {} },
      tests: { byType: [], playgroundExecutions30d: 0, playgroundExecutionsTrend: [] },
      k6: { totalRuns: 0, totalVuMinutes: 0 },
    };
    const none = { total: 0, covered: 0, failing: 0, missing: 0, coveragePercent: 0, atRiskCount: 0 };
    const card = (requirements: typeof mockRequirements) => {
      mockRequirements = requirements;
      jest.mocked(useDashboard).mockReturnValue({ data: dashboardData, isLoading: false, isRestoring: false, isRefetching: false, error: null, refetch: jest.fn(), invalidate: jest.fn() } as unknown as ReturnType<typeof useDashboard>);
      client.setQueryData(["dashboard", "p1", "v3"], dashboardData);
      render(<DashboardClient seed={new Promise(() => {})} />, { wrapper: Wrapper });
      return screen.getByTestId("metric-requirements");
    };

    it("says so when the requirements could not be loaded, instead of claiming there are none", () => {
      expect(card({ data: undefined, isLoading: false, isError: true })).toHaveTextContent("Could not load requirements");
    });

    it("says there are none only when that is the answer", () => {
      expect(card({ data: none, isLoading: false, isError: false })).toHaveTextContent("No requirements");
    });

    it("keeps the figures it already has when a refresh fails", () => {
      expect(card({ data: { ...none, total: 4, covered: 3, coveragePercent: 75 }, isLoading: false, isError: true })).toHaveTextContent("75%");
    });
  });
});
