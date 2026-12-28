import type { LucideIcon } from "lucide-react";

import { InfoPopover } from "@/components/ui/info-popover";
import { IconChip, type IconTone } from "@/components/ui/icon-chip";
import type { TableBadgeTone } from "@/components/ui/table-badge";
import type { SreSeverity } from "@/lib/sre/alert-severity";
import { cn } from "@/lib/utils";

export type { IconTone };

// Violet is kept for AI identity only. AI actions are plain outline buttons whose icon alone carries the colour.
const BUTTON_TONE = {
  violet: "[&_svg]:text-ai",
} as const;

/** Classes for an outline button that marks an AI action by its icon colour. */
export function toneButton(tone: keyof typeof BUTTON_TONE) {
  return BUTTON_TONE[tone];
}

// The shared Card is block-level with `p-6 pt-0` content; these make it a padded flex column with a real gap.
export const PANEL_CARD = "flex flex-col gap-3 py-4 shadow-none";
export const PANEL_HEADER = "px-4 pt-0 pb-0";
export const PANEL_CONTENT = "px-4 pb-0";

/** The colour of a severity, the same wherever one shows. */
export const SEVERITY_TONES: Record<SreSeverity, TableBadgeTone> = { sev1: "danger", sev2: "warning", sev3: "warning", sev4: "slate" };

/** Kept for the incident components; new code uses `IconChip` from `@/components/ui/icon-chip`. */
export const IconTile = IconChip;

// Desktop columns scroll inside the page card with the scrollbar hidden, as on Copilot; small screens scroll the page.
export const COLUMN_SCROLL = "lg:min-h-0 lg:overflow-y-auto lg:overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

// Icons take the tab's text colour; the active tab's icon picks up the primary colour.
export const TAB_TRIGGER = "gap-2 [&_svg]:size-4 [&_svg]:text-muted-foreground data-[state=active]:[&_svg]:text-primary";

/** One figure: small label above a prominent value, for a `<dl>` grid. */
export function Metric({ label, children, title, icon: Icon, iconClassName }: { label: string; children: React.ReactNode; title?: string; icon?: LucideIcon; iconClassName?: string }) {
  return (
    <div className="min-w-0 rounded-md bg-muted/50 px-2.5 py-2" title={title}>
      <dt className="truncate text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 truncate text-sm font-semibold tabular-nums" suppressHydrationWarning>{Icon && <Icon className={cn("mr-1.5 inline size-4 align-[-3px]", iconClassName)} aria-hidden />}{children}</dd>
    </div>
  );
}

/** Section heading used across the incident page: icon tile, title, optional count and a right-hand action. */
export function SectionTitle({
  id,
  icon,
  tone,
  count,
  hint,
  action,
  as: Heading = "h3",
  children,
}: {
  id?: string;
  icon: LucideIcon;
  tone: IconTone;
  count?: number | null;
  /** One or two sentences, or a few bullets, shown from a small info button beside the heading, outside it. */
  hint?: string | string[];
  action?: React.ReactNode;
  as?: "h2" | "h3";
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-1.5">
        <Heading id={id} className="flex items-center gap-2 text-sm font-semibold">
          <IconTile icon={icon} tone={tone} />
          {children}
          {typeof count === "number" && (
            <span className="rounded-full bg-muted px-1.5 text-xs font-medium tabular-nums text-muted-foreground">{count}</span>
          )}
        </Heading>
        {hint && (
          // No icon prop: this file is not a client module, so a component reference cannot cross into the client InfoPopover from a Server Component.
          <InfoPopover
            label={`About ${typeof children === "string" ? children.toLowerCase() : "this section"}`}
            title={typeof children === "string" ? children : "About this section"}
            {...(Array.isArray(hint) ? { bullets: hint } : { description: hint })}
            className="size-5"
          />
        )}
      </div>
      {action}
    </div>
  );
}
