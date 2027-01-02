import { act, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { JobProvider, JobStatusDisplay, useJobContext } from "./job-context";
import { JOB_QUERY_KEY, JOBS_QUERY_KEY } from "@/hooks/use-jobs";
import { RUNS_QUERY_KEY } from "@/hooks/use-runs";
import { getExecutionsData } from "@/hooks/use-executions";
import { toast } from "sonner";

jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ currentProject: { id: "p-1" } }) }));
jest.mock("@/hooks/use-executions", () => ({ getExecutionsData: jest.fn(async () => ({ running: [], queued: [] })) }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));

class FakeEventSource {
  static last: FakeEventSource | null = null;
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() { FakeEventSource.last = this; }
  close() { this.closed = true; }
}

beforeAll(() => { (global as unknown as { EventSource: unknown }).EventSource = FakeEventSource; });

const send = (payload: object) => act(() => { FakeEventSource.last!.onmessage!({ data: JSON.stringify(payload) }); });

it("refreshes the jobs list and the job page when a job run ends, even one started elsewhere (SC-458)", () => {
  const client = new QueryClient();
  const invalidate = jest.spyOn(client, "invalidateQueries");
  render(<QueryClientProvider client={client}><JobProvider><span /></JobProvider></QueryClientProvider>);
  send({ runId: "r-1", jobId: "j-1", status: "passed", hasJobId: true });
  expect(invalidate).toHaveBeenCalledWith({ queryKey: JOBS_QUERY_KEY });
  expect(invalidate).toHaveBeenCalledWith({ queryKey: [...JOB_QUERY_KEY, "j-1"] });
  // The job page refreshes its summary when this job's runs change.
  expect(invalidate).toHaveBeenCalledWith({ queryKey: RUNS_QUERY_KEY });
  client.clear();
});

it("leaves job caches alone for a playground run", () => {
  const client = new QueryClient();
  const invalidate = jest.spyOn(client, "invalidateQueries");
  render(<QueryClientProvider client={client}><JobProvider><span /></JobProvider></QueryClientProvider>);
  // A playground run is tracked from its running event too, so send that first.
  send({ runId: "r-2", jobId: "t-1", status: "running", hasJobId: false });
  send({ runId: "r-2", jobId: "t-1", status: "passed", hasJobId: false });
  expect(invalidate).not.toHaveBeenCalledWith({ queryKey: JOBS_QUERY_KEY });
  expect(invalidate).not.toHaveBeenCalledWith({ queryKey: RUNS_QUERY_KEY });
});

it("shows the job's own status again after a run is cancelled or interrupted", () => {
  const view = render(<QueryClientProvider client={new QueryClient()}><JobProvider><JobStatusDisplay jobId="j-1" dbStatus="passed" /></JobProvider></QueryClientProvider>);

  send({ runId: "r-c", jobId: "j-1", status: "running", hasJobId: true });
  expect(screen.getByText("Running")).toBeInTheDocument();
  send({ runId: "r-c", jobId: "j-1", status: "error", hasJobId: true });
  expect(screen.getByText("Passed")).toBeInTheDocument();
  expect(toast.info).toHaveBeenCalledWith("Job run stopped", expect.anything());
  view.unmount();
});

