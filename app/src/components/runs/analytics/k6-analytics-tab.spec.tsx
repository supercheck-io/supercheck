import { fireEvent, render, screen } from "@testing-library/react";
import { K6AnalyticsTab } from "./k6-analytics-tab";

jest.mock("@/hooks/use-project-context", () => {
  const value = { currentProject: { id: "project" }, loading: false };
  return { useProjectContext: () => value };
});
jest.mock("@/components/monaco-prefetcher", () => ({ triggerMonacoPreload: jest.fn() }));
jest.mock("@/components/shared/report-viewer", () => ({ ReportViewer: () => <div data-testid="report" /> }));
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

it("stacks the two k6 reports on small screens", async () => {
  const run = (runId: string, startedAt: string) => ({
    runId, jobId: "job", jobName: "Load", status: "passed", startedAt, durationMs: 1000, requestRate: 1, reportS3Url: "s3://report",
    metrics: { totalRequests: 1, failedRequests: 0, p95ResponseTimeMs: 1, p99ResponseTimeMs: 1, avgResponseTimeMs: 1, vusMax: 1 },
  });
  const runs = [run("r2", "2026-01-02T00:00:00.000Z"), run("r1", "2026-01-01T00:00:00.000Z")];
  const deltas = {
    p95ResponseTimeMs: 0, p95ResponseTimePercent: 0, p99ResponseTimeMs: 0, p99ResponseTimePercent: 0, avgResponseTimeMs: 0, avgResponseTimePercent: 0,
    totalRequests: 0, totalRequestsPercent: 0, failedRequests: 0, requestRate: 0, requestRatePercent: 0, vusMax: 0, durationMs: 0, durationPercent: 0,
  };
  global.fetch = jest.fn(async () => ({
    ok: true,
    json: async () => ({
      jobs: [], runs, chartData: [], period: 30, selectedJobId: "job",
      comparison: { left: runs[1], right: runs[0], deltas },
      stats: {
        totalRuns: 2, passedRuns: 2, notPassedRuns: 0, inFlightRuns: 0, passRate: 100, avgDurationMs: 1,
        avgP95: 1, avgP99: 1, avgResponseTime: 1, avgRequestRate: 1, totalRequests: 2,
      },
    }),
  })) as never;
  render(<K6AnalyticsTab selectedJob="job" onJobChange={jest.fn()} period={30} onPeriodChange={jest.fn()} isComparingOpen onCompareOpenChange={jest.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: /View k6 Reports/ }));
  const grid = (await screen.findAllByTestId("report"))[0].closest(".grid");
  expect(grid).toHaveClass("grid-cols-1", "sm:grid-cols-2");
});
