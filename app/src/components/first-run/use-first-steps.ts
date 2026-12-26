"use client";

import { useQuery } from "@tanstack/react-query";

import type { FirstSteps } from "@/lib/first-run/types";

export const FIRST_STEPS_QUERY_KEY = ["first-steps"] as const;

/** The next steps of a project, ticked from real data; read again when the person comes back to the tab. */
export function useFirstSteps(projectId: string | null) {
  return useQuery({
    queryKey: [...FIRST_STEPS_QUERY_KEY, projectId],
    queryFn: async (): Promise<FirstSteps> => {
      const res = await fetch(`/api/projects/${projectId}/first-steps`, { cache: "no-store" });
      if (!res.ok) throw new Error(`Request failed (${res.status})`);
      return res.json();
    },
    enabled: Boolean(projectId),
    staleTime: 10_000,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    // Keeps the watched site current: quickly until its first result, then slowly.
    refetchInterval: ({ state: { data } }) => (data?.monitor ? (data.monitor.recent.length === 0 ? 5_000 : 60_000) : false),
    // A saved copy would show an old tick for a moment after each visit.
    meta: { persist: false },
  });
}

/** How many of the steps this person can do are done. */
export function stepProgress(steps: FirstSteps) {
  const all = [steps.alert, steps.team, steps.onCall, steps.statusPage].filter((step) => step !== undefined);
  return { done: all.filter((step) => step.done).length, total: all.length };
}
