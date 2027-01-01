import { createDataHook, type PaginatedResponse } from "./lib/create-data-hook";
import { useQuery, useQueryClient, useIsRestoring } from "@tanstack/react-query";
import { useProjectContext } from "./use-project-context";
import { useAppConfig } from "./use-app-config";

export interface StatusPage {
  id: string;
  name: string;
  subdomain: string;
  address?: string | null;
  status: string;
  pageDescription: string | null;
  headline: string | null;
  supportUrl: string | null;
  timezone: string | null;
  allowPageSubscribers: boolean | null;
  customDomain: string | null;
  customDomainVerified: boolean | null;
  language: string | null;
  faviconLogo: string | null;
  transactionalLogo: string | null;
  heroCover: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  projectId: string | null;
  organizationId: string;
}

export interface StatusPagesResponse extends PaginatedResponse<StatusPage> {
  statusPageDomain?: string;
  statusPageCnameTarget?: string;
}

interface CreateStatusPageData {
  name: string;
  subdomain: string;
  pageDescription?: string;
  headline?: string;
}

interface UpdateStatusPageData {
  id: string;
  name?: string;
  pageDescription?: string;
  headline?: string;
  status?: string;
}

export const STATUS_PAGES_QUERY_KEY = ["statusPages"] as const;
export const STATUS_PAGE_QUERY_KEY = ["statusPage"] as const;

export function getStatusPagesListQueryKey(projectId: string | null) {
  // Matches createDataHook's getListQueryKey logic: [...key, projectId, filtersJson]
  // Uses JSON string "{}" for empty filters to ensure cache key matching
  return [...STATUS_PAGES_QUERY_KEY, projectId, "{}"] as const;
}

const statusPagesHook = createDataHook<StatusPage, CreateStatusPageData, UpdateStatusPageData>({
  queryKey: STATUS_PAGES_QUERY_KEY,
  endpoint: "/api/status-pages",
  staleTime: 60 * 1000,
  gcTime: 5 * 60 * 1000,
  refetchOnWindowFocus: false,
  refetchOnMount: 'always',  // Always refetch on page visit for fresh data
  singleItemField: "statusPage",
});

export interface UseStatusPagesOptions {
  enabled?: boolean;
}

export function useStatusPages(options: UseStatusPagesOptions = {}) {
  const result = statusPagesHook.useList(options as UseStatusPagesOptions & { [key: string]: unknown });
  const response = result.data as StatusPagesResponse | undefined;
  const {
    statusPageDomain: appConfigStatusPageDomain,
    statusPageCnameTarget: appConfigStatusPageCnameTarget,
    isFetched: isAppConfigFetched,
  } = useAppConfig();
  const resolvedStatusPageDomain =
    response?.statusPageDomain ??
    (isAppConfigFetched ? appConfigStatusPageDomain : undefined);
  const resolvedStatusPageCnameTarget =
    response?.statusPageCnameTarget ??
    (isAppConfigFetched ? appConfigStatusPageCnameTarget : undefined);

  return {
    ...result,
    statusPages: result.items,
    statusPageDomain: resolvedStatusPageDomain,
    statusPageCnameTarget: resolvedStatusPageCnameTarget,
    loading: result.isLoading,
  };
}

export function useStatusPage(statusPageId: string | null) {
  return statusPagesHook.useSingle(statusPageId);
}

export function useStatusPageMutations() {
  const baseMutations = statusPagesHook.useMutations();

  return {
    createStatusPage: baseMutations.create,
    updateStatusPage: baseMutations.update,
    deleteStatusPage: baseMutations.remove,
  };
}

