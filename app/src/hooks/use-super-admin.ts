import { useQuery, useQueryClient, useIsRestoring } from "@tanstack/react-query";

export interface SystemStats {
  users: {
    totalUsers: number;
    newUsersThisMonth: number;
    activeUsers: number;
    bannedUsers: number;
  };
  organizations: {
    totalOrganizations: number;
    totalProjects: number;
    totalJobs: number;
    totalTests: number;
    totalMonitors: number;
    totalRuns: number;
  };
}

export interface AdminUser {
  id: string;
  name: string;
  email: string;
  role: string;
  createdAt: string;
  banned: boolean;
  banReason?: string;
  banExpires?: string;
  twoFactorEnabled?: boolean | null;
}

export interface AdminOrganization {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
  deletionRequestedAt?: string | null;
  deletionPurgeAfter?: string | null;
  onCallEnabledAt?: string | null;
  _count?: {
    members: number;
    projects: number;
  };
}

export const SUPER_ADMIN_STATS_QUERY_KEY = ["super-admin", "stats"] as const;
// "v2": the cached value changed from AdminUser[] to { users, truncated }; the key change drops old persisted copies.
export const SUPER_ADMIN_USERS_QUERY_KEY = ["super-admin", "users", "v2"] as const;
export const SUPER_ADMIN_ORGS_QUERY_KEY = ["super-admin", "organizations"] as const;

export async function fetchSuperAdminStats(): Promise<SystemStats> {
  const response = await fetch("/api/admin/stats");
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = await response.json();
  if (!data.success) throw new Error(data.error || "Failed to fetch stats");
  return data.data;
}

/** The users API returns at most 200 per page (newest first, by id), so read every page. */
const USERS_PAGE_SIZE = 200;
/** Stops a server that ignores offset from looping forever: 100 pages is 20,000 users. */
const MAX_USER_PAGES = 100;
/** The most users the list loads; past this it is incomplete. */
export const MAX_LISTED_USERS = USERS_PAGE_SIZE * MAX_USER_PAGES;

/** `truncated` is true when users exist past the page cap (the API reports hasMore on any full page, so a probe confirms). */
export async function fetchSuperAdminUsers(): Promise<{ users: AdminUser[]; truncated: boolean }> {
  const users = new Map<string, AdminUser>();
  for (let page = 0; page < MAX_USER_PAGES; page++) {
    const response = await fetch(`/api/admin/users?limit=${USERS_PAGE_SIZE}&offset=${page * USERS_PAGE_SIZE}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (!data.success) throw new Error(data.error || "Failed to fetch users");
    // A sign-up between pages shifts the window by one: keep each user once.
    for (const user of data.data as AdminUser[]) users.set(user.id, user);
    if (!data.pagination?.hasMore || data.data.length < USERS_PAGE_SIZE) return { users: [...users.values()], truncated: false };
  }
  const probe = await fetch(`/api/admin/users?limit=1&offset=${MAX_LISTED_USERS}`);
  if (!probe.ok) throw new Error(`HTTP ${probe.status}`);
  const probeData = await probe.json();
  if (!probeData.success) throw new Error(probeData.error || "Failed to fetch users");
  return { users: [...users.values()], truncated: probeData.data.length > 0 };
}

export async function fetchSuperAdminOrganizations(): Promise<AdminOrganization[]> {
  const response = await fetch("/api/admin/organizations?limit=10000&offset=0&stats=true");
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = await response.json();
  if (!data.success) throw new Error(data.error || "Failed to fetch organizations");
  return data.data;
}

export function useSuperAdminStats() {
  const isRestoring = useIsRestoring();

  const query = useQuery({
    queryKey: SUPER_ADMIN_STATS_QUERY_KEY,
    queryFn: fetchSuperAdminStats,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
    refetchOnMount: 'always',
    refetchOnReconnect: false,
  });

  const isInitialLoading = query.isPending && query.isFetching && !isRestoring;

  return {
    stats: query.data ?? null,
    isLoading: isInitialLoading,
    isFetching: query.isFetching,
    error: query.error as Error | null,
    refetch: query.refetch,
  };
}

export function useSuperAdminUsers() {
  const isRestoring = useIsRestoring();

  const query = useQuery({
    queryKey: SUPER_ADMIN_USERS_QUERY_KEY,
    queryFn: fetchSuperAdminUsers,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
    refetchOnMount: 'always',
    refetchOnReconnect: false,
  });

  const isInitialLoading = query.isPending && query.isFetching && !isRestoring;

  return {
    users: query.data?.users ?? [],
    truncated: query.data?.truncated ?? false,
    isLoading: isInitialLoading,
    isFetching: query.isFetching,
    error: query.error as Error | null,
    refetch: query.refetch,
  };
}

export function useSuperAdminOrganizations() {
  const isRestoring = useIsRestoring();

  const query = useQuery({
    queryKey: SUPER_ADMIN_ORGS_QUERY_KEY,
    queryFn: fetchSuperAdminOrganizations,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
    refetchOnMount: 'always',
    refetchOnReconnect: false,
  });

  const isInitialLoading = query.isPending && query.isFetching && !isRestoring;

  return {
    organizations: query.data ?? [],
    isLoading: isInitialLoading,
    isFetching: query.isFetching,
    error: query.error as Error | null,
    refetch: query.refetch,
  };
}

export function useSuperAdminDataInvalidation() {
  const queryClient = useQueryClient();

  return {
    invalidateStats: () => queryClient.invalidateQueries({ queryKey: SUPER_ADMIN_STATS_QUERY_KEY }),
    invalidateUsers: () => queryClient.invalidateQueries({ queryKey: SUPER_ADMIN_USERS_QUERY_KEY }),
    invalidateOrganizations: () => queryClient.invalidateQueries({ queryKey: SUPER_ADMIN_ORGS_QUERY_KEY }),
    invalidateAll: () => {
      queryClient.invalidateQueries({ queryKey: SUPER_ADMIN_STATS_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: SUPER_ADMIN_USERS_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: SUPER_ADMIN_ORGS_QUERY_KEY });
    },
  };
}
