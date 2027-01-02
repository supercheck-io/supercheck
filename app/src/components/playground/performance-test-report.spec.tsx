import { act, render } from "@testing-library/react";
import { PerformanceTestReport, MAX_CONSOLE_BUFFER_CHARS, CONSOLE_TRUNCATED_NOTICE } from "./performance-test-report";
import { fetchK6RunDetails } from "@/lib/k6-runs";

jest.mock("@/lib/k6-runs", () => ({
  ...jest.requireActual("@/lib/k6-runs"),
  fetchK6RunDetails: jest.fn(),
}));
let viewerContent = "";
jest.mock("@/components/k6/monaco-console-viewer", () => ({
  MonacoConsoleViewer: ({ content }: { content: string }) => {
    viewerContent = content;
    return null;
  },
}));
jest.mock("@/components/shared/report-viewer", () => ({ ReportViewer: () => null }));

class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  readyState = FakeEventSource.CONNECTING;
  static last: FakeEventSource;
  listeners: Record<string, Array<(e?: unknown) => void>> = {};
  constructor() {
    FakeEventSource.last = this;
  }
  addEventListener(t: string, cb: (e?: unknown) => void) {
    (this.listeners[t] ??= []).push(cb);
  }
  removeEventListener() {}
  close() {}
}

it("polls run status while the stream is reconnecting and reaches a terminal state", async () => {
  jest.useFakeTimers();
  (globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
  const onStatusChange = jest.fn();
  const mock = fetchK6RunDetails as jest.Mock;
  mock.mockResolvedValue({ status: "running", runStatus: "running" });

  render(<PerformanceTestReport runId="run-1" onStatusChange={onStatusChange} />);
  await act(async () => {});
  // Browser keeps retrying (readyState CONNECTING), so the component never reconnects itself.
  act(() => FakeEventSource.last.listeners.error.forEach((cb) => cb()));

  mock.mockResolvedValue({ status: "passed", runStatus: "passed", reportS3Url: "r" });
  await act(async () => {
    jest.advanceTimersByTime(10_000);
  });
  await act(async () => {});

  expect(onStatusChange).toHaveBeenCalledWith("passed", expect.anything());
  jest.useRealTimers();
});

it("keeps polling across a reconnect until the new stream opens", async () => {
  jest.useFakeTimers();
  (globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
  const onStatusChange = jest.fn();
  const mock = fetchK6RunDetails as jest.Mock;
  mock.mockResolvedValue({ status: "running", runStatus: "running" });

  render(<PerformanceTestReport runId="run-2" onStatusChange={onStatusChange} />);
  await act(async () => {});
  const first = FakeEventSource.last;
  first.readyState = FakeEventSource.CLOSED;
  act(() => first.listeners.error.forEach((cb) => cb()));
  await act(async () => {
    jest.advanceTimersByTime(1_000); // reconnect replaces the source
  });
  expect(FakeEventSource.last).not.toBe(first);

  mock.mockResolvedValue({ status: "passed", runStatus: "passed", reportS3Url: "r" });
  await act(async () => {
    jest.advanceTimersByTime(10_000);
  });
  await act(async () => {});
  expect(onStatusChange).toHaveBeenCalledWith("passed", expect.anything());
  jest.useRealTimers();
});

it("marks the console buffer when its start is dropped", async () => {
  (globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
  (fetchK6RunDetails as jest.Mock).mockResolvedValue({ status: "running", runStatus: "running" });
  render(<PerformanceTestReport runId="run-3" />);
  await act(async () => {});
  const send = (line: string) =>
    act(() => FakeEventSource.last.listeners.console.forEach((cb) => cb({ data: JSON.stringify({ line }) })));
  send("a".repeat(MAX_CONSOLE_BUFFER_CHARS));
  expect(viewerContent.startsWith(CONSOLE_TRUNCATED_NOTICE)).toBe(false);
  send("tail");
  expect(viewerContent.startsWith(CONSOLE_TRUNCATED_NOTICE)).toBe(true);
  expect(viewerContent.endsWith("tail")).toBe(true);
});

it("retries past a still-running response after completion instead of reporting it as running", async () => {
  jest.useFakeTimers();
  (globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
  const onStatusChange = jest.fn();
  const mock = fetchK6RunDetails as jest.Mock;
  mock.mockResolvedValue({ status: "running", runStatus: "running" });

  render(<PerformanceTestReport runId="run-4" onStatusChange={onStatusChange} />);
  await act(async () => {});
  mock
    .mockResolvedValueOnce({ status: "running", runStatus: "running" })
    .mockResolvedValue({ status: "passed", runStatus: "passed", reportS3Url: "r" });
  act(() =>
    FakeEventSource.last.listeners.complete.forEach((cb) => cb({ data: JSON.stringify({ status: "completed" }) }))
  );
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      jest.advanceTimersByTime(1_000);
    });
  }

  expect(onStatusChange).not.toHaveBeenCalledWith("running", expect.anything());
  expect(onStatusChange).toHaveBeenCalledWith("passed", expect.anything());
  jest.useRealTimers();
});

describe("a failed run without a log", () => {
  const failed = { status: "failed", runStatus: "failed", errorDetails: "Failed to validate k6 script" };
  const renderFailed = async (details: object, failureReason?: string) => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404, text: async () => "" });
    jest.spyOn(console, "error").mockImplementation(() => {});
    (globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
    (fetchK6RunDetails as jest.Mock).mockResolvedValue(details);
    const view = render(<PerformanceTestReport runId="run-failed" failureReason={failureReason} />);
    await act(async () => {});
    act(() =>
      FakeEventSource.last.listeners.complete.forEach((cb) => cb({ data: JSON.stringify({ status: "failed" }) })));
    return view;
  };
  afterEach(() => jest.restoreAllMocks());

  it("says why it failed", async () => {
    const view = await renderFailed(failed);
    expect(await view.findByText("Failed to validate k6 script")).toBeTruthy();
    expect(view.queryByText(/may have been cancelled/)).toBeNull();
  });

  it("prefers the reason of the run page", async () => {
    const view = await renderFailed(failed, "No worker picked it up");
    expect(await view.findByText("No worker picked it up")).toBeTruthy();
  });

  it("shows the reason and the log of a run that crashed before its report", async () => {
    const view = await renderFailed(failed);
    view.unmount();
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, text: async () => "SyntaxError: Unexpected token" });
    const loaded = render(<PerformanceTestReport runId="run-crashed" />);
    await act(async () => {});
    act(() =>
      FakeEventSource.last.listeners.complete.forEach((cb) => cb({ data: JSON.stringify({ status: "failed" }) })));
    expect(await loaded.findByText("Failed to validate k6 script")).toBeTruthy();
    expect(viewerContent).toContain("SyntaxError: Unexpected token");
  });

  it("keeps the log message for a cancelled run", async () => {
    const view = await renderFailed({ ...failed, status: "error", runStatus: "error", errorDetails: "Cancellation requested by user" });
    expect(await view.findByText(/may have been cancelled/)).toBeTruthy();
  });
});
