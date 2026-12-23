import { render, screen } from "@testing-library/react";
import { K6AnalyticsTab } from "./k6-analytics-tab";

jest.mock("@/hooks/use-project-context", () => {
  const value = { currentProject: { id: "project" }, loading: false };
  return { useProjectContext: () => value };
});
jest.mock("@/components/monaco-prefetcher", () => ({ triggerMonacoPreload: jest.fn() }));
jest.mock("@/components/shared/report-viewer", () => ({ ReportViewer: () => null }));
jest.mock("./ai-k6-analyze-button", () => ({ AIK6AnalyzeButton: () => null }));

const originalFetch = global.fetch;
afterAll(() => { global.fetch = originalFetch; });

const renderWith = (totalRuns: number) => {
  global.fetch = jest.fn(async () => ({
    ok: true,
    json: async () => ({
      jobs: [], runs: [], chartData: [], comparison: null, period: 30, selectedJobId: null,
      stats: {
        totalRuns, passedRuns: 0, notPassedRuns: totalRuns, inFlightRuns: 0, passRate: 0, avgDurationMs: 0,
        avgP95: 0, avgP99: 0, avgResponseTime: 0, avgRequestRate: 0, totalRequests: 0,
      },
    }),
  })) as never;
  render(<K6AnalyticsTab selectedJob="all" onJobChange={jest.fn()} period={30} onPeriodChange={jest.fn()} />);
};

it("points to Jobs when the project has no k6 runs", async () => {
  renderWith(0);
  expect(await screen.findByText("No k6 analytics yet")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "View Jobs" })).toHaveAttribute("href", "/jobs");
});

it("keeps the statistics when every run failed before k6 started", async () => {
  renderWith(2);
  expect(await screen.findByText("Total Runs")).toBeInTheDocument();
  expect(screen.queryByText("No k6 analytics yet")).not.toBeInTheDocument();
});
