import type { Metadata } from "next";
import { headers } from "next/headers";

import { PostHogBrowser } from "@/components/analytics/posthog-browser";
import { AuthGuard } from "@/components/auth-guard";
import { SupercheckLogo } from "@/components/logo/supercheck-logo";
import { SentryBrowser } from "@/components/sentry-browser";
import { SetupChecker } from "@/components/setup-checker";
import { SubscriptionGuard } from "@/components/subscription-guard";
import { ProjectContextProvider } from "@/hooks/use-project-context";
import { getAnalyticsBrowserConfig } from "@/lib/analytics/config";
import { isSelfHosted } from "@/lib/feature-flags";
import { getCurrentProjectContext } from "@/lib/project-context";
import { getSentryBrowserConfig } from "@/lib/sentry-client-config";
import { getSentryDsn } from "@/lib/sentry-gate";
import { getCurrentUser, getSelectableProjects } from "@/lib/session";

export const metadata: Metadata = { title: "Set up | Supercheck" };

/** The first pages after sign-up: one column without the sidebar, behind the same guards as the app. */
export default async function FirstRunLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const user = await getCurrentUser().catch(() => null);
  // A failed read leaves the client to ask, as in the main layout.
  const [projects, currentProject] = user
    ? await Promise.all([getSelectableProjects(user.id).catch(() => []), getCurrentProjectContext()])
    : [[], null];
  const requestHeaders = await headers();
  const sentryConfig = getSentryDsn() ? getSentryBrowserConfig(requestHeaders) : {};
  const analyticsConfig = getAnalyticsBrowserConfig(requestHeaders);

  return (
    <AuthGuard initialSession={user ? { user: { id: user.id, name: user.name, email: user.email, image: user.image } } : null}>
      {sentryConfig.dsn ? <SentryBrowser config={sentryConfig} /> : null}
      {analyticsConfig.key ? <PostHogBrowser config={analyticsConfig} /> : null}
      <ProjectContextProvider initialProjects={projects.map((p) => ({ ...p, userRole: p.role || "project_viewer" }))} initialCurrentProject={currentProject}>
        <SetupChecker />
        <main className="min-h-dvh bg-background px-4 py-10 sm:py-16">
          <SupercheckLogo className="mx-auto mb-10 size-10" role="img" aria-label="Supercheck" />
          <SubscriptionGuard initialIsSelfHosted={isSelfHosted()}>{children}</SubscriptionGuard>
        </main>
      </ProjectContextProvider>
    </AuthGuard>
  );
}
