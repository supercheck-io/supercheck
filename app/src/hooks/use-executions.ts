"use client";

import { useCallback, useSyncExternalStore } from "react";
import { useProjectContext } from "./use-project-context";

const DEFAULT_RUNNING_CAPACITY = 1;
const DEFAULT_QUEUED_CAPACITY = 10;

const EXECUTIONS_CHANGED_EVENT = "supercheck:executions-changed";

export function notifyExecutionsChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(EXECUTIONS_CHANGED_EVENT));
  }
}

export interface ExecutionItem {
  runId: string;
  jobId: string | null;
  jobName: string;
  jobType: "playwright" | "k6";
  status: "running" | "queued";
  startedAt: Date | null;
  queuePosition?: number;
  source?: "job" | "playground";
  projectId?: string;
  projectName?: string;
}

export interface UseExecutionsReturn {
  running: ExecutionItem[];
  queued: ExecutionItem[];
  runningCount: number;
  queuedCount: number;
  runningCapacity: number;
  queuedCapacity: number;
  loading: boolean;
  refresh: () => Promise<void>;
}

interface ExecutionsCacheEntry {
  running: ExecutionItem[];
  queued: ExecutionItem[];
  runningCapacity: number;
  queuedCapacity: number;
  timestamp: number;
}

// Cache keyed by projectId
const executionsCache: Record<string, ExecutionsCacheEntry> = {};
const CACHE_TTL = 5000;
const POLL_INTERVAL = 15000; // 15s periodic poll as safety net

// In-flight requests per project: same-project callers share one, another project starts its own.
const pendingFetches = new Map<string, Promise<{
  running: ExecutionItem[];
  queued: ExecutionItem[];
  runningCapacity: number;
  queuedCapacity: number;
} | null>>();
// Latest request generation per project: an older response must not overwrite a newer cache/emit.
const requestGenerations = new Map<string, number>();
// Generation of the response last written to the cache: a response older than it is dropped, but a
// response may land while a newer request is still in flight (slow requests must not starve the cache).
const writtenGenerations = new Map<string, number>();

export async function getExecutionsData(projectId?: string | null, fresh = false): Promise<{
  running: ExecutionItem[];
  queued: ExecutionItem[];
  runningCapacity: number;
  queuedCapacity: number;
} | null> {
  const now = Date.now();
  
  // Use a default key if no projectId provided (though caller should provide it)
  const cacheKey = projectId || "unknown";
  if (fresh) {
    // Expire the entry (kept, so readers never see "loading" again) and drop any in-flight request.
    if (executionsCache[cacheKey]) executionsCache[cacheKey].timestamp = 0;
    pendingFetches.delete(cacheKey);
  }

  if (executionsCache[cacheKey] && (now - executionsCache[cacheKey].timestamp) < CACHE_TTL) {
    return {
      running: executionsCache[cacheKey].running,
      queued: executionsCache[cacheKey].queued,
      runningCapacity: executionsCache[cacheKey].runningCapacity,
      queuedCapacity: executionsCache[cacheKey].queuedCapacity,
    };
  }

  // If a fetch for this project is already in progress, wait for it instead of starting another
  const inFlight = pendingFetches.get(cacheKey);
  if (inFlight) {
    return inFlight;
  }

  // Start a new fetch and store the promise
  const generation = (requestGenerations.get(cacheKey) ?? 0) + 1;
  requestGenerations.set(cacheKey, generation);
  const request = (async () => {
    try {
      // Pass projectId in header if available to ensure correct context
      // Although server likely infers from session, explicit is better
      const headers: Record<string, string> = {
        "Cache-Control": "no-cache"
      };
      
      if (projectId) {
         headers["x-project-id"] = projectId;
      }
      
      const res = await fetch("/api/executions/running", {
        cache: "no-store",
        headers,
      });

      if (!res.ok) {
        console.error("Failed to fetch executions");
        return null;
      }

      const data = await res.json();
      
      const running: ExecutionItem[] = (data.running || []).map((item: ExecutionItem) => ({
        ...item,
        startedAt: item.startedAt ? new Date(item.startedAt) : null,
      }));
      const queued: ExecutionItem[] = (data.queued || []).map((item: ExecutionItem) => ({
        ...item,
        startedAt: item.startedAt ? new Date(item.startedAt) : null,
      }));
      const runningCapacity = typeof data.runningCapacity === 'number' ? data.runningCapacity : 1;
      const queuedCapacity = typeof data.queuedCapacity === 'number' ? data.queuedCapacity : 10;

      // Update cache unless a newer response already landed
      if (generation > (writtenGenerations.get(cacheKey) ?? 0)) {
        writtenGenerations.set(cacheKey, generation);
        if (projectId) {
          executionsCache[projectId] = {
            running,
            queued,
            runningCapacity,
            queuedCapacity,
            timestamp: Date.now(),
          };
        } else {
           // Fallback for when projectId is missing (should be rare)
           executionsCache["unknown"] = {
             running,
             queued,
             runningCapacity,
             queuedCapacity,
             timestamp: Date.now(),
           };
        }
      }

      // A newer response already landed: hand callers that, never this stale one.
      const latest = executionsCache[cacheKey];
      if ((writtenGenerations.get(cacheKey) ?? 0) > generation && latest) {
        return { running: latest.running, queued: latest.queued, runningCapacity: latest.runningCapacity, queuedCapacity: latest.queuedCapacity };
      }
      return { running, queued, runningCapacity, queuedCapacity };
    } catch (error) {
      console.error("Error fetching executions:", error);
      return null;
    }
  })();
  pendingFetches.set(cacheKey, request);
  // A forced refresh may have replaced this request; only clear our own entry.
  void request.finally(() => {
    if (pendingFetches.get(cacheKey) === request) pendingFetches.delete(cacheKey);
  });

  return request;
}

