import { act, render, waitFor } from "@testing-library/react";

import { useExecutions, notifyExecutionsChanged, getExecutionsData } from "./use-executions";

let mockProjectId = "p1";
jest.mock("./use-project-context", () => ({ useProjectContext: () => ({ currentProject: { id: mockProjectId } }) }));

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) { FakeEventSource.instances.push(this); }
  close() { this.closed = true; }
}

const running = [{ runId: "r1", jobId: "j1", jobName: "Nightly", jobType: "playwright", status: "running", startedAt: null }];
const fetchMock = jest.fn();

beforeAll(() => {
  Object.assign(globalThis, { EventSource: FakeEventSource, fetch: fetchMock });
});
beforeEach(() => {
  FakeEventSource.instances = [];
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ running, queued: [], runningCapacity: 2, queuedCapacity: 5 }) });
});

function Probe({ id }: { id: string }) {
  const { runningCount, runningCapacity, loading } = useExecutions();
  return <span data-testid={id}>{loading ? "loading" : `${runningCount}/${runningCapacity}`}</span>;
}

describe("useExecutions", () => {
  it("shares one event stream between consumers and closes it with the last one", async () => {
    const a = render(<Probe id="a" />);
    const b = render(<Probe id="b" />);
    await waitFor(() => expect(b.getByTestId("b")).toHaveTextContent("1/2"));
    expect(a.getByTestId("a")).toHaveTextContent("1/2");
    expect(FakeEventSource.instances).toHaveLength(1);
    a.unmount();
    expect(FakeEventSource.instances[0].closed).toBe(false);
    b.unmount();
    expect(FakeEventSource.instances[0].closed).toBe(true);
  });

  it("refreshes every consumer once when executions change", async () => {
    jest.useFakeTimers();
    try {
      const view = render(<Probe id="a" />);
      await act(async () => { await Promise.resolve(); });
      const calls = fetchMock.mock.calls.length;
      fetchMock.mockResolvedValue({ ok: true, json: async () => ({ running: [], queued: [], runningCapacity: 2, queuedCapacity: 5 }) });
      act(() => notifyExecutionsChanged());
      await act(async () => { jest.advanceTimersByTime(300); await Promise.resolve(); await Promise.resolve(); });
      expect(fetchMock.mock.calls.length).toBe(calls + 1);
      view.unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it("reopens the stream after an error and polls every 15 seconds", async () => {
    jest.useFakeTimers();
    try {
      const view = render(<Probe id="a" />);
      await act(async () => { await Promise.resolve(); });
      const first = FakeEventSource.instances.at(-1)!;
      act(() => first.onerror?.());
      expect(first.closed).toBe(true);
      act(() => { jest.advanceTimersByTime(1000); });
      expect(FakeEventSource.instances.at(-1)).not.toBe(first);
      const calls = fetchMock.mock.calls.length;
      await act(async () => { jest.advanceTimersByTime(15000); await Promise.resolve(); });
      expect(fetchMock.mock.calls.length).toBeGreaterThan(calls);
      view.unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  // Browsers allow six connections per site over plain HTTP, so hidden tabs must not hold any.
  it("closes the stream while the tab is hidden, and refreshes and reopens it when shown again", async () => {
    const visibility = jest.spyOn(document, "visibilityState", "get");
    const show = (state: DocumentVisibilityState) => act(async () => { visibility.mockReturnValue(state); document.dispatchEvent(new Event("visibilitychange")); });
    const view = render(<Probe id="a" />);
    await act(async () => {});
    const first = FakeEventSource.instances.at(-1)!;
    await show("hidden");
    expect(first.closed).toBe(true);
    fetchMock.mockClear();
    await show("visible");
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[1].closed).toBe(false);
    expect(fetchMock).toHaveBeenCalled();
    view.unmount();
    // A tab opened in the background connects once it is looked at.
    visibility.mockReturnValue("hidden");
    const background = render(<Probe id="b" />);
    await act(async () => {});
    expect(FakeEventSource.instances).toHaveLength(2);
    background.unmount();
    visibility.mockRestore();
  });

  it("settles with empty counts when the first load fails", async () => {
    // A failed request must not leave the indicator loading forever (a project with no cached entry yet).
    mockProjectId = "p-failing";
    const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({}) });
    const view = render(<Probe id="f" />);
    await waitFor(() => expect(view.getByTestId("f")).toHaveTextContent("0/1"));
    view.unmount();
    errorLog.mockRestore();
  });

  it("keeps a capacity of 0 (no plan) instead of falling back to the default", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ running: [], queued: [], runningCapacity: 0, queuedCapacity: 0 }) });
    act(() => notifyExecutionsChanged());
    const view = render(<Probe id="zero" />);
    await waitFor(() => expect(view.getByTestId("zero")).toHaveTextContent("0/0"));
    view.unmount();
  });

  it("does not let another project's in-flight request answer for this project", async () => {
    let release: (value: unknown) => void = () => {};
    fetchMock.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));
    const first = getExecutionsData("pending-a");
    const second = getExecutionsData("pending-b");
    expect(fetchMock.mock.calls.map((call) => call[1].headers["x-project-id"])).toEqual(["pending-a", "pending-b"]);
    // Same project still shares one request.
    void getExecutionsData("pending-a");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    release({ ok: true, json: async () => ({ running: [], queued: [], runningCapacity: 2, queuedCapacity: 5 }) });
    await Promise.all([first, second]);
  });
});

