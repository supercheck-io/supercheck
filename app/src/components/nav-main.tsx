"use client";

import { ChevronRight, LoaderCircle, type LucideIcon } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useProjectContext } from "@/hooks/use-project-context";
import { prefetchSidebarRoute } from "@/lib/prefetch-utils";
import { AREA_ACTIVE_ICON } from "@/lib/nav-areas";
import type { AreaTone, NavTone } from "@/components/ui/icon-chip";

import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
} from "@/components/ui/sidebar";
import Link from "next/link";
import React from "react";

// SidebarMenuButton passes data-active and other slot props through asChild; forward them to the anchor.
function HoverPrefetchLink({
  href,
  children,
  className,
  ...rest
}: {
  href: string;
  children: React.ReactNode;
  className?: string;
} & Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, "href">) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { currentProject } = useProjectContext();
  const prefetchedRef = useRef(false);

  const handleMouseEnter = useCallback(() => {
    if (!prefetchedRef.current) {
      prefetchedRef.current = true;
      router.prefetch(href);
      prefetchSidebarRoute(href, currentProject?.id ?? null, queryClient);
    }
  }, [router, href, queryClient, currentProject?.id]);

  return (
    <Link
      {...rest}
      href={href}
      prefetch={false}
      onMouseEnter={handleMouseEnter}
      className={className}
    >
      {children}
    </Link>
  );
}

// The current page's icon takes its group's area colour (DESIGN.md); other groups stay neutral.
// Settings has no entry: its items keep the neutral sidebar active style.
// Check and More mix areas, so their items carry their own NAV tone.
const GROUP_TONE: Partial<Record<string, AreaTone>> = {
  Respond: "respond",
  Communicate: "communicate",
};

const activeIcon = (tone?: NavTone) => (tone ? AREA_ACTIVE_ICON[tone] : undefined);

/** True for the item's own page and its sub-pages ("/" matches the home page only). */
export function isCurrentRoute(pathname: string, url: string): boolean {
  if (url === "/") return pathname === "/";
  return pathname === url || pathname.startsWith(`${url}/`);
}

type IconComponent = LucideIcon | React.ComponentType<{ className?: string }>;

export type SubItem = {
  title: string;
  url: string;
  icon?: IconComponent;
  color?: string;
};

export type MenuItem = {
  title: string;
  url: string;
  icon?: IconComponent;
  isActive?: boolean;
  /** Overrides the group's area colour for this item (e.g. Copilot is AI). */
  tone?: NavTone;
  /** Muted text after the label (setup progress, release version). */
  badge?: string;
  /** Live count: "alert" is a red dot and number (down, open), "active" a spinner and number (runs). */
  count?: { value: number; kind: "alert" | "active"; label: string };
  items?: (SubItem | { groupLabel?: string; items?: SubItem[] })[];
};

function ItemCount({ count }: { count: NonNullable<MenuItem["count"]> }) {
  const alert = count.kind === "alert";
  return (
    <>
      <span
        className={`ml-auto flex items-center gap-1.5 text-xs font-medium tabular-nums group-data-[collapsible=icon]:hidden ${alert ? "text-failure" : "text-muted-foreground"}`}
        aria-hidden="true"
      >
        {alert ? <span className="size-1.5 rounded-full bg-failure" /> : <LoaderCircle className="!size-3 animate-spin motion-reduce:animate-none" />}
        {count.value}
      </span>
      {/* The icon rail has no room for the number: a dot on the icon says "look here", the tooltip says what. */}
      <span
        className={`absolute left-6 top-1.5 hidden size-1.5 rounded-full group-data-[collapsible=icon]:block ${alert ? "bg-failure" : "bg-muted-foreground"}`}
        aria-hidden="true"
      />
      <span className="sr-only">({count.label})</span>
    </>
  );
}

