import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import {
  archiveSreCopilotChat,
  getSreCopilotChatMessages,
  searchSreCopilotChats,
} from "@/actions/sre-ai";
import { SreAiConsole } from "./sre-ai-console";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: jest.fn() }),
}));

jest.mock("@/actions/sre-ai", () => ({
  archiveSreCopilotChat: jest.fn(),
  getSreCopilotChatMessages: jest.fn(),
  searchSreCopilotChats: jest.fn(),
}));

const mockToastError = jest.fn();
jest.mock("sonner", () => ({ toast: { error: (...a: unknown[]) => mockToastError(...a), success: jest.fn() } }));

jest.mock("@/components/sre/sre-assistant-ui-thread", () => ({
  SreAssistantUiThread: ({
    initialMessages,
    incidentId,
    onError,
    onReplyReplaced,
    onReplyKept,
    initialUseLiveConnectorTools,
    onUseLiveConnectorToolsChange,
  }: {
    initialMessages: Array<{ content: string }>;
    incidentId?: string | null;
    onError?: (message: string) => void;
    onReplyReplaced?: () => void;
    onReplyKept?: () => void;
    initialUseLiveConnectorTools?: boolean;
    onUseLiveConnectorToolsChange?: (enabled: boolean) => void;
  }) => (
    <div data-testid="chat-thread" data-incident={incidentId ?? ""}>
      {/* Uncontrolled, so it shows whether the thread was remounted. */}
      <input aria-label="Thread state" defaultValue="" />
      <button type="button" onClick={() => onReplyKept?.()}>Reply kept</button>
      <button type="button" onClick={() => onUseLiveConnectorToolsChange?.(false)}>Live sources off</button>
      <span>Live sources start {String(initialUseLiveConnectorTools)}</span>
      <button type="button" onClick={() => onError?.("Rate limited")}>Fail send</button>
      <button type="button" onClick={() => onReplyReplaced?.()}>Reply replaced</button>
      {initialMessages.map((message, index) => (
        <p key={`${message.content}-${index}`}>{message.content}</p>
      ))}
    </div>
  ),
}));