it("keeps the newest forced refresh when an older request resolves later", async () => {
  jest.useFakeTimers();
  mockProjectId = "p-race";
  try {
    let resolveOld: (value: unknown) => void = () => {};
    let resolveNew: (value: unknown) => void = () => {};
    fetchMock.mockReset();
    fetchMock.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }));
    fetchMock.mockReturnValueOnce(new Promise((resolve) => { resolveNew = resolve; }));
    const oldRunning = [{ runId: "old", jobId: "j1", jobName: "Old", jobType: "playwright", status: "running", startedAt: null }];
    const newRunning = [{ runId: "new", jobId: "j1", jobName: "New", jobType: "playwright", status: "running", startedAt: null }];
    function RaceProbe() {
      const { running } = useExecutions();
      return <span data-testid="race">{running.map((item) => item.runId).join(",")}</span>;
    }
    const view = render(<RaceProbe />);
    await act(async () => { await Promise.resolve(); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    act(() => notifyExecutionsChanged());
    await act(async () => { jest.advanceTimersByTime(300); await Promise.resolve(); });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    resolveNew({ ok: true, json: async () => ({ running: newRunning, queued: [], runningCapacity: 2, queuedCapacity: 5 }) });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(view.getByTestId("race")).toHaveTextContent("new");
    resolveOld({ ok: true, json: async () => ({ running: oldRunning, queued: [], runningCapacity: 2, queuedCapacity: 5 }) });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(view.getByTestId("race")).toHaveTextContent("new");
    view.unmount();
  } finally {
    jest.useRealTimers();
    mockProjectId = "p1";
  }
});

it("shows the newest data when a direct caller's request overtook the one of the display", async () => {
  mockProjectId = "p-overtaken";
  try {
    const answers: ((value: unknown) => void)[] = [];
    fetchMock.mockReset();
    fetchMock.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    const view = render(<Probe id="overtaken" />);
    const direct = getExecutionsData("p-overtaken", true);
    const answer = (running: object[]) => ({ ok: true, json: async () => ({ running, queued: [], runningCapacity: 2, queuedCapacity: 5 }) });
    await act(async () => { answers[1](answer([])); await direct; });
    await act(async () => { answers[0](answer(running)); });
    await waitFor(() => expect(view.getByTestId("overtaken")).toHaveTextContent("0/2"));
    view.unmount();
  } finally {
    mockProjectId = "p1";
  }
});

it("loads the list anew instead of from the cache when asked for a fresh one", async () => {
  await getExecutionsData("p-fresh");
  await getExecutionsData("p-fresh");
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await getExecutionsData("p-fresh", true);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("shows a slow response while a newer refresh is still in flight", async () => {
  jest.useFakeTimers();
  mockProjectId = "p-slow";
  try {
    let resolveOld: (value: unknown) => void = () => {};
    fetchMock.mockReset();
    fetchMock.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }));
    fetchMock.mockReturnValueOnce(new Promise(() => {}));
    const slowRunning = [{ runId: "slow", jobId: "j1", jobName: "Slow", jobType: "playwright", status: "running", startedAt: null }];
    function SlowProbe() {
      const { running, loading } = useExecutions();
      return <span data-testid="slow">{loading ? "loading" : running.map((item) => item.runId).join(",")}</span>;
    }
    const view = render(<SlowProbe />);
    await act(async () => { await Promise.resolve(); });
    act(() => notifyExecutionsChanged());
    await act(async () => { jest.advanceTimersByTime(300); await Promise.resolve(); });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    resolveOld({ ok: true, json: async () => ({ running: slowRunning, queued: [], runningCapacity: 2, queuedCapacity: 5 }) });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(view.getByTestId("slow")).toHaveTextContent("slow");
    view.unmount();
  } finally {
    jest.useRealTimers();
    mockProjectId = "p1";
  }
});

it("gives a direct caller of a superseded request the newest data", async () => {
  jest.useFakeTimers();
  mockProjectId = "p-direct";
  try {
    let resolveOld: (value: unknown) => void = () => {};
    const newRunning = [{ runId: "new", jobId: "j1", jobName: "New", jobType: "playwright", status: "running", startedAt: null }];
    fetchMock.mockReset();
    fetchMock.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }));
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ running: newRunning, queued: [], runningCapacity: 2, queuedCapacity: 5 }) });
    function DirectProbe() {
      const { running } = useExecutions();
      return <span data-testid="direct">{running.map((item) => item.runId).join(",")}</span>;
    }
    const oldCall = getExecutionsData("p-direct");
    const view = render(<DirectProbe />);
    act(() => notifyExecutionsChanged());
    await act(async () => { jest.advanceTimersByTime(300); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(view.getByTestId("direct")).toHaveTextContent("new");

    resolveOld({ ok: true, json: async () => ({ running: [{ ...newRunning[0], runId: "old" }], queued: [], runningCapacity: 2, queuedCapacity: 5 }) });
    expect((await oldCall)?.running.map((item) => item.runId)).toEqual(["new"]);
    view.unmount();
  } finally {
    jest.useRealTimers();
    mockProjectId = "p1";
  }
});
