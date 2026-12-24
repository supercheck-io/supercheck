"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { setProjectSetupData, updateProjectSetup } from "@/hooks/use-project-setup";
import type { SetupDraft } from "@/lib/setup/draft-schema";
import { SETUP_STEP_KEYS, type SetupStepKey } from "@/lib/setup/persona";
import type { SetupLockInfo, SetupStateDto, SetupUpdateRequest } from "@/lib/setup/types";

type Tracked = {
  draft: SetupDraft;
  skipped: SetupStepKey[];
  currentStep: SetupStepKey | null;
  statusPageOptOut: boolean;
  status: SetupStateDto["status"];
};
type TrackedKey = keyof Tracked;

/** Lock answers that mean this user can no longer write setup here. */
const LOST_ACCESS = new Set([401, 403, 404]);

export type SaveState = "idle" | "saving" | "saved" | "error";

type StepMark = "completed" | "skipped" | "none";
const markOf = (key: SetupStepKey, completed: readonly SetupStepKey[] | undefined, skipped: readonly SetupStepKey[]): StepMark =>
  skipped.includes(key) ? "skipped" : completed?.includes(key) ? "completed" : "none";

const fromState = (s: SetupStateDto): Tracked => ({
  draft: s.draft,
  skipped: s.skipped,
  currentStep: s.currentStep,
  statusPageOptOut: s.statusPageOptOut,
  status: s.status,
});

/** "pages.0.url: Must be an http(s) URL" style text from the server's 400, else null (a network failure has no reason to show). */
function failureMessage(error: unknown): string | null {
  const failure = error as { status?: number; message?: string; body?: { details?: unknown } };
  if (!failure.status) return null;
  const details = Array.isArray(failure.body?.details) ? failure.body.details.filter((d): d is string => typeof d === "string") : [];
  return details.length > 0 ? details[0] : (failure.message ?? null);
}

const RATE_LIMIT_RETRIES = 3;
const RETRY_AFTER_CAP_S = 30;
/** Rapid recordCreated calls within this window share one save. */
const RECORD_COALESCE_MS = 50;
/** Just past the runner's 30 s ownership-check gap, so a forced-out or taken-over tab has stopped before this one creates. */
const RECLAIM_WAIT_MS = 35_000;

/** PUT, waiting out a 429 for its Retry-After (capped) up to three times; nothing was written, so the same body is safe to resend. */
async function putWithRateLimitRetry(projectId: string, body: SetupUpdateRequest) {
  for (let retry = 0; ; retry++) {
    try {
      return await updateProjectSetup(projectId, body);
    } catch (error) {
      const failure = error as { status?: number; retryAfter?: number };
      if (failure.status !== 429 || retry >= RATE_LIMIT_RETRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(failure.retryAfter ?? 1, RETRY_AFTER_CAP_S) * 1000));
    }
  }
}

/**
 * Local copy of the setup state with debounced, serialized autosave. Writes carry
 * `expectedUpdatedAt`; on a 409 the server state replaces the local one and the user is told.
 */
