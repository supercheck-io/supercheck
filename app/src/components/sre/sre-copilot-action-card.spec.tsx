import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CopilotActionCard } from "./sre-copilot-action-card";

const id = "0190e2a4-0000-7000-8000-000000000001";
const view = (status: string, extra: object = {}) => ({
  action: { id, tool: "acknowledge_incident", status, expiresAt: new Date(Date.now() + 600_000).toISOString(), preview: { title: "Acknowledge INC-7: Checkout slow", effects: ["Assigns it to you if no one has it"], confirmLabel: "Acknowledge", href: `/incidents/${id}` }, ...extra },
});
const reply = (status: number, body: object) => Promise.resolve({ ok: status < 400, status, json: async () => body } as Response);

describe("CopilotActionCard", () => {
  const fetchMock = jest.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as never;
  });

  it("shows the proposal and runs it only on confirm", async () => {
    fetchMock.mockReturnValueOnce(reply(200, view("pending"))).mockReturnValueOnce(reply(200, view("succeeded", { outcome: "Acknowledged." })));
    render(<CopilotActionCard id={id} />);
    expect(await screen.findByText("Needs your confirmation")).toBeInTheDocument();
    expect(screen.getByText("Assigns it to you if no one has it")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Acknowledge" }));
    expect(await screen.findByText("Acknowledged.")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenLastCalledWith(`/api/sre/chat/actions/${id}`, expect.objectContaining({ method: "POST", body: JSON.stringify({ decision: "confirm" }), headers: { "Content-Type": "application/json" } }));
    expect(screen.queryByRole("button", { name: "Acknowledge" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open" })).toHaveAttribute("href", `/incidents/${id}`);
  });

  it("after a conflict, shows the stored status and the reason", async () => {
    fetchMock
      .mockReturnValueOnce(reply(200, view("pending")))
      .mockReturnValueOnce(reply(409, { error: "This action expired. Ask Copilot again.", code: "conflict" }))
      .mockReturnValueOnce(reply(200, view("expired", { outcome: "This proposal expired. Nothing was changed. Ask Copilot again." })));
    render(<CopilotActionCard id={id} />);
    fireEvent.click(await screen.findByRole("button", { name: "Acknowledge" }));
    expect(await screen.findByText("Expired")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("This action expired. Ask Copilot again.");
  });

  it("says when the action cannot be loaded", async () => {
    fetchMock.mockReturnValueOnce(reply(404, { error: "Action not found" }));
    render(<CopilotActionCard id={id} />);
    await waitFor(() => expect(screen.getByText("Action not found")).toBeInTheDocument());
  });

  it("checks again when a regeneration cancelled it, since a stopped one gives it back", async () => {
    jest.useFakeTimers();
    try {
      const replaced = view("cancelled", { outcome: "Replaced by a regenerated reply. Nothing was changed." });
      fetchMock.mockReturnValueOnce(reply(200, replaced)).mockReturnValueOnce(reply(200, view("pending")));
      const { unmount } = render(<CopilotActionCard id={id} />);
      await waitFor(() => expect(screen.getByText("Cancelled")).toBeInTheDocument());
      await jest.advanceTimersByTimeAsync(2000);
      await waitFor(() => expect(screen.getByRole("button", { name: "Acknowledge" })).toBeInTheDocument());
      unmount();

      // Another tab's regeneration can run for a minute before it gives the proposal back.
      const startedAt = Date.now();
      fetchMock.mockReset().mockImplementation(() => reply(200, Date.now() - startedAt < 61_000 ? structuredClone(replaced) : view("pending")));
      const late = render(<CopilotActionCard id={id} />);
      for (let i = 0; i < 40; i++) await act(() => jest.advanceTimersByTimeAsync(2000));
      expect(screen.getByRole("button", { name: "Acknowledge" })).toBeInTheDocument();
      late.unmount();

      // Really replaced: it stops asking after a few checks. Declined by the user: it never asks again.
      for (const [body, calls] of [[replaced, 7], [view("cancelled", { outcome: "Cancelled. Nothing was changed." }), 1]] as const) {
        fetchMock.mockReset().mockImplementation(() => reply(200, structuredClone(body)));
        const card = render(<CopilotActionCard id={id} />);
        for (let i = 0; i < 40; i++) await act(() => jest.advanceTimersByTimeAsync(2000));
        expect(fetchMock).toHaveBeenCalledTimes(calls);
        card.unmount();
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it("keeps checking an action that is still running until it settles", async () => {
    jest.useFakeTimers();
    try {
      const expiresAt = new Date(Date.now() + 600_000).toISOString();
      fetchMock
        .mockReturnValueOnce(reply(200, view("executing", { expiresAt })))
        .mockReturnValueOnce(reply(200, view("executing", { expiresAt })))
        .mockReturnValueOnce(reply(200, view("succeeded", { expiresAt, outcome: "Acknowledged." })));
      render(<CopilotActionCard id={id} />);
      await waitFor(() => expect(screen.getByText("Running")).toBeInTheDocument());
      await jest.advanceTimersByTimeAsync(3000);
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      // Let the second answer render, so its effect schedules the next check.
      await jest.advanceTimersByTimeAsync(10);
      await jest.advanceTimersByTimeAsync(3000);
      await waitFor(() => expect(screen.getByText("Acknowledged.")).toBeInTheDocument());
    } finally {
      jest.useRealTimers();
    }
  });
});