/**
 * One live connection per tab, shared by every useExecutions() caller (header indicator, its dialog,
 * the sidebar Runs badge): one event stream, one poll and one listener set, opened by the first
 * subscriber and closed by the last.
 */
const listeners = new Set<() => void>();
const subscribedProjects = new Map<string, number>();
let eventSource: EventSource | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let reconnectAttempts = 0;

const emit = () => listeners.forEach((listener) => listener());

async function refreshProject(projectId: string | null, forceRefresh = false): Promise<void> {
  const key = projectId || "unknown";
  const dataPromise = getExecutionsData(projectId, forceRefresh);
  const generation = requestGenerations.get(key) ?? 0;
  const data = await dataPromise;
  // A newer response already landed and emitted; this one is stale.
  if ((writtenGenerations.get(key) ?? 0) > generation) return;
  if (!data && !executionsCache[key]) {
    // A failed first load still settles (empty, default capacity) instead of loading forever.
    executionsCache[key] = {
      running: [], queued: [], runningCapacity: DEFAULT_RUNNING_CAPACITY, queuedCapacity: DEFAULT_QUEUED_CAPACITY, timestamp: 0,
    };
  }
  emit();
}

const refreshAll = (forceRefresh: boolean) => {
  for (const key of subscribedProjects.keys()) void refreshProject(key === "unknown" ? null : key, forceRefresh);
};

function debouncedRefreshAll() {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => refreshAll(true), 300);
}

function openStream() {
  if (eventSource) eventSource.close();
  try {
    const source = new EventSource("/api/executions/events");
    eventSource = source;
    source.onopen = () => {
      reconnectAttempts = 0;
    };
    source.onmessage = debouncedRefreshAll;
    source.onerror = () => {
      source.close();
      eventSource = null;
      const backoff = Math.min(1000 * Math.pow(1.5, reconnectAttempts), 10000);
      reconnectAttempts++;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        if (document.visibilityState !== "hidden" && listeners.size > 0) openStream();
      }, backoff);
    };
  } catch (err) {
    console.error("Failed to initialize SSE:", err);
  }
}

function closeStream() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  eventSource?.close();
  eventSource = null;
}

// Browsers allow six connections per site over plain HTTP (a local self-hosted install), shared by all tabs. A hidden
// tab therefore holds none, and refreshes when it is shown again.
function onVisibilityChange() {
  if (document.visibilityState === "hidden") return closeStream();
  refreshAll(true);
  if (!eventSource) openStream();
}

function start() {
  if (document.visibilityState !== "hidden") openStream();
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener(EXECUTIONS_CHANGED_EVENT, debouncedRefreshAll);
  // Periodic poll as safety net: if SSE events are missed or cache
  // deduplication returns stale data, this self-corrects within 15 seconds.
  pollTimer = setInterval(() => {
    if (document.visibilityState === "visible") refreshAll(true);
  }, POLL_INTERVAL);
}

function stop() {
  document.removeEventListener("visibilitychange", onVisibilityChange);
  window.removeEventListener(EXECUTIONS_CHANGED_EVENT, debouncedRefreshAll);
  if (debounceTimer) clearTimeout(debounceTimer);
  if (pollTimer) clearInterval(pollTimer);
  debounceTimer = pollTimer = null;
  closeStream();
  reconnectAttempts = 0;
}

function subscribe(projectKey: string, listener: () => void): () => void {
  if (listeners.size === 0) start();
  listeners.add(listener);
  subscribedProjects.set(projectKey, (subscribedProjects.get(projectKey) ?? 0) + 1);
  void refreshProject(projectKey === "unknown" ? null : projectKey);
  return () => {
    listeners.delete(listener);
    const left = (subscribedProjects.get(projectKey) ?? 1) - 1;
    if (left > 0) subscribedProjects.set(projectKey, left);
    else subscribedProjects.delete(projectKey);
    if (listeners.size === 0) stop();
  };
}

export function useExecutions(): UseExecutionsReturn {
  const { currentProject } = useProjectContext();
  const projectId = currentProject?.id ?? null;
  const cacheKey = projectId || "unknown";

  const entry = useSyncExternalStore(
    useCallback((listener: () => void) => subscribe(cacheKey, listener), [cacheKey]),
    () => executionsCache[cacheKey],
    () => undefined,
  );
  const refresh = useCallback((forceRefresh = false) => refreshProject(projectId, forceRefresh), [projectId]);

  return {
    running: entry?.running ?? EMPTY,
    queued: entry?.queued ?? EMPTY,
    runningCount: entry?.running.length ?? 0,
    queuedCount: entry?.queued.length ?? 0,
    runningCapacity: entry?.runningCapacity ?? DEFAULT_RUNNING_CAPACITY,
    queuedCapacity: entry?.queuedCapacity ?? DEFAULT_QUEUED_CAPACITY,
    loading: !entry,
    refresh,
  };
}

const EMPTY: ExecutionItem[] = [];
