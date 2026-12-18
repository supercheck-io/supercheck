import { render, screen } from "@testing-library/react";
import { Runs, jobPageHiddenColumns } from "./index";

let mockState: Record<string, unknown>;
const mockPush = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ currentProject: { userRole: "project_admin" } }) }));
const mockUseRuns = jest.fn();
const mockDataTable = jest.fn();
jest.mock("@/hooks/use-runs", () => ({
  useRuns: (options: unknown) => {
    mockUseRuns(options);
    return mockState;
  },
}));
jest.mock("./data-table", () => ({
  DataTable: (props: unknown) => {
    mockDataTable(props);
    return <div>table</div>;
  },
}));
jest.mock("./columns", () => ({ createColumns: () => [] }));
let mockIsMobile = false;
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mockIsMobile }));

const base = { runs: [], isLoading: false, isPending: false, isRestoring: false, error: null, invalidate: jest.fn() };

describe("Runs list", () => {
  it("shows an error state with retry when the load fails and nothing is cached", () => {
    mockState = { ...base, error: new Error("boom") };
    render(<Runs />);
    expect(screen.getByText("Failed to fetch runs")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("hides Trigger, then Duration, as the job page's table gets narrower, keeping Run ID, Status and Started", () => {
    const base = { jobName: false, jobType: false, triggeredBy: false };
    expect(jobPageHiddenColumns(0)).toEqual(base); // not measured yet
    expect(jobPageHiddenColumns(800)).toEqual(base);
    expect(jobPageHiddenColumns(600)).toEqual({ ...base, trigger: false });
    expect(jobPageHiddenColumns(400)).toEqual({ ...base, trigger: false, duration: false });
  });

  it("filters to one job, hides the Job, Type and Triggered by columns and drops the minimum width", () => {
    mockIsMobile = false;
    mockState = { ...base, runs: [{ id: "r1", status: "passed" }] };
    render(<Runs jobId="job-1" />);
    expect(mockUseRuns).toHaveBeenLastCalledWith({ jobId: "job-1" });
    expect(mockDataTable).toHaveBeenLastCalledWith(
      expect.objectContaining({
        initialColumnVisibility: { jobName: false, jobType: false, triggeredBy: false },
        minWidthClassName: "min-w-0",
        fixedPageSize: undefined,
        minFitRows: 3,
      }),
    );
  });

  it("passes a fixed page size through", () => {
    mockState = { ...base, runs: [{ id: "r1", status: "passed" }] };
    render(<Runs jobId="job-1" pageSize={20} />);
    expect(mockDataTable).toHaveBeenLastCalledWith(expect.objectContaining({ fixedPageSize: 20 }));
  });

  it("keeps only Run ID, Status and Started (with the duration) on a phone, without a minimum width", () => {
    mockIsMobile = true;
    mockState = { ...base, runs: [{ id: "r1", status: "passed" }] };
    render(<Runs jobId="job-1" pageSize={20} />);
    expect(mockDataTable).toHaveBeenLastCalledWith(
      expect.objectContaining({
        initialColumnVisibility: { jobName: false, jobType: false, triggeredBy: false, trigger: false, duration: false, actions: false },
        minWidthClassName: "min-w-0",
      }),
    );
    mockIsMobile = false;
  });

  it("leaves the /runs list unchanged on a phone", () => {
    mockIsMobile = true;
    mockState = { ...base, runs: [{ id: "r1", status: "passed" }] };
    render(<Runs />);
    expect(mockDataTable).toHaveBeenLastCalledWith(
      expect.objectContaining({ initialColumnVisibility: {}, minWidthClassName: undefined }),
    );
    mockIsMobile = false;
  });

  it("lists every run with no fixed page size when no job is given", () => {
    mockState = { ...base, runs: [{ id: "r1", status: "passed" }] };
    render(<Runs />);
    expect(mockUseRuns).toHaveBeenLastCalledWith({});
    expect(mockDataTable).toHaveBeenLastCalledWith(
      expect.objectContaining({ initialColumnVisibility: {}, fixedPageSize: undefined }),
    );
  });

  it("shows the empty state instead of the table when there are no runs", () => {
    mockState = { ...base };
    render(<Runs jobId="job-1" emptyState={<p>No runs yet</p>} />);
    expect(screen.getByText("No runs yet")).toBeInTheDocument();
    expect(screen.queryByText("table")).toBeNull();
  });

  it("keeps the table while loading even with an empty state", () => {
    mockState = { ...base, isLoading: true, isPending: true };
    render(<Runs jobId="job-1" emptyState={<p>No runs yet</p>} />);
    expect(screen.queryByText("No runs yet")).toBeNull();
    expect(screen.getByText("table")).toBeInTheDocument();
  });

  it("does not show the empty state while the query waits for the project", () => {
    // Disabled until the project loads: pending, but not fetching, so isLoading is false.
    mockState = { ...base, isPending: true };
    render(<Runs jobId="job-1" emptyState={<p>No runs yet</p>} />);
    expect(screen.queryByText("No runs yet")).toBeNull();
  });

  it("notes the cap when the list is full", () => {
    mockState = { ...base, runs: Array.from({ length: 1000 }, (_, i) => ({ id: String(i), status: "passed" })) };
    render(<Runs />);
    expect(screen.getByRole("status")).toHaveTextContent("1000");
  });

  it("opens a run from the job page with that job as the Back target, and plain from the /runs list", () => {
    mockState = { ...base, runs: [{ id: "r1", status: "passed" }] };
    render(<Runs jobId="job-1" />);
    mockDataTable.mock.lastCall![0].onRowClick({ original: { id: "r1" } });
    expect(mockPush).toHaveBeenLastCalledWith("/runs/r1?from=%2Fjobs%2Fjob-1");
    render(<Runs />);
    mockDataTable.mock.lastCall![0].onRowClick({ original: { id: "r2" } });
    expect(mockPush).toHaveBeenLastCalledWith("/runs/r2");
  });
});
