import { getCachedAuthSession } from "@/lib/session-cache";
import { redirect } from "next/navigation";
import { QueryProvider } from "@/lib/query-provider";
import { AuthGuard } from "@/components/auth-guard";
import { CheckIcon } from "@/components/logo/supercheck-logo";
import { SignOutButton } from "@/components/sign-out-button";
import type { Metadata } from "next";
import { getCurrentUser, getSelectableProjects } from "@/lib/session";
import { getCurrentProjectContext } from "@/lib/project-context";
import { ProjectContextProvider } from "@/hooks/use-project-context";
import { OnboardingOrganizationSelector } from "@/components/onboarding-organization-selector";
import { headers } from "next/headers";
import { PostHogBrowser } from "@/components/analytics/posthog-browser";
import { getAnalyticsBrowserConfig } from "@/lib/analytics/config";

export const metadata: Metadata = {
  title: "Subscription | Supercheck",
  description: "Manage your subscription and billing information",
};

/**
 * Onboarding Layout - Clean layout without sidebar for subscription/setup flows
 * Used for billing page when user doesn't have an active subscription
 */
export default async function OnboardingLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const session = await getCachedAuthSession();

  // In the browser, because a layout does not know its own address: the guard sends the visitor to sign in and back here.
  // The link shows only when the browser still finds a session that the server refuses.
  if (!session) {
    return (
      <AuthGuard initialSession={null}>
        <p className="p-8 text-center text-sm"><a href="/sign-in" className="underline underline-offset-4">Sign in again</a> to continue.</p>
      </AuthGuard>
    );
  }

  const user = await getCurrentUser();
  if (!user) redirect("/sign-in");
  const [projects, currentProject] = await Promise.all([
    getSelectableProjects(user.id), getCurrentProjectContext(),
  ]);
  const initialProjects = projects.map(project => ({
    ...project, userRole: project.role || "project_viewer",
  }));
  const analyticsConfig = getAnalyticsBrowserConfig(await headers());

  return (
    <QueryProvider>
      {analyticsConfig.key ? <PostHogBrowser config={analyticsConfig} /> : null}
      <ProjectContextProvider initialProjects={initialProjects} initialCurrentProject={currentProject}>
      <div className="min-h-screen bg-gradient-to-b from-background via-background to-muted/30 relative overflow-hidden">
        {/* Decorative background elements */}
        <div className="pointer-events-none absolute inset-0" aria-hidden="true">
          <div className="absolute -top-40 right-0 h-[500px] w-[500px] rounded-full bg-emerald-500/[0.03] blur-3xl" />
          <div className="absolute top-1/3 -left-32 h-[400px] w-[400px] rounded-full bg-emerald-500/[0.02] blur-3xl" />
        </div>
        {/* Header */}
        <header className="border-b bg-background/80 backdrop-blur-sm sticky top-0 z-50">
          <div className="container mx-auto px-4 py-4 flex flex-wrap gap-3 items-center justify-between">
            <div className="flex items-center gap-2">
              <CheckIcon className="h-7 w-7" />
              <span className="font-semibold text-lg">Supercheck</span>
            </div>
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-4">
              <OnboardingOrganizationSelector />
              <span className="text-sm text-muted-foreground">
                {user.email}
              </span>
              <SignOutButton variant="outline" size="sm" />
            </div>
          </div>
        </header>

        {/* Main Content */}
        <main className="container mx-auto px-4 py-8">{children}</main>

        {/* Footer */}
        <footer className="border-t bg-muted/30 mt-auto">
          <div className="container mx-auto px-4 py-6 text-center text-sm text-muted-foreground">
            <p>
              © {new Date().getFullYear()} Supercheck. All rights reserved.
            </p>
          </div>
        </footer>
      </div>
      </ProjectContextProvider>
    </QueryProvider>
  );
}
