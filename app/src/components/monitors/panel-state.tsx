import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * The empty or error message inside a monitor detail card (charts, check results, ping history), so every card
 * says "nothing here" the same way: an icon in a muted circle, a short title and one hint line.
 */
export function PanelState({
  icon: Icon,
  title,
  hint,
  action,
  compact,
  className,
  role,
  testId,
}: {
  icon: LucideIcon;
  title: ReactNode;
  hint?: ReactNode;
  action?: ReactNode;
  /** For the 120px availability body: a smaller icon and no vertical padding so the icon, title and hint all fit. */
  compact?: boolean;
  className?: string;
  role?: "alert" | "status";
  testId?: string;
}) {
  return (
    <div
      className={cn("flex h-full w-full flex-col items-center justify-center overflow-hidden px-4 text-center", compact ? "gap-1.5 py-0" : "gap-2 py-3", className)}
      role={role}
      data-testid={testId}
    >
      <div className={cn("flex shrink-0 items-center justify-center rounded-full bg-muted/60", compact ? "h-8 w-8" : "h-10 w-10")}>
        <Icon className={cn("text-muted-foreground", compact ? "h-4 w-4" : "h-5 w-5")} aria-hidden="true" />
      </div>
      <div className="max-w-sm">
        <p className="text-sm font-medium text-muted-foreground">{title}</p>
        {hint ? <p className={cn("mt-0.5 text-muted-foreground", compact ? "text-xs" : "text-sm")}>{hint}</p> : null}
      </div>
      {action}
    </div>
  );
}
