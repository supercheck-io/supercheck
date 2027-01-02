import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { RunDetails } from "./run-details";
import { RUN_CANCELLATION_MARKER } from "@/lib/run-cancellation-marker";
import { formatTimestamp } from "@/lib/date-utils";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn(), info: jest.fn() } }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }) }));
let onStatusUpdate: ((status: string) => void) | undefined;
jest.mock("./run-status-listener", () => ({
  RunStatusListener: (props: { onStatusUpdate: (status: string) => void }) => {
    onStatusUpdate = props.onStatusUpdate;
    return null;
  },
}));
jest.mock("./ai-job-analyze-button", () => ({ AIJobAnalyzeButton: () => null }));
jest.mock("@/components/shared/report-viewer", () => ({
  ReportViewer: ({ failureReason, isRunning }: { failureReason?: string | null; isRunning?: boolean }) => <div data-testid="report-viewer" data-running={String(!!isRunning)}>{failureReason}</div>,
}));
jest.mock("@/components/playground/performance-test-report", () => ({ PerformanceTestReport: () => null }));
jest.mock("@/hooks/use-locations", () => ({ useLocationMetadata: () => ({ locations: [] }) }));
jest.mock("@/components/nav-user", () => ({ NavUser: () => null }));

type CancelResponse = { ok: boolean; status?: number; body: unknown } | Error;

function mockFetch(role: string, cancel: CancelResponse) {
  global.fetch = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/permissions")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: { userRole: role } }),
      } as Response;
    }
    if (cancel instanceof Error) throw cancel;
    return {
      ok: cancel.ok,
      status: cancel.status ?? (cancel.ok ? 200 : 400),
      json: async () => cancel.body,
    } as Response;
  }) as unknown as typeof fetch;
}

function renderRun(status: string, errorDetails?: string, back?: { href: string; label: string }) {
  render(
    <RunDetails
      run={{ id: "run-1", jobId: "job-1", jobName: "Checkout", jobType: "playwright", status, errorDetails, testCount: 3 }}
      back={back}
    />
  );
}

const cancelButton = () => screen.queryByRole("button", { name: /cancel run/i });

it("names the copy button of the job ID", () => {
  mockFetch("project_viewer", { ok: true, body: {} });
  renderRun("passed");
  expect(screen.getByRole("button", { name: "Copy job ID" })).toBeInTheDocument();
});

