import { fireEvent, render, screen } from "@testing-library/react";
import Jobs from "./index";
import { AccessPausedProvider } from "@/components/subscription-guard";

const useJobsMock = jest.fn();
const useJobMock = jest.fn((_id: string | null) => ({ data: undefined as unknown, error: null as Error | null }));
let search = "";
const replace = jest.fn();
const back = jest.fn();
jest.mock("@/hooks/use-jobs", () => ({
  useJobs: () => useJobsMock(),
  useJob: (id: string | null) => useJobMock(id),
  useJobMutations: () => ({ deleteJob: { mutateAsync: jest.fn() }, updateJob: { mutateAsync: jest.fn() } }),
}));
const push = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace, back }),
  useSearchParams: () => new URLSearchParams(search),
}));
jest.mock("./job-context", () => ({ useJobContext: () => ({}) }));
let mockProject: { userRole: string } | null = null;
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ currentProject: mockProject }) }));
jest.mock("./columns", () => ({ columns: [] }));
let tableProps: { onRowClick?: (row: { original: { id: string } }) => void } = {};
jest.mock("./data-table", () => ({ DataTable: (p: typeof tableProps) => { tableProps = p; return <div data-testid="table" />; } }));

const base = { jobs: [], isLoading: false, isRestoring: false, error: null, refetch: jest.fn() };

