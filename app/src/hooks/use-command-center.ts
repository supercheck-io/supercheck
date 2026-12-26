import { useQuery, useQueryClient } from "@tanstack/react-query";

import { DASHBOARD_QUERY_KEY } from "@/hooks/use-dashboard";
import { useProjectContext } from "@/hooks/use-project-context";
import type { CommandCenter, Uptime } from "@/lib/command-center/types";
import { useSession } from "@/utils/auth-client";

/** Read on the server with the page. Only for the person and the project it was read for. */
export type CommandCenterSeed = { userId: string; data: CommandCenter };

export const COMMAND_CENTER_REFRESH_MS = 30_000;
const UPTIME_REFRESH_MS = 10 * 60_000;
/** A request that hangs would also stop the next ones. */
const TIMEOUT_MS = 20_000;

export const getCommandCenterQueryKey = (projectId: string | null) => [...DASHBOARD_QUERY_KEY, "command-center", projectId] as const;

async function read<T>(path: string, projectId: string | null): Promise<T> {
  const response = await fetch(path, { cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS), headers: projectId ? { "x-project-id": projectId } : {} });
  if (!response.ok) throw new Error(`Request failed (${response.status})`);
  return response.json();
}

export const fetchCommandCenter = (projectId: string | null) => read<CommandCenter>("/api/command-center", projectId);

export function useCommandCenter(seed: CommandCenterSeed | null) {
  const projectId = useProjectContext().currentProject?.id ?? null;
  const signedIn = useSession().data?.user?.id;
  // While the browser still checks the session, the server's user is the signed-in user.
  const usable = seed && seed.data.project.id === projectId && (!signedIn || signedIn === seed.userId);
  const queryClient = useQueryClient();
  const queryKey = getCommandCenterQueryKey(projectId);
  // The server's own time says how old a page is that the browser kept, for example after Back.
  const readAt = usable ? Date.parse(seed.data.at) : undefined;
  // initialData only fills an empty query, so a newer read replaces what an earlier visit left.
  const cached = queryClient.getQueryData<CommandCenter>(queryKey);
  if (usable && cached && cached.at < seed.data.at) queryClient.setQueryData(queryKey, seed.data, { updatedAt: readAt });
  return useQuery({
    queryKey,
    queryFn: () => fetchCommandCenter(projectId),
    enabled: Boolean(projectId),
    initialData: usable ? seed.data : undefined,
    initialDataUpdatedAt: readAt,
    staleTime: 10_000,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: COMMAND_CENTER_REFRESH_MS,
    // The next refresh is the retry.
    retry: false,
    // A saved copy would show an old answer as if it were true now.
    meta: { persist: false },
  });
}

/** Changes slowly and reads more, so it is asked less often than the rest. */
export function useProjectUptime(enabled: boolean) {
  const projectId = useProjectContext().currentProject?.id ?? null;
  return useQuery({
    queryKey: [...DASHBOARD_QUERY_KEY, "uptime", projectId],
    queryFn: () => read<Uptime | null>("/api/command-center/uptime", projectId),
    enabled: enabled && Boolean(projectId),
    staleTime: UPTIME_REFRESH_MS,
    refetchOnMount: true,
    refetchInterval: UPTIME_REFRESH_MS,
    meta: { persist: false },
  });
}
