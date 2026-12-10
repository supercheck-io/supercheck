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
  className,
  role,
  testId,
}: {
  icon: LucideIcon;
  title: ReactNode;
  hint?: ReactNode;
  action?: ReactNode;
  className?: string;
  role?: "alert" | "status";
  testId?: string;
}) {
  return (
    <div
      className={cn("flex h-full w-full flex-col items-center justify-center gap-2 overflow-hidden px-4 py-3 text-center", className)}
      role={role}
      data-testid={testId}
    >
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-muted/60">
        <Icon className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
      </div>
      <div className="max-w-sm">
        <p className="text-sm font-medium text-muted-foreground">{title}</p>
        {hint ? <p className="mt-0.5 text-sm text-muted-foreground">{hint}</p> : null}
      </div>
      {action}
    </div>
  );
}
