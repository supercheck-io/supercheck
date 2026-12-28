"use client";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { MonitorHistoryRange } from "@/hooks/use-monitor-details";
import { MONITOR_RANGES } from "./monitor-range";

export { MONITOR_RANGES, parseMonitorRange } from "./monitor-range";

/** Segmented 24h / 7d / 30d switch; the selected range looks like the selected tab in `ui/tabs`, in both themes. */
export function MonitorRangeSwitch({
  value,
  onChange,
}: {
  value: MonitorHistoryRange;
  onChange: (range: MonitorHistoryRange) => void;
}) {
  return (
    <div role="group" aria-label="Time range" className="flex items-center gap-1 rounded-md bg-muted p-0.5">
      {MONITOR_RANGES.map((range) => (
        <Button
          key={range.value}
          type="button"
          size="sm"
          variant="ghost"
          className={cn(
            "h-7 px-2 text-xs tabular-nums",
            value === range.value
              ? "bg-background shadow-sm hover:bg-background dark:hover:bg-background"
              : "text-muted-foreground",
          )}
          aria-pressed={value === range.value}
          title={range.label}
          onClick={() => onChange(range.value)}
        >
          {range.short}
        </Button>
      ))}
    </div>
  );
}
