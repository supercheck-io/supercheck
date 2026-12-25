"use client";

import * as React from "react";
import { useContext, useSyncExternalStore } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { Search, type LucideIcon } from "lucide-react";

import { NavMain, type MenuItem } from "@/components/nav-main";
import { ProjectSwitcher } from "@/components/project-switcher";
import { ImpersonationCard } from "@/components/impersonation-card";
import { SidebarCreateMenu } from "@/components/sidebar-create-menu";
import { SidebarHelpMenu } from "@/components/sidebar-help-menu";
import { openCommandMenu } from "@/components/ui/command-search";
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
  SidebarSeparator,
  useSidebar,
} from "@/components/ui/sidebar";
import { useShellBootstrap } from "@/components/shell-bootstrap";
import { useAdminStatus } from "@/hooks/use-admin-status";
import { useSession } from "@/utils/auth-client";
import { NAV } from "@/lib/nav-areas";
import type { CreateCapabilities } from "@/lib/create-actions";
import { useHydrated } from "@/hooks/use-hydrated";
import { useSidebarBadges, type SidebarBadges } from "@/hooks/use-sidebar-badges";
import { useAppConfig } from "@/hooks/use-app-config";
import { useProjectContextSafe } from "@/hooks/use-project-context";
import { useProjectSetupSummary } from "@/hooks/use-project-setup";

