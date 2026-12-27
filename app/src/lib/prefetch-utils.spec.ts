import { QueryClient } from "@tanstack/react-query";
import { prefetchSidebarRoute } from "./prefetch-utils";
import { ORG_STATS_QUERY_KEY } from "@/hooks/use-organization";
import { getCommandCenterQueryKey } from "@/hooks/use-command-center";

jest.mock("@/actions/sre-ai", () => ({ getSreCopilotChatHistories: jest.fn() }));
jest.mock("@/actions/sre-incidents", () => ({ getSreIncidents: jest.fn() }));
jest.mock("@/components/monaco-prefetcher", () => ({ triggerMonacoPreload: jest.fn() }));

function createClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
}

describe("home page hover prefetch", () => {
  afterEach(() => jest.restoreAllMocks());

  it("warms the home page with requests bound to each project", async () => {
    const client = createClient();
    const fetchMock = jest
      .spyOn(global, "fetch")
      .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const projectId = new Headers(init?.headers).get("x-project-id");
        return {
          ok: true,
          json: async () => ({ project: { id: projectId } }),
        } as Response;
      });

    for (const id of ["dash-prefetch-a", "dash-prefetch-b"]) {
      prefetchSidebarRoute("/", id, client);
      // Joining the in-flight query waits for the actual prefetch function.
      await client.fetchQuery({ queryKey: getCommandCenterQueryKey(id), staleTime: 60_000 });
    }

    expect(client.getQueryData(getCommandCenterQueryKey("dash-prefetch-a"))).toEqual({ project: { id: "dash-prefetch-a" } });
    expect(client.getQueryData(getCommandCenterQueryKey("dash-prefetch-b"))).toEqual({ project: { id: "dash-prefetch-b" } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const id of ["dash-prefetch-a", "dash-prefetch-b"]) {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/command-center",
        expect.objectContaining({ headers: expect.objectContaining({ "x-project-id": id }) }),
      );
    }
    client.clear();
  });

  it("keeps the prefetched answer out of the saved cache", async () => {
    const client = createClient();
    jest.spyOn(global, "fetch").mockResolvedValue({ ok: true, json: async () => ({}) } as Response);
    prefetchSidebarRoute("/", "dash-prefetch-meta", client);
    await client.fetchQuery({ queryKey: getCommandCenterQueryKey("dash-prefetch-meta"), staleTime: 60_000 });
    expect(client.getQueryCache().find({ queryKey: getCommandCenterQueryKey("dash-prefetch-meta") })?.meta).toEqual({ persist: false });
    client.clear();
  });

  it("leaves failed prefetches retryable instead of caching raw or partial data", async () => {
    const client = createClient();
    jest
      .spyOn(global, "fetch")
      .mockResolvedValue({ ok: false, status: 503, statusText: "Unavailable" } as Response);

    prefetchSidebarRoute("/", "dash-failure", client);

    await expect(
      client.fetchQuery({ queryKey: getCommandCenterQueryKey("dash-failure") }),
    ).rejects.toThrow();
    expect(client.getQueryData(getCommandCenterQueryKey("dash-failure"))).toBeUndefined();
    client.clear();
  });
});

describe("org-admin hover prefetch", () => {
  afterEach(() => jest.restoreAllMocks());

  it("stores org stats in the mapped shape useOrgStats reads, not the raw API envelope", async () => {
    const client = createClient();
    jest.spyOn(global, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: { members: 4, projects: 2, tests: 9 } }),
    } as Response);

    prefetchSidebarRoute("/org-admin", null, client);
    await client.fetchQuery({ queryKey: ORG_STATS_QUERY_KEY, staleTime: 60_000 });

    expect(client.getQueryData(ORG_STATS_QUERY_KEY)).toEqual(
      expect.objectContaining({ memberCount: 4, projectCount: 2, testCount: 9 }),
    );
    client.clear();
  });
});

describe("variables hover prefetch", () => {
  afterEach(() => jest.restoreAllMocks());

  it("sends no request, since the variables page loads its own data", () => {
    const client = createClient();
    const fetchMock = jest.spyOn(global, "fetch");
    prefetchSidebarRoute("/variables", "vars-project", client);
    expect(fetchMock).not.toHaveBeenCalled();
    client.clear();
  });
});
