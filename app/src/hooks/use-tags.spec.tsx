import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useMonitorTags, useSaveMonitorTags, useTagMutations } from "./use-tags";

jest.mock("./use-project-context", () => ({ useOpenedProjectId: () => "p-opened", useProjectContext: () => ({ currentProject: { id: "p1" } }) }));

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const fetchMock = jest.fn();
beforeEach(() => {
  fetchMock.mockReset();
  global.fetch = fetchMock;
});

describe("useMonitorTags", () => {
  it("unwraps the tags from the monitor tags route", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ tags: [{ id: "t1", name: "api", color: null }] }) });
    const { result } = renderHook(() => useMonitorTags("m1"), { wrapper });
    await waitFor(() => expect(result.current.data).toEqual([{ id: "t1", name: "api", color: null }]));
    expect(fetchMock).toHaveBeenCalledWith("/api/monitors/m1/tags");
  });

  it("does not fetch without a monitor", () => {
    renderHook(() => useMonitorTags(null), { wrapper });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

it("creates a tag in the project the form was opened in", async () => {
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ id: "t1", name: "api", color: null }) });
  const { result } = renderHook(() => useTagMutations(), { wrapper });
  await act(() => result.current.createTag.mutateAsync({ name: "api" }));
  expect(fetchMock).toHaveBeenCalledWith("/api/tags", expect.objectContaining({ headers: expect.objectContaining({ "x-supercheck-project-id": "p-opened" }) }));
});

describe("useSaveMonitorTags", () => {
  it("sends only the added and removed tags", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
    const { result } = renderHook(() => useSaveMonitorTags(), { wrapper });
    await act(() => result.current.mutateAsync({ monitorId: "m1", from: ["a", "c"], to: ["a", "b"] }));
    expect(fetchMock).toHaveBeenCalledWith("/api/monitors/m1/tags", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ add: ["b"], remove: ["c"] }),
    });
  });

  it("makes no request when nothing changed", async () => {
    const { result } = renderHook(() => useSaveMonitorTags(), { wrapper });
    await act(() => result.current.mutateAsync({ monitorId: "m1", from: ["a"], to: ["a"] }));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces the API error", async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ error: "Maximum of 10 tags allowed per monitor" }) });
    const { result } = renderHook(() => useSaveMonitorTags(), { wrapper });
    await expect(result.current.mutateAsync({ monitorId: "m1", from: [], to: ["a"] })).rejects.toThrow(
      "Maximum of 10 tags allowed per monitor",
    );
  });
});
