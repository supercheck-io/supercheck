"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useSidebar } from "@/components/ui/sidebar";
import { SearchIcon } from "lucide-react";

import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { AREA_TEXT, NAV } from "@/lib/nav-areas";
import {
  CAPABILITY_FLAG,
  CREATE_GROUPS,
  createActionsFor,
  type CreateCapabilities,
} from "@/lib/create-actions";
import { useAdminStatus } from "@/hooks/use-admin-status";
import { useAppConfig } from "@/hooks/use-app-config";
import { holdNavigation } from "@/hooks/use-unsaved-navigation-guard";

type NavId = keyof typeof NAV;
type Gate = "investigate" | "orgAdmin" | "superAdmin" | "mcp";

/** The sidebar's Search entry opens the same palette by dispatching this event. */
const OPEN_COMMAND_MENU_EVENT = "supercheck:open-command-menu";
export function openCommandMenu(): void {
  window.dispatchEvent(new Event(OPEN_COMMAND_MENU_EVENT));
}

/** Destinations in sidebar order: Command Center (no heading), then Check, Respond, Communicate, More, Settings. */
export const COMMAND_NAV_SECTIONS: Array<{ heading: string; items: Array<{ id: NavId; url: string; gate?: Gate }> }> = [
  { heading: "", items: [{ id: "dashboard", url: "/" }] },
  {
    heading: "Check",
    items: [
      { id: "monitors", url: "/monitors" },
      { id: "tests", url: "/tests" },
      { id: "jobs", url: "/jobs" },
      { id: "runs", url: "/runs" },
    ],
  },
  {
    heading: "Respond",
    items: [
      { id: "incidents", url: "/incidents" },
      { id: "onCall", url: "/on-call" },
      { id: "copilot", url: "/copilot" },
    ],
  },
  {
    heading: "Communicate",
    items: [
      { id: "statusPages", url: "/status-pages" },
      { id: "notifications", url: "/notifications" },
      { id: "deliveryHistory", url: "/notifications?tab=history" },
    ],
  },
  {
    heading: "More",
    items: [
      { id: "services", url: "/services" },
      { id: "requirements", url: "/requirements" },
      { id: "variables", url: "/variables" },
    ],
  },
  {
    heading: "Settings",
    items: [
      { id: "connectedApps", url: "/connected-apps", gate: "mcp" },
      { id: "organization", url: "/org-admin", gate: "orgAdmin" },
      { id: "superAdmin", url: "/super-admin", gate: "superAdmin" },
      { id: "integrations", url: "/org-admin?tab=integrations", gate: "orgAdmin" },
      { id: "savedQueries", url: "/org-admin?tab=integrations&section=saved-queries", gate: "orgAdmin" },
      { id: "privateAgents", url: "/org-admin?tab=private-agents", gate: "orgAdmin" },
    ],
  },
];

/** Words people type that are in neither the group nor the title, by NAV or create-action id. */
const KEYWORDS: Record<string, string[]> = {
  onCall: ["escalation"],
  integrations: ["connector"],
  "sre-service": ["sre"],
  "sre-integration": ["connector", "sre"],
  "sre-private-agent": ["sre"],
  "variable-variable": ["create variable"],
  "variable-secret": ["create variable"],
  "variable-file": ["create variable"],
  monitors: ["uptime"],
  notifications: ["channel", "phone"],
  organization: ["invite", "person"],
  "admin-member": ["invite", "person"],
};

interface CommandSearchProps extends Partial<CreateCapabilities> {
  className?: string;
  canInvestigateSre?: boolean;
}

