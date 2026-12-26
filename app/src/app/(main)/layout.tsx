import { AppSidebar } from "@/components/app-sidebar";
import { ShellMain } from "@/components/shell-main";
import { Separator } from "@/components/ui/separator";
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import { ParallelThreads } from "@/components/parallel-threads";
import { SetupGuideButton } from "@/components/setup/setup-guide";
import { BreadcrumbProvider } from "@/components/breadcrumb-context";
import { BreadcrumbDisplay } from "@/components/breadcrumb-display";
import { JobProvider } from "@/components/jobs/job-context";
import { CommandSearch } from "@/components/ui/command-search";
import { NO_SHELL_CAPABILITIES, shellCapabilities, type ShellCapabilities } from "@/lib/create-capabilities";
import { SetupChecker } from "@/components/setup-checker";
import { ProjectContextProvider, type ProjectContext } from "@/hooks/use-project-context";
import { NavUser } from "@/components/nav-user";
import { CommunityLinks } from "@/components/community-links";
import { SubscriptionGuard, type SubscriptionStatus } from "@/components/subscription-guard";
import { AuthGuard } from "@/components/auth-guard";
import { DataPrefetcher } from "@/components/data-prefetcher";
import { MonacoPrefetcher } from "@/components/monaco-prefetcher";
import { RecorderAutoConnect } from "@/components/recorder/RecorderAutoConnect";
import { getCurrentUser, getActiveOrganization, getSelectableProjects } from "@/lib/session";
import { getCurrentProjectContext } from "@/lib/project-context";
import { isSelfHosted } from "@/lib/feature-flags";
import { SentryBrowser } from "@/components/sentry-browser";
import { ShellBootstrapProvider, type ShellBootstrap } from "@/components/shell-bootstrap";
import { headers } from "next/headers";
import { getSentryBrowserConfig } from "@/lib/sentry-client-config";
import { getSentryDsn } from "@/lib/sentry-gate";
import { PostHogBrowser } from "@/components/analytics/posthog-browser";
import { getAnalyticsBrowserConfig } from "@/lib/analytics/config";
import { getImpersonationStatus } from "@/lib/impersonation-status";
import { getUserPreferences } from "@/lib/setup/setup-state";
import { getSetupSummary } from "@/lib/setup/summary";
import { resolveSetupFeatures } from "@/lib/setup/features";
import { isAIProviderConfigured } from "@/lib/ai/ai-provider";
import { withDeadline } from "@/lib/with-deadline";
import { getTrialSummary } from "@/lib/execution/trial-limits";
import { isOnFreePlan } from "@/lib/billing/free-plan";
import { TrialBanner } from "@/components/trial-banner";
import { AccessPausedNotice } from "@/components/access-paused-notice";
import { SpendingCapBanner } from "@/components/spending-cap-banner";
import { PendingDeletionBanner } from "@/components/pending-deletion-banner";
import { checkPermissionWithContext, getUserOrgRole } from "@/lib/rbac/middleware";
import { Role } from "@/lib/rbac/permissions";

/** How long the layout waits for an optional seed before leaving it to the client. */
const OPTIONAL_SEED_DEADLINE_MS = 300;

function deriveInitialSubscriptionStatus(
  org: NonNullable<Awaited<ReturnType<typeof getActiveOrganization>>>,
  selfHosted: boolean
): SubscriptionStatus {
  if (selfHosted) {
    return { isActive: true, plan: "unlimited" };
  }

  const plan =
    org.subscriptionPlan === "plus" || org.subscriptionPlan === "pro"
      ? org.subscriptionPlan
      : null;
  const stored = {
    status: org.subscriptionStatus,
    subscriptionEndsAt: org.subscriptionEndsAt,
    hasSubscribed: org.hasSubscribed,
  };
  if (!plan) {
    return { isActive: false, plan: null, ...stored };
  }

  if (org.subscriptionStatus === "active" || org.subscriptionStatus === "past_due") {
    return { isActive: true, plan };
  }

  if (org.subscriptionStatus === "canceled" && org.subscriptionEndsAt) {
    return {
      isActive: new Date(org.subscriptionEndsAt).getTime() > Date.now(),
      plan,
      ...stored,
    };
  }

  return { isActive: false, plan, ...stored };
}

