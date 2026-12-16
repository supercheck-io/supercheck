import { renderHook, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { PROJECT_HEADER } from "@/lib/project-header";
import { useNotificationProviderMutations } from "./use-alerts";

jest.mock("./use-project-context", () => ({
  useOpenedProjectId: () => "proj-1",
  useProjectContext: () => ({ currentProject: { id: "proj-1" } }),
}));

const fetchMock = jest.fn();
beforeAll(() => {
  Object.assign(globalThis, { fetch: fetchMock });
});

it("sends the opened project header when deleting a notification channel", async () => {
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useNotificationProviderMutations(), { wrapper });
  await act(async () => {
    await result.current.deleteProvider.mutateAsync("n1");
  });
  expect(fetchMock).toHaveBeenCalledWith(
    "/api/notification-providers/n1",
    expect.objectContaining({ method: "DELETE", headers: { [PROJECT_HEADER]: "proj-1" } }),
  );
});
