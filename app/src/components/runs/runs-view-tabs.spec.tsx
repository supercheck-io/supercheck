import { fireEvent, render, screen, within } from "@testing-library/react";
import { RunsViewTabs } from "./runs-view-tabs";

let mockProjectId = "project-a";
let mockView = "k6";
const replace = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
  usePathname: () => "/runs",
  useSearchParams: () => new URLSearchParams({ view: mockView, job: "job-1" }),
}));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ currentProject: { id: mockProjectId } }) }));
jest.mock("@/components/runs", () => ({ Runs: ({ emptyState }: { emptyState?: React.ReactNode }) => <>{emptyState}</> }));
jest.mock("./analytics/analytics-filters", () => ({
  AnalyticsFilters: ({ jobs, children }: { jobs: Array<{ name: string }>; children?: React.ReactNode }) => (
    <div><span data-testid="jobs">{jobs.map((j) => j.name).join(",")}</span>{children}</div>
  ),
}));
jest.mock("./analytics/k6-analytics-tab", () => ({
  K6AnalyticsTab: (props: { selectedJob: string; isComparingOpen: boolean; onJobsLoaded: (jobs: Array<{ id: string; name: string }>) => void }) => (
    <div>
      <span data-testid="selection">{props.selectedJob}</span>
      <span data-testid="compare">{String(props.isComparingOpen)}</span>
      <button onClick={() => props.onJobsLoaded([{ id: mockProjectId, name: mockProjectId }])}>Load jobs</button>
      <button onClick={() => props.onJobsLoaded([])}>Load empty</button>
    </div>
  ),
}));
jest.mock("./analytics/playwright-analytics-tab", () => ({
  PlaywrightAnalyticsTab: (props: { selectedJob: string; onJobsLoaded: (jobs: Array<{ id: string; name: string }>) => void }) => (
    <div>
      <span data-testid="selection">{props.selectedJob}</span>
      <button onClick={() => props.onJobsLoaded([{ id: mockProjectId, name: mockProjectId }])}>Load jobs</button>
      <button onClick={() => props.onJobsLoaded([])}>Load empty</button>
    </div>
  ),
}));

describe("RunsViewTabs", () => {
  it("gives each tab an equal share on a phone with a short label, so none is clipped", () => {
    mockView = "all";
    render(<RunsViewTabs />);

    const list = screen.getByRole("tablist");
    const wrapper = list.parentElement;
    expect(wrapper).toHaveClass("min-w-0");
    expect(wrapper).toHaveClass("basis-full");
    expect(wrapper).toHaveClass("grid-cols-[minmax(0,1fr)]");
    expect(wrapper).toHaveClass("lg:basis-auto");
    expect(list).toHaveClass("grid");
    expect(list).toHaveClass("grid-cols-3");
    expect(list).toHaveClass("lg:inline-flex");
    expect(list).not.toHaveClass("overflow-x-auto");
    // Full labels on wider screens keep the accessible name regardless of the visible span.
    expect(within(screen.getByRole("tab", { name: "All runs" })).getByText("All")).toBeInTheDocument();
    expect(within(screen.getByRole("tab", { name: "Performance (k6)" })).getByText("Performance")).toBeInTheDocument();
    expect(within(screen.getByRole("tab", { name: "Browser (Playwright)" })).getByText("Browser")).toBeInTheDocument();
  });
});

it("explains where runs come from when a project has none", () => {
  mockView = "all";
  render(<RunsViewTabs />);
  expect(screen.getByRole("heading", { name: "No runs yet" })).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Go to jobs" })).toHaveAttribute("href", "/jobs");
});

it("drops the job param when switching tabs, since a job belongs to one view", () => {
  mockView = "all";
  render(<RunsViewTabs />);
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Performance (k6)" }));
  expect(replace).toHaveBeenLastCalledWith("/runs?view=k6", { scroll: false });
});

describe.each(["k6", "playwright"])("%s project switching", (view) => {
  beforeEach(() => { mockView = view; mockProjectId = "project-a"; });
  it("clears old jobs, selection and comparison before accepting the new project's jobs", async () => {
    const { rerender } = render(<RunsViewTabs />);
    // The analytics views are loaded on demand.
    fireEvent.click(await screen.findByText("Load jobs"));
    expect(screen.getByTestId("selection")).toHaveTextContent("project-a");
    if (view === "k6") {
      fireEvent.click(screen.getByText("Compare Runs"));
      expect(screen.getByTestId("compare")).toHaveTextContent("true");
    }
    mockProjectId = "project-b";
    rerender(<RunsViewTabs />);
    expect(screen.getByTestId("selection")).toBeEmptyDOMElement();
    expect(screen.getByTestId("jobs")).toBeEmptyDOMElement();
    if (view === "k6") expect(screen.getByTestId("compare")).toHaveTextContent("false");
    fireEvent.click(screen.getByText("Load jobs"));
    expect(screen.getByTestId("selection")).toHaveTextContent("project-b");
    expect(screen.getByTestId("jobs")).toHaveTextContent("project-b");
  });
  it("keeps an empty destination project empty", async () => {
    const { rerender } = render(<RunsViewTabs />);
    fireEvent.click(await screen.findByText("Load jobs"));
    mockProjectId = "empty-project";
    rerender(<RunsViewTabs />);
    fireEvent.click(screen.getByText("Load empty"));
    expect(screen.getByTestId("selection")).toBeEmptyDOMElement();
    expect(screen.getByTestId("jobs")).toBeEmptyDOMElement();
  });
});
