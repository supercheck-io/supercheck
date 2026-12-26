"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";

import { useAppConfig } from "@/hooks/use-app-config";
import { savePreferences, USER_PREFERENCES_QUERY_KEY, useUserPreferences } from "@/hooks/use-project-setup";
import { FirstRunSkeleton } from "./first-run-page";
import { useSignupOnce } from "./use-signup-once";

/** /setup/welcome: where an invited person lands. Counts the signup once, then goes to the dashboard. */
export function MemberWelcome() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const prefs = useUserPreferences();
  const isNew = prefs.data?.seen === false;
  const saving = useRef(false);
  // Declared first, so the signup is counted before the page changes.
  useSignupOnce("member", isNew);
  // The signup is only counted once the config says this is Cloud.
  const { isFetched } = useAppConfig();
  const settled = isFetched && (prefs.isError || prefs.data !== undefined);
  useEffect(() => {
    if (!settled || saving.current) return;
    saving.current = true;
    const save = isNew ? savePreferences({ persona: null }).then((saved) => queryClient.setQueryData(USER_PREFERENCES_QUERY_KEY, saved)).catch(() => undefined) : Promise.resolve();
    // Nothing here is worth keeping the person from the dashboard.
    void save.then(() => router.replace("/"));
  }, [settled, isNew, queryClient, router]);
  return <FirstRunSkeleton />;
}
