"use client";

import * as React from "react";
import { useContext, useSyncExternalStore } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { BookOpenText, Plus, type LucideIcon } from "lucide-react";

import { NavMain, isCurrentRoute, type MenuItem } from "@/components/nav-main";
import { ProjectSwitcher } from "@/components/project-switcher";
import { ImpersonationCard } from "@/components/impersonation-card";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
} from "@/components/ui/sidebar";
import { useAdminStatus } from "@/hooks/use-admin-status";
import { NAV } from "@/lib/nav-areas";
import { useAppConfig } from "@/hooks/use-app-config";
import { useProjectContextSafe } from "@/hooks/use-project-context";
import { useProjectSetupSummary, useUserPreferences } from "@/hooks/use-project-setup";
import { sidebarLayout, type SidebarGroup as PersonaGroup, type UserPersona } from "@/lib/setup/persona";
import { getReleaseVersionBadge } from "@/lib/release-metadata";

// Internal: build-time value baked in by the release image build; not an operator setting.
const releaseVersionBadge = getReleaseVersionBadge(
  process.env.NEXT_PUBLIC_SUPERCHECK_VERSION,
);

// Sidebar navigation data
const data = {
  Respond: [
    {
      title: NAV.dashboard.title,
      url: "/",
      icon: NAV.dashboard.icon,
      isActive: true,
    },
    {
      title: NAV.incidents.title,
      url: "/incidents",
      icon: NAV.incidents.icon,
    },
    {
      title: NAV.copilot.title,
      url: "/copilot",
      icon: NAV.copilot.icon,
      tone: NAV.copilot.tone,
    },
  ],

  Communicate: [
    {
      title: NAV.statusPages.title,
      url: "/status-pages",
      icon: NAV.statusPages.icon,
      tone: NAV.statusPages.tone,
    },
    {
      title: NAV.notifications.title,
      url: "/notifications",
      icon: NAV.notifications.icon,
    },
  ],

  Automate: [
    { title: NAV.tests.title, url: "/tests", icon: NAV.tests.icon },
    { title: NAV.jobs.title, url: "/jobs", icon: NAV.jobs.icon },
    { title: NAV.runs.title, url: "/runs", icon: NAV.runs.icon },
  ],

  Monitor: [
    { title: NAV.monitors.title, url: "/monitors", icon: NAV.monitors.icon },
  ],

  // Collapsed until the current page is inside it. Routes and permissions are unchanged.
  Advanced: [
    { title: NAV.requirements.title, url: "/requirements", icon: NAV.requirements.icon, tone: NAV.requirements.tone },
    { title: NAV.variables.title, url: "/variables", icon: NAV.variables.icon, tone: NAV.variables.tone },
    { title: NAV.services.title, url: "/services", icon: NAV.services.icon, tone: NAV.services.tone },
  ],

  SuperAdmin: [
    {
      title: NAV.superAdmin.title,
      url: "/super-admin",
      icon: NAV.superAdmin.icon,
    },
  ],
  OrgAdmin: [
    {
      title: NAV.organization.title,
      url: "/org-admin",
      icon: NAV.organization.icon,
    },
  ],

  navSecondary: [
    {
      title: "Docs",
      url: "https://supercheck.io/docs/app/welcome",
      icon: BookOpenText,
      badge: releaseVersionBadge,
    },
  ],
};

type SidebarProps = React.ComponentProps<typeof Sidebar>;

/** Persona + setup progress. Absent (null) renders today's sidebar exactly. */
interface SidebarPrefs {
  persona: UserPersona | null;
  setupBadge: string | null;
}

// Reads preferences only under a QueryClient, so the sidebar still renders without one.
export function AppSidebar(props: SidebarProps) {
  const hasQueryClient = useContext(QueryClientContext) !== undefined;
  return hasQueryClient ? (
    <AppSidebarWithPrefs {...props} />
  ) : (
    <AppSidebarView {...props} prefs={{ persona: null, setupBadge: null }} />
  );
}

function AppSidebarWithPrefs(props: SidebarProps) {
  const { data: preferences } = useUserPreferences();
  const { setupFeatures } = useAppConfig();
  const projectId = useProjectContextSafe()?.currentProject?.id ?? null;
  const { data: setup } = useProjectSetupSummary(setupFeatures.setup ? projectId : null);
  // Same rule as the dashboard card: in progress, or not started on a project that is still empty (so an upgrade does not nag existing projects).
  const open = setup && (setup.status === "in_progress" || (setup.status === "not_started" && setup.projectEmpty));
  return (
    <AppSidebarView
      {...props}
      prefs={{
        persona: preferences?.persona ?? null,
        setupBadge: open ? `${setup.done}/${setup.total}` : null,
      }}
    />
  );
}

