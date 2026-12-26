"use client";

import { useEffect, useRef } from "react";

import { useAppConfig } from "@/hooks/use-app-config";
import { useSaveAttribution } from "@/hooks/use-project-setup";
import { isTracking, track } from "@/lib/analytics/track";
import { attributionFromQuery } from "@/lib/attribution";

const SENT_KEY = "sc_signup_finished_sent";

/** Sets the marker and returns whether it was already set (false when storage is unavailable). */
function alreadySent(): boolean {
  try {
    if (sessionStorage.getItem(SENT_KEY)) return true;
    sessionStorage.setItem(SENT_KEY, "1");
  } catch {
    // Storage blocked: send the event rather than lose it.
  }
  return false;
}

/** Counts the signup and sends its campaign tags, once, on the first page a new Cloud account reaches. */
export function useSignupOnce(role: "creator" | "member", isNew: boolean) {
  const { isSelfHosted, isFetched, error } = useAppConfig();
  const { mutate: sendAttribution } = useSaveAttribution();
  const sent = useRef(false);
  // A failed config load falls back to the Cloud defaults, which would be wrong on a self-hosted install.
  const ready = isNew && isFetched && !error && !isSelfHosted;
  useEffect(() => {
    if (!ready || sent.current) return;
    sent.current = true;
    // The analytics event reads the same sanitized tags from this page's URL (see posthog-privacy).
    const attribution = attributionFromQuery(new URLSearchParams(window.location.search));
    if (isTracking() && !alreadySent()) {
      void track("signup_finished", { role, referrer_host: attribution?.referrerHost }).then((taken) => {
        // posthog-js failed to load: drop the marker so a reload can still count the signup.
        if (!taken) {
          try {
            sessionStorage.removeItem(SENT_KEY);
          } catch {
            // Storage blocked: nothing was stored.
          }
        }
      });
    }
    if (attribution?.source) sendAttribution({ attribution });
  }, [ready, role, sendAttribution]);
}