export function NavMain({
  groupLabel,
  items,
  collapsible = false,
  defaultOpen = true,
}: {
  groupLabel: string;
  items: MenuItem[];
  /** Makes the whole group foldable. Off = a static group (Command Center block, Settings, Docs). */
  collapsible?: boolean;
  /** Open state until the user toggles it. A group holding the current page always opens. */
  defaultOpen?: boolean;
}) {
  const pathname = usePathname() ?? "";
  const holdsCurrentPage = items.some((item) => !item.url.startsWith("http") && isCurrentRoute(pathname, item.url));
  // null = follow defaultOpen. Navigating into the group clears a manual close, so the current page shows.
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const [wasHoldingPage, setWasHoldingPage] = useState(holdsCurrentPage);
  if (holdsCurrentPage !== wasHoldingPage) {
    setWasHoldingPage(holdsCurrentPage);
    if (holdsCurrentPage) setUserOpen(null);
  }
  const open = userOpen ?? (holdsCurrentPage || defaultOpen);
  const menu = (
      <SidebarMenu>
        {items.map((item) => (
          <Collapsible
            key={item.title}
            asChild
            defaultOpen={item.isActive}
            className="group/collapsible"
          >
            <SidebarMenuItem>
              {item.items && (
                <CollapsibleTrigger asChild>
                  <SidebarMenuButton tooltip={item.title}>
                    {item.icon && <item.icon />}
                    <span>{item.title}</span>
                    {item.items && (
                      <ChevronRight className="ml-auto transition-transform duration-200 group-data-[state=open]/collapsible:rotate-90" />
                    )}
                  </SidebarMenuButton>
                </CollapsibleTrigger>
              )}
              {!item.items && (
                <SidebarMenuButton
                  tooltip={item.count && item.count.value > 0 ? `${item.title}: ${item.count.label}` : item.title}
                  asChild
                  isActive={!item.url.startsWith("http") && isCurrentRoute(pathname, item.url)}
                  className={activeIcon(item.tone ?? GROUP_TONE[groupLabel])}
                >
                  {item.url.startsWith("http") ? (
                    <a
                      href={item.url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {item.icon && <item.icon />}
                      <span>{item.title}</span>
                      {item.badge && (
                        <span className="ml-auto text-xs text-muted-foreground">
                          {item.badge}
                        </span>
                      )}
                    </a>
                  ) : (
                    <HoverPrefetchLink href={item.url} className="relative">
                      {item.icon && <item.icon />}
                      <span>{item.title}</span>
                      {item.badge && (
                        <span className="ml-auto text-xs text-muted-foreground">
                          {item.badge}
                        </span>
                      )}
                      {item.count && item.count.value > 0 && <ItemCount count={item.count} />}
                    </HoverPrefetchLink>
                  )}
                </SidebarMenuButton>
              )}

              <CollapsibleContent>
                <SidebarMenuSub>
                  {item.items?.map((subItem, idx) => {
                    if ("groupLabel" in subItem && !("title" in subItem)) {
                      return (
                        <div
                          key={`group-${idx}`}
                          className="text-sidebar-foreground/70 flex h-8 shrink-0 items-center rounded-md px-2 text-xs font-medium"
                        >
                          {subItem.groupLabel}
                        </div>
                      );
                    }

                    if ("items" in subItem && !("url" in subItem)) {
                      return (
                        <React.Fragment key={`group-items-${idx}`}>
                          {subItem.items?.map((item) => {
                            const ItemIcon = item.icon;
                            return (
                              <SidebarMenuSubItem key={item.title}>
                                <SidebarMenuSubButton asChild>
                                  <HoverPrefetchLink href={item.url}>
                                    {ItemIcon && (
                                      <ItemIcon
                                        className={`h-4 w-4 ${item.color || ""
                                          }`}
                                      />
                                    )}
                                    <span>{item.title}</span>
                                  </HoverPrefetchLink>
                                </SidebarMenuSubButton>
                              </SidebarMenuSubItem>
                            );
                          })}
                        </React.Fragment>
                      );
                    }

                    const regularItem = subItem as SubItem;
                    const IconComponent = regularItem.icon;
                    return (
                      <SidebarMenuSubItem key={regularItem.title}>
                        <SidebarMenuSubButton asChild>
                          <HoverPrefetchLink href={regularItem.url}>
                            {IconComponent && (
                              <IconComponent
                                className={`h-4 w-4 ${regularItem.color || ""}`}
                              />
                            )}
                            <span>{regularItem.title}</span>
                          </HoverPrefetchLink>
                        </SidebarMenuSubButton>
                      </SidebarMenuSubItem>
                    );
                  })}
                </SidebarMenuSub>
              </CollapsibleContent>
            </SidebarMenuItem>
          </Collapsible>
        ))}
      </SidebarMenu>
  );

  if (!collapsible) {
    return (
      <SidebarGroup>
        {/* An unlabelled group (Command Center, Settings footer, Docs) gets no empty 32px label row. */}
        {groupLabel ? <SidebarGroupLabel>{groupLabel}</SidebarGroupLabel> : null}
        {menu}
      </SidebarGroup>
    );
  }

  const foldedAlerts = items.reduce((sum, item) => sum + (item.count?.kind === "alert" ? item.count.value : 0), 0);

  // Tighter than a static group, so folded groups read as one list of headings.
  return (
    <SidebarGroup className="py-1">
      <Collapsible open={open} onOpenChange={setUserOpen} className="group/group-collapsible">
        <SidebarGroupLabel asChild>
          <CollapsibleTrigger aria-label={!open && foldedAlerts > 0 ? `Toggle ${groupLabel}, ${foldedAlerts} need attention` : `Toggle ${groupLabel}`} className="w-full cursor-pointer group-data-[collapsible=icon]:hidden">
            <span>{groupLabel}</span>
            {!open && foldedAlerts > 0 && (
              // A folded group still says something needs attention (a group with live counts may be folded).
              <span className="ml-auto flex items-center gap-1.5 text-xs font-medium tabular-nums text-failure">
                <span className="size-1.5 rounded-full bg-failure" aria-hidden="true" />
                {foldedAlerts}
                <span className="sr-only">need attention</span>
              </span>
            )}
            <ChevronRight className={`${!open && foldedAlerts > 0 ? "ml-2" : "ml-auto"} transition-transform duration-200 group-data-[state=open]/group-collapsible:rotate-90`} />
          </CollapsibleTrigger>
        </SidebarGroupLabel>
        {/* forceMount + icon override: the icon rail has no label to reopen the group, so items stay reachable. */}
        <CollapsibleContent
          forceMount
          className="data-[state=closed]:hidden group-data-[collapsible=icon]:data-[state=closed]:block"
        >
          {menu}
        </CollapsibleContent>
      </Collapsible>
    </SidebarGroup>
  );
}
