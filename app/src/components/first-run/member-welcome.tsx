"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";

import { useAppConfig } from "@/hooks/use-app-config";
import { savePreferences, USER_PREFERENCES_QUERY_KEY, useUserPreferences } from "@/hooks/use-project-setup";
import type { MemberFirstScreen } from "@/lib/first-run/types";
import { FirstRunSkeleton } from "./first-run-page";
import { MemberScreen } from "./member-screen";
import { useSignupOnce } from "./use-signup-once";

/**
 * /setup/welcome: where an invited person lands. Counts the signup once, then shows what they can do here,
 * once per organization. Without a screen it goes straight to the dashboard.
 */
export function MemberWelcome({ screen: loaded }: { screen: MemberFirstScreen | null }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  // Kept from the first render: once it is saved as seen, a refresh of the page has no screen any more.
  const [screen] = useState(loaded);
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
    // Not after a failed read: saving would hide that a new person was never counted.
    const save =
      prefs.data && (isNew || screen)
        ? savePreferences({ persona: prefs.data.persona })
            .then((saved) => queryClient.setQueryData(USER_PREFERENCES_QUERY_KEY, saved))
            .catch(() => undefined)
        : Promise.resolve();
    // Nothing here is worth keeping the person from the dashboard.
    if (!screen) void save.then(() => router.replace("/"));
  }, [settled, isNew, screen, prefs.data, queryClient, router]);
  // Not before it is settled: leaving earlier would lose the signup count and the save.
  // Replaced, so Back does not open the screen again.
  return screen && settled ? <MemberScreen screen={screen} onLeave={(href) => router.replace(href)} /> : <FirstRunSkeleton />;
}