export function useSetupSession(projectId: string, initial: SetupStateDto, lockToken?: string, debounceMs = 800) {
  const queryClient = useQueryClient();
  const [state, setState] = useState<Tracked>(() => fromState(initial));
  const latest = useRef(state);
  const updatedAt = useRef(initial.updatedAt);
  const dirty = useRef(new Set<TrackedKey>());
  /** Step marks the server last held (or accepted), to tell which ones the user changed locally. */
  const baseMarks = useRef({ completed: initial.draft.completed, skipped: initial.skipped });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const [saveState, setSaveState] = useState<SaveState>("idle");
  /** The status the server holds; `status` changes before it is saved. */
  const [savedStatus, setSavedStatus] = useState(initial.status);
  /** The server's own reason for the last failed save, shown next to "Could not save the draft". */
  const [saveError, setSaveError] = useState<string | null>(null);

  /** Whether the last save attempt persisted everything that was dirty. */
  const lastSaveOk = useRef(true);

  /** Resolves true when everything dirty was persisted. */
  const flush = useCallback((): Promise<boolean> => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    // Each flush reports its own outcome, so a caller is never told about a later save.
    const run = chain.current.then(async (): Promise<boolean> => {
      // A second attempt only follows a 409 whose merge left local changes (created ids, marks, status) to re-save.
      for (let attempt = 0; attempt < 2; attempt++) {
        if (dirty.current.size === 0) return lastSaveOk.current;
        const keys = [...dirty.current];
        dirty.current.clear();
        const body: SetupUpdateRequest = { expectedUpdatedAt: updatedAt.current, lockToken };
        for (const key of keys) (body as Record<string, unknown>)[key] = latest.current[key];
        const sentMarks = { completed: latest.current.draft.completed, skipped: latest.current.skipped };
        setSaveState("saving");
        try {
          const res = await putWithRateLimitRetry(projectId, body);
          updatedAt.current = res.state.updatedAt;
          if (body.status) setSavedStatus(body.status);
          baseMarks.current = sentMarks;
          lastSaveOk.current = true;
          setSaveError(null);
          setSaveState("saved");
          setProjectSetupData(queryClient, projectId, res);
          return true;
        } catch (error) {
          const failure = error as { status?: number; body?: { state?: SetupStateDto } };
          if (!(failure.status === 409 && failure.body?.state)) {
            for (const key of keys) dirty.current.add(key);
            lastSaveOk.current = false;
            setSaveError(failureMessage(error));
            setSaveState("error");
            return false;
          }
          const server = failure.body.state;
          // Dismiss, Finish and the opt-out are the user's own actions: keep them and save them again.
          // The wizard's automatic start (in_progress) is not: it must never reopen a setup dismissed elsewhere.
          const pendingFields = keys.filter(
            (k): k is "status" | "statusPageOptOut" => k === "statusPageOptOut" || (k === "status" && latest.current.status !== "in_progress"),
          );
          const pending = Object.fromEntries(pendingFields.map((k) => [k, latest.current[k]]));
          // Ids this tab created must survive the reload, or a re-run would create them again.
          const local = latest.current.draft.created ?? {};
          const unsaved = Object.entries(local).some(([key, id]) => server.draft.created?.[key] !== id);
          // Ticked requirements are the user's own edits: keep them over the server's copy (it only added suggestions).
          const localReqs = latest.current.draft.tests?.requirements ?? [];
          const keepReqs = localReqs.length > 0 && JSON.stringify(localReqs) !== JSON.stringify(server.draft.tests?.requirements ?? []);
          // Per step: the user's own change wins over the server's copy, otherwise the server's; never both ticked and skipped.
          const mark = (key: SetupStepKey) => {
            const mine = markOf(key, latest.current.draft.completed, latest.current.skipped);
            return mine !== markOf(key, baseMarks.current.completed, baseMarks.current.skipped)
              ? mine
              : markOf(key, server.draft.completed, server.skipped);
          };
          const marks = SETUP_STEP_KEYS.map((key) => [key, mark(key)] as const);
          const mergedCompleted = marks.filter(([, m]) => m === "completed").map(([key]) => key);
          const mergedSkipped = marks.filter(([, m]) => m === "skipped").map(([key]) => key);
          const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));
          const merged = {
            ...server.draft,
            created: { ...server.draft.created, ...local },
            // Neither side ever stored ticks (legacy draft): stay unset so the wizard keeps its fallback.
            completed: server.draft.completed === undefined && latest.current.draft.completed === undefined ? undefined : mergedCompleted,
            ...(keepReqs ? { tests: { ...server.draft.tests, requirements: localReqs } } : {}),
          };
          // A server-side write of what this tab already holds (AI suggestions) is not "somewhere else".
          const same = keys.every((k) => k === "draft") && JSON.stringify({ ...server.draft, created: undefined }) === JSON.stringify({ ...latest.current.draft, created: undefined });
          latest.current = { ...fromState({ ...server, draft: merged, skipped: mergedSkipped }), ...pending };
          baseMarks.current = { completed: server.draft.completed, skipped: server.skipped };
          updatedAt.current = server.updatedAt;
          setSavedStatus(server.status);
          setState(latest.current);
          if (!same) toast.error("Setup was changed somewhere else. Your view was reloaded with the saved version.");
          const keepCompleted = merged.completed !== undefined && (server.draft.completed === undefined || !sameSet(mergedCompleted, server.draft.completed));
          const keepSkipped = !sameSet(mergedSkipped, server.skipped);
          if (!unsaved && !keepReqs && !keepCompleted && !keepSkipped && pendingFields.length === 0) {
            lastSaveOk.current = true;
            setSaveState("idle");
            return true;
          }
          dirty.current.add("draft");
          if (keepSkipped) dirty.current.add("skipped");
          for (const key of pendingFields) dirty.current.add(key);
        }
      }
      lastSaveOk.current = false;
      setSaveState("error");
      return false;
    });
    chain.current = run.then(() => undefined);
    return run;
  }, [projectId, queryClient, lockToken]);

  const patch = useCallback(
    (partial: Partial<Tracked>) => {
      latest.current = { ...latest.current, ...partial };
      setState(latest.current);
      for (const key of Object.keys(partial) as TrackedKey[]) dirty.current.add(key);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void flush(), debounceMs);
    },
    [debounceMs, flush],
  );

  const patchDraft = useCallback(
    (fn: (draft: SetupDraft) => SetupDraft) => patch({ draft: fn(latest.current.draft) }),
    [patch],
  );

  /** A server-side write (AI suggestions) bumped updated_at: take the new version so the next autosave does not 409 and drop local edits. */
  const adoptServerVersion = useCallback((serverUpdatedAt: string) => {
    if (Date.parse(updatedAt.current ?? "") >= Date.parse(serverUpdatedAt)) return;
    updatedAt.current = serverUpdatedAt;
  }, []);

  /** Persist an id into draft.created right away (used by the create runner). */
  const pendingRecord = useRef<Promise<boolean> | null>(null);
  const recordCreated = useCallback(
    async (key: string, id: string) => {
      patch({ draft: { ...latest.current.draft, created: { ...latest.current.draft.created, [key]: id } } });
      // Calls inside the window share one PUT, so a burst of created items stays under the write limit.
      // Each call waits on the save it joined, not on a later save's outcome.
      const saved = (pendingRecord.current ??= new Promise<boolean>((resolve) =>
        setTimeout(() => {
          pendingRecord.current = null;
          void flush().then(resolve);
        }, RECORD_COALESCE_MS),
      ));
      // Rejecting shows the item as failed to record instead of silently succeeding.
      if (!(await saved)) throw new Error("Created, but your progress could not be saved. Check your connection and retry.");
    },
    [patch, flush],
  );
  const getCreated = useCallback(() => latest.current.draft.created ?? {}, []);

  useEffect(() => () => void flush(), [flush]);

  return { ...state, savedStatus, saveState, saveError, patch, patchDraft, flush, recordCreated, getCreated, adoptServerVersion };
}