it("shows an error with Retry instead of an empty table when the load fails", () => {
  const refetch = jest.fn();
  useJobsMock.mockReturnValue({ ...base, error: new Error("boom"), refetch });
  render(<Jobs />);
  expect(screen.getByRole("alert")).toHaveTextContent("boom");
  expect(screen.queryByTestId("table")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(refetch).toHaveBeenCalled();
});

it("notes the 100-row cap when it is hit", () => {
  const jobs = Array.from({ length: 100 }, (_, i) => ({ id: `j${i}`, name: `job ${i}`, tests: [] }));
  useJobsMock.mockReturnValue({ ...base, jobs });
  render(<Jobs />);
  expect(screen.getByRole("status")).toHaveTextContent("Showing the latest 100");
});

describe("date and time", () => {
  // Some engines join date and time without a separator when toLocaleDateString
  // is given time fields (SC-402); force that so a formatter that routes time
  // through it fails the assertion below.
  beforeEach(() => {
    search = "job=old-job";
    jest.spyOn(Date.prototype, "toLocaleDateString").mockReturnValue("Nov 243:38 AM");
  });
  afterEach(() => {
    jest.restoreAllMocks();
    search = "";
  });

  it("keeps a separator between the day and the hour", () => {
    const created = new Date(2026, 10, 24, 3, 38);
    const updated = new Date(2026, 10, 24, 9, 5);
    const options = {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    } as const;
    useJobsMock.mockReturnValue({ ...base, jobs: [] });
    useJobMock.mockReturnValue({
      data: {
        id: "old-job",
        name: "Old job",
        status: "passed",
        tests: [],
        lastRunAt: created.toISOString(),
        createdAt: created.toISOString(),
        updatedAt: updated.toISOString(),
      },
      error: null,
    });
    render(<Jobs />);
    // Last Run and Created
    expect(screen.getAllByText(created.toLocaleString("en-US", options))).toHaveLength(2);
    // Updated
    expect(screen.getByText(updated.toLocaleString("en-US", options))).toBeInTheDocument();
  });
});

it("opens the summary sheet when a row is clicked, without leaving the list", () => {
  useJobsMock.mockReturnValue({ ...base, jobs: [{ id: "j1", name: "one", tests: [] }] });
  render(<Jobs />);
  tableProps.onRowClick?.({ original: { id: "j1" } });
  expect(push).toHaveBeenLastCalledWith("/jobs?job=j1", { scroll: false });
});

describe("?job= deep link", () => {
  beforeEach(() => { search = "job=old-job"; replace.mockClear(); useJobMock.mockClear(); });
  afterEach(() => { search = ""; });

  it("fetches a job that is not in the capped list instead of dropping the link", () => {
    useJobsMock.mockReturnValue({ ...base, jobs: [{ id: "j1", name: "listed", tests: [] }] });
    useJobMock.mockReturnValue({ data: { id: "old-job", name: "Old job", status: "passed", tests: [] }, error: null });
    render(<Jobs />);
    expect(useJobMock).toHaveBeenCalledWith("old-job");
    expect(replace).not.toHaveBeenCalled();
  });

  it("keeps the quick-view sheet and links it to the job page", () => {
    useJobsMock.mockReturnValue({ ...base, jobs: [{ id: "old-job", name: "listed", tests: [] }] });
    useJobMock.mockReturnValue({ data: undefined, error: null });
    render(<Jobs />);
    expect(screen.getByRole("link", { name: /Open job details/ })).toHaveAttribute("href", "/jobs/old-job");
  });

  it.each([
    [{ enabled: true }, "Alerts on"],
    [{ enabled: false }, "Alerts off"],
    [undefined, "Alerts off"],
  ])("shows the alerts badge text for %j", (alertConfig, text) => {
    useJobsMock.mockReturnValue({ ...base, jobs: [{ id: "old-job", name: "listed", tests: [], alertConfig }] });
    useJobMock.mockReturnValue({ data: undefined, error: null });
    render(<Jobs />);
    expect(screen.getByTestId("job-alerts-badge")).toHaveTextContent(text);
  });

  it("closes a sheet opened from the list with Back, and a deep-linked one with replace", () => {
    useJobsMock.mockReturnValue({ ...base, jobs: [{ id: "old-job", name: "listed", tests: [] }] });
    useJobMock.mockReturnValue({ data: undefined, error: null });
    back.mockClear();
    replace.mockClear();
    const { unmount } = render(<Jobs />);
    tableProps.onRowClick?.({ original: { id: "old-job" } });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(back).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();
    unmount();
    render(<Jobs />);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(replace).toHaveBeenCalledWith("/jobs", { scroll: false });
  });

  it("does not send a later deep-link close Back after the list was left with the sheet open", () => {
    useJobsMock.mockReturnValue({ ...base, jobs: [{ id: "old-job", name: "listed", tests: [] }] });
    useJobMock.mockReturnValue({ data: undefined, error: null });
    back.mockClear();
    replace.mockClear();
    const first = render(<Jobs />);
    tableProps.onRowClick?.({ original: { id: "old-job" } });
    first.unmount();
    render(<Jobs />);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(back).not.toHaveBeenCalled();
    expect(replace).toHaveBeenCalledWith("/jobs", { scroll: false });
  });

  it("does not fetch a job that is already in the list", () => {
    useJobsMock.mockReturnValue({ ...base, jobs: [{ id: "old-job", name: "listed", tests: [] }] });
    useJobMock.mockReturnValue({ data: undefined, error: null });
    render(<Jobs />);
    expect(useJobMock).not.toHaveBeenCalledWith("old-job");
  });

  it("strips the param only when the job is not found", () => {
    useJobsMock.mockReturnValue({ ...base, jobs: [{ id: "j1", name: "listed", tests: [] }] });
    useJobMock.mockReturnValue({ data: undefined, error: new Error("Job not found") });
    render(<Jobs />);
    expect(replace).toHaveBeenCalledWith("/jobs", { scroll: false });
  });

  it("keeps the param when the fetch fails for another reason", () => {
    useJobsMock.mockReturnValue({ ...base, jobs: [{ id: "j1", name: "listed", tests: [] }] });
    useJobMock.mockReturnValue({ data: undefined, error: new Error("Failed to fetch job") });
    render(<Jobs />);
    expect(replace).not.toHaveBeenCalled();
  });
});

describe("on the Free plan or without confirmed billing", () => {
  beforeEach(() => { mockProject = { userRole: "project_editor" }; });
  afterEach(() => { mockProject = null; });
  it("tells a viewer who can create instead of offering the button", () => {
    mockProject = { userRole: "project_viewer" };
    useJobsMock.mockReturnValue(base);
    render(<Jobs />);
    expect(screen.getByText(/Ask a project editor or administrator/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create job" })).not.toBeInTheDocument();
  });

  it.each([[null, true], ["free" as const, false], ["billing" as const, false]])("offers Create job when access paused is %s: %s", (paused, enabled) => {
    useJobsMock.mockReturnValue(base);
    render(<AccessPausedProvider value={paused}><Jobs /></AccessPausedProvider>);
    const button = screen.getByRole("button", { name: "Create job" }) as HTMLButtonElement;
    expect(!button.disabled).toBe(enabled);
  });
});
