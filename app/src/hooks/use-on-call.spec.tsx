import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";

jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ projectId: "p1" }), useOpenedProjectId: () => "p1" }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import { ON_CALL_QUERY_KEY, useOnCallSave } from "./use-on-call";

const PAGING = "/api/sre/incidents/i-1/paging";
const pass = (userId: string) => ({ action: "pass", userId, runId: "r-1", position: 1 });
const fetchMock = jest.fn();
const hook = () => renderHook(() => useOnCallSave(), {
  wrapper: ({ children }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>,
}).result;

beforeEach(() => {
  jest.clearAllMocks();
  fetchMock.mockReset().mockResolvedValue({ ok: true, json: async () => ({}) });
  global.fetch = fetchMock;
});

it("sends a double click once, and the same action again once the first is done", async () => {
  const result = hook();
  await act(async () => { await Promise.all([1, 2].map(() => result.current.save("POST", PAGING, pass("sam"), { success: "Page passed to Sam" }))); });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(toast.success).toHaveBeenCalledTimes(1);
  expect(toast.error).not.toHaveBeenCalled();

  await waitFor(() => expect(result.current.pending).toBe(false));
  await act(async () => { await result.current.save("POST", PAGING, pass("sam")); });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("never drops a different change made while one is being sent", async () => {
  const result = hook();
  await act(async () => { await Promise.all(["sam", "priya", "sam"].map((id) => result.current.save("POST", PAGING, pass(id)))); });
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

it("can be tried again after a failure", async () => {
  fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({ error: "Already moved on" }) });
  const result = hook();
  await act(async () => { expect(await result.current.save("POST", PAGING, pass("sam"))).toBeNull(); });
  expect(toast.error).toHaveBeenCalledWith("Already moved on");
  await waitFor(() => expect(result.current.pending).toBe(false));
  await act(async () => { expect(await result.current.save("POST", PAGING, pass("sam"))).toEqual({}); });
});

it("can be tried again after a failure while the page is still refreshing", async () => {
  fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({ error: "Something went wrong" }) });
  const client = new QueryClient();
  const { result } = renderHook(() => {
    useQuery({ queryKey: [...ON_CALL_QUERY_KEY, "slow"], queryFn: () => new Promise(() => {}), initialData: 1, staleTime: Infinity });
    return useOnCallSave();
  }, { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
  await act(async () => { await result.current.save("DELETE", "/api/on-call/policies/p"); });
  expect(result.current.pending).toBe(true);
  await act(async () => { await result.current.save("DELETE", "/api/on-call/policies/p"); });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
