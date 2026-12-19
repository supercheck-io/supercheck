"use client";

import { Activity, BookOpenText, Copy, LifeBuoy, ExternalLink, Newspaper } from "lucide-react";
import { toast } from "sonner";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SidebarGroup, SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "@/components/ui/sidebar";
import { useAppConfig } from "@/hooks/use-app-config";
import { getReleaseVersionBadge } from "@/lib/release-metadata";

// Internal: build-time value baked in by the release image build; not an operator setting.
const releaseVersion = getReleaseVersionBadge(process.env.NEXT_PUBLIC_SUPERCHECK_VERSION);

export const HELP_LINKS = [
  { title: "Docs", url: "https://supercheck.io/docs/app/welcome", icon: BookOpenText },
  { title: "Changelog", url: "https://supercheck.io/changelog", icon: Newspaper },
];

// Reports Supercheck Cloud, so self-hosted installs never see it.
export const CLOUD_STATUS_LINK = { title: "System status", url: "https://status.supercheck.io", icon: Activity };

/** Sidebar footer Help menu: docs, changelog and the running version (click to copy for bug reports). */
export function SidebarHelpMenu({ version = releaseVersion }: { version?: string }) {
  const { isMobile, state } = useSidebar();
  const { isCloudHosted, isFetched, error } = useAppConfig();
  const links = isFetched && !error && isCloudHosted ? [...HELP_LINKS, CLOUD_STATUS_LINK] : HELP_LINKS;

  const copyVersion = async () => {
    try {
      await navigator.clipboard.writeText(`Supercheck ${version}`);
      toast.success("Version copied");
    } catch {
      toast.error("Could not copy the version");
    }
  };

  return (
    <SidebarGroup>
      <SidebarMenu>
        <SidebarMenuItem>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <SidebarMenuButton tooltip="Help" aria-label="Help">
                <LifeBuoy />
                <span>Help</span>
              </SidebarMenuButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              side={!isMobile && state === "collapsed" ? "right" : "top"}
              align="start"
              className="w-56"
            >
              {links.map(({ title, url, icon: Icon }) => (
                <DropdownMenuItem key={title} asChild>
                  <a href={url} target="_blank" rel="noopener noreferrer">
                    <Icon className="h-4 w-4" />
                    {title}
                    <ExternalLink className="ml-auto h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                    <span className="sr-only">(opens in a new tab)</span>
                  </a>
                </DropdownMenuItem>
              ))}
              {version && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={copyVersion} aria-label={`Supercheck ${version}, copy version`} className="text-xs text-muted-foreground">
                    <span className="tabular-nums">Supercheck {version}</span>
                    <Copy className="ml-auto h-3.5 w-3.5" aria-hidden="true" />
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </SidebarMenuItem>
      </SidebarMenu>
    </SidebarGroup>
  );
}
