import { fireEvent, render, screen } from "@testing-library/react";

import {
  formatCopilotError,
  getQuickRepliesForAssistantText,
} from "./sre-generative-ui";
import { CopilotChatHelp } from "./sre-copilot-chat-help";
import { INCIDENT_STARTERS, SreAssistantUiThread, emptyCopilotReplyError, historyMessagesToUiMessages, InterruptedNotice, isReplyReplacedError, thinkingLabel, ToolActivityLine, uiMessagesToHistoryMessages } from "./sre-assistant-ui-thread";
import { AssistantChatTransport, useChatRuntime } from "@assistant-ui/react-ai-sdk";
import { useProjectContext } from "@/hooks/use-project-context";

jest.mock("@assistant-ui/react", () => ({
  AssistantRuntimeProvider: () => null,
}));

jest.mock("@assistant-ui/react-ai-sdk", () => ({
  AssistantChatTransport: jest.fn(),
  useChatRuntime: jest.fn(() => ({})),
}));

jest.mock("@/hooks/use-project-context", () => ({
  useOpenedProjectId: () => "p-opened",
  useProjectContext: jest.fn(),
}));

describe("Incident Copilot live sources", () => {
  it.each([
    { role: "project_admin", incidentId: "incident", enabled: true },
    { role: "project_editor", incidentId: "incident", enabled: false },
    { role: "project_admin", incidentId: null, enabled: true },
  ])(
    "defaults live access according to role in all chats (%j)",
    ({ role, incidentId, enabled }) => {
      jest.mocked(useProjectContext).mockReturnValue({
        currentProject: { userRole: role },
      } as ReturnType<typeof useProjectContext>);

      render(
        <SreAssistantUiThread
          conversationId={null}
          incidentId={incidentId}
          initialMessages={[]}
          onConversationResolved={jest.fn()}
          onClearError={jest.fn()}
          onError={jest.fn()}
        />,
      );

      expect(AssistantChatTransport).toHaveBeenLastCalledWith(
        expect.objectContaining({
          // The chat answers about the project it was opened in, whatever another tab switched to.
          headers: { "x-supercheck-project-id": "p-opened" },
          body: expect.objectContaining({
            incidentId,
            useLiveConnectorTools: enabled,
          }),
        }),
      );
    },
  );
});

describe("incident suggested prompts", () => {
  it("offers the three incident questions", () => {
    expect(INCIDENT_STARTERS.map((starter) => starter.label)).toEqual([
      "What changed before this started?",
      "Have we seen this before?",
      "What should I check next?",
    ]);
    expect(INCIDENT_STARTERS[0].prompt).toMatch(/cite the evidence/i);
  });
});

