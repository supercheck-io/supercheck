"use client";

import * as React from "react";
import { useContext, useSyncExternalStore } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { BookOpenText, Search, type LucideIcon } from "lucide-react";

import { NavMain, type MenuItem } from "@/components/nav-main";
import { ProjectSwitcher } from "@/components/project-switcher";
import { ImpersonationCard } from "@/components/impersonation-card";
import { SidebarCreateMenu } from "@/components/sidebar-create-menu";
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
} from "@/components/ui/sidebar";
import { useAdminStatus } from "@/hooks/use-admin-status";
import { NAV } from "@/lib/nav-areas";
import type { CreateCapabilities } from "@/lib/create-actions";
import { useHydrated } from "@/hooks/use-hydrated";
import { useSidebarBadges, type SidebarBadges } from "@/hooks/use-sidebar-badges";
import { useAppConfig } from "@/hooks/use-app-config";
import { useProjectContextSafe } from "@/hooks/use-project-context";
import { useProjectSetupSummary, useUserPreferences } from "@/hooks/use-project-setup";
import { sidebarLayout, type SidebarGroup as PersonaGroup, type UserPersona } from "@/lib/setup/persona";
import { getReleaseVersionBadge } from "@/lib/release-metadata";

// Internal: build-time value baked in by the release image build; not an operator setting.
const releaseVersionBadge = getReleaseVersionBadge(
  process.env.NEXT_PUBLIC_SUPERCHECK_VERSION,
);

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

/** Persona, setup progress and live counts. Absent (null, zero) renders the default sidebar. */
interface SidebarPrefs {
  persona: UserPersona | null;
  setupBadge: string | null;
  /** A project with nothing in it yet: Respond and Communicate start folded. */
  newProject: boolean;
  badges: SidebarBadges;
}

type AppSidebarProps = SidebarProps & {
  /** Server-computed permissions that gate Create menu entries (the command palette uses the same). */
  createCapabilities?: Partial<CreateCapabilities>;
};

const NO_BADGES: SidebarBadges = { monitorsDown: 0, openIncidents: 0, activeRuns: 0 };

// Reads preferences only under a QueryClient, so the sidebar still renders without one.
export function AppSidebar(props: AppSidebarProps) {
  const hasQueryClient = useContext(QueryClientContext) !== undefined;
  return hasQueryClient ? (
    <AppSidebarWithPrefs {...props} />
  ) : (
    <AppSidebarView {...props} prefs={{ persona: null, setupBadge: null, newProject: false, badges: NO_BADGES }} />
  );
}

function AppSidebarWithPrefs(props: AppSidebarProps) {
  const { data: preferences } = useUserPreferences();
  const { setupFeatures } = useAppConfig();
  const projectId = useProjectContextSafe()?.currentProject?.id ?? null;
  const { data: setup } = useProjectSetupSummary(setupFeatures.setup ? projectId : null);
  // Same rule as the dashboard card: in progress, or not started on a project that is still empty (so an upgrade does not nag existing projects).
  const open = setup && (setup.status === "in_progress" || (setup.status === "not_started" && setup.projectEmpty));
  const badges = useSidebarBadges();
  return (
    <AppSidebarView
      {...props}
      prefs={{
        persona: preferences?.persona ?? null,
        setupBadge: open ? `${setup.done}/${setup.total}` : null,
        newProject: Boolean(setup?.projectEmpty),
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
    { value: activeRuns, kind: "active", label: `${plural(activeRuns, "run", "runs")} running or queued` },
  );
  const respondItems = counted(data.Respond, "/incidents", {
    value: openIncidents, kind: "alert", label: `${plural(openIncidents, "open incident", "open incidents")}`,
  });
  // Open state, weakest first: the persona's choice, then "new project" folds Respond and Communicate
  // (nothing to respond to or announce yet). A group holding the current page always opens (NavMain).
  const startsOpen = (group: PersonaGroup) =>
    layout.expanded !== null ? layout.expanded === group : !(prefs.newProject && group !== "Check");
  // Literal groupLabel strings stay in this order: the command palette spec reads them from source.
  const groups: Record<PersonaGroup, React.ReactNode> = {
    Check: <NavMain key={`Check-${prefs.persona}`} groupLabel="Check" items={checkItems} collapsible defaultOpen={startsOpen("Check")} />,
    Respond: <NavMain key={`Respond-${prefs.persona}`} groupLabel="Respond" items={respondItems} collapsible defaultOpen={startsOpen("Respond")} />,
    Communicate: <NavMain key={`Communicate-${prefs.persona}`} groupLabel="Communicate" items={data.Communicate} collapsible defaultOpen={startsOpen("Communicate")} />,
  };

  return (
    <Sidebar collapsible="icon" {...props}>
      <SidebarHeader className="group-data-[collapsible=icon]:px-0 border-t">
        <ProjectSwitcher />
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup className="gap-1 pb-0">
          <SidebarCreateMenu capabilities={createCapabilities} />
          <SearchEntry />
        </SidebarGroup>
        <NavMain groupLabel="" items={topItems} />
        {layout.order.map((group) => groups[group])}
        <NavMain groupLabel="More" items={data.More} collapsible defaultOpen={false} />
      </SidebarContent>
      {/* Keeps the pinned footer apart from the scrolling groups when they fill the height. */}
      <SidebarSeparator className="data-[orientation=horizontal]:w-auto" />
      {adminItems.length > 0 && <NavMain groupLabel="Settings" items={adminItems} />}
      <NavMain groupLabel="" items={data.navSecondary} />
      <SidebarFooter>
        <ImpersonationCard />
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}

/** Opens the command palette (the header's search button does the same below md). */
function SearchEntry() {
  // The shortcut differs by platform; it is read after hydration so the server HTML matches.
  const hydrated = useHydrated();
  const shortcut = hydrated && !/Mac|iPhone|iPad/.test(navigator.platform) ? "Ctrl K" : "⌘K";
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton tooltip={`Search (${shortcut})`} onClick={openCommandMenu} className="text-muted-foreground">
          <Search />
          <span>Search</span>
          <kbd className="ml-auto rounded border bg-muted px-1.5 font-mono text-[10px] text-muted-foreground">
            {shortcut}
          </kbd>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