export interface StatusPageMonitor {
  id: string;
  name: string;
  type: string;
  status?: string;
  target?: string;
  frequencyMinutes: number | null;
  enabled: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface StatusPageComponent {
  id: string;
  name: string;
  description: string | null;
  status: string;
  monitors: StatusPageMonitor[];
  monitorIds: string[];
  aggregationMethod: string;
  failureThreshold: number;
  showcase: boolean | null;
  onlyShowIfDegraded: boolean | null;
  position: number | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface StatusPageDetailResponse {
  statusPage: StatusPage & {
    cssBodyBackgroundColor?: string | null;
    cssFontColor?: string | null;
    cssLightFontColor?: string | null;
    cssGreens?: string | null;
    cssYellows?: string | null;
    cssOranges?: string | null;
    cssBlues?: string | null;
    cssReds?: string | null;
    cssBorderColor?: string | null;
    cssGraphColor?: string | null;
    cssLinkColor?: string | null;
    cssNoData?: string | null;
    allowIncidentSubscribers?: boolean | null;
    allowEmailSubscribers?: boolean | null;
    allowWebhookSubscribers?: boolean | null;
    allowSlackSubscribers?: boolean | null;
    allowRssFeed?: boolean | null;
    notificationsFromEmail?: string | null;
    notificationsEmailFooter?: string | null;
  };
  statusPageDomain?: string;
  statusPageCnameTarget?: string;
  components: StatusPageComponent[];
  monitors: StatusPageMonitor[];
  canUpdate: boolean;
  stats?: {
    activeIncidents: number;
    subscribers: number;
    failedMonitors: number;
  };
}

export function useStatusPageDetail(statusPageId: string | null) {
  const queryClient = useQueryClient();
  const { currentProject } = useProjectContext();
  const projectId = currentProject?.id ?? null;
  const isRestoring = useIsRestoring();
  const {
    statusPageDomain: appConfigStatusPageDomain,
    statusPageCnameTarget: appConfigStatusPageCnameTarget,
    isFetched: isAppConfigFetched,
  } = useAppConfig();

  const queryKey = [...STATUS_PAGE_QUERY_KEY, statusPageId, "detail"];

  const query = useQuery<StatusPageDetailResponse>({
    queryKey,
    queryFn: async () => {
      const response = await fetch(`/api/status-pages/${statusPageId}`, {
        headers: { "Content-Type": "application/json" },
      });

      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        // status lets the page tell "not found" from a transient failure
        throw Object.assign(new Error(error.error || `HTTP ${response.status}: ${response.statusText}`), {
          status: response.status,
        });
      }

      return response.json();
    },
    enabled: !!statusPageId && !!projectId,
    staleTime: 60 * 1000,
    gcTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
    refetchOnMount: 'always',
    refetchOnReconnect: false,
    // Note: Removed placeholderData to ensure fresh data is shown immediately after fetch
  });

  // The list shows each page's status too, so a publish or edit refreshes it as well.
  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: STATUS_PAGES_QUERY_KEY, refetchType: 'all' });
    return queryClient.invalidateQueries({ queryKey, refetchType: 'all' });
  };

  const isInitialLoading = query.isPending && query.isFetching && !isRestoring;
  const resolvedStatusPageDomain =
    query.data?.statusPageDomain ??
    (isAppConfigFetched ? appConfigStatusPageDomain : undefined);
  const resolvedStatusPageCnameTarget =
    query.data?.statusPageCnameTarget ??
    (isAppConfigFetched ? appConfigStatusPageCnameTarget : undefined);

  return {
    data: query.data,
    statusPage: query.data?.statusPage ?? null,
    components: query.data?.components ?? [],
    monitors: query.data?.monitors ?? [],
    statusPageDomain: resolvedStatusPageDomain,
    statusPageCnameTarget: resolvedStatusPageCnameTarget,
    canUpdate: query.data?.canUpdate ?? false,
    stats: query.data?.stats ?? {
      activeIncidents: 0,
      subscribers: 0,
      failedMonitors: 0,
    },
    isLoading: isInitialLoading,
    isRestoring,
    error: query.error as Error | null,
    refetch: query.refetch,
    invalidate,
  };
}
