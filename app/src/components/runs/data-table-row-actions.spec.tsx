import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { DataTableRowActions } from "./data-table-row-actions";
import { deleteRun } from "@/actions/delete-run";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn(), info: jest.fn() } }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuSeparator: () => null,
  // Forward ref and props so the tooltip trigger can attach to the item itself.
  DropdownMenuItem: require("react").forwardRef(
    ({ children, onSelect: _onSelect, ...rest }: Record<string, unknown> & { children: React.ReactNode }, ref: React.Ref<HTMLButtonElement>) => (
      <button role="menuitem" ref={ref} {...rest}>{children}</button>
    )
  ),
}));
jest.mock("@/actions/delete-run", () => ({ deleteRun: jest.fn() }));

const row = { original: { id: "run-1" } } as never;
const runningRow = { original: { id: "run-1", status: "running" } } as never;
const passedRow = { original: { id: "run-1", status: "passed" } } as never;

async function openAndConfirmDelete() {
  fireEvent.click(screen.getByRole("menuitem", { name: /delete/i }));
  fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
}

function mockCancelResponse(response: {
  ok: boolean;
  status?: number;
  body: unknown;
}) {
  global.fetch = jest.fn().mockResolvedValue({
    ok: response.ok,
    status: response.status ?? (response.ok ? 200 : 400),
    json: async () => response.body,
  }) as unknown as typeof fetch;
}

async function openAndConfirmCancel() {
  fireEvent.click(screen.getByRole("menuitem", { name: /cancel run/i }));
  fireEvent.click(await screen.findByRole("button", { name: "Cancel Execution" }));
}

describe("runs DataTableRowActions delete", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("refreshes the list and shows an info toast when the delete outlives the 30s timeout", async () => {
    jest.useFakeTimers();
    try {
      jest.mocked(deleteRun).mockReturnValue(new Promise(() => {}));
      const onDelete = jest.fn();
      render(<DataTableRowActions row={row} onRefresh={onDelete} />);
      await openAndConfirmDelete();

      await act(async () => {
        jest.advanceTimersByTime(30000);
      });

      expect(onDelete).toHaveBeenCalledTimes(1);
      expect(toast.info).toHaveBeenCalledWith("Still deleting", expect.anything());
      expect(toast.error).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it("explains why Delete is disabled for viewers", async () => {
    render(<DataTableRowActions row={row} canDelete={false} />);
      expect(screen.getByRole("menuitem", { name: /delete/i })).toHaveAttribute("aria-disabled", "true");
    // The item itself stays focusable and is the tooltip trigger.
    fireEvent.focus(screen.getByRole("menuitem", { name: /delete/i }));
    expect((await screen.findAllByText("Insufficient permissions to delete runs")).length).toBeGreaterThan(0);
  });
});

describe("runs DataTableRowActions cancel", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("offers Cancel run for a running run and posts to the cancel route", async () => {
    mockCancelResponse({ ok: true, body: { success: true } });
    const onRefresh = jest.fn();
    render(<DataTableRowActions row={runningRow} onRefresh={onRefresh} canCancel />);

    await openAndConfirmCancel();

    await waitFor(() =>
      expect(global.fetch).toHaveBeenCalledWith("/api/runs/run-1/cancel", { method: "POST" })
    );
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Run cancelled", expect.anything())
    );
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("hides Cancel run for a run that already finished", () => {
    render(<DataTableRowActions row={passedRow} />);
    expect(screen.queryByRole("menuitem", { name: /cancel run/i })).not.toBeInTheDocument();
  });

  it("hides Cancel run without permission to cancel", () => {
    render(<DataTableRowActions row={runningRow} canCancel={false} />);
    expect(screen.queryByRole("menuitem", { name: /cancel run/i })).not.toBeInTheDocument();
  });

  it("shows the server's error message when cancellation fails", async () => {
    mockCancelResponse({
      ok: false,
      body: { error: "Run cannot be cancelled. Only queued, running or pending runs can be cancelled." },
    });
    const onRefresh = jest.fn();
    render(<DataTableRowActions row={runningRow} onRefresh={onRefresh} canCancel />);

    await openAndConfirmCancel();

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Failed to cancel run", {
        description: "Run cannot be cancelled. Only queued, running or pending runs can be cancelled.",
      })
    );
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it("does not claim success when the stop signal could not be sent", async () => {
    mockCancelResponse({
      ok: true,
      status: 202,
      body: { success: true, signalSent: false, message: "Run marked for cancellation" },
    });
    render(<DataTableRowActions row={runningRow} canCancel />);

    await openAndConfirmCancel();

    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith("Cancellation not confirmed", {
        description: "Run marked for cancellation",
      })
    );
    expect(toast.success).not.toHaveBeenCalled();
  });
});
