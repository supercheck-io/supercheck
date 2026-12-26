"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { track } from "@/lib/analytics/track";
import { checkNow, latestResult, type CheckResult, type WatchedSite } from "./first-monitor";

const POLL_MS = 2_000;
const SLOW_AFTER_MS = 60_000;
/** How long the finished check stays on screen, so its certificate line can be read before the result replaces it. */
const FINISHED_MS = 1_200;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Results of one check from several locations count as the same check. */
const keyOf = (result: CheckResult | null) => result && (result.executionGroupId ?? result.id);

/** Follows the checks of the first monitor: waits for a result newer than the last one shown, for as long as the page is open. */
export function useFirstCheck(projectId: string) {
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<CheckResult | null>(null);
  const [slow, setSlow] = useState(false);
  const [waitSeconds, setWaitSeconds] = useState(0);
  const seen = useRef<string | null>(null);
  const lastUrl = useRef<string | null>(null);
  const counted = useRef(false);
  // Each new wait, and leaving the page, ends the one before it.
  const run = useRef(0);
  useEffect(() => () => void (run.current += 1), []);

  /** `start` asks for a check now; the first check of a new monitor starts by itself. */
  const follow = useCallback(
    async (site: WatchedSite, start: boolean) => {
      const mine = ++run.current;
      const stale = () => run.current !== mine;
      const previous = result;
      const sameAddress = lastUrl.current === site.url;
      lastUrl.current = site.url;
      setResult(null);
      setSlow(false);
      setWaitSeconds(0);
      setRunning(true);
      if (start) {
        try {
          // A result that landed meanwhile belongs to the check before this one.
          seen.current = keyOf(await latestResult(projectId, site)) ?? seen.current;
          for (let wait = await checkNow(projectId, site); wait > 0; wait = await checkNow(projectId, site)) {
            if (stale()) return;
            setWaitSeconds(wait);
            await sleep(wait * 1000);
            if (stale()) return;
          }
        } catch (error) {
          // The last answer still stands for the same address. A new one has none yet, so wait for its scheduled check.
          if (sameAddress && !stale()) {
            setResult(previous);
            setRunning(false);
            throw error;
          }
        }
        setWaitSeconds(0);
      }
      const since = Date.now();
      while (!stale()) {
        // A failed read is tried again: the check itself goes on without this page.
        const latest = await latestResult(projectId, site).catch(() => null);
        if (stale()) return;
        if (latest && keyOf(latest) !== seen.current) {
          seen.current = keyOf(latest);
          if (!counted.current) {
            counted.current = true;
            void track("first_result_seen");
          }
          setResult(latest);
          if (latest.isUp && latest.details?.sslCertificate?.validTo) await sleep(FINISHED_MS);
          if (!stale()) setRunning(false);
          return;
        }
        if (Date.now() - since > SLOW_AFTER_MS) setSlow(true);
        await sleep(POLL_MS);
      }
    },
    [projectId, result],
  );

  return { running, result, slow, waitSeconds, follow };
}
