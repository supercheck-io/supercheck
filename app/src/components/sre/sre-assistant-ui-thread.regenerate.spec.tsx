import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";

import { SreAssistantUiThread } from "./sre-assistant-ui-thread";

jest.mock("@/hooks/use-project-context", () => ({
  useOpenedProjectId: () => "p-opened",
  useProjectContext: () => ({ currentProject: { userRole: "project_admin" } }),
}));

// Only the network runtime is replaced; the real assistant-ui primitives decide which message is the last one.
jest.mock("@assistant-ui/react-ai-sdk", () => {
  const { useExternalStoreRuntime } = jest.requireActual("@assistant-ui/react");
  return {
    AssistantChatTransport: jest.fn(),
    useChatRuntime: ({ messages }: { messages: Array<{ id: string; role: string; parts: Array<{ type: string; text: string }> }> }) =>
      useExternalStoreRuntime({
        messages,
        convertMessage: (message: (typeof messages)[number]) => ({ id: message.id, role: message.role, content: message.parts }),
        onNew: jest.fn(),
        onReload: jest.fn(),
      }),
  };
});

// A regenerate request always names the newest reply, so an older reply must not offer it.
it("offers Regenerate on the newest reply only", () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
    <SreAssistantUiThread
      conversationId="c1"
      incidentId={null}
      initialMessages={[
        { id: "u1", role: "user", content: "first question", modelId: null },
        { id: "a1", role: "assistant", content: "first answer", modelId: null },
        { id: "u2", role: "user", content: "second question", modelId: null },
        { id: "a2", role: "assistant", content: "second answer", modelId: null },
      ]}
      onConversationResolved={jest.fn()}
      onClearError={jest.fn()}
      onError={jest.fn()}
    />
    </QueryClientProvider>,
  );

  const [first, second] = screen.getAllByLabelText("Copilot message");
  expect(first).toHaveTextContent("first answer");
  expect(first!.querySelector('[aria-label="Copy response"]')).not.toBeNull();
  expect(first!.querySelector('[aria-label="Regenerate response"]')).toBeNull();
  expect(second!.querySelector('[aria-label="Regenerate response"]')).not.toBeNull();
});