export default async function MainLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  let user = null;
  let org = null;

  try {
    [user, org] = await Promise.all([
      getCurrentUser(),
      getActiveOrganization(),
    ]);
  } catch (error) {
    console.error('[MainLayout] Server-side session fetch failed:', error);
  }

  let initialProjects: ProjectContext[] = [];
  let initialCurrentProject: ProjectContext | null = null;
  let initialSession: { user: { id: string; name: string; email: string; image?: string | null } } | null = null;
  let initialSubscriptionStatus: SubscriptionStatus | null = null;
  let commandSearchCapabilities: ShellCapabilities = NO_SHELL_CAPABILITIES;
  const initialIsSelfHosted = isSelfHosted();
  let showSpendingCap = false;
  let canEditSpendingCap = false;
  const orgPendingDeletion = !!org?.deletionRequestedAt;
  let isOrgOwner = false;
  // Values the shell would otherwise request after hydration, read in parallel with the lookups above.
  // A failed or slow lookup leaves that hook on its own request.
  const bootstrap: ShellBootstrap = { userId: user?.id ?? "", readAt: Date.now() };

  if (user && org) {
    // Derive subscription status from org data already fetched (avoids client-side API call)
    initialSubscriptionStatus = deriveInitialSubscriptionStatus(
      org,
      initialIsSelfHosted
    );
    // A free trial is separate from a paid subscription; without it an
    // unsubscribed organization would be sent to the subscribe page.
    // Only paying org admins can see or change the cap, so only they poll it.
    // One role lookup serves the sidebar's admin links and the spending-cap and pending-deletion banners.
    const needsSpendingCapRole = !initialIsSelfHosted && initialSubscriptionStatus.isActive;
    // The role, trial and project lookups do not depend on each other, so they run together.
    const rolePromise = getUserOrgRole(user.id, org.id).catch(() => undefined);
    // Optional seeds: a slow read must not hold the shell, so each gives up after a short deadline and the
    // client then requests that value itself.
    const impersonationPromise = withDeadline(getImpersonationStatus(), OPTIONAL_SEED_DEADLINE_MS, null);
    const preferencesPromise = withDeadline(
      getUserPreferences(user.id).catch(() => undefined),
      OPTIONAL_SEED_DEADLINE_MS,
      undefined,
    );
    const trialPromise = !initialIsSelfHosted && !initialSubscriptionStatus.isActive
      ? getTrialSummary(org.id).catch(() => undefined)
      : Promise.resolve(undefined);
    const freePromise = !initialIsSelfHosted && !initialSubscriptionStatus.isActive
      ? isOnFreePlan(org.id).catch(() => undefined)
      : Promise.resolve(undefined);
    // getCurrentProjectContext can update the session's active project, so it only runs once a
    // signed-in user with an organization is known.
    const projectsPromise = getSelectableProjects(user.id);
    const currentProjectPromise = getCurrentProjectContext();
    // The sidebar's setup badge, for the project being rendered, once that project is known.
    const userId = user.id;
    const setupSummaryPromise = resolveSetupFeatures({ aiConfigured: isAIProviderConfigured() }).setup
      ? withDeadline(currentProjectPromise
          .then(async (project) =>
            project &&
            checkPermissionWithContext("project", "view", {
              userId,
              organizationId: project.organizationId,
              orgPendingDeletion,
              project: { id: project.id, userRole: project.userRole },
            })
              ? { projectId: project.id, summary: await getSetupSummary(project.organizationId, project.id, userId) }
              : undefined,
          )
          .catch(() => undefined), OPTIONAL_SEED_DEADLINE_MS, undefined)
      : Promise.resolve(undefined);
    // Settled inside the try below; this only avoids an unhandled rejection while role/trial resolve.
    // (getCurrentProjectContext swallows its own errors, so it needs no such guard.)
    projectsPromise.catch(() => undefined);
    const [role, trial, free, impersonation, preferences, setupSummary] = await Promise.all([
      rolePromise,
      trialPromise,
      freePromise,
      impersonationPromise,
      preferencesPromise,
      setupSummaryPromise,
    ]);
    // A failed role lookup must not tell an owner to ask an owner: the organization row carries the role too.
    isOrgOwner = (role === undefined ? org.role : role) === Role.ORG_OWNER;
    // Same answers as /api/admin/check: super admin from the user's role, org admin from the active org.
    if (role !== undefined) {
      bootstrap.adminStatus = {
        isAdmin: user.role === Role.SUPER_ADMIN,
        isOrgAdmin: role === Role.ORG_ADMIN || role === Role.ORG_OWNER,
      };
    }
    // Only an answer, never a failed or timed-out lookup (null): then the client asks itself. Only what the
    // client reads: the original admin's details stay out of the page.
    if (impersonation) {
      bootstrap.impersonation = { isImpersonating: impersonation.isImpersonating, impersonatedUser: impersonation.impersonatedUser };
    }
    bootstrap.preferences = preferences;
    bootstrap.setupSummary = setupSummary;
    if (needsSpendingCapRole) {
      showSpendingCap = role === Role.ORG_ADMIN || role === Role.ORG_OWNER;
      canEditSpendingCap = role === Role.ORG_OWNER;
    }
    if (!initialIsSelfHosted && !initialSubscriptionStatus.isActive) {
      initialSubscriptionStatus = { ...initialSubscriptionStatus, trial: trial ?? null, free };
    }
    try {
      const [projectsResult, currentProjectResult] = await Promise.all([
        projectsPromise,
        currentProjectPromise,
      ]);

      initialProjects = projectsResult.map(p => ({
        id: p.id,
        name: p.name,
        slug: p.slug,
        description: p.description,
        organizationId: p.organizationId,
        organizationName: p.organizationName,
        isDefault: p.isDefault,
        userRole: p.role || 'project_viewer',
      }));

      initialCurrentProject = currentProjectResult;
      if (currentProjectResult) {
        const permissionContext = {
          userId: user.id,
          organizationId: currentProjectResult.organizationId,
          orgPendingDeletion: !!org?.deletionRequestedAt,
          project: {
            id: currentProjectResult.id,
            userRole: currentProjectResult.userRole,
          },
        };
        commandSearchCapabilities = shellCapabilities(permissionContext);
      }

      initialSession = {
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          image: user.image,
        }
      };
    } catch (error) {
      console.error('[MainLayout] Server-side project fetch failed:', error);
      initialProjects = [];
      initialCurrentProject = null;
      initialSession = {
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          image: user.image,
        }
      };
    }
  }

  // Supercheck Cloud only: nothing is read or rendered when self-hosted, without a DSN, or on a status-page host.
  const requestHeaders = await headers();
  const sentryConfig = getSentryDsn() ? getSentryBrowserConfig(requestHeaders) : {};
  // Funnel analytics: same rule, Supercheck Cloud with POSTHOG_KEY on the main app host only.
  const analyticsConfig = getAnalyticsBrowserConfig(requestHeaders);

  return (
    <AuthGuard initialSession={initialSession}>
      <ShellBootstrapProvider value={bootstrap}>
        <MonacoPrefetcher />
        {sentryConfig.dsn ? <SentryBrowser config={sentryConfig} /> : null}
        {analyticsConfig.key ? <PostHogBrowser config={analyticsConfig} /> : null}
        <RecorderAutoConnect />
        <BreadcrumbProvider>
          <ProjectContextProvider
            initialProjects={initialProjects}
            initialCurrentProject={initialCurrentProject}
          >
            <DataPrefetcher />
            <SidebarProvider>
              <JobProvider>
                <SetupChecker />
                <AppSidebar createCapabilities={commandSearchCapabilities} />
                <SidebarInset className="lg:h-svh lg:min-h-0">
                  <header className="sticky top-0 z-10 flex h-14 min-w-0 shrink-0 items-center justify-between gap-2 border-b border-t bg-background transition-[width,height] ease-linear group-has-[[data-collapsible=icon]]/sidebar-wrapper:h-12">
                    <div className="flex min-w-0 flex-1 items-center gap-2 px-2 sm:px-4">
                      <SidebarTrigger className="-ml-1 shrink-0" />
                      <Separator
                        orientation="vertical"
                        className="mr-2 hidden shrink-0 sm:block data-[orientation=vertical]:h-4"
                      />
                      <div className="min-w-0 flex-1 overflow-hidden">
                        <BreadcrumbDisplay />
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1 px-2 sm:gap-4 sm:px-4">
                      {/* From md up the sidebar has its own Search entry that opens this palette. */}
                      <CommandSearch {...commandSearchCapabilities} className="md:hidden" />
                      <SetupGuideButton />
                      <div className="hidden xl:block">
                        <ParallelThreads />
                      </div>
                      <div className="hidden lg:block">
                        <CommunityLinks />
                      </div>
                      <NavUser />
                    </div>
                  </header>
                  <ShellMain className="flex min-h-0 flex-1 flex-col overflow-y-auto">
                    {org && <PendingDeletionBanner organizationId={org.id} pending={orgPendingDeletion} isOwner={isOrgOwner} />}
                    <TrialBanner initialStatus={initialSubscriptionStatus} />
                    <SpendingCapBanner enabled={showSpendingCap} canEditCap={canEditSpendingCap} />
                    <SubscriptionGuard
                      initialSubscriptionStatus={initialSubscriptionStatus}
                      initialIsSelfHosted={initialIsSelfHosted}
                    >
                      <AccessPausedNotice isOwner={isOrgOwner} />
                      {children}
                    </SubscriptionGuard>
                  </ShellMain>
                </SidebarInset>
              </JobProvider>
            </SidebarProvider>
          </ProjectContextProvider>
        </BreadcrumbProvider>
      </ShellBootstrapProvider>
    </AuthGuard>
  );
}
