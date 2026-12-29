/** @jest-environment jsdom */
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";

import { MAINTENANCE_QUERY_KEY, useMaintenanceWindows, windowAction } from "./use-maintenance-windows";

jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ projectId: "p1" }) }));

describe("useMaintenanceWindows", () => {
  it("refetches a stale cached list on mount, despite the app default of never refetching on mount", async () => {
    // The app's own defaults (lib/query-provider.tsx): long staleTime, no refetch on mount.
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 30 * 60_000, refetchOnMount: false, retry: false } } });
    // A window list cached a minute ago, e.g. restored from localStorage or marked stale by a create elsewhere.
    client.setQueryData([...MAINTENANCE_QUERY_KEY, "p1", "monitorId=m1&state=active"], [], { updatedAt: Date.now() - 60_000 });
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ windows: [{ id: "w1", state: "active" }] }) });
    global.fetch = fetchMock as unknown as typeof fetch;
    const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;

    const { result, unmount } = renderHook(() => useMaintenanceWindows({ monitorId: "m1", state: "active" }), { wrapper });

    await waitFor(() => expect(result.current.data).toEqual([{ id: "w1", state: "active" }]));
    expect(fetchMock).toHaveBeenCalledWith("/api/maintenance-windows?monitorId=m1&state=active");
    unmount();
    client.clear();
  });
});

it.each(["end", "extend", "cancel", "delete"] as const)("pins %s to the given project", async (action) => {
  const fetchMock = jest.fn().mockResolvedValue({ ok: true });
  global.fetch = fetchMock as unknown as typeof fetch;
  await windowAction("w1", action, undefined, "p1");
  expect(fetchMock.mock.calls[0]![1].headers).toMatchObject({ "x-supercheck-project-id": "p1" });
});
