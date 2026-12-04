import { Suspense, useEffect } from "react";
import { renderToString } from "react-dom/server";
import { hydrateRoot, type Root } from "react-dom/client";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { dehydrate, IsRestoringProvider, QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { DataPrefetcher } from "@/components/data-prefetcher";
import { useAlertHistory, useNotificationProviders } from "@/hooks/use-alerts";
import { clearQueryCache, QueryProvider } from "./query-provider";

let mockIsServer = false;
let mockSession: { data: { user: { id: string } } | null; isPending: boolean } = { data: { user: { id: "user-a" } }, isPending: false };
jest.mock("@/utils/auth-client", () => ({ useSession: () => mockSession }));
jest.mock("@tanstack/react-query", () => ({
  ...jest.requireActual("@tanstack/react-query"),
  get isServer() { return mockIsServer; },
}));
jest.mock("@/hooks/use-project-context", () => ({
  useProjectContext: () => ({ currentProject: { id: "project-1" }, loading: false }),
}));
jest.mock("next/navigation", () => ({ usePathname: () => "/", useSelectedLayoutSegments: () => [] }));

const CACHE_KEY = "supercheck-cache-v4:user-a";
const fetchMock = jest.fn();
let mountedClient: QueryClient;

function AlertsProbe() {
  const client = useQueryClient();
  useEffect(() => { mountedClient = client; }, [client]);
  const history = useAlertHistory();
  const channels = useNotificationProviders();
  return (
    <div>
      {(history.isLoading && history.alertHistory.length === 0) || (channels.isLoading && channels.providers.length === 0)
        ? "Loading alerts..."
        : `Alerts: ${history.alertHistory.length}; channels: ${channels.providers.length}`}
    </div>
  );
}

function seedCache() {
  const client = new QueryClient();
  client.setQueryData(["alerts-history", "project-1"], [{ id: "saved-alert" }]);
  client.setQueryData(["notification-providers", "project-1"], [{ id: "saved-channel" }]);
  localStorage.setItem(CACHE_KEY, JSON.stringify({
    timestamp: Date.now(), buster: "", clientState: dehydrate(client),
  }));
  client.clear();
}

describe("QueryProvider hydration", () => {
  beforeEach(() => {
    mockIsServer = false;
    mockSession = { data: { user: { id: "user-a" } }, isPending: false };
    clearQueryCache();
    localStorage.clear();
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: true, json: async () => [{ id: "current-result" }] });
    global.fetch = fetchMock;
  });

  afterEach(() => {
    cleanup();
    clearQueryCache();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each([true, false])("hydrates consistently with saved cache = %s", async (hasCache) => {
    if (hasCache) seedCache();
    let finishFetch!: () => void;
    const network = new Promise((resolve) => {
      finishFetch = () => resolve({ ok: true, json: async () => [{ id: "current-result" }] });
    });
    fetchMock.mockReturnValue(network);
    const readCache = jest.spyOn(Storage.prototype, "getItem");
    const recoverableError = jest.fn();
    const tree = <QueryProvider><Suspense><AlertsProbe /></Suspense></QueryProvider>;
    mockIsServer = true;
    const html = renderToString(tree);
    expect(html).toContain("Loading alerts...");

    mockIsServer = false;
    // The shared provider can render before a streamed child hydrates.
    renderToString(<QueryProvider><span>Shell</span></QueryProvider>);
    await Promise.resolve();
    await Promise.resolve();
    expect(readCache).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.appendChild(container);
    let root: Root | undefined;
    try {
      await act(async () => {
        root = hydrateRoot(container, tree, { onRecoverableError: recoverableError });
      });
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(container.textContent).toBe(hasCache ? "Alerts: 1; channels: 1" : "Loading alerts...");
      await act(async () => finishFetch());
      await waitFor(() => expect(container.textContent).toBe("Alerts: 1; channels: 1"));
      expect(readCache).toHaveBeenCalledWith(CACHE_KEY);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(recoverableError).not.toHaveBeenCalled();
    } finally {
      await act(async () => root?.unmount());
      container.remove();
    }
  });

  it("never saves scripts, run logs or monitor configs, whichever hook or prefetch created the query", async () => {
    render(<QueryProvider><AlertsProbe /></QueryProvider>);
    await screen.findByText("Alerts: 1; channels: 1");
    // A prefetch or restored entry that says persist:true must not opt a sensitive key back in.
    await act(async () => {
      await mountedClient.prefetchQuery({
        queryKey: ["monitors", "project-1", "hover"],
        queryFn: async () => ({ config: { auth: { password: "secret()" } } }),
        meta: { persist: true },
      });
    });
    act(() => {
      for (const key of [["test", "t1"], ["job", "j1"], ["run", "r1"], ["monitor", "m1"], ["monitors", "project-1", "{}"], ["monitors", "picker", "project-1"]]) {
        mountedClient.setQueryData(key, { script: "secret()" });
      }
      mountedClient.setQueryData(["monitor-stats", "m1"], "saved-stats");
      mountedClient.setQueryData(["tests", "project-1", "{}"], "saved-list");
    });
    await waitFor(() => expect(localStorage.getItem(CACHE_KEY)).toContain("saved-stats"));
    const saved = localStorage.getItem(CACHE_KEY)!;
    expect(saved).toContain("saved-list");
    expect(saved).not.toContain("secret()");
  });

  it("preserves persistence opt-outs and clears the cache at identity changes", async () => {
    render(<QueryProvider><AlertsProbe /></QueryProvider>);
    await screen.findByText("Alerts: 1; channels: 1");
    act(() => {
      mountedClient.setQueryDefaults(["private"], { meta: { persist: false } });
      mountedClient.setQueryData(["private"], "sensitive-result");
      mountedClient.setQueryData(["public"], "saved-result");
    });
    await waitFor(() => expect(localStorage.getItem(CACHE_KEY)).toContain("saved-result"));
    const saved = JSON.parse(localStorage.getItem(CACHE_KEY)!);
    expect(saved.clientState.queries.map((query: { queryKey: string[] }) => query.queryKey))
      .toContainEqual(["public"]);
    expect(saved.clientState.queries.map((query: { queryKey: string[] }) => query.queryKey))
      .not.toContainEqual(["private"]);
    jest.useFakeTimers();
    act(() => {
      mountedClient.setQueryData(["public"], "queued-result");
      clearQueryCache();
      jest.advanceTimersByTime(500);
    });
    expect(mountedClient.getQueryCache().getAll()).toHaveLength(0);
    expect(localStorage.getItem(CACHE_KEY)).toBeNull();
  });

  it("does not restore another account's cache after session expiry and login", async () => {
    seedCache();
    mockSession = { data: { user: { id: "user-b" } }, isPending: false };
    fetchMock.mockReturnValue(new Promise(() => {}));
    render(
      <QueryProvider>
        <AlertsProbe />
      </QueryProvider>,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Loading alerts...")).toBeInTheDocument();
    expect(
      mountedClient.getQueryData(["alerts-history", "project-1"]),
    ).toBeUndefined();
  });

  it("removes other accounts' saved caches and older cache versions when the signed-in account restores its own", async () => {
    seedCache();
    localStorage.setItem("supercheck-cache-v3:user-old", "{}");
    localStorage.setItem("supercheck-cache-v2:user-b", "{}");
    localStorage.setItem("supercheck-cache-v1", "{}");
    localStorage.setItem("unrelated-key", "keep");
    mockSession = { data: { user: { id: "user-b" } }, isPending: false };
    fetchMock.mockReturnValue(new Promise(() => {}));
    render(
      <QueryProvider>
        <AlertsProbe />
      </QueryProvider>,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(localStorage.getItem(CACHE_KEY)).toBeNull();
    expect(localStorage.getItem("supercheck-cache-v3:user-old")).toBeNull();
    expect(localStorage.getItem("supercheck-cache-v2:user-b")).toBeNull();
    expect(localStorage.getItem("supercheck-cache-v1")).toBeNull();
    expect(localStorage.getItem("unrelated-key")).toBe("keep");
  });

  it("stops writing the saved cache once another tab removed it (it signed out)", async () => {
    render(<QueryProvider><AlertsProbe /></QueryProvider>);
    await screen.findByText("Alerts: 1; channels: 1");
    act(() => {
      localStorage.removeItem(CACHE_KEY);
      window.dispatchEvent(new StorageEvent("storage", { key: CACHE_KEY, newValue: null, oldValue: "{}", storageArea: localStorage }));
    });
    jest.useFakeTimers();
    act(() => {
      mountedClient.setQueryData(["public"], "late-write");
      jest.advanceTimersByTime(1000);
    });
    jest.useRealTimers();
    expect(localStorage.getItem(CACHE_KEY)).toBeNull();
  });

  it("replaces in-memory data when an authenticated identity changes", async () => {
    const view = render(
      <QueryProvider>
        <AlertsProbe />
      </QueryProvider>,
    );
    await screen.findByText("Alerts: 1; channels: 1");
    const oldClient = mountedClient;
    fetchMock.mockReturnValue(new Promise(() => {}));
    mockSession = { data: { user: { id: "user-b" } }, isPending: false };
    view.rerender(
      <QueryProvider>
        <AlertsProbe />
      </QueryProvider>,
    );
    await waitFor(() => expect(mountedClient).not.toBe(oldClient));
    expect(screen.getByText("Loading alerts...")).toBeInTheDocument();
  });

  it("keeps the mounted tree when the first session check resolves after load", async () => {
    mockSession = { data: null, isPending: true };
    const mounts = jest.fn();
    function MountProbe() {
      useEffect(() => { mounts(); }, []);
      return <div>Shell</div>;
    }
    const tree = () => <QueryProvider><MountProbe /></QueryProvider>;
    const view = render(tree());
    const shell = screen.getByText("Shell");
    mockSession = { data: { user: { id: "user-a" } }, isPending: false };
    view.rerender(tree());
    await act(async () => {});
    expect(screen.getByText("Shell")).toBe(shell);
    expect(mounts).toHaveBeenCalledTimes(1);
  });

  it("waits for restoration before prefetching layout data", () => {
    jest.useFakeTimers();
    const client = new QueryClient();
    const prefetch = jest.spyOn(client, "prefetchQuery").mockResolvedValue(undefined);
    const tree = (isRestoring: boolean) => (
      <QueryClientProvider client={client}>
        <IsRestoringProvider value={isRestoring}><DataPrefetcher /></IsRestoringProvider>
      </QueryClientProvider>
    );
    const view = render(tree(true));
    expect(prefetch).not.toHaveBeenCalled();
    view.rerender(tree(false));
    // The next-page prefetch waits for the page's own queries to go quiet, then an idle callback.
    act(() => { jest.advanceTimersByTime(1000); });
    expect(prefetch).toHaveBeenCalledWith(expect.objectContaining({
      queryKey: ["notification-providers", "project-1"],
    }));
    const calls = prefetch.mock.calls.length;
    view.rerender(tree(false));
    act(() => { jest.advanceTimersByTime(5000); });
    expect(prefetch).toHaveBeenCalledTimes(calls);
    client.clear();
  });
});
