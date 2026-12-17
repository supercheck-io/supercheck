import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { JobDetail, formatRunDuration, passRate, type JobRunSummary } from "./job-detail";
import type { Job as ApiJob } from "@/hooks/use-jobs";

const refresh = jest.fn();
const push = jest.fn();
const mockDeleteJob = jest.fn();
const mockInvalidate = jest.fn();
let mockRole: string | null = "project_admin";
let mockRuns: Array<{ id: string; status: string }> = [];
let mockRunsPending = false;
let mockTotal: number | undefined;
let mockDesktop = true;
const runsProps = jest.fn();

jest.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh }) }));
jest.mock("@/hooks/use-project-context", () => ({
  useProjectContext: () => ({ currentProject: mockRole ? { userRole: mockRole } : null }),
}));
jest.mock("@/hooks/use-jobs", () => ({
  useJob: () => ({ data: undefined }),
  invalidateJobCaches: (...args: unknown[]) => mockInvalidate(...args),
}));
jest.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => mockDesktop }));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
jest.mock("@/actions/delete-job", () => ({ deleteJob: (id: string) => mockDeleteJob(id) }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() } }));
jest.mock("@/hooks/use-runs", () => ({ useRuns: () => ({ runs: mockRuns, total: mockTotal ?? mockRuns.length, isPending: mockRunsPending }) }));
jest.mock("./columns", () => ({ RunButton: ({ job }: { job: { id: string } }) => <button>Run {job.id}</button> }));
jest.mock("@/components/runs", () => ({
  Runs: (props: { jobId: string; pageSize?: number; emptyState: React.ReactNode }) => {
    runsProps(props);
    return <div data-testid="runs">{props.emptyState}</div>;
  },
}));
// recharts measures its container, which jsdom cannot; the chart's own data is asserted through props.
jest.mock("@/components/ui/chart", () => ({
  ChartContainer: ({ children, ...rest }: { children: React.ReactNode }) => <div {...rest}>{children}</div>,
}));
jest.mock("recharts", () => ({
  BarChart: ({ data }: { data: unknown[] }) => <div data-testid="bars" data-count={data.length} />,
  Bar: () => null,
  Cell: () => null,
  Tooltip: () => null,
  XAxis: () => null,
  YAxis: () => null,
}));

const job: ApiJob = {
  id: "01a2358f-0000-7000-8000-000000000417",
  name: "Storefront regression",
  status: "passed",
  jobType: "playwright",
  cronSchedule: "0 */6 * * *",
  nextRunAt: "2026-12-02T12:00:00.000Z",
  tests: [
    { id: "t1", title: "Checkout", name: "Checkout", type: "browser" },
    { id: "t2", title: "Orders API", name: "Orders API", type: "api" },
  ],
};

const summary: JobRunSummary = {
  runs30d: 120,
  finished30d: 118,
  passed30d: 104,
  avgDurationMs: 72_400,
  lastRun: { id: "run-9", status: "failed", at: new Date(Date.now() - 2 * 3600_000).toISOString() },
  chart: [
    { id: "a", outcome: "passed", status: "passed", at: "2026-11-30T10:00:00.000Z", durationMs: 1000 },
    { id: "b", outcome: "failed", status: "error", at: "2026-11-30T16:00:00.000Z", durationMs: null },
  ],
};

beforeEach(() => {
  jest.clearAllMocks();
  mockRole = "project_admin";
  mockRuns = [];
  mockRunsPending = false;
  mockTotal = undefined;
  mockDesktop = true;
});