/** Take the lock on mount (silently only from an idle tab of the same user), heartbeat every 60 s, release on unmount. Another holder makes it read-only. */
export function useSetupLock(projectId: string, enabled: boolean, initialHolder: SetupLockInfo | null, lockToken: string) {
  const [holder, setHolder] = useState<SetupLockInfo | null>(initialHolder && !initialHolder.mine ? initialHolder : null);
  const [denied, setDenied] = useState(false);
  const held = useRef(false);
  // Claims in flight, from the heartbeat and from Use here / Take over: pagehide must release any of them.
  const pendingClaims = useRef(0);
  // The other tab only notices a forced reclaim at its next throttled ownership check (30 s in create-runner).
  // Kept in sessionStorage so a reload of this tab right after a takeover still waits out the old tab.
  const reclaimKey = `supercheck:setup-reclaim-until:${projectId}`;
  const [now, setNow] = useState(() => Date.now());
  const [reclaimUntil, setReclaimUntil] = useState(0);
  // Read after mount, so the first render matches the server's (storage is browser-only).
  useEffect(() => {
    // Storage can be blocked (Safari "Block all cookies", partitioned frames); then the wait lives in memory only.
    try {
      const saved = Number(window.sessionStorage.getItem(reclaimKey));
      if (saved > Date.now()) {
        setNow(Date.now());
        setReclaimUntil((current) => Math.max(current, saved));
      }
    } catch {
      // Nothing saved to resume.
    }
  }, [reclaimKey]);
  useEffect(() => {
    if (reclaimUntil <= Date.now()) return;
    const tick = setInterval(() => {
      setNow(Date.now());
      if (Date.now() >= reclaimUntil) clearInterval(tick);
    }, 1000);
    return () => clearInterval(tick);
  }, [reclaimUntil]);
  const url = `/api/projects/${projectId}/setup/lock`;
  // The token identifies this tab: two tabs of the same user must not both hold the lock.
  const post = useCallback(
    (takeover = false, reclaim = false, force = false): RequestInit => ({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lockToken, ...(takeover ? { takeover: true } : {}), ...(reclaim ? { reclaim: true } : {}), ...(force ? { force: true } : {}) }),
    }),
    [lockToken],
  );
  const drop = useMemo<RequestInit>(
    () => ({ method: "DELETE", keepalive: true, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ lockToken }) }),
    [lockToken],
  );

  const claim = useCallback(
    async (takeover: boolean) => {
      pendingClaims.current += 1;
      try {
        const res = await fetch(url, takeover ? post(true) : post(false, true, true));
        if (res.ok) {
          held.current = true;
          setHolder(null);
          setDenied(false);
          // Takeover waits too: the previous holder may still be mid-Create until its next ownership check.
          const until = Date.now() + RECLAIM_WAIT_MS;
          setNow(Date.now());
          setReclaimUntil(until);
          try {
            window.sessionStorage.setItem(reclaimKey, String(until));
          } catch {
            // Blocked storage: the lock is still this tab's; only a reload loses the wait.
          }
        } else if (LOST_ACCESS.has(res.status)) {
          held.current = false;
          setDenied(true);
        }
        return res.ok;
      } finally {
        pendingClaims.current -= 1;
      }
    },
    [url, post, reclaimKey],
  );

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const release = () => {
      if (held.current) void fetch(url, drop).catch(() => undefined);
      held.current = false;
    };
    // An unmount releases an in-flight claim when it answers (below); a page that goes away never sees the answer,
    // so release it now, or the reloaded page reads it as another tab.
    const onPageHide = () => {
      if (pendingClaims.current > 0 && !held.current) void fetch(url, drop).catch(() => undefined);
      release();
    };
    const take = async (first = false) => {
      pendingClaims.current += 1;
      try {
        const res = await fetch(url, post(false, first));
        if (cancelled) {
          // Unmounted while the claim was in flight: it still took the lock, so give it back.
          if (res.ok) void fetch(url, drop).catch(() => undefined);
          return;
        }
        if (res.status === 423) {
          const body = (await res.json().catch(() => ({}))) as { lock?: SetupLockInfo };
          held.current = false;
          // A 423 comes after the access check, so access is back: show the lock, not the denied banner.
          setDenied(false);
          setHolder(body.lock ?? { userId: "", userName: null, lockedAt: new Date().toISOString(), mine: false });
        } else if (res.ok) {
          held.current = true;
          setHolder(null);
          setDenied(false);
        } else if (LOST_ACCESS.has(res.status)) {
          // Signed out, no longer allowed to edit, or the project is gone (404): stop writing, like a lost lock.
          held.current = false;
          setDenied(true);
        }
      } catch {
        // A missed heartbeat is retried on the next tick; the lock expires only after 15 minutes.
      } finally {
        pendingClaims.current -= 1;
      }
    };
    void take(true);
    const interval = setInterval(() => void take(), 60_000);
    // Closing the tab never runs the unmount cleanup reliably, so release on pagehide too.
    window.addEventListener("pagehide", onPageHide);
    return () => {
      cancelled = true;
      clearInterval(interval);
      window.removeEventListener("pagehide", onPageHide);
      release();
    };
  }, [url, enabled, post, drop]);

  /** Re-claim before a long action writes more; false only when another tab or person holds the lock now. */
  const heartbeat = useCallback(async () => {
    try {
      const res = await fetch(url, post());
      if (LOST_ACCESS.has(res.status)) {
        held.current = false;
        setDenied(true);
        return false;
      }
      if (res.status !== 423) return true;
      const body = (await res.json().catch(() => ({}))) as { lock?: SetupLockInfo };
      held.current = false;
      setHolder(body.lock ?? { userId: "", userName: null, lockedAt: new Date().toISOString(), mine: false });
      return false;
    } catch {
      return true; // offline: the item's own request fails and reports it
    }
  }, [url, post]);

  /** Needs project:update on the server; the previous holder turns read-only on their next heartbeat. */
  const takeOver = useCallback(async () => {
    try {
      return await claim(true);
    } catch {
      return false;
    }
  }, [claim]);

  /** "Use this tab instead": explicit reclaim from the user's own other tab; that tab turns read-only on its next heartbeat. */
  const useHere = useCallback(async () => {
    try {
      return await claim(false);
    } catch {
      return false;
    }
  }, [claim]);

  const reclaimWaitSeconds = Math.max(0, Math.ceil((reclaimUntil - now) / 1000));
  return { holder, denied, readOnly: holder !== null || denied, takeOver, useHere, heartbeat, reclaimWaitSeconds };
}
