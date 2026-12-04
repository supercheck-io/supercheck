"use client";

import {
  QueryClient,
  QueryClientProvider,
  IsRestoringProvider,
  isServer,
} from "@tanstack/react-query";
import { persistQueryClient } from "@tanstack/react-query-persist-client";
import { createSyncStoragePersister } from "@tanstack/query-sync-storage-persister";
import { createContext, ReactNode, useContext, useEffect, useState } from "react";
import { useSelectedLayoutSegments } from "next/navigation";
import { useSession } from "@/utils/auth-client";

// Bump the version when a persisted query changes shape; older stores are removed on load.
const CACHE_KEY = "supercheck-cache-v4";
const CACHE_KEY_PREFIX = "supercheck-cache-";
const MAX_AGE = 24 * 60 * 60 * 1000; // 24 hours
const STALE_TIME = 30 * 60 * 1000; // 30 minutes - data is fresh for this long

// Share the browser cache across providers and client navigations.
let browserClient: QueryClient | undefined;
let browserIdentity: string | null | undefined;
let unsubscribePersistence: (() => void) | undefined;
let restorationPromise: Promise<void> | undefined;
// Set when another tab removed this identity's saved cache (it signed out): until this tab's identity
// changes, nothing may write that cache back, even if this tab still shows the old data for a moment.
let cacheClearedByOtherTab = false;
let stopWatchingCacheKey: (() => void) | undefined;

// These responses carry test scripts, job test scripts, run logs, or monitor configs with inline
// credentials, so they are never written to localStorage. Checked by key prefix when saving, so no
// hook, hover prefetch or restored entry can opt them back in through its meta.
export const NOT_PERSISTED_QUERY_KEYS = [["test"], ["job"], ["run"], ["monitor"], ["monitors"]] as const;

/** Retry failures twice, except client errors (4xx other than 408/429): those fail the same way again. */
export function shouldRetryQuery(failureCount: number, error: Error): boolean {
  const status = (error as { status?: unknown }).status;
  if (typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429) return false;
  return failureCount < 2;
}

function createClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // GLOBAL DEFAULTS - consistent across all hooks
        staleTime: STALE_TIME, // 30 minutes - data considered fresh
        gcTime: MAX_AGE, // 24 hours - cache garbage collection
        retry: shouldRetryQuery,
        refetchOnWindowFocus: false, // Don't refetch on tab focus
        refetchOnMount: false, // Use cached data on mount
        refetchOnReconnect: false, // Don't refetch on network reconnect
      },
    },
  });
}

// A cache is only cleared when its own tab sees the session end, so an expired session or a
// closed browser leaves that account's data in localStorage. Anyone using the browser next could
// read it, so keep only the identity that is signed in now (and no older cache versions).
function pruneCaches(storage: Storage, keep: string) {
  try {
    const stale: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key && key.startsWith(CACHE_KEY_PREFIX) && key !== keep) stale.push(key);
    }
    stale.forEach((key) => storage.removeItem(key));
  } catch {
    /* pruning is best effort: it must not stop this account's own cache from working */
  }
}

function initializePersistence(
  client: QueryClient,
  identity: string,
): Promise<void> {
  try {
    const storage = window.localStorage;
    pruneCaches(storage, `${CACHE_KEY}:${identity}`);
    cacheClearedByOtherTab = false;
    stopWatchingCacheKey?.();
    const ownKey = `${CACHE_KEY}:${identity}`;
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea === storage && event.key === ownKey && event.newValue === null) {
        cacheClearedByOtherTab = true;
      }
    };
    window.addEventListener("storage", onStorage);
    stopWatchingCacheKey = () => window.removeEventListener("storage", onStorage);
    const persister = createSyncStoragePersister({
      storage: {
        getItem: (key) => storage.getItem(key),
        setItem: (key, value) => {
          // A throttled save must not restore a signed-out user's cache, here or in another tab.
          if (browserClient === client && !cacheClearedByOtherTab) storage.setItem(key, value);
        },
        removeItem: (key) => storage.removeItem(key),
      },
      key: `${CACHE_KEY}:${identity}`,
      throttleTime: 500,
    });

    // Keep the unsubscribe handle for sign-out and identity changes.
    const [unsubscribe, restored] = persistQueryClient({
      queryClient: client,
      persister,
      maxAge: MAX_AGE,
      dehydrateOptions: {
        shouldDehydrateQuery: (query) => {
          if (query.meta?.persist === false) return false;
          if (NOT_PERSISTED_QUERY_KEYS.some(([prefix]) => query.queryKey[0] === prefix)) return false;
          // Only persist successful queries with data
          return (
            query.state.status === "success" && query.state.data !== undefined
          );
        },
      },
    });

    unsubscribePersistence = unsubscribe;
    return restored;
  } catch (error) {
    console.error("Failed to initialize query persistence:", error);
    // Clear potentially corrupted cache
    try {
      window.localStorage.removeItem(`${CACHE_KEY}:${identity}`);
    } catch {
      /* ignore */
    }
  }

  return Promise.resolve();
}