export function CommandSearch({
  className,
  canInvestigateSre = false,
  ...createCapabilities
}: CommandSearchProps) {
  const [open, setOpen] = React.useState(false);
  const router = useRouter();
  const { isAdmin, isOrgAdmin } = useAdminStatus();
  const { isMcpEnabled } = useAppConfig();

  const allowed: Record<Gate, boolean> = {
    investigate: canInvestigateSre,
    orgAdmin: Boolean(isOrgAdmin),
    superAdmin: Boolean(isAdmin),
    mcp: isMcpEnabled,
  };

  // On mobile the sidebar is a modal sheet; close it so the destination is not left covered.
  const { setOpenMobile } = useSidebar();
  const go = (url: string) => {
    setOpen(false);
    setOpenMobile(false);
    // A page with unsaved changes asks first.
    if (!holdNavigation(url)) router.push(url);
  };

  // Command palette toggle only
  React.useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const isMac =
        typeof navigator !== "undefined" &&
        navigator.platform.toUpperCase().indexOf("MAC") >= 0;
      const metaKey = isMac ? e.metaKey : e.ctrlKey;

      // Command palette toggle
      if (e.key === "k" && metaKey) {
        e.preventDefault();
        setOpen((open) => !open);
        return;
      }
    };

    const openFromSidebar = () => setOpen(true);
    document.addEventListener("keydown", down);
    window.addEventListener(OPEN_COMMAND_MENU_EVENT, openFromSidebar);
    return () => {
      document.removeEventListener("keydown", down);
      window.removeEventListener(OPEN_COMMAND_MENU_EVENT, openFromSidebar);
    };
  }, [open]);

  return (
    <div className={className}>
      <Button
        variant="outline"
        onClick={() => setOpen(true)}
        aria-label="Open command menu"
        className="h-8 min-w-8 justify-center px-2 transition-colors hover:bg-accent/50 sm:min-w-[96px] sm:justify-between"
      >
        <div className="flex items-center space-x-1">
          <SearchIcon className="h-3.5 w-3.5 text-muted-foreground" />
          <span className="hidden text-[10px] text-muted-foreground sm:inline">
            CMD
          </span>
        </div>
        <kbd className="hidden h-4 items-center rounded border bg-muted px-1 font-mono text-[9px] text-muted-foreground sm:inline-flex">
          ⌘K
        </kbd>
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="p-0 max-w-[500px] top-[35%] translate-y-[-35%] [&>button]:hidden">
          <DialogTitle className="sr-only">Command Menu</DialogTitle>
          <DialogDescription className="sr-only">
            Use the command menu to navigate to different parts of the
            application, or use the shortcuts.
          </DialogDescription>
          <Command className="rounded-lg border-0 shadow-md">
            <CommandInput placeholder="Jump to a page or action..." />
            <CommandList>
              <CommandEmpty>No results found.</CommandEmpty>

              {COMMAND_NAV_SECTIONS.map(({ heading, items }) => {
                const visible = items.filter((item) => !item.gate || allowed[item.gate]);
                if (visible.length === 0) return null;
                return (
                  <CommandGroup key={heading || "home"} heading={heading || undefined}>
                    {visible.map(({ id, url }) => {
                      const { title, icon: Icon, tone } = NAV[id];
                      return (
                        <CommandItem key={id} value={`${heading} ${title}`.trim()} keywords={KEYWORDS[id]} onSelect={() => go(url)}>
                          <Icon className={`mr-2 h-4 w-4 ${AREA_TEXT[tone]}`} />
                          <span>{title}</span>
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                );
              })}

              {CREATE_GROUPS.map(({ id, heading }) => {
                const visible = createActionsFor(id).filter(
                  (action) => !action.gate || createCapabilities[CAPABILITY_FLAG[action.gate]],
                );
                if (visible.length === 0) return null;
                return (
                  <CommandGroup key={id} heading={heading}>
                    {visible.map(({ id: actionId, title, url, icon: Icon, text }) => (
                      <CommandItem key={actionId} value={`${heading} ${title}`} keywords={KEYWORDS[actionId] ?? (actionId.startsWith("monitor-") ? ["uptime"] : undefined)} onSelect={() => go(url)}>
                        <Icon className={`mr-2 h-4 w-4 ${text}`} />
                        <span>{title}</span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                );
              })}
            </CommandList>
            <div className="flex justify-end items-center px-4 py-2 border-t text-xs text-muted-foreground select-none">
              <span className="mr-4">↑↓ Navigate</span>
              <span>↩ Select</span>
            </div>
          </Command>
        </DialogContent>
      </Dialog>
    </div>
  );
}
