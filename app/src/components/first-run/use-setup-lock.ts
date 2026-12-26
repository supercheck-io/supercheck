"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SetupLockInfo } from "@/lib/setup/types";

/** Lock answers that mean this user can no longer write setup here. */
const LOST_ACCESS = new Set([401, 403, 404]);
/** Long enough for a tab that lost the lock mid-create to finish, so both do not create a monitor. */
const RECLAIM_WAIT_MS = 35_000;

/** Take the lock on mount (silently only from an idle tab of the same user), heartbeat every 60 s, release on unmount. Another holder makes it read-only. */
export function useSetupLock(projectId: string, enabled: boolean, initialHolder: SetupLockInfo | null, lockToken: string) {
  const [holder, setHolder] = useState<SetupLockInfo | null>(initialHolder && !initialHolder.mine ? initialHolder : null);
  const [denied, setDenied] = useState(false);
  const held = useRef(false);
  // Claims in flight, from the heartbeat and from Use here / Take over: pagehide must release any of them.
  const pendingClaims = useRef(0);
  // The other tab only checks who holds the lock before it creates something.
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
          // Takeover waits too: the previous holder may still be creating its monitor.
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
