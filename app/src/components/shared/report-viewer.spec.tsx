import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ReportViewer } from "./report-viewer";

jest.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: "light" }) }));

const reportUrl = "/api/test-results/run-1/report/index.html";

/** Status codes returned by successive fetches; the last one repeats. */
function mockReportStatuses(statuses: number[]) {
  let index = 0;
  global.fetch = jest.fn(async () => {
    const status = statuses[Math.min(index, statuses.length - 1)];
    index += 1;
    return { status, ok: status >= 200 && status < 300 } as Response;
  }) as unknown as typeof fetch;
}

describe("ReportViewer", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("keeps polling while the report is being generated, then loads it", async () => {
    mockReportStatuses([202, 202, 200]);
    render(<ReportViewer reportUrl={reportUrl} />);

    expect(await screen.findByText("Generating report…")).toBeInTheDocument();
    // A 202 body must never be loaded as the report.
    expect(screen.queryByTitle("Report")).not.toBeInTheDocument();

    // Each poll backs off; the third response is the finished report.
    await act(async () => {
      jest.advanceTimersByTime(2_000);
    });
    expect(screen.queryByTitle("Report")).not.toBeInTheDocument();
    await act(async () => {
      jest.advanceTimersByTime(4_000);
    });

    expect(screen.getByTitle("Report")).toBeInTheDocument();
    expect(screen.queryByText("Generating report…")).not.toBeInTheDocument();
  });

  it("shows the report straight away when it is already available", async () => {
    mockReportStatuses([200]);
    render(<ReportViewer reportUrl={reportUrl} />);

    await waitFor(() => expect(screen.getByTitle("Report")).toBeInTheDocument());
    expect(screen.queryByText("Generating report…")).not.toBeInTheDocument();
  });

  it("shows a sandboxed report it cannot read instead of an error", async () => {
    mockReportStatuses([200]);
    render(<ReportViewer reportUrl={reportUrl} />);
    const iframe = await screen.findByTitle("Report");
    // An opaque-origin frame: no contentDocument, and reading the window's document throws.
    Object.defineProperty(iframe, "contentDocument", { configurable: true, get: () => null });
    Object.defineProperty(iframe, "contentWindow", {
      configurable: true,
      get: () => ({
        get document(): Document {
          throw new DOMException("Blocked a frame", "SecurityError");
        },
      }),
    });
    fireEvent.load(iframe);

    expect(screen.queryByText("Failed to load test report. Please try refreshing the page.")).not.toBeInTheDocument();
    expect(iframe).toHaveStyle({ visibility: "visible" });
  });

  it("loads the iframe anyway when the availability check cannot reach the server", async () => {
    global.fetch = jest.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    render(<ReportViewer reportUrl={reportUrl} />);

    await waitFor(() => expect(screen.getByTitle("Report")).toBeInTheDocument());
  });

  it("does not check for the report while the run is still executing", () => {
    const fetchMock = jest.fn(async () => ({ status: 202, ok: true }) as Response);
    global.fetch = fetchMock as unknown as typeof fetch;
    render(<ReportViewer reportUrl={reportUrl} isRunning />);

    expect(screen.getByText("Please wait, running script...")).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not time out the report while the run is still executing", async () => {
    mockReportStatuses([200]);
    const { rerender } = render(<ReportViewer reportUrl={reportUrl} isRunning />);

    // A run longer than the load timeout and its retries must not leave a stale "timed out" error behind.
    for (let i = 0; i < 20; i += 1) {
      await act(async () => {
        jest.advanceTimersByTime(10_000);
      });
    }
    rerender(<ReportViewer reportUrl={reportUrl} isRunning={false} />);

    expect(screen.queryByText(/timed out/i)).not.toBeInTheDocument();
    expect(screen.queryByText("Report not found")).not.toBeInTheDocument();
  });

  it("shows the failure reason instead of a report error when a failed run has no report", async () => {
    global.fetch = jest.fn(async () => ({ status: 404, ok: false }) as Response) as unknown as typeof fetch;
    render(<ReportViewer reportUrl={reportUrl} failureReason="The run could not start." />);
    for (let i = 0; i < 20; i += 1) {
      await act(async () => {
        jest.advanceTimersByTime(10_000);
      });
    }

    // A long address in the reason wraps instead of leaving the panel.
    expect(screen.getByText("The run could not start.")).toHaveClass("[overflow-wrap:anywhere]");
    expect(screen.queryByText(/report server might be unreachable/i)).not.toBeInTheDocument();
  });

  it("shows the failure reason at once for a finished run, without waiting for report polling", async () => {
    mockReportStatuses([202]);
    render(<ReportViewer reportUrl={reportUrl} failureReason="The run failed without producing a report." />);

    expect(screen.getByText("The run failed without producing a report.")).toBeInTheDocument();
  });

  it("reports a report that is still generating after the wait and retries on Reload", async () => {
    mockReportStatuses([202]);
    render(<ReportViewer reportUrl={reportUrl} />);

    await screen.findByText("Generating report…");

    // Past the polling deadline the viewer stops waiting and offers a retry.
    act(() => {
      jest.setSystemTime(Date.now() + 130_000);
    });
    await act(async () => {
      jest.advanceTimersByTime(2_000);
    });
    expect(
      await screen.findByText("The report is still being generated. Reload to check again.")
    ).toBeInTheDocument();

    // The report finished in the meantime: Reload probes again and loads it.
    mockReportStatuses([200]);
    fireEvent.click(screen.getByRole("button", { name: /reload report/i }));

    await waitFor(() => expect(screen.getByTitle("Report")).toBeInTheDocument());
  });

  it("stops waiting when a report check hangs past the deadline", async () => {
    // First check says generating, every later one never answers until aborted.
    let calls = 0;
    global.fetch = jest.fn((_url: unknown, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) return Promise.resolve({ status: 202, ok: true } as Response);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }) as unknown as typeof fetch;
    render(<ReportViewer reportUrl={reportUrl} />);

    await screen.findByText("Generating report…");
    for (let i = 0; i < 20; i += 1) {
      await act(async () => {
        jest.advanceTimersByTime(10_000);
      });
    }

    expect(
      await screen.findByText("The report is still being generated. Reload to check again.")
    ).toBeInTheDocument();
  });
});