describe("in a hidden tab", () => {
  const visibility = jest.spyOn(document, "visibilityState", "get");
  const show = (state: DocumentVisibilityState) => act(() => { visibility.mockReturnValue(state); document.dispatchEvent(new Event("visibilitychange")); });
  afterEach(() => visibility.mockReturnValue("visible"));

  it("holds no connection, and catches up on what it missed when it is shown again", () => {
    const client = new QueryClient();
    const invalidate = jest.spyOn(client, "invalidateQueries");
    const view = render(<QueryClientProvider client={client}><JobProvider><JobStatusDisplay jobId="j-1" dbStatus="failed" /></JobProvider></QueryClientProvider>);
    send({ runId: "r-1", jobId: "j-1", status: "passed", hasJobId: true });
    expect(screen.getByText("Passed")).toBeInTheDocument();
    const first = FakeEventSource.last!;
    show("hidden");
    expect(first.closed).toBe(true);
    expect(FakeEventSource.last).toBe(first);
    invalidate.mockClear();
    show("visible");
    expect(FakeEventSource.last).not.toBe(first);
    expect(FakeEventSource.last!.closed).toBe(false);
    for (const queryKey of [JOBS_QUERY_KEY, JOB_QUERY_KEY, RUNS_QUERY_KEY]) expect(invalidate).toHaveBeenCalledWith({ queryKey });
    // The remembered status may be older than what the list now says.
    expect(screen.getByText("Failed")).toBeInTheDocument();
    view.unmount();
  });

  it("stays connected until the run it follows has ended, so the result still arrives", () => {
    const client = new QueryClient();
    const view = render(<QueryClientProvider client={client}><JobProvider><JobStatusDisplay jobId="j-1" dbStatus="failed" /></JobProvider></QueryClientProvider>);
    send({ runId: "r-3", jobId: "j-1", status: "running", hasJobId: true });
    const source = FakeEventSource.last!;
    show("hidden");
    expect(source.closed).toBe(false);
    // Runs that start meanwhile are not followed: a busy project would keep the connection open for good.
    send({ runId: "r-4", jobId: "j-2", status: "running", hasJobId: true });
    expect(source.closed).toBe(false);
    send({ runId: "r-3", jobId: "j-1", status: "passed", hasJobId: true });
    expect(screen.getByText("Passed")).toBeInTheDocument();
    expect(source.closed).toBe(true);
    view.unmount();
  });

  it("catches up when shown again before the run it follows has ended", () => {
    const client = new QueryClient();
    const invalidate = jest.spyOn(client, "invalidateQueries");
    const view = render(<QueryClientProvider client={client}><JobProvider><span /></JobProvider></QueryClientProvider>);
    send({ runId: "r-5", jobId: "j-1", status: "running", hasJobId: true });
    const source = FakeEventSource.last!;
    show("hidden");
    invalidate.mockClear();
    (getExecutionsData as jest.Mock).mockClear();
    show("visible");
    expect(FakeEventSource.last).toBe(source);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: JOBS_QUERY_KEY });
    expect(getExecutionsData).toHaveBeenCalled();
    view.unmount();
  });

  it("announces a run whose start was only confirmed after the tab was hidden", async () => {
    function Run() {
      const { activeRuns, startJobRun } = useJobContext();
      return <button onClick={() => startJobRun("r-6", "j-1", "Nightly")}>{`follows ${Object.keys(activeRuns).join()}`}</button>;
    }
    const view = render(<QueryClientProvider client={new QueryClient()}><JobProvider><Run /></JobProvider></QueryClientProvider>);
    show("hidden");
    expect(FakeEventSource.last!.closed).toBe(true);
    act(() => screen.getByRole("button").click());
    const source = FakeEventSource.last!;
    expect(source.closed).toBe(false);
    // Other runs of the project are not followed: they would keep the connection open.
    (getExecutionsData as jest.Mock).mockResolvedValueOnce({ running: ["r-6", "r-7"].map((runId, i) => ({ runId, jobId: `j-${i + 1}`, source: "job", projectId: "p-1" })), queued: [] });
    await act(async () => { source.onopen!(); });
    expect(screen.getByText("follows j-1")).toBeInTheDocument();
    (toast.success as jest.Mock).mockClear();
    send({ runId: "r-6", jobId: "j-1", status: "passed", hasJobId: true });
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(source.closed).toBe(true);
    view.unmount();
  });
});

