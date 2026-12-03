import type { MonitorHistoryRange } from "@/hooks/use-monitor-details";

// No "use client": the detail page (a Server Component) parses ?range= with this.
export const MONITOR_RANGES: { value: MonitorHistoryRange; short: string; label: string }[] = [
  { value: "24h", short: "24h", label: "Last 24 hours" },
  { value: "7d", short: "7d", label: "Last 7 days" },
  { value: "30d", short: "30d", label: "Last 30 days" },
];

/** `?range=` value to a range; anything else is the 24h default. */
export function parseMonitorRange(value: string | string[] | null | undefined): MonitorHistoryRange {
  return MONITOR_RANGES.find((range) => range.value === value)?.value ?? "24h";
}
