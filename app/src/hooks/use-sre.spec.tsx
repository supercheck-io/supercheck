import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";

import { useSreIncidentPageData, useSreIncidents, useSreIncidentTimeline } from "./use-sre";
import { getSreIncidentsQueryKey } from "@/lib/sre/query-keys";

const getSreIncidents = jest.fn();
const getSreIncidentDetails = jest.fn();
const getSreIncidentTimeline = jest.fn();
jest.mock("@/actions/sre-ai", () => ({ getSreCopilotChatHistories: jest.fn() }));
jest.mock("@/actions/sre-incidents", () => ({
  getSreIncidentAnalytics: jest.fn(),
  getSreIncidentDetails: (...args: unknown[]) => getSreIncidentDetails(...args),
  getSreIncidents: (...args: unknown[]) => getSreIncidents(...args),
}));
jest.mock("@/actions/sre-incident-lifecycle", () => ({
  getSreIncidentAssignees: jest.fn(),
  getSreIncidentTimeline: (...args: unknown[]) => getSreIncidentTimeline(...args),
}));
jest.mock("@/actions/sre-similar-incidents", () => ({ getSreSimilarIncidents: jest.fn() }));
jest.mock("@/actions/sre-services", () => ({
  getSreServiceDetail: jest.fn(),
  getSreServiceMap: jest.fn(),
  getSreServices: jest.fn().mockResolvedValue({ success: true, services: [] }),
}));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ projectId: "p1" }) }));

function setup() {
  // Same mount default as lib/query-provider.tsx.
  const client = new QueryClient({ defaultOptions: { queries: { refetchOnMount: false, retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { client, wrapper };
}

beforeEach(() => jest.clearAllMocks());
afterEach(() => jest.useRealTimers());

describe("useSreIncidents", () => {
  it("reloads on the next visit after a change elsewhere marked it stale", async () => {
    getSreIncidents.mockResolvedValue({ success: true, incidents: [] });
    const { client, wrapper } = setup();
    const first = renderHook(() => useSreIncidents(), { wrapper });
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
    first.unmount();
    await client.invalidateQueries({ queryKey: getSreIncidentsQueryKey("p1") });
    renderHook(() => useSreIncidents(), { wrapper });
    await waitFor(() => expect(getSreIncidents).toHaveBeenCalledTimes(2));
    client.clear();
  });
});

describe("useSreIncidentPageData", () => {
  it.each([
    ["polls an open incident every minute", "investigating", null, 60_000, 2],
    ["polls every 5 seconds while an investigation runs", "investigating", { status: "running" }, 5_000, 2],
    ["does not poll a resolved incident", "resolved", null, 120_000, 1],
  ])("%s", async (_name, status, latestInvestigation, elapsedMs, calls) => {
    jest.useFakeTimers();
    getSreIncidentDetails.mockResolvedValue({ success: true, detail: { incident: { status }, latestInvestigation } });
    const { client, wrapper } = setup();
    renderHook(() => useSreIncidentPageData("inc-1"), { wrapper });
    await act(() => jest.advanceTimersByTimeAsync(0));
    expect(getSreIncidentDetails).toHaveBeenCalledTimes(1);
    await act(() => jest.advanceTimersByTimeAsync(elapsedMs));
    expect(getSreIncidentDetails).toHaveBeenCalledTimes(calls);
    client.clear();
  });
});

describe("useSreIncidentTimeline", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    getSreIncidentTimeline.mockResolvedValue({ success: true, events: [] });
  });

  it("loads a closed incident's timeline once", async () => {
    const { client, wrapper } = setup();
    renderHook(() => useSreIncidentTimeline("inc-1", false), { wrapper });
    await act(() => jest.advanceTimersByTimeAsync(120_000));
    expect(getSreIncidentTimeline).toHaveBeenCalledTimes(1);
    client.clear();
  });

  it("polls while live, then loads once more when the incident closes", async () => {
    const { client, wrapper } = setup();
    const { rerender } = renderHook(({ live }) => useSreIncidentTimeline("inc-1", live), { wrapper, initialProps: { live: true } });
    await act(() => jest.advanceTimersByTimeAsync(60_000));
    expect(getSreIncidentTimeline).toHaveBeenCalledTimes(2);

    rerender({ live: false });
    await act(() => jest.advanceTimersByTimeAsync(0));
    expect(getSreIncidentTimeline).toHaveBeenCalledTimes(3);
    await act(() => jest.advanceTimersByTimeAsync(120_000));
    expect(getSreIncidentTimeline).toHaveBeenCalledTimes(3);
    client.clear();
  });
});