describe("when the connection was lost", () => {
  const item = (runId: string, jobId: string, projectId = "p-1") => ({ runId, jobId, jobName: jobId, source: "job", projectId });
  const list = (running: object[], queued: object[] = []) => (getExecutionsData as jest.Mock).mockResolvedValue({ running, queued });
  const reconnect = () => act(async () => { FakeEventSource.last!.onopen!(); });
  const mount = async (client: QueryClient) => {
    const view = render(
      <QueryClientProvider client={client}><JobProvider>
        <JobStatusDisplay jobId="j-1" dbStatus="failed" /><JobStatusDisplay jobId="j-2" dbStatus="failed" />
      </JobProvider></QueryClientProvider>,
    );
    await act(async () => {});
    return view;
  };
  afterEach(() => list([]));

  it("stops showing a run that ended meanwhile, and keeps one that still waits", async () => {
    const client = new QueryClient();
    const invalidate = jest.spyOn(client, "invalidateQueries");
    const view = await mount(client);
    send({ runId: "r-1", jobId: "j-1", status: "running", hasJobId: true });
    send({ runId: "r-2", jobId: "j-2", status: "running", hasJobId: true });
    expect(screen.getAllByText("Running")).toHaveLength(2);
    list([], [item("r-2", "j-2")]);
    await reconnect();
    expect(screen.getAllByText("Running")).toHaveLength(1);
    expect(screen.getByText("Failed")).toBeInTheDocument();
    // The cached list may be older than the run, so it was loaded anew.
    expect(getExecutionsData).toHaveBeenLastCalledWith("p-1", true);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: JOBS_QUERY_KEY });
    view.unmount();
  });

  it("does not bring back a run whose result arrived while the list was loading", async () => {
    const view = await mount(new QueryClient());
    let answer!: (data: object) => void;
    (getExecutionsData as jest.Mock).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    await reconnect();
    send({ runId: "r-1", jobId: "j-1", status: "passed", hasJobId: true });
    await act(async () => answer({ running: [item("r-1", "j-1")], queued: [] }));
    expect(screen.getByText("Passed")).toBeInTheDocument();
    expect(screen.queryByText("Running")).not.toBeInTheDocument();
    view.unmount();
  });

  it("loads the list anew once connected: an older one may name a run that ended before that", async () => {
    const view = await mount(new QueryClient());
    await reconnect();
    expect(getExecutionsData).toHaveBeenLastCalledWith("p-1", true);
    view.unmount();
  });

  it("does not follow a run of another project, whose end is never sent here", async () => {
    list([item("r-1", "j-1", "p-2"), item("r-2", "j-2")]);
    const view = await mount(new QueryClient());
    await reconnect();
    expect(screen.getAllByText("Running")).toHaveLength(1);
    view.unmount();
  });

  it("keeps showing a newer run when the result of the one before it follows late", async () => {
    list([item("r-1", "j-1")]);
    const view = await mount(new QueryClient());
    list([]);
    await reconnect();
    send({ runId: "r-2", jobId: "j-1", status: "running", hasJobId: true });
    send({ runId: "r-1", jobId: "j-1", status: "passed", hasJobId: true });
    expect(screen.getByText("Running")).toBeInTheDocument();
    send({ runId: "r-2", jobId: "j-1", status: "passed", hasJobId: true });
    expect(screen.getByText("Passed")).toBeInTheDocument();
    view.unmount();
  });

  it("goes by the newest list when an older request answers late", async () => {
    list([]);
    const view = await mount(new QueryClient());
    const answers: ((data: object) => void)[] = [];
    (getExecutionsData as jest.Mock).mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    await reconnect();
    await reconnect();
    await act(async () => { answers[0]({ running: [item("r-1", "j-1")], queued: [] }); });
    await act(async () => { answers[1]({ running: [], queued: [] }); });
    expect(screen.queryByText("Running")).not.toBeInTheDocument();
    // The older answer is not used, so a failed newest request is made again.
    await reconnect();
    await reconnect();
    const current = { running: [item("r-2", "j-1")], queued: [] };
    await act(async () => { answers[2](current); });
    await act(async () => { answers[3](null as unknown as object); });
    await act(async () => { answers[4](current); });
    expect(screen.getByText("Running")).toBeInTheDocument();
    view.unmount();
  });

  it("still announces a result that arrives after the list no longer has the run", async () => {
    const view = await mount(new QueryClient());
    send({ runId: "r-1", jobId: "j-1", status: "running", hasJobId: true });
    await reconnect();
    expect(screen.queryByText("Running")).not.toBeInTheDocument();
    (toast.success as jest.Mock).mockClear();
    const passed = { runId: "r-1", jobId: "j-1", status: "passed", hasJobId: true };
    send(passed);
    send(passed);
    expect(toast.success).toHaveBeenCalledTimes(1);
    view.unmount();
  });
});

it("refreshes run lists when a job run starts, even one started elsewhere", () => {
  const client = new QueryClient();
  const invalidate = jest.spyOn(client, "invalidateQueries");
  render(<QueryClientProvider client={client}><JobProvider><span /></JobProvider></QueryClientProvider>);
  send({ runId: "r-9", jobId: "j-9", status: "running", hasJobId: true });
  expect(invalidate).toHaveBeenCalledWith({ queryKey: RUNS_QUERY_KEY });
  invalidate.mockClear();
  send({ runId: "r-10", jobId: "t-1", status: "running", hasJobId: false });
  expect(invalidate).not.toHaveBeenCalledWith({ queryKey: RUNS_QUERY_KEY });
});
