import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

import { cn } from "@/lib/utils";

/** Coloured icon, small label, value. A `dt` and `dd` inside a `dl`; `plain` for any other parent. */
export function IconFact({ icon: Icon, tone, label, plain = false, className, children }: { icon: LucideIcon; tone: string; label: ReactNode; plain?: boolean; className?: string; children: ReactNode }) {
  const [Label, Value] = plain ? (["p", "p"] as const) : (["dt", "dd"] as const);
  return (
    // A group inside a list may hold only dt and dd, so the icon sits in the dt.
    <div className={cn("relative min-w-0 pl-6.5", className)}>
      <Label className="text-xs text-muted-foreground">
        <Icon aria-hidden="true" className={cn("absolute left-0 top-1/2 h-4 w-4 -translate-y-1/2", tone)} />
        {label}
      </Label>
      <Value className="text-sm [overflow-wrap:anywhere]">{children}</Value>
    </div>
  );
}
