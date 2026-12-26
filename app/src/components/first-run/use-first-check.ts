"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { track } from "@/lib/analytics/track";
import { checkNow, readChecks, type CheckResult, type WatchedSite } from "./first-monitor";

const POLL_MS = 2_000;
const SLOW_AFTER_MS = 60_000;
/** How long the finished check stays on screen, so its certificate line can be read before the result replaces it. */
const FINISHED_MS = 1_200;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Follows the checks of the first monitor: waits for a verdict newer than the last one shown, for as long as the page is open. */
export function useFirstCheck(projectId: string) {
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<CheckResult | null>(null);
  const [slow, setSlow] = useState(false);
  const [waitSeconds, setWaitSeconds] = useState(0);
  const seen = useRef<string | null>(null);
  const counted = useRef(false);
  // Each new wait, and leaving the page, ends the one before it.
  const run = useRef(0);
  useEffect(() => () => void (run.current += 1), []);

  /**
   * `start` asks for a check now. Creating or changing the monitor starts one by itself; after a change,
   * `since` leaves out checks that began before it.
   */
  const follow = useCallback(
    async (site: WatchedSite, { start = false, since = 0 }: { start?: boolean; since?: number } = {}) => {
      const mine = ++run.current;
      const stale = () => run.current !== mine;
      const previous = result;
      setResult(null);
      setSlow(false);
      setWaitSeconds(0);
      setRunning(true);
      if (start) {
        try {
          // A result that landed meanwhile belongs to the check before this one.
          seen.current = (await readChecks(projectId, site))?.newest ?? seen.current;
          for (let wait = await checkNow(projectId, site); wait > 0; wait = await checkNow(projectId, site)) {
            if (stale()) return;
            setWaitSeconds(wait);
            await sleep(wait * 1000);
            if (stale()) return;
          }
        } catch (error) {
          if (stale()) return;
          setResult(previous);
          setRunning(false);
          throw error;
        }
        setWaitSeconds(0);
      }
      const waitingFrom = Date.now();
      while (!stale()) {
        // A failed read is tried again: the check itself goes on without this page.
        const judged = (await readChecks(projectId, site).catch(() => null))?.judged;
        if (stale()) return;
        if (judged && judged.key !== seen.current && judged.startedAt >= since) {
          const latest = judged.result;
          seen.current = judged.key;
          if (!counted.current) {
            counted.current = true;
            void track("first_result_seen");
          }
          setResult(latest);
          if (latest.isUp && latest.details?.sslCertificate?.validTo) await sleep(FINISHED_MS);
          if (!stale()) setRunning(false);
          return;
        }
        if (Date.now() - waitingFrom > SLOW_AFTER_MS) setSlow(true);
        await sleep(POLL_MS);
      }
    },
    [projectId, result],
  );

  return { running, result, slow, waitSeconds, follow };
}