// identity is undefined while the first session check is pending: nothing is cached yet, so the
// client is kept and the first settled identity adopts it instead of clearing and replacing it.
function getClient(identity: string | null | undefined) {
  if (isServer) return createClient();

  if (identity !== undefined && browserIdentity !== identity) {
    // First identity: keep the client (children already hold it) but drop anything cached while pending.
    if (browserIdentity !== undefined) clearQueryCache();
    else browserClient?.clear();
    browserIdentity = identity;
  }

  if (!browserClient) {
    browserClient = createClient();
  }
  return browserClient;
}

export function clearQueryCache() {
  if (typeof window === "undefined") return;

  // Unsubscribe from persistence to prevent re-persisting cleared cache
  if (unsubscribePersistence) {
    unsubscribePersistence();
    unsubscribePersistence = undefined;
  }

  stopWatchingCacheKey?.();
  stopWatchingCacheKey = undefined;
  browserClient?.clear();

  try {
    // Older versions and other accounts are pruned when the next identity restores its cache.
    if (browserIdentity)
      window.localStorage.removeItem(`${CACHE_KEY}:${browserIdentity}`);
  } catch {
    /* ignore */
  }

  // Reset client so next getClient() creates fresh one with persistence
  browserClient = undefined;
  restorationPromise = undefined;
}

const ServerIdentityContext = createContext<(userId: string | null) => void>(() => {});

/**
 * Hands the provider the user id the server already resolved for this page, so the saved cache
 * restores at hydration instead of after the browser's own session check returns.
 */
export function useSeedServerIdentity(userId: string | null | undefined) {
  const seed = useContext(ServerIdentityContext);
  useEffect(() => {
    if (!userId) return;
    seed(userId);
    // The provider outlives this page (e.g. after a redirect to /sign-in): drop the id with it.
    return () => seed(null);
  }, [userId, seed]);
}

export function QueryProvider({ children }: { children: ReactNode }) {
  // Public status pages (including subdomain and custom-domain hosts, rewritten so the browser path is "/")
  // have no session and no /api/auth there: skip the session check and the saved per-user cache.
  const segments = useSelectedLayoutSegments();
  if (segments?.[0] === "(public)") {
    return (
      // undefined, not null: a signed-in tab navigating here must not count as a sign-out and wipe its saved cache.
      <IdentityQueryProvider identity={undefined} pending={false} signedOut={false}>
        {children}
      </IdentityQueryProvider>
    );
  }
  return <SessionQueryProvider>{children}</SessionQueryProvider>;
}

function SessionQueryProvider({ children }: { children: ReactNode }) {
  const session = useSession();
  const [serverIdentity, setServerIdentity] = useState<string | null>(null);
  const [checkedOnce, setCheckedOnce] = useState(false);
  // A 401 is an answer (signed out), not a failed check.
  const unauthorized = (session.error as { status?: number } | null | undefined)?.status === 401;
  const checkCompleted = !session.isPending && (!session.error || unauthorized);
  if (checkCompleted && !checkedOnce) setCheckedOnce(true);
  // The server's identity only bridges the first check on this page load (pending, or failed on a
  // network/5xx error, as AuthGuard does). After any completed check it is never used again, so the
  // later refetches better-auth runs (pending again whenever nobody is signed in) behave as before.
  const useServerIdentity = !checkedOnce && !checkCompleted && serverIdentity !== null;
  const identity = useServerIdentity ? serverIdentity : (session.data?.user.id ?? null);
  const pending = session.isPending && !useServerIdentity;
  // Remount only when a settled identity changes. Keying on the identity itself remounted the whole
  // app shell (closing open dialogs) when the first session check resolved after hydration.
  const [settled, setSettled] = useState<{ identity: string | null; generation: number } | null>(null);
  if (!pending) {
    if (!settled) setSettled({ identity, generation: 0 });
    else if (settled.identity !== identity) setSettled({ identity, generation: settled.generation + 1 });
  }
  return (
    <ServerIdentityContext.Provider value={setServerIdentity}>
      <IdentityQueryProvider
        key={settled?.generation ?? 0}
        identity={identity}
        pending={pending}
        // Only a completed check counts as signed out; a failed one (network, 5xx) must not wipe caches.
        signedOut={checkCompleted && identity === null}
      >
        {children}
      </IdentityQueryProvider>
    </ServerIdentityContext.Provider>
  );
}

function IdentityQueryProvider({
  children,
  identity,
  pending,
  signedOut,
}: {
  children: ReactNode;
  identity: string | null | undefined;
  pending: boolean;
  signedOut: boolean;
}) {
  const client = getClient(pending ? undefined : identity);
  const [isRestoring, setIsRestoring] = useState(true);

  useEffect(() => {
    // Server and first client render both use an empty cache. Restore only
    // after mount, with queries paused until the saved cache is ready.
    if (pending) return;
    if (!identity) {
      // Nobody is signed in: drop every saved cache, so an account's data does not wait in this
      // browser for the next sign-in to prune it.
      if (signedOut) {
        try {
          pruneCaches(window.localStorage, "");
        } catch {
          /* storage can be blocked; nothing to prune then */
        }
      }
      setIsRestoring(false);
      return;
    }
    restorationPromise ??= initializePersistence(client, identity);
    void restorationPromise.then(
      () => setIsRestoring(false),
      () => setIsRestoring(false),
    );
  }, [client, identity, pending, signedOut]);

  return (
    <QueryClientProvider client={client}>
      <IsRestoringProvider value={isRestoring}>{children}</IsRestoringProvider>
    </QueryClientProvider>
  );
}