function AppSidebarView({ prefs, ...props }: SidebarProps & { prefs: SidebarPrefs }) {
  // HYDRATION FIX: Track client mount state to prevent hydration errors
  // with synchronous localStorage restoration.
  // Server will return false, Client will return true after mounting.
  const isMounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );

  // Use cached admin status hook (React Query cached for 5 minutes)
  const {
    isAdmin,
    isOrgAdmin,
    isLoading: isAdminStatusLoading,
  } = useAdminStatus();

  // Status is loaded when mounted AND not loading
  // On server/initial render: isMounted=false, so isAdminStatusLoaded=false
  // After hydration: isMounted=true, isAdminStatusLoaded depends on cache
  const isAdminStatusLoaded = isMounted && !isAdminStatusLoading;

  // Create combined admin items based on admin status
  const adminItems = React.useMemo(() => {
    // Don't show admin items until status is loaded to prevent hydration issues
    if (!isAdminStatusLoaded) {
      return [];
    }

    type IconComponent =
      | LucideIcon
      | React.ComponentType<{ className?: string }>;

    type AdminItem = {
      title: string;
      url: string;
      icon: IconComponent;
      isActive?: boolean;
      items?: Array<{
        title: string;
        url: string;
        icon?: IconComponent;
        color?: string;
      }>;
    };

    const baseSettings: AdminItem[] = [];

    if (isOrgAdmin) {
      baseSettings.push(...(data.OrgAdmin as AdminItem[]));
    }

    if (isAdmin) {
      baseSettings.push(...(data.SuperAdmin as AdminItem[]));
    }

    return baseSettings;
  }, [isAdmin, isOrgAdmin, isAdminStatusLoaded]);

  const layout = sidebarLayout(prefs.persona);
  const personaOn = prefs.persona !== null;
  // Dashboard is the home page, not a Respond tool: it always sits in the top block, above every group.
  const respondItems = data.Respond.slice(1);
  const topItems: MenuItem[] = [
    { title: NAV.dashboard.title, url: "/", icon: NAV.dashboard.icon, tone: NAV.dashboard.tone },
    ...(prefs.setupBadge
      ? [{ title: NAV.projectSetup.title, url: "/setup", icon: NAV.projectSetup.icon, tone: NAV.projectSetup.tone, badge: prefs.setupBadge }]
      : []),
  ];
  const fold = (group: PersonaGroup) => ({
    collapsible: personaOn,
    defaultOpen: layout.expanded === null || layout.expanded === group,
  });
  // Literal groupLabel strings stay in this order: the command palette spec reads them from source.
  const groups: Record<PersonaGroup, React.ReactNode> = {
    Monitor: <NavMain key={`Monitor-${prefs.persona}`} groupLabel="Monitor" items={data.Monitor} {...fold("Monitor")} />,
    Automate: <NavMain key={`Automate-${prefs.persona}`} groupLabel="Automate" items={data.Automate} {...fold("Automate")} />,
    Respond: <NavMain key={`Respond-${prefs.persona}`} groupLabel="Respond" items={respondItems} {...fold("Respond")} />,
    Communicate: <NavMain key={`Communicate-${prefs.persona}`} groupLabel="Communicate" items={data.Communicate} {...fold("Communicate")} />,
  };

  // Opens when the current page is one of its items; remounting on the change applies the new default.
  const pathname = usePathname() ?? "";
  const advancedOpen = data.Advanced.some((item) => isCurrentRoute(pathname, item.url));

  return (
    <Sidebar collapsible="icon" {...props}>
      <SidebarHeader className="group-data-[collapsible=icon]:px-0 border-t">
        <ProjectSwitcher />
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup className="-mb-2 ">
          <SidebarMenu>
            <SidebarMenuItem>
              <Link href="/create" className="flex w-full">
                <SidebarMenuButton
                  tooltip="Create"
                  className="flex items-center justify-center min-w-7 bg-primary text-primary-foreground duration-200 ease-linear hover:bg-primary/90 hover:text-primary-foreground active:bg-primary/90 active:text-primary-foreground  w-[90%] ml-[5%] mr-[5%] group-data-[collapsible=icon]:mt-3 group-data-[collapsible=icon]:mb-2"
                >
                  <Plus className="h-4 w-4 ml-2" />
                  <span> Create</span>
                </SidebarMenuButton>
              </Link>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroup>
        <NavMain groupLabel="" items={topItems} />
        {layout.order.map((group) => groups[group])}
        <NavMain key={`Advanced-${advancedOpen}`} groupLabel="Advanced" items={data.Advanced} collapsible defaultOpen={advancedOpen} />
        {adminItems.length > 0 && (
          <NavMain groupLabel="Settings" items={adminItems} />
        )}
      </SidebarContent>
      <NavMain groupLabel="" items={data.navSecondary} />
      <SidebarFooter>
        <ImpersonationCard />
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}
