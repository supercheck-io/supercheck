import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MONITORS_QUERY_KEY, useMonitors, useMonitorsLast24h } from "./use-monitors";

jest.mock("./use-project-context", () => ({ useProjectContext: () => ({ currentProject: { id: "p1" }, loading: false, error: null }) }));

const originalFetch = global.fetch;
afterEach(() => { global.fetch = originalFetch; });

const day = { uptime: 100, checks: 1, failed: 0, avgResponseMs: 5, bars: [] };
const show = (enabled: boolean, bars: () => Promise<unknown>) => {
  const fetchMock = jest.fn((url: string) => url.includes("include=last24h") ? bars() : Promise.resolve({ ok: true, status: 200, json: async () => ({ data: [{ id: "m1" }, { id: "m2" }], pagination: {} }) }));
  global.fetch = fetchMock as unknown as typeof fetch;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { client, fetchMock, ...renderHook(() => ({ list: useMonitors(), last24h: useMonitorsLast24h(enabled) }), { wrapper }) };
};

it("has the list while the bars are still on their way, in a request of their own", async () => {
  const { result, fetchMock } = show(true, () => new Promise(() => {}));
  await waitFor(() => expect(result.current.list.monitors).toHaveLength(2));
  expect(result.current.last24h).toEqual({ byId: new Map(), failed: false });
  expect(fetchMock.mock.calls.filter(([url]) => url.includes("include=last24h"))).toHaveLength(1);
});

it("gives the bars by monitor, null for one the server could not read", async () => {
  const { result } = show(true, async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: "m1", last24h: day }, { id: "m2", last24h: null }], pagination: {} }) }));
  await waitFor(() => expect(result.current.last24h.byId).toEqual(new Map([["m1", day], ["m2", null]])));
});

it("says the bars failed and keeps the list", async () => {
  let answer = async (): Promise<unknown> => ({ ok: false, status: 500, json: async () => ({ error: "boom" }) });
  const { result, client } = show(true, () => answer());
  await waitFor(() => expect(result.current.last24h.failed).toBe(true), { timeout: 15000 });
  // The next try is under way: still failed, not loading again.
  answer = () => new Promise(() => {});
  act(() => { void client.refetchQueries({ queryKey: MONITORS_QUERY_KEY }); });
  await waitFor(() => expect(client.isFetching()).toBeGreaterThan(0));
  expect(result.current.last24h.failed).toBe(true);
  expect(result.current.list.monitors).toHaveLength(2);
}, 20000);

it("asks for no bars until it is told to", async () => {
  const { result, fetchMock } = show(false, async () => ({}));
  await waitFor(() => expect(result.current.list.monitors).toHaveLength(2));
  expect(fetchMock.mock.calls.some(([url]) => url.includes("include=last24h"))).toBe(false);
});
