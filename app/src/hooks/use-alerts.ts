import { useQuery, useQueryClient, useMutation, useIsRestoring, keepPreviousData } from "@tanstack/react-query";
import { useOpenedProjectId, useProjectContext } from "./use-project-context";
import { PROJECT_HEADER } from "@/lib/project-header";
import type {
  NotificationProviderType,
  NotificationProviderConfig,
} from "@/db/schema";
import type { AlertHistory as AlertHistorySchema } from "@/components/alerts/schema";

export interface NotificationProvider {
  id: string;
  name: string;
  type: NotificationProviderType;
  config: NotificationProviderConfig;
  isEnabled: boolean;
  createdAt: string;
  updatedAt?: string;
  lastUsed?: string;
  /** Newest delivery in the last 7 days. */
  health?: { state: "ok" | "auth_failed" | "failing" | "unknown"; at: string | null };
  /** Newest result of the row menu's Send test message / Send test page (kept 7 days). */
  lastTest?: { state: "ok" | "auth_failed" | "failing" | "unknown"; at: string | null } | null;
  /** Live monitors and jobs that send to this channel, and whether the incident policy does. */
  usage?: { monitors: number; jobs: number; policy: boolean };
  isInUse?: boolean;
  /** The stored settings cannot be read, so nothing can be sent. */
  configUnavailable?: boolean;
  maskedFields?: string[];
  createdByName?: string | null;
  createdByImage?: string | null;
}

export type AlertHistory = AlertHistorySchema;

export const NOTIFICATION_PROVIDERS_QUERY_KEY = ["notification-providers"] as const;
export const ALERTS_HISTORY_QUERY_KEY = ["alerts-history"] as const;

export function getNotificationProvidersQueryKey(projectId: string | null) {
  return [...NOTIFICATION_PROVIDERS_QUERY_KEY, projectId] as const;
}

export async function fetchNotificationProviders(projectId?: string | null): Promise<NotificationProvider[]> {
  const headers: Record<string, string> = {};
  if (projectId) {
    headers["x-project-id"] = projectId;
  }
  
  const response = await fetch("/api/notification-providers", {
    headers
  });

  if (!response.ok) {
    throw new Error("Failed to fetch notification providers");
  }
  return response.json();
}

/** Matches the history route's MAX_LIMIT. */
export const ALERT_HISTORY_LIMIT = 200;

export async function fetchAlertHistory(projectId?: string | null): Promise<AlertHistory[]> {
  const headers: Record<string, string> = {};
  if (projectId) {
    headers["x-project-id"] = projectId;
  }

  const response = await fetch(`/api/alerts/history?limit=${ALERT_HISTORY_LIMIT}`, {
    headers
  });

  if (!response.ok) {
    throw new Error("Failed to fetch alert history");
  }
  return response.json();
}

export function useNotificationProviders() {
  const { currentProject, loading: isProjectLoading } = useProjectContext();
  const projectId = currentProject?.id ?? null;
  const queryClient = useQueryClient();
  const isRestoring = useIsRestoring();

  const queryKey = [...NOTIFICATION_PROVIDERS_QUERY_KEY, projectId];

  const query = useQuery({
    queryKey,
    queryFn: () => fetchNotificationProviders(projectId),
    enabled: !!projectId,
    staleTime: 30 * 1000,  // 30 seconds - alerts need to be responsive
    refetchOnWindowFocus: false,
    refetchOnMount: 'always',  // Always refetch on page visit for fresh data
    refetchOnReconnect: false,
    // Note: Removed placeholderData to ensure fresh data is shown immediately after fetch
  });

  const invalidate = () =>
    queryClient.invalidateQueries({ 
      queryKey: NOTIFICATION_PROVIDERS_QUERY_KEY, 
      refetchType: 'all' 
    });

  const isInitialLoading = isProjectLoading || (!!projectId && isRestoring) || query.isLoading;

  return {
    providers: query.data ?? [],
    isLoading: isInitialLoading,
    error: query.error as Error | null,
    refetch: query.refetch,
    invalidate,
  };
}

export function useAlertHistory() {
  const { currentProject, loading: isProjectLoading } = useProjectContext();
  const projectId = currentProject?.id ?? null;
  const queryClient = useQueryClient();
  const isRestoring = useIsRestoring();

  const queryKey = [...ALERTS_HISTORY_QUERY_KEY, projectId];

  const query = useQuery({
    queryKey,
    queryFn: () => fetchAlertHistory(projectId),
    enabled: !!projectId,
    staleTime: 30 * 1000,  // 30 seconds - alert history should be responsive
    refetchOnWindowFocus: false,
    refetchOnMount: 'always',  // Always refetch on page visit for fresh data
    refetchOnReconnect: false,
    // Note: Removed placeholderData to ensure fresh data is shown immediately after fetch
  });

  const invalidate = () =>
    queryClient.invalidateQueries({ 
      queryKey: ALERTS_HISTORY_QUERY_KEY, 
      refetchType: 'all' 
    });

  const isInitialLoading = isProjectLoading || (!!projectId && isRestoring) || query.isLoading;

  return {
    alertHistory: query.data ?? [],
    isLoading: isInitialLoading,
    error: query.error as Error | null,
    refetch: query.refetch,
    invalidate,
  };
}

export function useNotificationProviderMutations() {
  const queryClient = useQueryClient();
  const openedProjectId = useOpenedProjectId();

  const createProvider = useMutation({
    mutationFn: async (data: { type: string; config: Record<string, unknown> }) => {
      const response = await fetch("/api/notification-providers", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(openedProjectId ? { [PROJECT_HEADER]: openedProjectId } : {}) },
        body: JSON.stringify({
          name: (data.config as Record<string, unknown>)?.name || `New ${data.type} Channel`,
          type: data.type,
          config: data.config,
        }),
      });
      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || "Failed to create notification channel");
      }
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: NOTIFICATION_PROVIDERS_QUERY_KEY, refetchType: 'all' });
    },
  });

  const updateProvider = useMutation({
    mutationFn: async (data: { id: string; type: string; config: Record<string, unknown> }) => {
      const response = await fetch(`/api/notification-providers/${data.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...(openedProjectId ? { [PROJECT_HEADER]: openedProjectId } : {}) },
        body: JSON.stringify({
          name: (data.config as Record<string, unknown>)?.name,
          type: data.type,
          config: data.config,
        }),
      });
      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || "Failed to update notification channel");
      }
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: NOTIFICATION_PROVIDERS_QUERY_KEY, refetchType: 'all' });
    },
  });

  const deleteProvider = useMutation({
    mutationFn: async (id: string) => {
      const response = await fetch(`/api/notification-providers/${id}`, {
        method: "DELETE",
        headers: openedProjectId ? { [PROJECT_HEADER]: openedProjectId } : undefined,
      });
      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || "Failed to delete notification channel");
      }
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: NOTIFICATION_PROVIDERS_QUERY_KEY, refetchType: 'all' });
    },
  });

  return {
    createProvider,
    updateProvider,
    deleteProvider,
  };
}
