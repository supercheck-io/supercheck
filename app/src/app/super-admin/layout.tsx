import { AppSidebar } from "@/components/app-sidebar";
import { ShellMain } from "@/components/shell-main";
import { getCachedAuthSession } from "@/lib/session-cache";
import { Separator } from "@/components/ui/separator";
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import { BreadcrumbProvider } from "@/components/breadcrumb-context";
import { BreadcrumbDisplay } from "@/components/breadcrumb-display";
import { CommandSearch } from "@/components/ui/command-search";
import { redirect } from "next/navigation";
import { NavUser } from "@/components/nav-user";
import { CommunityLinks } from "@/components/community-links";
import { isAdmin } from "@/lib/admin";
import { ProjectContextProvider } from "@/hooks/use-project-context";
import { Metadata } from "next/types";
import { requireProjectContext } from "@/lib/project-context";
import { NO_SHELL_CAPABILITIES, shellCapabilities } from "@/lib/create-capabilities";

export const metadata: Metadata = {
  title: "Super Admin | Supercheck",
  description: "View and manage all super admin settings",
};

export default async function AdminLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const session = await getCachedAuthSession();

  if (!session) {
    redirect("/sign-in");
  }

  // Check admin permissions
  const userIsAdmin = await isAdmin();
  if (!userIsAdmin) {
    redirect("/");
  }

  // The Create menu and palette offer what the admin may do in their current project, as in the main app.
  const capabilities = await requireProjectContext()
    .then(shellCapabilities)
    .catch(() => NO_SHELL_CAPABILITIES);

  return (
    <BreadcrumbProvider>
      <ProjectContextProvider>
        <SidebarProvider>
          <AppSidebar createCapabilities={capabilities} />
          <SidebarInset className="lg:h-svh lg:min-h-0">
            <header className="sticky top-0 z-10 flex h-14 min-w-0 shrink-0 items-center justify-between gap-2 border-b bg-background transition-[width,height] ease-linear group-has-[[data-collapsible=icon]]/sidebar-wrapper:h-12">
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
                <CommandSearch {...capabilities} className="md:hidden" />
                <div className="hidden lg:block">
                  <CommunityLinks />
                </div>
                <NavUser />
              </div>
            </header>
            <ShellMain className="flex min-h-0 flex-1 flex-col overflow-y-auto">
              {children}
            </ShellMain>
          </SidebarInset>
        </SidebarProvider>
      </ProjectContextProvider>
    </BreadcrumbProvider>
  );
}