describe("CopilotChatHelp", () => {
  it("explains useful questions, evidence boundaries, live sources, and read-only safety", () => {
    render(<CopilotChatHelp />);

    fireEvent.click(
      screen.getByRole("button", { name: "Open Copilot chat help" }),
    );

    expect(
      screen.getByRole("heading", { name: "Using Copilot chat" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Good questions to ask")).toBeInTheDocument();
    expect(screen.getByText("What Copilot can use")).toBeInTheDocument();
    expect(screen.getByText("Where answers come from")).toBeInTheDocument();
    expect(
      screen.getByText(/saved evidence from that incident/i),
    ).toBeInTheDocument();
    expect(screen.getByText("Asks before any change")).toBeInTheDocument();
    expect(screen.getByText("Live sources")).toBeInTheDocument();
    expect(
      screen.getByText(
        /nothing changes until you confirm it/i,
      ),
    ).toBeInTheDocument();
  });
});

describe("getQuickRepliesForAssistantText", () => {
  it("suggests read-only recovery prompts after failures", () => {
    const replies = getQuickRepliesForAssistantText(
      "Connector check failed with a timeout while collecting evidence.",
    );

    expect(replies.map((reply) => reply.label)).toEqual([
      "Retry read-only check",
      "Try without integrations",
      "Show evidence",
    ]);
    expect(
      replies.every((reply) => !/delete|restart|patch/i.test(reply.prompt)),
    ).toBe(true);
    expect(
      replies.find((reply) => reply.label === "Try without integrations"),
    ).toEqual(expect.objectContaining({ disableLiveConnectors: true }));
  });

  it("suggests chart rendering only when metric answers contain a numeric series", () => {
    const replies = getQuickRepliesForAssistantText(
      "Checkout p95 latency was 240 ms at 10:00 and 310 ms at 10:05.",
    );

    expect(replies).toContainEqual(
      expect.objectContaining({ label: "Render chart", intent: "chart" }),
    );
  });

  it("does not add generic follow-ups or chart actions without evidence values", () => {
    const replies = getQuickRepliesForAssistantText(
      "No supporting evidence is available for checkout-api latency or error rate.",
    );

    expect(replies).toEqual([]);
  });

  it("does not mistake numbered diagnostic steps for a numeric metric series", () => {
    const replies = getQuickRepliesForAssistantText(
      [
        "I currently have no evidence regarding the health of checkout-api.",
        "1. **Recent Logs**: Look for errors and warnings.",
        "2. **Service Metrics**: Inspect response time and error rates.",
        "3. **Health Checks**: Verify whether health checks are passing.",
      ].join("\n"),
    );

    expect(replies).not.toContainEqual(
      expect.objectContaining({ label: "Render chart" }),
    );
  });

  it("does not offer a retry when the answer reports failed runs or down monitors", () => {
    const labels = getQuickRepliesForAssistantText(
      "3 runs failed in the last 24 hours and the checkout monitor is unavailable.",
    ).map((reply) => reply.label);
    expect(labels).not.toContain("Retry read-only check");
    expect(labels).not.toContain("Try without integrations");
  });

  it.each([
    "Copilot could not complete the read-only check. No failed integration result was treated as evidence.",
    "The Grafana search timed out.",
    "Loki is unavailable right now.",
    "The Datadog query failed with a 502.",
    "The check could not run.",
    "The lookup is not available.",
    "Evidence search blocked.",
    "The evidence tool is unavailable.",
    "**Connector check** failed with a timeout.",
    "The integration query failed.",
  ])("offers a retry when Copilot's own lookup failed: %s", (text) => {
    expect(getQuickRepliesForAssistantText(text).map((reply) => reply.label)).toContain("Retry read-only check");
  });

  it.each([
    "The health check failed at 10:02.",
    "The Stripe integration failed during checkout.",
    "Monitor request error rate is 4%.",
    "The query returned 4 failed runs in the last 24h.",
    "The Datadog query shows an error rate of 4%.",
  ])("does not offer a retry for a reported result: %s", (text) => {
    expect(getQuickRepliesForAssistantText(text).map((reply) => reply.label)).not.toContain("Retry read-only check");
  });

  it("does not offer a chart for incident numbers", () => {
    expect(getQuickRepliesForAssistantText("Acknowledging #1 (Checkout API latency above 2s) is waiting for you. #1")).toEqual([]);
    expect(getQuickRepliesForAssistantText("Acknowledging INC-1 (Checkout API latency above 2s) is waiting for you. INC-1")).toEqual([]);
  });

  it("offers no evidence follow-ups for an answer that only mentions incidents", () => {
    expect(getQuickRepliesForAssistantText("No open incidents were found. There are no jobs in the project.")).toEqual([]);
  });

  it("offers connector recovery and evidence follow-ups in general chats too", () => {
    expect(
      getQuickRepliesForAssistantText("Connector check failed with a timeout."),
    ).toContainEqual(
      expect.objectContaining({
        label: "Try without integrations",
        disableLiveConnectors: true,
      }),
    );
    expect(
      getQuickRepliesForAssistantText(
        "The leading hypothesis needs verification against evidence.",
      ),
    ).toContainEqual(expect.objectContaining({ label: "Check hypothesis" }));
    expect(
      getQuickRepliesForAssistantText(
        "Checkout p95 latency was 240 ms at 10:00 and 310 ms at 10:05.",
      ),
    ).toEqual([expect.objectContaining({ label: "Render chart" })]);
  });

  it("marks check replies so the UI can distinguish read-only checks", () => {
    const replies = getQuickRepliesForAssistantText(
      "The leading hypothesis needs verification against evidence.",
    );

    expect(replies).toContainEqual(
      expect.objectContaining({
        label: "Check hypothesis",
        intent: "check",
      }),
    );
  });
});

describe("SRE assistant-ui prompt helpers", () => {
  it("formats JSON API errors as readable UI messages", () => {
    expect(
      formatCopilotError(new Error("JSON parsing failed: Text: {not json\nError message: x")),
    ).toBe("Copilot sent an answer that could not be read. Try again.");
    expect(
      formatCopilotError(new Error('{"error":"Invalid Copilot chat request"}')),
    ).toBe("Invalid Copilot chat request");
  });
});

describe("historyMessagesToUiMessages", () => {
  it("adds a short notice to an interrupted reply only", () => {
    const [done, cut] = historyMessagesToUiMessages([
      { id: "a", role: "assistant", content: "Finished", modelId: null },
      { id: "b", role: "assistant", content: "Partial", modelId: null, interrupted: true },
    ]);
    expect(done.parts).toEqual([{ type: "text", text: "Finished" }]);
    expect(cut.parts).toEqual([{ type: "text", text: "Partial\n\nReply was interrupted." }]);
  });
});

const prepare = (initialMessages: React.ComponentProps<typeof SreAssistantUiThread>["initialMessages"]) => {
  jest.mocked(useProjectContext).mockReturnValue({
    currentProject: { userRole: "project_admin" },
  } as ReturnType<typeof useProjectContext>);
  const onConversationResolved = jest.fn();
  const onReplyKept = jest.fn();
  render(
    <SreAssistantUiThread
      conversationId="c1"
      incidentId={null}
      initialMessages={initialMessages}
      onConversationResolved={onConversationResolved}
      onReplyKept={onReplyKept}
      onClearError={jest.fn()}
      onError={jest.fn()}
    />,
  );
  const init = jest.mocked(AssistantChatTransport).mock.lastCall![0] as unknown as {
    prepareSendMessagesRequest: (o: Record<string, unknown>) => { body: Record<string, unknown> };
  };
  const runtimeOptions = jest.mocked(useChatRuntime).mock.lastCall![0] as unknown as {
    onFinish: (e: unknown) => void;
  };
  const request = (trigger: string, messageId?: string) =>
    init.prepareSendMessagesRequest({
      id: "c1",
      messages: [],
      trigger,
      messageId,
      body: { conversationId: "c1", system: "s" },
      requestMetadata: undefined,
    }).body;
  return { request, runtimeOptions, onConversationResolved, onReplyKept };
};

describe("regenerate request", () => {
  it("sends the id of the last reply after a reload, with the rest of the body unchanged", () => {
    const { request } = prepare([
      { id: "u1", role: "user", content: "q", modelId: null },
      { id: "a1", role: "assistant", content: "a", modelId: null },
    ]);
    expect(request("regenerate-message")).toEqual(
      expect.objectContaining({ trigger: "regenerate-message", messageId: "a1", conversationId: "c1", system: "s" }),
    );
    expect(request("submit-message").messageId).toBeUndefined();
  });

  it("follows the newest streamed reply and prefers an id the SDK provides", () => {
    const { request, runtimeOptions } = prepare([]);
    runtimeOptions.onFinish({ message: { id: "a9", role: "assistant", parts: [{ type: "text", text: "x" }] }, messages: [] });
    expect(request("regenerate-message").messageId).toBe("a9");
    expect(request("regenerate-message", "a3").messageId).toBe("a3");
  });

  it("keeps naming the original reply after a regeneration stopped before any text", () => {
    const { request, runtimeOptions } = prepare([
      { id: "u1", role: "user", content: "q", modelId: null },
      { id: "a1", role: "assistant", content: "a", modelId: null },
    ]);
    request("regenerate-message");
    runtimeOptions.onFinish({ message: { id: "a2", role: "assistant", parts: [] }, messages: [], isAbort: true });
    expect(request("regenerate-message").messageId).toBe("a1");
    // Failed, reported as an error only by the finish reason, or simply empty: not stored either.
    for (const end of [{ isError: true }, { finishReason: "error" }, { finishReason: "stop" }]) {
      runtimeOptions.onFinish({ message: { id: "a2", role: "assistant", parts: [] }, messages: [], isAbort: false, isError: false, ...end });
      expect(request("regenerate-message").messageId).toBe("a1");
    }
    // A stopped regeneration that produced text is stored and replaces a1.
    runtimeOptions.onFinish({ message: { id: "a3", role: "assistant", parts: [{ type: "text", text: "par" }] }, messages: [], isAbort: true });
    expect(request("regenerate-message").messageId).toBe("a3");
    // A new message stopped before any text is stored as a stub under its own id.
    request("submit-message");
    runtimeOptions.onFinish({ message: { id: "a4", role: "assistant", parts: [] }, messages: [], isAbort: true });
    expect(request("regenerate-message").messageId).toBe("a4");
    // A limit reached before any text stores its explanation under the new id.
    runtimeOptions.onFinish({ message: { id: "a5", role: "assistant", parts: [] }, messages: [], isAbort: false, isError: false, finishReason: "tool-calls" });
    expect(request("regenerate-message").messageId).toBe("a5");
  });
});

it("starts from the chat's Live sources choice", () => {
  jest.mocked(useProjectContext).mockReturnValue({ currentProject: { userRole: "project_admin" } } as ReturnType<typeof useProjectContext>);
  const body = (initial?: boolean) => {
    render(
      <SreAssistantUiThread conversationId="c1" initialMessages={[]} initialUseLiveConnectorTools={initial}
        onConversationResolved={jest.fn()} onClearError={jest.fn()} onError={jest.fn()} />,
    );
    return (jest.mocked(AssistantChatTransport).mock.lastCall![0] as unknown as { body: Record<string, unknown> }).body;
  };
  expect(body(false)).toMatchObject({ useLiveConnectorTools: false });
  expect(body()).toMatchObject({ useLiveConnectorTools: true });
});

describe("a regeneration that produced nothing", () => {
  it("asks for the earlier reply back and leaves the cached transcript alone", () => {
    const { request, runtimeOptions, onConversationResolved, onReplyKept } = prepare([
      { id: "u1", role: "user", content: "q", modelId: null },
      { id: "a1", role: "assistant", content: "a", modelId: null },
    ]);
    const user = { id: "u1", role: "user", parts: [{ type: "text", text: "q" }] };
    const reply = (text: string) => ({ id: "a2", role: "assistant", metadata: { conversationId: "c1" }, parts: text ? [{ type: "text", text }] : [] });
    const finish = (text: string) =>
      runtimeOptions.onFinish({ message: reply(text), messages: [user, reply(text)], isAbort: false, isError: false, finishReason: "stop" });

    request("regenerate-message");
    finish("");
    expect(onReplyKept).toHaveBeenCalledTimes(1);
    expect(onConversationResolved).not.toHaveBeenCalled();

    request("regenerate-message");
    finish("better");
    expect(onReplyKept).toHaveBeenCalledTimes(1);
    expect(onConversationResolved).toHaveBeenCalledTimes(1);
  });
});

describe("InterruptedNotice", () => {
  it("shows only for a cancelled reply", () => {
    const { rerender } = render(<InterruptedNotice status={{ type: "incomplete", reason: "cancelled" }} />);
    expect(screen.getByText("Reply was interrupted.")).toBeInTheDocument();
    rerender(<InterruptedNotice status={{ type: "incomplete", reason: "error" }} />);
    expect(screen.queryByText("Reply was interrupted.")).not.toBeInTheDocument();
    rerender(<InterruptedNotice status={{ type: "complete" }} />);
    expect(screen.queryByText("Reply was interrupted.")).not.toBeInTheDocument();
  });

  it("says when a live answer ran out of length", () => {
    render(<InterruptedNotice status={{ type: "complete" }} lengthLimited />);
    expect(screen.getByText(/reached its length limit/)).toBeInTheDocument();
  });

  it("shows when the server flagged the reply as interrupted", () => {
    render(<InterruptedNotice status={{ type: "complete" }} interrupted />);
    expect(screen.getByText("Reply was interrupted.")).toBeInTheDocument();
  });
});

describe("isReplyReplacedError", () => {
  it("recognises only the route's reply_replaced code", () => {
    expect(isReplyReplacedError(new Error(JSON.stringify({ error: "x", code: "reply_replaced" })))).toBe(true);
    expect(isReplyReplacedError(new Error(JSON.stringify({ error: "Copilot message to regenerate was not found" })))).toBe(false);
    expect(isReplyReplacedError(new Error("network down"))).toBe(false);
  });
});

describe("ToolActivityLine", () => {
  it("shows one summary line that expands to a row per lookup, with plain status words", () => {
    render(<ToolActivityLine rows={[
      { label: "Runs", detail: "failed · since 2026-12-03 05:00", status: "done", count: 3 },
      { label: "Status pages", status: "forbidden" },
    ]} />);
    const toggle = screen.getByRole("button", { name: "Looked up runs, status pages · 1 could not be read" });
    expect(screen.queryByRole("list", { name: "Lookups for this answer" })).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByText("3 found")).toBeInTheDocument();
    expect(screen.getByText("failed · since 2026-12-03 05:00")).toBeInTheDocument();
    expect(screen.getByText("Your role can't view this")).toBeInTheDocument();
  });

  it("renders nothing without lookups", () => {
    const { container } = render(<ToolActivityLine rows={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("thinkingLabel", () => {
  it("names the running lookup, and goes quiet once answer text streams", () => {
    expect(thinkingLabel([{ role: "user", content: [] }])).toBe("Reading your question…");
    expect(thinkingLabel([{ role: "assistant", content: [{ type: "tool-call", toolName: "list_runs", args: {} }] }])).toBe("Looking up runs…");
    // The lookup is done but no text yet: the status still names it instead of going generic.
    expect(thinkingLabel([{ role: "assistant", content: [{ type: "tool-call", toolName: "list_runs", args: {}, result: {} }] }])).toBe("Reading runs…");
    expect(
      thinkingLabel([{ role: "assistant", content: [{ type: "tool-call", toolName: "list_monitors", args: {} }, { type: "tool-call", toolName: "list_runs", args: {}, result: {} }] }]),
    ).toBe("Looking up monitors…");
    expect(thinkingLabel([{ role: "assistant", content: [] }])).toBe("Preparing the answer…");
    expect(thinkingLabel([{ role: "assistant", content: [{ type: "text", text: "Three runs" }] }])).toBe("");
  });
});

describe("activity in history", () => {
  it("keeps saved lookups through reload and back", () => {
    const activity = [{ label: "Runs", status: "done" as const, count: 2 }];
    const [ui] = historyMessagesToUiMessages([{ id: "a", role: "assistant", content: "Two runs", modelId: null, activity }]);
    expect(ui.metadata).toEqual(expect.objectContaining({ activity }));
    expect(uiMessagesToHistoryMessages([ui])[0]).toEqual(expect.objectContaining({ activity }));
  });
});

describe("a reply with only an action card", () => {
  it("stays in the client history with its card, under the text the server saved for it", () => {
    const actionId = "0190e2a4-0000-7000-8000-000000000001";
    const history = uiMessagesToHistoryMessages([
      { id: "u1", role: "user", parts: [{ type: "text", text: "Acknowledge it" }] },
      { id: "a1", role: "assistant", parts: [{ type: "tool-propose_acknowledge_incident", toolCallId: "c1", state: "output-available", input: {}, output: { actionId } }] },
      { id: "a2", role: "assistant", parts: [] },
    ] as never);
    expect(history.map((message) => message.id)).toEqual(["u1", "a1"]);
    expect(history[1]).toEqual(expect.objectContaining({ actions: [actionId], content: "Review the proposed change below. Nothing changes until you confirm it." }));
  });
});

describe("emptyCopilotReplyError", () => {
  const base = { hasText: false, isAbort: false, isError: false, isDisconnect: false };
  it("says nothing when the reply has text, was stopped, or already showed its own error", () => {
    expect(emptyCopilotReplyError({ ...base, hasText: true })).toBeNull();
    expect(emptyCopilotReplyError({ ...base, isAbort: true })).toBeNull();
    expect(emptyCopilotReplyError({ ...base, isError: true })).toBeNull();
  });
  it("names a lost connection instead of blaming a connector", () => {
    expect(emptyCopilotReplyError({ ...base, isError: true, isDisconnect: true })).toMatch(/connection to Copilot was lost before it answered/);
    expect(emptyCopilotReplyError({ ...base, hasText: true, isError: true, isDisconnect: true })).toMatch(/this answer is not complete/);
    expect(emptyCopilotReplyError({ ...base, hasText: true, isError: true, isDisconnect: true, finished: true })).toBeNull();
  });
  it("keeps the read-only check message for a reply that came back empty", () => {
    expect(emptyCopilotReplyError(base)).toMatch(/could not complete the read-only check/);
  });
});
