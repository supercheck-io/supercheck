"use client";

import Link from "next/link";
import { ChevronDown, LayoutGrid, Plus } from "lucide-react";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "@/components/ui/sidebar";
import {
  CAPABILITY_FLAG,
  CREATE_ACTIONS,
  createActionsFor,
  type CreateAction,
  type CreateCapabilities,
  type CreateGroupId,
} from "@/lib/create-actions";
import { AREA_TEXT, NAV } from "@/lib/nav-areas";

type Section = {
  label: string;
  entries: Array<{ submenu: string; icon: CreateAction["icon"]; iconClass: string; group: CreateGroupId } | { group: CreateGroupId }>;
};

/**
 * The sidebar Create menu, grouped like the sidebar. Types with several kinds (monitors, tests, jobs,
 * notification channels) open a submenu; everything comes from CREATE_ACTIONS, so titles, icons and
 * colours match Cmd+K and the /create page. Services, variables and admin setup live on "All options".
 */
export const CREATE_MENU: Section[] = [
  {
    label: "Check",
    entries: [
      { submenu: "Monitor", icon: NAV.monitors.icon, iconClass: AREA_TEXT[NAV.monitors.tone], group: "monitors" },
      { submenu: "Test", icon: NAV.tests.icon, iconClass: AREA_TEXT[NAV.tests.tone], group: "tests" },
      { submenu: "Job", icon: NAV.jobs.icon, iconClass: AREA_TEXT[NAV.jobs.tone], group: "jobs" },
    ],
  },
  { label: "Respond", entries: [{ group: "respond" }] },
  {
    label: "Communicate",
    entries: [
      { group: "statusPages" },
      { submenu: "Notification channel", icon: NAV.notifications.icon, iconClass: AREA_TEXT[NAV.notifications.tone], group: "notifications" },
    ],
  },
];

export function SidebarCreateMenu({ capabilities = {} }: { capabilities?: Partial<CreateCapabilities> }) {
  const { isMobile, setOpenMobile } = useSidebar();
  const allowed = (action: CreateAction) => !action.gate || Boolean(capabilities[CAPABILITY_FLAG[action.gate]]);
  // Following a link closes the mobile drawer, like a sidebar link does.
  const close = () => {
    if (isMobile) setOpenMobile(false);
  };

  const item = ({ id, title, url, icon: Icon, text }: CreateAction) => (
    <DropdownMenuItem key={id} asChild onSelect={close}>
      <Link href={url}>
        <Icon className={`h-4 w-4 ${text}`} />
        {title}
      </Link>
    </DropdownMenuItem>
  );

  // Nothing to create (a viewer): no button that only leads to "nothing to create here".
  if (!CREATE_ACTIONS.some(allowed)) return null;

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton
              tooltip="Create"
              aria-label="Create"
              className="bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground active:bg-primary/90 active:text-primary-foreground data-[state=open]:bg-primary/90 data-[state=open]:text-primary-foreground"
            >
              <Plus />
              <span>Create</span>
              <ChevronDown className="ml-auto opacity-70 group-data-[collapsible=icon]:hidden" />
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            side={isMobile ? "bottom" : "right"}
            align="start"
            className="w-56"
          >
            {CREATE_MENU.map(({ label, entries }, index) => {
              const rows = entries.flatMap((entry) => {
                const actions = createActionsFor(entry.group).filter(allowed);
                if (actions.length === 0) return [];
                if (!("submenu" in entry)) return actions.map(item);
                const { submenu, icon: Icon, iconClass } = entry;
                return [
                  <DropdownMenuSub key={submenu}>
                    <DropdownMenuSubTrigger>
                      <Icon className={`mr-2 h-4 w-4 ${iconClass}`} />
                      {submenu}
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="max-h-[min(24rem,var(--radix-dropdown-menu-content-available-height))] overflow-y-auto">
                      {actions.map(item)}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>,
                ];
              });
              if (rows.length === 0) return null;
              return (
                <DropdownMenuGroup key={label}>
                  {index > 0 && <DropdownMenuSeparator />}
                  <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">{label}</DropdownMenuLabel>
                  {rows}
                </DropdownMenuGroup>
              );
            })}
            <DropdownMenuSeparator />
            <DropdownMenuItem asChild onSelect={close}>
              <Link href="/create">
                <LayoutGrid className="h-4 w-4 text-muted-foreground" />
                All options
              </Link>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
