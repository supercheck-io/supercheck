import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { fetchMonitorsDown, useSidebarBadges } from "./use-sidebar-badges";

let mockHydrated = true;
let mockIncidents: unknown = { available: true, incidents: [{ id: "i1" }, { id: "i2" }] };
jest.mock("@/hooks/use-hydrated", () => ({ useHydrated: () => mockHydrated }));
jest.mock("@/hooks/use-open-incidents", () => ({ useOpenIncidents: () => ({ data: mockIncidents }) }));
jest.mock("@/hooks/use-executions", () => ({
  useExecutions: () => ({
    running: [{ jobId: "j1", projectId: "p1" }, { jobId: null }],
    // j4 runs in another project: an org admin's feed includes it, the badge must not.
    queued: [{ jobId: "j2" }, { jobId: "j3", projectId: "p1" }, { jobId: null }, { jobId: "j4", projectId: "p2" }],
  }),
}));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContextSafe: () => ({ currentProject: { id: "p1" } }) }));

const fetchMock = jest.fn();
beforeAll(() => { Object.assign(globalThis, { fetch: fetchMock }); });
beforeEach(() => {
  mockHydrated = true;
  mockIncidents = { available: true, incidents: [{ id: "i1" }, { id: "i2" }] };
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ down: 3 }) });
});

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>
);

describe("useSidebarBadges", () => {
  it("counts monitors down, open incidents and active job runs (not playground runs, not other or unknown projects) for the current project", async () => {
    const { result } = renderHook(() => useSidebarBadges(), { wrapper });
    await waitFor(() => expect(result.current.monitorsDown).toBe(3));
    expect(result.current).toEqual({ monitorsDown: 3, openIncidents: 2, activeRuns: 2 });
    expect(fetchMock).toHaveBeenCalledWith("/api/monitors/down-count", { headers: { "x-project-id": "p1" } });
  });

  it("shows no incident count when incidents are not available to the user", () => {
    mockIncidents = { available: false };
    const { result } = renderHook(() => useSidebarBadges(), { wrapper });
    expect(result.current.openIncidents).toBe(0);
  });

  it.each([[403, 1], [502, 2]])("after a %i, polls the down count again only for a server error", async (status, calls) => {
    jest.useFakeTimers();
    try {
      fetchMock.mockResolvedValue({ ok: false, status });
      renderHook(() => useSidebarBadges(), { wrapper });
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      await jest.advanceTimersByTimeAsync(61_000);
      expect(fetchMock).toHaveBeenCalledTimes(calls);
    } finally {
      jest.useRealTimers();
    }
  });

  it("returns zeros until hydration, so server and client HTML match", () => {
    mockHydrated = false;
    const { result } = renderHook(() => useSidebarBadges(), { wrapper });
    expect(result.current).toEqual({ monitorsDown: 0, openIncidents: 0, activeRuns: 0 });
  });
});

describe("fetchMonitorsDown", () => {
  it("rejects on an error response and reads a missing count as 0", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 403 });
    await expect(fetchMonitorsDown("p1")).rejects.toThrow("HTTP 403");
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
    await expect(fetchMonitorsDown("p1")).resolves.toBe(0);
  });
});