describe("JobDetail header", () => {
  it("shows the name, type, schedule in words, next run and test count", () => {
    render(<JobDetail initialJob={job} summary={summary} />);
    expect(screen.getByRole("heading", { level: 1, name: "Storefront regression" })).toBeInTheDocument();
    expect(screen.getByTestId("job-type-badge")).toHaveTextContent("Playwright");
    expect(screen.getByTestId("job-schedule")).toHaveTextContent("Every 6 hours");
    expect(screen.getByText(/Next run/)).toBeInTheDocument();
    expect(screen.getByText("2 tests")).toBeInTheDocument();
  });

  it("links to the job's trends on the Runs tab that matches its type", () => {
    const { unmount } = render(<JobDetail initialJob={job} summary={summary} />);
    expect(screen.getByRole("link", { name: "View trends" })).toHaveAttribute("href", `/runs?view=playwright&job=${job.id}`);
    unmount();
    render(<JobDetail initialJob={{ ...job, jobType: "k6" }} summary={summary} />);
    expect(screen.getByRole("link", { name: "View trends" })).toHaveAttribute("href", `/runs?view=k6&job=${job.id}`);
  });

  it("labels a k6 job and an unscheduled one without a next run", () => {
    render(<JobDetail initialJob={{ ...job, jobType: "k6", cronSchedule: null, tests: [job.tests![0]] }} summary={summary} />);
    expect(screen.getByTestId("job-type-badge")).toHaveTextContent("k6");
    expect(screen.getByTestId("job-schedule")).toHaveTextContent("No schedule");
    expect(screen.queryByText(/Next run/)).toBeNull();
    expect(screen.getByText("1 test")).toBeInTheDocument();
  });

  it("shows the description, alerts on, and copies the full job ID", async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const alertConfig = { enabled: true, notificationProviders: [], alertOnFailure: true, failureThreshold: 1, recoveryThreshold: 1 };
    render(<JobDetail initialJob={{ ...job, description: "Runs every night", alertConfig }} summary={summary} />);
    expect(screen.getByTestId("job-description")).toHaveTextContent("Runs every night");
    // Focusable, so keyboard users can open the tooltip with the full text.
    expect(screen.getByTestId("job-description")).toHaveAttribute("tabindex", "0");
    expect(screen.getByTestId("job-alerts")).toHaveTextContent("Alerts on");
    expect(screen.getByText(job.id.slice(0, 8))).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Copy job ID" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(job.id));
  });

  it("hides an empty description and shows alerts off", () => {
    render(<JobDetail initialJob={{ ...job, description: "  ", alertConfig: null }} summary={summary} />);
    expect(screen.queryByTestId("job-description")).toBeNull();
    expect(screen.getByTestId("job-alerts")).toHaveTextContent("Alerts off");
  });

  it("offers Run and an Edit link to editors", () => {
    render(<JobDetail initialJob={job} summary={summary} />);
    expect(screen.getByRole("button", { name: `Run ${job.id}` })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Edit" })).toHaveAttribute("href", `/jobs/edit/${job.id}`);
  });

  it("disables Edit and Delete for viewers", () => {
    mockRole = "project_viewer";
    render(<JobDetail initialJob={job} summary={summary} />);
    expect(screen.queryByRole("link", { name: "Edit" })).toBeNull();
    expect(screen.getByRole("button", { name: "Edit" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(screen.getByRole("button", { name: "Delete" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("deletes after confirming, then leaves for the jobs list", async () => {
    mockDeleteJob.mockResolvedValue({ success: true });
    render(<JobDetail initialJob={job} summary={summary} />);
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveTextContent(job.name);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/jobs"));
    expect(mockDeleteJob).toHaveBeenCalledWith(job.id);
    expect(mockInvalidate).toHaveBeenCalledWith({}, job.id);
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe("JobDetail summary cards", () => {
  it("shows pass rate, average duration, last result and 30-day runs", () => {
    render(<JobDetail initialJob={job} summary={summary} />);
    expect(screen.getByTestId("metric-pass-rate")).toHaveTextContent("88.1%");
    expect(screen.getByTestId("metric-pass-rate")).toHaveTextContent("104 of 118 passed");
    expect(screen.getByTestId("metric-avg-duration")).toHaveTextContent("1m 12s");
    const last = screen.getByTestId("metric-last-result");
    expect(last).toHaveTextContent("Failed");
    expect(last).toHaveTextContent("about 2 hours ago");
    expect(within(last).getByRole("link")).toHaveAttribute("href", expect.stringMatching(/^\/runs\/run-9\?from=%2Fjobs%2F/));
    // The full timestamp with its time zone is in the tooltip.
    expect(last.querySelector("time")?.getAttribute("title")).toMatch(/\d{4}, \d{1,2}:\d{2} [AP]M .+/);
    expect(screen.getByTestId("metric-runs-30d")).toHaveTextContent("120");
  });

  it("shows empty messages before the job has finished a run", () => {
    render(
      <JobDetail
        initialJob={job}
        summary={{ runs30d: 0, finished30d: 0, passed30d: 0, avgDurationMs: null, lastRun: null, chart: [] }}
      />,
    );
    expect(screen.getByTestId("metric-pass-rate")).toHaveTextContent("No finished runs");
    expect(screen.getByTestId("metric-avg-duration")).toHaveTextContent("No finished runs");
    expect(screen.getByTestId("metric-last-result")).toHaveTextContent("Not run yet");
    expect(screen.getByText("No finished runs in the last 30 days.")).toBeInTheDocument();
  });

  it("draws one bar per finished run", () => {
    render(<JobDetail initialJob={job} summary={summary} />);
    expect(screen.getByTestId("bars")).toHaveAttribute("data-count", "2");
  });
});

describe("JobDetail tests and history", () => {
  it("links each test to its editor, in job order", () => {
    render(<JobDetail initialJob={job} summary={summary} />);
    const links = within(screen.getByRole("list")).getAllByRole("link");
    expect(links.map((l) => l.getAttribute("href"))).toEqual(["/playground/t1", "/playground/t2"]);
    expect(links[1]).toHaveTextContent("API");
  });

  it("shows this job's run history, fitted to the window, with an empty state", () => {
    render(<JobDetail initialJob={job} summary={summary} />);
    expect(runsProps).toHaveBeenLastCalledWith(expect.objectContaining({ jobId: job.id, pageSize: undefined }));
    expect(screen.getByTestId("runs")).toHaveTextContent("No runs yet");
  });

  it("pages run history 20 at a time when it sits under the summary (below lg)", () => {
    mockDesktop = false;
    render(<JobDetail initialJob={job} summary={summary} />);
    expect(runsProps).toHaveBeenLastCalledWith(expect.objectContaining({ jobId: job.id, pageSize: 20 }));
  });

  it("refreshes the server summary when the latest run changes, not on first load", () => {
    mockRuns = [{ id: "r1", status: "running" }];
    const { rerender } = render(<JobDetail initialJob={job} summary={summary} />);
    expect(refresh).not.toHaveBeenCalled();
    mockRuns = [{ id: "r1", status: "passed" }];
    rerender(<JobDetail initialJob={job} summary={summary} />);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe("summary refresh on history changes", () => {
  it("refreshes when the first run appears, but not while history is still loading", () => {
    mockRunsPending = true;
    const { rerender } = render(<JobDetail initialJob={job} summary={summary} />);
    mockRunsPending = false;
    rerender(<JobDetail initialJob={job} summary={summary} />);
    expect(refresh).not.toHaveBeenCalled();
    mockRuns = [{ id: "r1", status: "passed" }];
    rerender(<JobDetail initialJob={job} summary={summary} />);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("refreshes when an older run is deleted, and not again on an unchanged rerender", () => {
    mockRuns = [{ id: "r3", status: "passed" }, { id: "r2", status: "failed" }, { id: "r1", status: "passed" }];
    const { rerender } = render(<JobDetail initialJob={job} summary={summary} />);
    mockRuns = [{ id: "r3", status: "passed" }, { id: "r1", status: "passed" }];
    rerender(<JobDetail initialJob={job} summary={summary} />);
    expect(refresh).toHaveBeenCalledTimes(1);
    rerender(<JobDetail initialJob={job} summary={summary} />);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("refreshes when an older run is deleted from beyond the first page", () => {
    mockRuns = [{ id: "r3", status: "passed" }];
    mockTotal = 30;
    const { rerender } = render(<JobDetail initialJob={job} summary={summary} />);
    mockTotal = 29;
    rerender(<JobDetail initialJob={job} summary={summary} />);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("refreshes when the last run is deleted", () => {
    mockRuns = [{ id: "r1", status: "passed" }];
    const { rerender } = render(<JobDetail initialJob={job} summary={summary} />);
    mockRuns = [];
    rerender(<JobDetail initialJob={job} summary={summary} />);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe("formatting helpers", () => {
  it.each([
    [null, undefined],
    [0, undefined],
    [400, "<1s"],
    [12_000, "12s"],
    [60_000, "1m"],
    [125_000, "2m 5s"],
  ])("formatRunDuration(%p) is %p", (ms, expected) => {
    expect(formatRunDuration(ms)).toBe(expected);
  });

  it("rounds pass rate to one decimal and has none without finished runs", () => {
    expect(passRate({ finished30d: 3, passed30d: 2 })).toBe("66.7%");
    expect(passRate({ finished30d: 0, passed30d: 0 })).toBeUndefined();
  });
});
