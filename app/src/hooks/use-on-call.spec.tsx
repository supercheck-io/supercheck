import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";

import { useOnCallSave } from "./use-on-call";

jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ projectId: "p1" }), useOpenedProjectId: () => null }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

const path = "/api/sre/incidents/i1/paging";

afterEach(() => jest.restoreAllMocks());

it.each([
  ["a pass", { action: "pass", userId: "u2" }, { paging: { runId: "r1", position: 2 } }, { action: "pass", userId: "u2", runId: "r1", position: 2 }],
  ["an escalation", { action: "escalate", position: 2 }, { paging: { runId: "r1", position: 2 } }, { action: "escalate", position: 2, runId: "r1" }],
  ["a click on an older step", { action: "escalate", position: 1 }, { paging: { runId: "r1", position: 2 } }, { action: "escalate", position: 1, runId: "r1" }],
  ["any other change", { name: "Nights" }, { schedules: [] }, { name: "Nights" }],
])("sends the paging step on screen with %s only when there is one", async (_, body, shown, sent) => {
  const client = new QueryClient();
  client.setQueryData(["on-call", "p1", path], shown);
  const send = jest.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true, json: async () => ({}) } as Response);
  const { result } = renderHook(() => useOnCallSave(), { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
  await act(async () => { await result.current.save("POST", path, body); });
  expect(JSON.parse(send.mock.calls[0]![1]!.body as string)).toEqual(sent);
});
