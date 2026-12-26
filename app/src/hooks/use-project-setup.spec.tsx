import type { ReactNode } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  getProjectSetupQueryKey,
  USER_PREFERENCES_QUERY_KEY,
  useProjectSetup,
  useUserPreferences,
} from "./use-project-setup";

// The saved query cache (query-provider.tsx) skips a query whose meta.persist is false. These queries decide
// where /setup sends the user, so a reload must never restore a stale copy of them.
describe("project setup queries stay out of the saved cache", () => {
  const originalFetch = global.fetch;
  afterEach(() => { global.fetch = originalFetch; });

  it("marks setup and preferences as memory-only", async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    renderHook(() => { useProjectSetup("p1"); useUserPreferences(); }, { wrapper });
    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(2));
    for (const queryKey of [getProjectSetupQueryKey("p1"), USER_PREFERENCES_QUERY_KEY]) {
      expect(client.getQueryCache().find({ queryKey })?.meta).toEqual({ persist: false });
    }
    client.clear();
  });
});