describe("RunDetails cancel run", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("shows Cancel run while the run is running and posts to the cancel route on confirm", async () => {
    mockFetch("project_admin", { ok: true, body: { success: true } });
    renderRun("running");

    fireEvent.click(await screen.findByRole("button", { name: /cancel run/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel execution" }));

    await waitFor(() =>
      expect(global.fetch).toHaveBeenCalledWith("/api/runs/run-1/cancel", { method: "POST" })
    );
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Run cancelled", expect.anything())
    );
    // The page now tracks the cancelled (terminal) status, so the action is gone.
    await waitFor(() => expect(cancelButton()).not.toBeInTheDocument());
    // Shown as cancelled (like the runs list), with an end time instead of "Unknown".
    expect(screen.getByText("Cancelled")).toBeInTheDocument();
    expect(screen.queryByText("Error")).not.toBeInTheDocument();
    expect(screen.getByText("less than a minute ago")).toBeInTheDocument();
  });

  it("shows a stored user cancellation as Cancelled, not Error", async () => {
    mockFetch("project_admin", { ok: true, body: { success: true } });
    renderRun("error", RUN_CANCELLATION_MARKER);

    expect(await screen.findByText("Cancelled")).toBeInTheDocument();
    expect(screen.queryByText("Error")).not.toBeInTheDocument();
  });

  it.each(["passed", "cancelled"])("hides Cancel run for a %s run", async (status) => {
    mockFetch("project_admin", { ok: true, body: { success: true } });
    renderRun(status);

    // The permissions load has finished once the Delete action shows.
    await screen.findByRole("button", { name: /delete/i });
    expect(cancelButton()).not.toBeInTheDocument();
  });

  it("passes the stored failure reason to the report viewer for a failed run", async () => {
    mockFetch("project_admin", { ok: true, body: { success: true } });
    renderRun("failed", "The run could not start because the execution environment was unavailable.");

    expect(await screen.findByTestId("report-viewer")).toHaveTextContent("execution environment was unavailable");
  });

  it("gives the viewer no failure reason for a cancelled run", async () => {
    mockFetch("project_admin", { ok: true, body: { success: true } });
    renderRun("error", RUN_CANCELLATION_MARKER);

    expect(await screen.findByTestId("report-viewer")).toBeEmptyDOMElement();
  });

  it("hides Cancel run without permission to cancel", async () => {
    mockFetch("project_viewer", { ok: true, body: { success: true } });
    renderRun("running");

    // Viewers see a disabled Delete action once the permissions have loaded.
    await screen.findByRole("button", { name: /delete/i });
    expect(cancelButton()).not.toBeInTheDocument();
  });

  it("shows the server's error message when cancellation fails", async () => {
    mockFetch("project_admin", {
      ok: false,
      body: { error: "Run cannot be cancelled. Only queued, running or pending runs can be cancelled." },
    });
    renderRun("running");

    fireEvent.click(await screen.findByRole("button", { name: /cancel run/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel execution" }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Failed to cancel run", {
        description: "Run cannot be cancelled. Only queued, running or pending runs can be cancelled.",
      })
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("keeps the run active while the worker is still stopping", async () => {
    mockFetch("project_admin", {
      ok: true,
      body: { success: true, cancellationComplete: false, message: "Cancellation requested; waiting for execution to stop" },
    });
    renderRun("running");

    fireEvent.click(await screen.findByRole("button", { name: /cancel run/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel execution" }));

    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith("Cancellation requested", {
        description: "Cancellation requested; waiting for execution to stop",
      })
    );
    expect(toast.success).not.toHaveBeenCalled();
    // Still running, and the request may need a retry (e.g. the queue lookup failed), so the action stays available.
    expect(screen.getByRole("button", { name: /cancel run/i })).toBeEnabled();
  });

  it("shows Cancelled once a pending cancellation finishes and the page refreshes", async () => {
    mockFetch("project_admin", {
      ok: true,
      body: { success: true, cancellationComplete: false, message: "Cancellation requested; waiting for execution to stop" },
    });
    const run = { id: "run-1", jobId: "job-1", jobName: "Checkout", jobType: "playwright", testCount: 3 };
    const { rerender } = render(<RunDetails run={{ ...run, status: "running" }} />);

    fireEvent.click(await screen.findByRole("button", { name: /cancel run/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel execution" }));
    await waitFor(() => expect(toast.info).toHaveBeenCalled());

    // The worker stops: the live event says "error" without errorDetails, and the page already knows why.
    act(() => onStatusUpdate?.("error"));
    expect(await screen.findByText("Cancelled")).toBeInTheDocument();
    expect(screen.queryByText("Error")).not.toBeInTheDocument();

    // router.refresh() then hands over the stored run, with its stored end time.
    const completedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    rerender(
      <RunDetails
        run={{ ...run, status: "error", errorDetails: RUN_CANCELLATION_MARKER, completedAt }}
      />
    );
    expect(await screen.findByText("Cancelled")).toBeInTheDocument();
    expect(screen.getByText("about 2 hours ago")).toHaveAttribute("title", formatTimestamp(completedAt));
    expect(screen.queryByText("Error")).not.toBeInTheDocument();
  });

  it("does not claim success when the stop signal could not be sent", async () => {
    mockFetch("project_admin", {
      ok: true,
      status: 202,
      body: { success: true, signalSent: false, message: "Run marked for cancellation" },
    });
    renderRun("running");

    fireEvent.click(await screen.findByRole("button", { name: /cancel run/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel execution" }));

    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith("Cancellation not confirmed", {
        description: "Run marked for cancellation",
      })
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("reports a network failure", async () => {
    mockFetch("project_admin", new Error("Network down"));
    renderRun("running");

    fireEvent.click(await screen.findByRole("button", { name: /cancel run/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel execution" }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Error cancelling run", { description: "Network down" })
    );
  });

  it("shows a queued run as Queued, not Running", async () => {
    mockFetch("project_admin", { ok: true, body: { success: true } });
    renderRun("queued");

    expect(await screen.findByText("Queued")).toBeInTheDocument();
    expect(screen.queryByText("Running")).not.toBeInTheDocument();
    // Still in flight: it can be cancelled, shows In Progress, and the viewer waits for a report.
    expect(await screen.findByRole("button", { name: /cancel run/i })).toBeInTheDocument();
    expect(screen.getByText("In Progress")).toBeInTheDocument();
    expect(screen.getByTestId("report-viewer")).toHaveAttribute("data-running", "true");
  });

  it("keeps the viewer's own load errors for a failed run that has a report", async () => {
    mockFetch("project_admin", { ok: true, body: { success: true } });
    render(
      <RunDetails
        run={{ id: "run-1", jobId: "job-1", jobName: "Checkout", jobType: "playwright", status: "failed", errorDetails: "expect failed", reportUrl: "/api/test-results/run-1/report/index.html", testCount: 3 }}
      />
    );

    expect(await screen.findByTestId("report-viewer")).toBeEmptyDOMElement();
  });
});

describe("RunDetails back link", () => {
  it("goes to the runs list by default", async () => {
    mockFetch("project_admin", { ok: true, body: { success: true } });
    renderRun("passed");
    expect(await screen.findByRole("link", { name: "Back to runs" })).toHaveAttribute("href", "/runs");
  });

  it("goes to where the run was opened from", async () => {
    mockFetch("project_admin", { ok: true, body: { success: true } });
    renderRun("passed", undefined, { href: "/jobs/job-1", label: "Back to job" });
    expect(await screen.findByRole("link", { name: "Back to job" })).toHaveAttribute("href", "/jobs/job-1");
  });
});

describe("RunDetails failure line", () => {
  const show = (status: string, errorDetails?: string, more = {}) => {
    mockFetch("project_admin", { ok: true, body: { success: true } });
    render(<RunDetails run={{ id: "run-1", jobId: "job-1", jobName: "Checkout", jobType: "playwright", status, errorDetails }} failureLine={<p>What broke</p>} {...more} />);
  };

  it.each(["failed", "error"])("shows it for a run that ended as %s", async (status) => {
    show(status);
    expect(screen.getByText("What broke")).toBeInTheDocument();
    await screen.findByRole("button", { name: /delete/i });
  });

  it.each([["passed", undefined], ["running", undefined], ["blocked", undefined], ["error", RUN_CANCELLATION_MARKER]])("leaves a run that is %s as it is", async (status, errorDetails) => {
    show(status, errorDetails);
    await screen.findByRole("button", { name: /delete/i });
    expect(screen.queryByText("What broke")).not.toBeInTheDocument();
  });

  it("shows it in the notification view", () => {
    show("failed", undefined, { isNotificationView: true });
    expect(screen.getByText("What broke")).toBeInTheDocument();
  });
});
