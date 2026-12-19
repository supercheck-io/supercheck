import { isSelfHosted } from "@/lib/feature-flags";
import { isMainAppHost } from "@/lib/sentry-client-config";

/** The PostHog project token is public by design (it only writes events); it still comes from the environment. */
export type AnalyticsBrowserConfig = { key?: string; host?: string };

/**
 * Browser PostHog config for a request: `{}` (nothing loads) unless this is Supercheck Cloud with POSTHOG_KEY
 * set and the request is for the main app host, not a status page or custom domain.
 */
export function getAnalyticsBrowserConfig(
  headers: Headers,
  env: Record<string, string | undefined> = process.env,
  selfHosted: boolean = isSelfHosted(),
): AnalyticsBrowserConfig {
  const key = env.POSTHOG_KEY?.trim();
  if (!key || selfHosted || !isMainAppHost(headers)) return {};
  return { key, host: env.POSTHOG_HOST?.trim() || undefined };
}
