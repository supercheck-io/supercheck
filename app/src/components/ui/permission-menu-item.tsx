import * as React from "react";

import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/**
 * A row menu action some roles may not use. When blocked it stays focusable (aria-disabled, not disabled), so keyboard
 * and screen-reader users reach the tooltip that says why; choosing it does nothing.
 */
export function PermissionMenuItem({
  allowed,
  reason,
  className,
  onClick,
  onSelect,
  ...props
}: React.ComponentProps<typeof DropdownMenuItem> & { allowed: boolean; reason: string }) {
  if (allowed) return <DropdownMenuItem className={className} onClick={onClick} onSelect={onSelect} {...props} />;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <DropdownMenuItem
          {...props}
          aria-disabled
          className={cn(className, "cursor-not-allowed opacity-50")}
          onClick={(event) => event.stopPropagation()}
          onSelect={(event) => event.preventDefault()}
        />
      </TooltipTrigger>
      <TooltipContent>
        <p>{reason}</p>
      </TooltipContent>
    </Tooltip>
  );
}
