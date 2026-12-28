import {
  BellRing, Blocks, Boxes, Cable, CalendarClock, ClipboardList, Code, Globe, History, LayoutDashboard, PhoneCall,
  RadioTower, ShieldCheck, Siren, Sparkles, SquareLibrary, Tally4, Target, UserCog, Variable,
  type LucideIcon,
} from "lucide-react";

import type { NavTone } from "@/components/ui/icon-chip";
import { TYPE_TEXT } from "@/lib/type-tones";

/**
 * Single source of truth for each destination's icon and colour (DESIGN.md).
 * One colour per sidebar group: Check `automate`, Respond `respond`, Communicate `communicate`, everything else `slate`.
 * The sidebar, command palette, the Create menu and page headers all read from here.
 */
type NavEntry = { title: string; icon: LucideIcon; tone: NavTone };

export const NAV = {
  dashboard: { title: "Command Center", icon: LayoutDashboard, tone: "slate" },
  incidents: { title: "Incidents", icon: Siren, tone: "respond" },
  onCall: { title: "On-call", icon: PhoneCall, tone: "respond" },
  services: { title: "Services", icon: Boxes, tone: "slate" },
  integrations: { title: "Integrations", icon: Cable, tone: "slate" },
  savedQueries: { title: "Saved queries", icon: SquareLibrary, tone: "slate" },
  privateAgents: { title: "Private Agents", icon: RadioTower, tone: "slate" },
  copilot: { title: "Copilot", icon: Sparkles, tone: "respond" },
  statusPages: { title: "Status Pages", icon: Tally4, tone: "communicate" },
  notifications: { title: "Notifications", icon: BellRing, tone: "communicate" },
  deliveryHistory: { title: "Delivery history", icon: History, tone: "communicate" },
  requirements: { title: "Requirements", icon: Target, tone: "slate" },
  tests: { title: "Tests", icon: Code, tone: "automate" },
  jobs: { title: "Jobs", icon: CalendarClock, tone: "automate" },
  runs: { title: "Runs", icon: ClipboardList, tone: "automate" },
  variables: { title: "Variables", icon: Variable, tone: "slate" },
  monitors: { title: "Monitors", icon: Globe, tone: "automate" },
  organization: { title: "Organization", icon: UserCog, tone: "slate" },
  superAdmin: { title: "Super Admin", icon: ShieldCheck, tone: "slate" },
  connectedApps: { title: "Connected apps", icon: Blocks, tone: "slate" },
} satisfies Record<string, NavEntry>;

// Static class strings so Tailwind can see them.
/** Text colour of a destination or an area. */
export const AREA_TEXT: Record<NavTone, string> = {
  ...TYPE_TEXT,
  automate: "text-automate",
  respond: "text-respond",
  communicate: "text-communicate",
  ai: "text-ai",
};

/** The active sidebar icon takes its group's colour. Groups not listed here stay neutral. */
export const GROUP_ACTIVE_ICON: Partial<Record<string, string>> = {
  Check: "[&[data-active=true]>svg]:text-automate",
  Respond: "[&[data-active=true]>svg]:text-respond",
  Communicate: "[&[data-active=true]>svg]:text-communicate",
};
