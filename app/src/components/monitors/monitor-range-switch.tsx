"use client";

import { Button } from "@/components/ui/button";
import type { MonitorHistoryRange } from "@/hooks/use-monitor-details";

export const MONITOR_RANGES: { value: MonitorHistoryRange; short: string; label: string }[] = [
  { value: "24h", short: "24h", label: "Last 24 hours" },
  { value: "7d", short: "7d", label: "Last 7 days" },
  { value: "30d", short: "30d", label: "Last 30 days" },
];

/** `?range=` value to a range; anything else is the 24h default. */
export function parseMonitorRange(value: string | string[] | null | undefined): MonitorHistoryRange {
  return MONITOR_RANGES.find((range) => range.value === value)?.value ?? "24h";
}

/** Segmented 24h / 7d / 30d switch; same look as the heartbeat chart toggle. */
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
          variant={value === range.value ? "outline" : "ghost"}
          className="h-7 px-2 text-xs tabular-nums"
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