describe("SreAiConsole", () => {
  beforeEach(() => window.history.replaceState(null, "", "/copilot"));

  it("renders without a re-render loop when history failed to load", () => {
    const errors = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { rerender } = render(<SreAiConsole loadError="History unavailable" />);
      // The loop only starts once a second render hands the effect a fresh default array.
      rerender(<SreAiConsole loadError="History unavailable" />);
      expect(screen.getByTestId("chat-thread")).toBeInTheDocument();
      expect(errors).not.toHaveBeenCalledWith(
        expect.stringContaining("Maximum update depth"),
      );
    } finally {
      errors.mockRestore();
    }
  });

  it("shows the saved reply again after a regeneration that produced nothing", () => {
    render(
      <SreAiConsole
        initialHistories={[
          {
            conversationId: "c1",
            incidentId: null,
            title: "Chat",
            updatedAt: "2026-10-09",
            messages: [
              { id: "u1", role: "user", content: "Question", modelId: null },
              { id: "a1", role: "assistant", content: "Good answer", modelId: null },
            ],
          },
        ]}
      />,
    );
    fireEvent.change(screen.getByLabelText("Thread state"), { target: { value: "trimmed" } });
    fireEvent.click(screen.getByRole("button", { name: "Live sources off" }));
    fireEvent.click(screen.getByRole("button", { name: "Reply kept" }));
    expect(screen.getByLabelText("Thread state")).toHaveValue("");
    expect(screen.getByText("Good answer")).toBeInTheDocument();
    // The same chat keeps its Live sources choice; a new chat starts with it on.
    expect(screen.getByText("Live sources start false")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /New chat/ }));
    expect(screen.getByText("Live sources start true")).toBeInTheDocument();
  });

  it("reloads the saved history when the earlier reply is not in the client's copy", () => {
    const history = (messages: Array<{ id: string; role: "user" | "assistant"; content: string; modelId: null }>) => [
      { conversationId: "c1", incidentId: null, title: "Chat", updatedAt: "2026-10-09", messages },
    ];
    const question = { id: "u1", role: "user" as const, content: "Question", modelId: null };
    const refresh = jest.fn();
    const { rerender } = render(<SreAiConsole initialHistories={history([question])} onRequestHistoryRefresh={refresh} />);
    fireEvent.click(screen.getByRole("button", { name: "Reply kept" }));
    expect(refresh).toHaveBeenCalledTimes(1);
    rerender(<SreAiConsole initialHistories={history([question, { id: "a1", role: "assistant", content: "Saved reply", modelId: null }])} onRequestHistoryRefresh={refresh} />);
    expect(screen.getByText("Saved reply")).toBeInTheDocument();
  });

  it("keeps New chat incident-scoped and preserves that scope in history", () => {
    window.history.replaceState(null, "", "/copilot?incident=incident-1");
    render(
      <SreAiConsole
        initialIncidentId="incident-1"
        initialHistories={[
          {
            conversationId: "general",
            incidentId: null,
            title: "General question",
            updatedAt: "2026-10-09",
            messages: [],
          },
          {
            conversationId: "incident-chat",
            incidentId: "incident-1",
            title: "Incident question",
            updatedAt: "2026-10-09",
            messages: [],
          },
        ]}
      />,
    );
    expect(screen.getByTestId("chat-thread")).toHaveAttribute(
      "data-incident",
      "incident-1",
    );
    expect(
      screen.getByRole("link", { name: "Back to incident" }),
    ).toHaveAttribute("href", "/incidents/incident-1");
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    expect(window.location.search).toBe("?incident=incident-1");
    expect(screen.getByTestId("chat-thread")).toHaveAttribute(
      "data-incident",
      "incident-1",
    );
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    fireEvent.click(screen.getByText("Incident question"));
    expect(window.location.search).toBe("?incident=incident-1");
    expect(screen.getByTestId("chat-thread")).toHaveAttribute(
      "data-incident",
      "incident-1",
    );
  });

  it("switches history scope without bypassing Next.js router synchronization", () => {
    window.history.replaceState({ __NA: true }, "", "/copilot");
    const replaceState = jest.spyOn(window.history, "replaceState");
    render(
      <SreAiConsole
        initialHistories={[
          {
            conversationId: "general",
            incidentId: null,
            title: "General chat",
            updatedAt: "2026-10-09",
            messages: [],
          },
          {
            conversationId: "incident-chat",
            incidentId: "incident-1",
            title: "Incident chat",
            updatedAt: "2026-10-09",
            messages: [
              {
                id: "m1",
                role: "assistant",
                content: "Selected incident answer",
                modelId: "test-model",
              },
            ],
          },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    fireEvent.click(screen.getByText("Incident chat"));
    expect(replaceState).toHaveBeenLastCalledWith(
      null,
      "",
      "/copilot?incident=incident-1",
    );
    expect(screen.getByText("Selected incident answer")).toBeInTheDocument();
    expect(screen.getByTestId("chat-thread")).toHaveAttribute(
      "data-incident",
      "incident-1",
    );
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    fireEvent.click(screen.getByText("General chat"));
    expect(replaceState).toHaveBeenLastCalledWith(null, "", "/copilot");
    expect(screen.getByTestId("chat-thread")).toHaveAttribute(
      "data-incident",
      "",
    );
    replaceState.mockRestore();
  });

  it("opens general chat from the sidebar even when an incident chat is newest", () => {
    render(
      <SreAiConsole
        initialHistories={[
          {
            conversationId: "incident-chat",
            incidentId: "incident-1",
            title: "Incident",
            updatedAt: "2026-10-09",
            messages: [],
          },
          {
            conversationId: "general",
            incidentId: null,
            title: "General",
            updatedAt: "2026-10-08",
            messages: [],
          },
        ]}
      />,
    );
    expect(screen.getByTestId("chat-thread")).toHaveAttribute(
      "data-incident",
      "",
    );
  });

  it("renders chat history and switches conversations", async () => {
    jest.mocked(searchSreCopilotChats).mockResolvedValue({
      success: true,
      histories: [
        {
          conversationId: "018f0000-0000-7000-8000-000000000002",
          incidentId: null,
          title: "Search incident",
          updatedAt: "2026-06-24T11:00:00.000Z",
          messages: [{ id: "m2", role: "assistant", content: "Check search index health.", modelId: "test-model" }],
        },
      ],
    });
    render(
      <SreAiConsole
        initialHistories={[
          {
            conversationId: "018f0000-0000-7000-8000-000000000001",
            incidentId: null,
            title: "Checkout investigation",
            updatedAt: "2026-06-24T10:00:00.000Z",
            messages: [
              {
                id: "m1",
                role: "assistant",
                content: "Check database pool saturation.",
                modelId: "test-model",
              },
            ],
          },
          {
            conversationId: "018f0000-0000-7000-8000-000000000002",
            incidentId: null,
            title: "Search incident",
            updatedAt: "2026-06-24T11:00:00.000Z",
            messages: [
              {
                id: "m2",
                role: "assistant",
                content: "Check search index health.",
                modelId: "test-model",
              },
            ],
          },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(screen.getByText("Checkout investigation")).toBeInTheDocument();
    expect(screen.getAllByText("Jun 24").length).toBeGreaterThan(0);
    expect(
      screen.getByText("Check database pool saturation."),
    ).toBeInTheDocument();

    fireEvent.change(screen.getByRole("textbox", { name: "Search history" }), {
      target: { value: "search index" },
    });
    // Message text is searched on the server, so the match arrives asynchronously.
    await waitFor(() =>
      expect(searchSreCopilotChats).toHaveBeenCalledWith({ query: "search index" }),
    );
    fireEvent.click(await screen.findByText("Search incident"));

    expect(screen.getByText("Check search index health.")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    expect(
      screen.queryByText("Check search index health."),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Archive chat" }),
    ).not.toBeInTheDocument();
  });

  it("shows a thread error once, in the alert, without also toasting it", () => {
    mockToastError.mockClear();
    render(<SreAiConsole />);
    fireEvent.click(screen.getByRole("button", { name: "Fail send" }));
    expect(screen.getByText("Rate limited")).toBeInTheDocument();
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it("formats history dates in the viewer's time zone, not pinned to UTC", () => {
    const spy = jest.spyOn(Intl, "DateTimeFormat");
    render(
      <SreAiConsole
        initialHistories={[{ conversationId: "c1", incidentId: null, title: "Dated", updatedAt: "2026-06-24T23:30:00Z", messages: [] }]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(spy.mock.calls.some(([, options]) => (options as { timeZone?: string } | undefined)?.timeZone === "UTC")).toBe(false);
    spy.mockRestore();
  });

  it("shows unavailable date copy for invalid history timestamps", () => {
    render(
      <SreAiConsole
        initialHistories={[
          {
            conversationId: "018f0000-0000-7000-8000-000000000001",
            incidentId: null,
            title: "Invalid date session",
            updatedAt: "not-a-date",
            messages: [
              {
                id: "m1",
                role: "assistant",
                content: "Check service health.",
                modelId: "test-model",
              },
            ],
          },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(screen.getByText("Date unavailable")).toBeInTheDocument();
  });

  describe("server search and earlier messages", () => {
    const history = (overrides: Record<string, unknown> = {}) => ({
      conversationId: "018f0000-0000-7000-8000-000000000001",
      incidentId: null,
      title: "Checkout investigation",
      updatedAt: "2026-06-24T10:00:00.000Z",
      messages: [{ id: "m5", role: "user" as const, content: "newest question", modelId: null }],
      ...overrides,
    });

    beforeEach(() => {
      jest.mocked(searchSreCopilotChats).mockReset();
      jest.mocked(getSreCopilotChatMessages).mockReset();
    });

    it("matches titles locally until the server search answers, and shows its answer", async () => {
      let resolveSearch: (value: Awaited<ReturnType<typeof searchSreCopilotChats>>) => void = () => undefined;
      jest.mocked(searchSreCopilotChats).mockReturnValue(new Promise((resolve) => { resolveSearch = resolve; }));
      render(<SreAiConsole initialHistories={[history(), history({ conversationId: "c2", title: "Other" })]} />);
      fireEvent.click(screen.getByRole("button", { name: "History" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Search history" }), { target: { value: "checkout" } });

      expect(screen.queryByText("Other")).not.toBeInTheDocument();
      await waitFor(() => expect(searchSreCopilotChats).toHaveBeenCalledWith({ query: "checkout" }));
      resolveSearch({ success: true, histories: [history({ conversationId: "c3", title: "Found in a message" })] });
      expect(await screen.findByText("Found in a message")).toBeInTheDocument();
      expect(screen.queryByText("Checkout investigation")).not.toBeInTheDocument();
    });

    it("keeps the title matches when the server search fails and never searches an empty query", async () => {
      jest.mocked(searchSreCopilotChats).mockRejectedValue(new Error("down"));
      render(<SreAiConsole initialHistories={[history()]} />);
      fireEvent.click(screen.getByRole("button", { name: "History" }));
      const box = screen.getByRole("textbox", { name: "Search history" });
      fireEvent.change(box, { target: { value: "   " } });
      fireEvent.change(box, { target: { value: "checkout" } });
      await waitFor(() => expect(searchSreCopilotChats).toHaveBeenCalledTimes(1));
      expect(screen.getAllByText("Checkout investigation").length).toBeGreaterThan(0);
    });

    it("hides Load earlier messages when the chat has no older messages", () => {
      render(<SreAiConsole initialHistories={[history()]} />);
      expect(screen.queryByRole("button", { name: "Load earlier messages" })).not.toBeInTheDocument();
    });

    it("pages older messages in front of the loaded ones, using the oldest id as the cursor", async () => {
      jest.mocked(getSreCopilotChatMessages)
        .mockResolvedValueOnce({ success: true, hasEarlier: true, cursor: "m2", messages: [{ id: "m3", role: "user", content: "older question", modelId: null }] })
        .mockResolvedValueOnce({ success: true, hasEarlier: false, cursor: "m1", messages: [{ id: "m1", role: "user", content: "oldest question", modelId: null }] });
      render(<SreAiConsole initialHistories={[history({ hasEarlier: true })]} />);

      fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
      expect(await screen.findByText("older question")).toBeInTheDocument();
      expect(getSreCopilotChatMessages).toHaveBeenLastCalledWith({ conversationId: "018f0000-0000-7000-8000-000000000001", before: "m5" });
      expect(screen.getByText("newest question")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
      expect(await screen.findByText("oldest question")).toBeInTheDocument();
      expect(getSreCopilotChatMessages).toHaveBeenLastCalledWith({ conversationId: "018f0000-0000-7000-8000-000000000001", before: "m2" });
      await waitFor(() => expect(screen.queryByRole("button", { name: "Load earlier messages" })).not.toBeInTheDocument());
    });

    it("keeps the loaded messages and toasts when loading earlier messages fails", async () => {
      mockToastError.mockClear();
      jest.mocked(getSreCopilotChatMessages).mockResolvedValue({ success: false, error: "Failed to load earlier messages", messages: [] });
      render(<SreAiConsole initialHistories={[history({ hasEarlier: true })]} />);
      fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
      await waitFor(() => expect(mockToastError).toHaveBeenCalledWith("Failed to load earlier messages"));
      expect(screen.getByText("newest question")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Load earlier messages" })).toBeEnabled();
    });

    it("drops an earlier page that arrives after the user switched chats", async () => {
      let resolvePage: (value: Awaited<ReturnType<typeof getSreCopilotChatMessages>>) => void = () => undefined;
      jest.mocked(getSreCopilotChatMessages).mockReturnValue(new Promise((resolve) => { resolvePage = resolve; }));
      render(<SreAiConsole initialHistories={[history({ hasEarlier: true })]} />);
      fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
      fireEvent.click(screen.getByRole("button", { name: "New chat" }));
      resolvePage({ success: true, hasEarlier: false, cursor: "m3", messages: [{ id: "m3", role: "user", content: "stale page", modelId: null }] });
      await waitFor(() => expect(getSreCopilotChatMessages).toHaveBeenCalled());
      await Promise.resolve();
      expect(screen.queryByText("stale page")).not.toBeInTheDocument();
    });
  });

  it("archives the current chat and removes it from searchable history", async () => {
    jest.mocked(archiveSreCopilotChat).mockResolvedValue({ success: true });
    render(
      <SreAiConsole
        initialHistories={[
          {
            conversationId: "chat-1",
            incidentId: null,
            title: "Saved chat",
            updatedAt: "2026-06-24T10:00:00Z",
            messages: [],
          },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Archive chat" }));
    // Archiving asks first and does nothing until confirmed.
    expect(archiveSreCopilotChat).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Archive" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Archive chat" }),
      ).not.toBeInTheDocument(),
    );
    expect(archiveSreCopilotChat).toHaveBeenCalledWith({
      conversationId: "chat-1",
    });
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(screen.queryByText("Saved chat")).not.toBeInTheDocument();
    expect(
      screen.getByText("Saved Copilot chats will appear here."),
    ).toBeInTheDocument();
  });

  it("keeps the incident link in the footer below the chat", () => {
    render(<SreAiConsole />);
    const link = screen.getByRole("link", {
      name: "Open an incident to ask about its evidence",
    });
    expect(link).toHaveAttribute("href", "/incidents");
    expect(link.closest("footer")).toBeInTheDocument();
    expect(link.closest("header")).toBeNull();
  });

  it("exposes saved chat history from one header control on all screen sizes", () => {
    render(<SreAiConsole />);

    expect(screen.getByRole("button", { name: "History" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("refreshes once per sheet open and shows a chat abandoned mid-stream", () => {
    const onRequestHistoryRefresh = jest.fn();
    const { rerender } = render(
      <SreAiConsole
        initialHistories={[
          {
            conversationId: "saved-chat",
            incidentId: null,
            title: "Saved chat",
            updatedAt: "2026-10-09",
            messages: [],
          },
        ]}
        onRequestHistoryRefresh={onRequestHistoryRefresh}
      />,
    );

    expect(onRequestHistoryRefresh).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(onRequestHistoryRefresh).toHaveBeenCalledTimes(1);
    // Keeping the sheet open must not keep refetching.
    expect(onRequestHistoryRefresh).toHaveBeenCalledTimes(1);

    rerender(
      <SreAiConsole
        initialHistories={[
          {
            conversationId: "abandoned-chat",
            incidentId: null,
            title: "Question abandoned mid-stream",
            updatedAt: "2026-10-10",
            messages: [],
          },
          {
            conversationId: "saved-chat",
            incidentId: null,
            title: "Saved chat",
            updatedAt: "2026-10-09",
            messages: [],
          },
        ]}
        onRequestHistoryRefresh={onRequestHistoryRefresh}
      />,
    );

    expect(screen.getAllByText("Question abandoned mid-stream")).toHaveLength(1);
    expect(screen.getAllByText("Saved chat")).toHaveLength(1);

    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(onRequestHistoryRefresh).toHaveBeenCalledTimes(2);
  });

  it("reloads the chat's saved replies after another tab replaced the reply it names", () => {
    const history = (messages: string[]) => [
      {
        conversationId: "chat-1",
        incidentId: null,
        title: "Q",
        updatedAt: "2026-10-09",
        messages: messages.map((content, i) => ({ id: `m${i}`, role: (i % 2 ? "assistant" : "user") as "user" | "assistant", content, modelId: null })),
      },
    ];
    const refresh = jest.fn();
    const { rerender } = render(<SreAiConsole initialHistories={history(["q", "unsaved reply"])} onRequestHistoryRefresh={refresh} />);
    fireEvent.click(screen.getByRole("button", { name: "Reply replaced" }));
    expect(refresh).toHaveBeenCalledTimes(1);
    rerender(<SreAiConsole initialHistories={history(["q", "saved reply from the other tab"])} onRequestHistoryRefresh={refresh} />);
    expect(screen.getByText("saved reply from the other tab")).toBeInTheDocument();
    expect(screen.queryByText("unsaved reply")).not.toBeInTheDocument();
  });

  it("drops a pending reload when the user leaves that chat before the refresh lands", () => {
    const history = [
      {
        conversationId: "chat-1",
        incidentId: null,
        title: "Q",
        updatedAt: "2026-10-09",
        messages: [{ id: "m0", role: "user" as const, content: "first chat question", modelId: null }],
      },
    ];
    const refresh = jest.fn();
    const { rerender } = render(<SreAiConsole initialHistories={history} onRequestHistoryRefresh={refresh} />);
    fireEvent.click(screen.getByRole("button", { name: "Reply replaced" }));
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    rerender(<SreAiConsole initialHistories={[...history]} onRequestHistoryRefresh={refresh} />);
    expect(screen.queryByText("first chat question")).not.toBeInTheDocument();
  });

  it("drops a pending reload when the user opens another saved chat before the refresh lands", () => {
    const histories = (aReply: string) => [
      {
        conversationId: "chat-a",
        incidentId: null,
        title: "Chat A",
        updatedAt: "2026-10-09",
        messages: [{ id: "a0", role: "assistant" as const, content: aReply, modelId: null }],
      },
      {
        conversationId: "chat-b",
        incidentId: null,
        title: "Chat B",
        updatedAt: "2026-10-08",
        messages: [{ id: "b0", role: "assistant" as const, content: "chat B reply", modelId: null }],
      },
    ];
    const refresh = jest.fn();
    const { rerender } = render(<SreAiConsole initialHistories={histories("chat A reply")} onRequestHistoryRefresh={refresh} />);
    fireEvent.click(screen.getByRole("button", { name: "Reply replaced" }));
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    fireEvent.click(screen.getByText("Chat B"));
    rerender(<SreAiConsole initialHistories={histories("chat A saved reply")} onRequestHistoryRefresh={refresh} />);
    const thread = screen.getByTestId("chat-thread");
    expect(thread).toHaveTextContent("chat B reply");
    expect(thread).not.toHaveTextContent("chat A");
  });
});