// Sidebar navigation data. Check and More mix areas, so each item carries its own NAV tone.
const data = {
  Check: [
    { title: NAV.monitors.title, url: "/monitors", icon: NAV.monitors.icon, tone: NAV.monitors.tone },
    { title: NAV.tests.title, url: "/tests", icon: NAV.tests.icon, tone: NAV.tests.tone },
    { title: NAV.jobs.title, url: "/jobs", icon: NAV.jobs.icon, tone: NAV.jobs.tone },
    { title: NAV.runs.title, url: "/runs", icon: NAV.runs.icon, tone: NAV.runs.tone },
  ],
  Respond: [
    { title: NAV.incidents.title, url: "/incidents", icon: NAV.incidents.icon },
    { title: NAV.onCall.title, url: "/on-call", icon: NAV.onCall.icon },
    { title: NAV.copilot.title, url: "/copilot", icon: NAV.copilot.icon, tone: NAV.copilot.tone },
  ],
  Communicate: [
    { title: NAV.statusPages.title, url: "/status-pages", icon: NAV.statusPages.icon, tone: NAV.statusPages.tone },
    { title: NAV.notifications.title, url: "/notifications", icon: NAV.notifications.icon },
  ],
  // Set once and rarely visited: folded away until you are on one of these pages.
  More: [
    { title: NAV.services.title, url: "/services", icon: NAV.services.icon, tone: NAV.services.tone },
    { title: NAV.requirements.title, url: "/requirements", icon: NAV.requirements.icon, tone: NAV.requirements.tone },
    { title: NAV.variables.title, url: "/variables", icon: NAV.variables.icon, tone: NAV.variables.tone },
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

};

type SidebarProps = React.ComponentProps<typeof Sidebar>;

/** Setup progress and live counts. Absent (null, zero) renders the plain sidebar. */
interface SidebarPrefs {
  setupBadge: string | null;
  badges: SidebarBadges;
}

type AppSidebarProps = SidebarProps & {
  /** Server-computed permissions that gate Create menu entries (the command palette uses the same). */
  createCapabilities?: Partial<CreateCapabilities>;
};

const NO_BADGES: SidebarBadges = { monitorsDown: 0, openIncidents: 0, activeRuns: 0 };

// Reads setup progress and counts only under a QueryClient, so the sidebar still renders without one.
export function AppSidebar(props: AppSidebarProps) {
  const hasQueryClient = useContext(QueryClientContext) !== undefined;
  return hasQueryClient ? (
    <AppSidebarWithPrefs {...props} />
  ) : (
    <AppSidebarView {...props} prefs={{ setupBadge: null, badges: NO_BADGES }} />
  );
}

function AppSidebarWithPrefs(props: AppSidebarProps) {
  const { setupFeatures } = useAppConfig();
  const projectId = useProjectContextSafe()?.currentProject?.id ?? null;
  const { data: setup } = useProjectSetupSummary(setupFeatures.setup ? projectId : null);
  // Same rule as the top-bar Setup guide: in progress, or not started on a project that is still empty (so an upgrade does not nag existing projects).
  const open = setup && (setup.status === "in_progress" || (setup.status === "not_started" && setup.projectEmpty));
  const badges = useSidebarBadges();
  return (
    <AppSidebarView
      {...props}
      prefs={{
        setupBadge: open ? `${setup.done}/${setup.total}` : null,
        badges,
      }}
    />
  );
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function AppSidebarView({ prefs, createCapabilities, ...props }: AppSidebarProps & { prefs: SidebarPrefs }) {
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
  // A Cloud super admin without two-factor is not admin yet; keep the link so /super-admin can tell them why.
  const { data: authSession } = useSession();
  const superAdminNeedsTwoFactor =
    authSession?.user?.role === "super_admin" && !authSession.user.twoFactorEnabled;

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

    if (isAdmin || superAdminNeedsTwoFactor) {
      baseSettings.push(...(data.SuperAdmin as AdminItem[]));
    }

    return baseSettings;
  }, [isAdmin, isOrgAdmin, isAdminStatusLoaded, superAdminNeedsTwoFactor]);

  // On mobile the sidebar is a sheet: close it when a link inside is followed, so the new page is not hidden under it.
  const { isMobile, setOpenMobile } = useSidebar();
  const closeOnNavigate = (event: React.MouseEvent) => {
    if (isMobile && (event.target as HTMLElement).closest("a[href]")) setOpenMobile(false);
  };
  const { monitorsDown, openIncidents, activeRuns } = prefs.badges;
  // Dashboard is the home page, not part of a group: it always sits in the top block, above every group.
  const topItems: MenuItem[] = [
    { title: NAV.dashboard.title, url: "/", icon: NAV.dashboard.icon, tone: NAV.dashboard.tone },
    ...(prefs.setupBadge
      ? [{ title: NAV.projectSetup.title, url: "/setup", icon: NAV.projectSetup.icon, tone: NAV.projectSetup.tone, badge: prefs.setupBadge }]
      : []),
  ];
  const counted = (items: MenuItem[], url: string, count: MenuItem["count"]) =>
    items.map((item) => (item.url === url ? { ...item, count } : item));
  const checkItems = counted(
    counted(data.Check, "/monitors", { value: monitorsDown, kind: "alert", label: `${plural(monitorsDown, "monitor", "monitors")} down` }),
    "/runs",
    { value: activeRuns, kind: "active", label: `${plural(activeRuns, "job run", "job runs")} running or queued` },
  );
  const onCall = useShellBootstrap()?.onCall;
  const respondItems = counted(data.Respond.filter((item) => onCall || item.url !== "/on-call"), "/incidents", {
    value: openIncidents, kind: "alert", label: `${plural(openIncidents, "open incident", "open incidents")}`,
  });
  return (
    <Sidebar collapsible="icon" {...props}>
      {/* On mobile <Sidebar> is a Radix Sheet with no DOM node of its own, so the listener sits on this wrapper. */}
      <div className="contents" onClickCapture={closeOnNavigate}>
        <SidebarHeader className="group-data-[collapsible=icon]:px-0 border-t">
          <ProjectSwitcher />
        </SidebarHeader>
        <SidebarContent>
          <SidebarGroup className="gap-1 pb-0">
            <SidebarCreateMenu capabilities={createCapabilities} />
            <SearchEntry />
          </SidebarGroup>
          <NavMain groupLabel="" items={topItems} />
          {/* Literal groupLabel strings stay in this order: the command palette spec reads them from source. */}
          <NavMain groupLabel="Check" items={checkItems} />
          <NavMain groupLabel="Respond" items={respondItems} />
          <NavMain groupLabel="Communicate" items={data.Communicate} />
          <NavMain groupLabel="More" items={data.More} collapsible defaultOpen={false} />
        </SidebarContent>
        {/* Keeps the pinned footer apart from the scrolling groups when they fill the height. */}
        <SidebarSeparator className="data-[orientation=horizontal]:w-auto" />
        {adminItems.length > 0 && <NavMain groupLabel="Settings" items={adminItems} />}
        <SidebarHelpMenu />
        <SidebarFooter>
          <ImpersonationCard />
        </SidebarFooter>
        <SidebarRail />
      </div>
    </Sidebar>
  );
}

/** Opens the command palette (the header's command button does the same below md). */
function SearchEntry() {
  // The shortcut differs by platform; it is read after hydration so the server HTML matches.
  const hydrated = useHydrated();
  // Same rule as the palette's keydown handler: Meta only when the platform says Mac.
  const shortcut = hydrated && !navigator.platform.toUpperCase().includes("MAC") ? "Ctrl K" : "⌘K";
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton tooltip={`Search (${shortcut})`} aria-label="Search" aria-keyshortcuts={shortcut === "⌘K" ? "Meta+K" : "Control+K"} onClick={openCommandMenu} className="text-muted-foreground">
          <Search />
          <span>Search</span>
          <kbd aria-hidden="true" className="ml-auto rounded border bg-muted px-1.5 font-mono text-[10px] text-muted-foreground">
            {shortcut}
          </kbd>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
