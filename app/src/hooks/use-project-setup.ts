"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { useShellBootstrap } from "@/components/shell-bootstrap";
import { seededQueryOptions } from "@/lib/query-seed";
import type { Attribution } from "@/lib/attribution";
import type {
  SetupResponse,
  SetupUpdateRequest,
  UserPreferencesDto,
} from "@/lib/setup/types";

export const PROJECT_SETUP_QUERY_KEY = ["project-setup"] as const;
export const getProjectSetupQueryKey = (projectId: string | null | undefined) =>
  [...PROJECT_SETUP_QUERY_KEY, projectId ?? "none"] as const;
export const USER_PREFERENCES_QUERY_KEY = ["user-preferences"] as const;

// Setup state and the "seen" flag decide where /setup sends the user. The saved query cache is written on a
// throttle, so a reload right after a write restored the old value and bounced between /setup, /setup/welcome and "/".
const MEMORY_ONLY = { persist: false } as const;

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(
      (body as { error?: string }).error ?? `Request failed (${response.status})`,
    ) as Error & { status?: number; body?: unknown; retryAfter?: number };
    error.status = response.status;
    error.retryAfter = Number(response.headers?.get("Retry-After")) || undefined;
    error.body = body;
    throw error;
  }
  return body as T;
}

export async function fetchProjectSetup(projectId: string): Promise<SetupResponse> {
  return readJson(await fetch(`/api/projects/${projectId}/setup`, { cache: "no-store" }));
}

export async function updateProjectSetup(
  projectId: string,
  body: SetupUpdateRequest,
): Promise<SetupResponse> {
  return readJson(
    await fetch(`/api/projects/${projectId}/setup`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

/** Setup state for a project; disabled until a project id is known. */
export function useProjectSetup(projectId: string | null | undefined) {
  return useQuery({
    queryKey: getProjectSetupQueryKey(projectId),
    queryFn: () => fetchProjectSetup(projectId as string),
    enabled: Boolean(projectId),
    staleTime: 30_000,
    retry: 1,
    meta: MEMORY_ONLY,
  });
}

export async function fetchUserPreferences(): Promise<UserPreferencesDto> {
  return readJson(await fetch("/api/me/preferences", { cache: "no-store" }));
}

export function useUserPreferences() {
  const bootstrap = useShellBootstrap();
  return useQuery({
    queryKey: USER_PREFERENCES_QUERY_KEY,
    queryFn: fetchUserPreferences,
    ...seededQueryOptions(bootstrap?.preferences, bootstrap?.readAt),
    staleTime: 5 * 60_000,
    retry: 1,
    meta: MEMORY_ONLY,
  });
}

/** Marks the first setup page as seen; `setupEmails` is sent only where that question was shown. */
export async function savePreferences(body: { persona: UserPreferencesDto["persona"]; setupEmails?: boolean }): Promise<UserPreferencesDto> {
  return readJson(
    await fetch("/api/me/preferences", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      // The welcome page waits for this before it opens the dashboard.
      signal: AbortSignal.timeout(10_000),
    }),
  );
}

/** Best-effort: campaign tags and the optional "How did you hear about us?" answer are saved once; a failure never blocks setup. */
export function useSaveAttribution() {
  return useMutation({
    mutationFn: async (body: { heardAbout?: string; attribution?: Attribution }) => {
      await fetch("/api/me/heard-about", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    },
  });
}
