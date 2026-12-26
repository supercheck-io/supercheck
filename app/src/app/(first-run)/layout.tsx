import type { Metadata } from "next";
import { headers } from "next/headers";

import { PostHogBrowser } from "@/components/analytics/posthog-browser";
import { AccessPausedNotice } from "@/components/access-paused-notice";
import { AuthGuard } from "@/components/auth-guard";
import { ImpersonationCard } from "@/components/impersonation-card";
import { SupercheckLogo } from "@/components/logo/supercheck-logo";
import { PendingDeletionBanner } from "@/components/pending-deletion-banner";
import { SentryBrowser } from "@/components/sentry-browser";
import { SetupChecker } from "@/components/setup-checker";
import { SubscriptionGuard } from "@/components/subscription-guard";
import { ProjectContextProvider } from "@/hooks/use-project-context";
import { getAnalyticsBrowserConfig } from "@/lib/analytics/config";
import { isSelfHosted } from "@/lib/feature-flags";
import { getCurrentProjectContext } from "@/lib/project-context";
import { getUserOrgRole } from "@/lib/rbac/middleware";
import { Role } from "@/lib/rbac/permissions";
import { getSentryBrowserConfig } from "@/lib/sentry-client-config";
import { getSentryDsn } from "@/lib/sentry-gate";
import { getActiveOrganization, getCurrentUser, getSelectableProjects } from "@/lib/session";

export const metadata: Metadata = { title: "Set up | Supercheck" };

/** The first pages after sign-up: one column without the sidebar, behind the same guards as the app. */
export default async function FirstRunLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const [user, org] = await Promise.all([getCurrentUser().catch(() => null), getActiveOrganization().catch(() => null)]);
  // A failed read leaves the client to ask, as in the main layout.
  const [projects, currentProject, role] = user
    ? await Promise.all([getSelectableProjects(user.id).catch(() => []), getCurrentProjectContext(), org ? getUserOrgRole(user.id, org.id).catch(() => org.role) : null])
    : [[], null, null];
  const isOwner = role === Role.ORG_OWNER;
  const requestHeaders = await headers();
  const sentryConfig = getSentryDsn() ? getSentryBrowserConfig(requestHeaders) : {};
  const analyticsConfig = getAnalyticsBrowserConfig(requestHeaders);

  return (
    <AuthGuard initialSession={user ? { user: { id: user.id, name: user.name, email: user.email, image: user.image } } : null}>
      {sentryConfig.dsn ? <SentryBrowser config={sentryConfig} /> : null}
      {analyticsConfig.key ? <PostHogBrowser config={analyticsConfig} /> : null}
      <ProjectContextProvider initialProjects={projects.map((p) => ({ ...p, userRole: p.role || "project_viewer" }))} initialCurrentProject={currentProject}>
        <SetupChecker />
        {org ? <PendingDeletionBanner organizationId={org.id} pending={!!org.deletionRequestedAt} isOwner={isOwner} /> : null}
        <main className="min-h-dvh bg-background px-4 py-10 sm:py-16">
          <SupercheckLogo className="mx-auto mb-10 size-10" role="img" aria-label="Supercheck" />
          <SubscriptionGuard initialIsSelfHosted={isSelfHosted()}>
            <div className="mx-auto mb-8 max-w-lg space-y-4 empty:hidden">
              <ImpersonationCard />
              <AccessPausedNotice isOwner={isOwner} />
            </div>
            {children}
          </SubscriptionGuard>
        </main>
      </ProjectContextProvider>
    </AuthGuard>
  );
}
