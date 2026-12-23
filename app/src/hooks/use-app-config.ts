import { useQuery } from "@tanstack/react-query";
import { SETUP_FEATURES, type SetupFeatures } from "@/lib/setup/features";

export interface AppConfig {
  hosting: {
    selfHosted: boolean;
    cloudHosted: boolean;
  };
  authProviders: {
    github: { enabled: boolean };
    google: { enabled: boolean };
    apple?: { enabled: boolean };
  };
  registration: {
    signupEnabled: boolean;
    allowedEmailDomains: string[];
    /** False only on a self-hosted server without SMTP: invited users join without verifying their email. */
    emailVerification?: boolean;
  };
  mcp?: { enabled: boolean };
  monitors?: { allowInternalTargets: boolean };
  setup?: SetupFeatures;
  showCommunityLinks: boolean;
  limits: {
    maxJobNotificationChannels: number;
    maxMonitorNotificationChannels: number;
    recentMonitorResultsLimit?: number;
  };
  statusPage?: {
    domain: string;
    customDomainTarget?: string;
    hideBranding: boolean;
  };
}

// AI steps stay hidden until the server says a provider is configured
const DEFAULT_SETUP_FEATURES: SetupFeatures = { ...SETUP_FEATURES, aiTests: false, aiSre: false };

const DEFAULT_CONFIG: AppConfig = {
  hosting: { selfHosted: false, cloudHosted: true },
  authProviders: {
    github: { enabled: false },
    google: { enabled: false },
    apple: { enabled: false },
  },
  registration: {
    signupEnabled: true,
    allowedEmailDomains: [],
  },
  mcp: { enabled: false },
  setup: DEFAULT_SETUP_FEATURES,
  showCommunityLinks: false,
  limits: {
    maxJobNotificationChannels: 10,
    maxMonitorNotificationChannels: 10,
    recentMonitorResultsLimit: undefined,
  },
  statusPage: {
    domain: "supercheck.io",
    customDomainTarget: "supercheck.io",
    hideBranding: false,
  },
};

export const APP_CONFIG_QUERY_KEY = ["app-config"] as const;

export async function fetchAppConfig(): Promise<AppConfig> {
  const response = await fetch("/api/config/app");
  if (!response.ok) {
    throw new Error("Failed to fetch app config");
  }
  return response.json();
}

export function useAppConfig() {
  const { data: config, isPending, isFetching, error, isFetched } = useQuery({
    queryKey: APP_CONFIG_QUERY_KEY,
    queryFn: fetchAppConfig,
    // App config reads only environment variables (no DB calls) and never changes
    // at runtime. Use a long staleTime to avoid unnecessary refetches.
    // DataPrefetcher also prefetches this with Infinity staleTime.
    staleTime: 30 * 60 * 1000, // 30 min - matches global default
    gcTime: 30 * 60 * 1000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: 2,
  });

  // Use fetched config or default while loading
  const effectiveConfig = config ?? DEFAULT_CONFIG;
  
  // Loading until query completes (isPending is true when no data yet)
  const isLoading = isPending && isFetching;

  return {
    config: effectiveConfig,
    isLoading,
    isFetched,
    error: error as Error | null,
    isSelfHosted: effectiveConfig.hosting?.selfHosted ?? false,
    isCloudHosted: effectiveConfig.hosting?.cloudHosted ?? true,
    isMcpEnabled: effectiveConfig.mcp?.enabled ?? false,
    setupFeatures: effectiveConfig.setup ?? DEFAULT_SETUP_FEATURES,
    showCommunityLinks: effectiveConfig.showCommunityLinks ?? false,
    isGithubEnabled: effectiveConfig.authProviders?.github?.enabled ?? false,
    isGoogleEnabled: effectiveConfig.authProviders?.google?.enabled ?? false,
    isAppleEnabled: effectiveConfig.authProviders?.apple?.enabled ?? false,
    isSignupEnabled: effectiveConfig.registration?.signupEnabled ?? true,
    allowedEmailDomains: effectiveConfig.registration?.allowedEmailDomains ?? [],
    emailVerification: effectiveConfig.registration?.emailVerification ?? true,
    maxJobNotificationChannels: effectiveConfig.limits?.maxJobNotificationChannels ?? 10,
    maxMonitorNotificationChannels: effectiveConfig.limits?.maxMonitorNotificationChannels ?? 10,
    recentMonitorResultsLimit: effectiveConfig.limits?.recentMonitorResultsLimit,
    statusPageDomain: effectiveConfig.statusPage?.domain ?? "supercheck.io",
    statusPageCnameTarget:
      effectiveConfig.statusPage?.customDomainTarget ??
      effectiveConfig.statusPage?.domain ??
      "supercheck.io",
    hideStatusPageBranding: effectiveConfig.statusPage?.hideBranding ?? false,
  };
}
