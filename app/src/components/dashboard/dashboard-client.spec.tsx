import { startTransition, type ReactNode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useDashboard } from "@/hooks/use-dashboard";
import type { FirstSteps } from "@/lib/first-run/types";
import { DashboardClient } from "./dashboard-client";

let mockFirstSteps: FirstSteps | null | undefined;
jest.mock("@/components/first-run/first-steps-panel", () => ({
  useVisibleFirstSteps: () => mockFirstSteps,
  firstStepsSummary: () => "Four steps make it useful.",
  FirstStepsPanel: ({ projectId }: { projectId: string }) => <div data-testid="first-steps-panel">{projectId}</div>,
}));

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

const dashboardData = {
  system: { healthy: true, issues: [] },
  stats: { tests: 1, monitors: 0, runs: 1 },
  monitors: { total: 0, up: 0, down: 0, maintenance: 0, availabilityTrend: [] },
  jobs: { total: 0, scheduled: 0, passedRuns30d: 0, failedRuns30d: 0, failedRuns7d: { manual: 0, scheduled: 0, remote: 0 }, triggerTrend: [], executionTime: {} },
  tests: { byType: [], playgroundExecutions30d: 0, playgroundExecutionsTrend: [] },
  k6: { totalRuns: 0, totalVuMinutes: 0 },
};

describe("DashboardClient", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    client = new QueryClient();
    mockFirstSteps = null;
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

  it("keeps the page mounted when a server action sends a new read", async () => {
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(<DashboardClient seed={Promise.resolve(seed)} />, { wrapper: Wrapper }); });
    const node = screen.getByTestId("breadcrumbs");
    client.setQueryData(["dashboard", "p1", "v3"], { stats: {} });
    await act(async () => { startTransition(() => view.rerender(<DashboardClient seed={Promise.resolve(seed)} />)); });
    expect(screen.getByTestId("breadcrumbs")).toBe(node);
  });

  it("waits for the server's read when the cached data is stale", () => {
    client.setQueryData(["dashboard", "p1", "v3"], { stats: {} }, { updatedAt: Date.now() - 2 * 60_000 });
    render(<DashboardClient seed={new Promise(() => {})} />, { wrapper: Wrapper });
    expect(useDashboard).not.toHaveBeenCalled();
  });

  describe("next steps of a new project", () => {
    const show = (stats: object) => {
      const data = { ...dashboardData, stats: { tests: 0, jobs: 0, monitors: 1, runs: 0, ...stats } };
      jest.mocked(useDashboard).mockReturnValue({ data, isLoading: false, isRestoring: false, isRefetching: false, error: null, refetch: jest.fn(), invalidate: jest.fn() } as unknown as ReturnType<typeof useDashboard>);
      client.setQueryData(["dashboard", "p1", "v3"], data);
      render(<DashboardClient seed={new Promise(() => {})} />, { wrapper: Wrapper });
    };
    const steps: FirstSteps = { visible: true, canStart: false, monitor: null };

    it("replaces the empty charts on the first day", () => {
      mockFirstSteps = steps;
      show({});
      expect(screen.getByTestId("first-steps-panel")).toHaveTextContent("p1");
      expect(screen.getByText("Four steps make it useful.")).toBeInTheDocument();
      expect(screen.queryByTestId("metric-requirements")).toBeNull();
    });

    it("sits above the charts once there is something to chart", () => {
      mockFirstSteps = steps;
      show({ runs: 3, tests: 1 });
      expect(screen.getByTestId("first-steps-panel")).toBeInTheDocument();
      expect(screen.getByTestId("metric-requirements")).toBeInTheDocument();
    });

    it("waits for the steps instead of showing empty charts first, but never holds back real ones", () => {
      mockFirstSteps = undefined;
      show({});
      expect(screen.queryByText("Project Dashboard")).toBeNull();
      cleanup();
      show({ runs: 3 });
      expect(screen.getByText("Project Dashboard")).toBeInTheDocument();
    });

    it("leaves the dashboard as it was for every other project", () => {
      show({});
      expect(screen.getByText("Project Dashboard")).toBeInTheDocument();
      expect(screen.queryByTestId("first-steps-panel")).toBeNull();
    });
  });

  describe("requirements coverage card", () => {    const none = { total: 0, covered: 0, failing: 0, missing: 0, coveragePercent: 0, atRiskCount: 0 };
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
