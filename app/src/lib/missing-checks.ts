import { staleComponentIds } from "@/lib/status-pages/stale-components";

interface CheckedMonitor {
  type: string;
  enabled?: boolean;
  status: string;
  frequencyMinutes?: number;
  createdAt?: string;
  updatedAt?: string;
}

const date = (value: string | null | undefined) => (value ? new Date(value) : null);

/**
 * A running monitor has had no check for longer than its public status page allows, so the status it shows is old.
 * A heartbeat waits for the customer's pings and has its own late state.
 */
export function isMissingChecks(monitor: CheckedMonitor, lastCheckAt: string | null | undefined, now: number): boolean {
  if (monitor.type === "heartbeat") return false;
  const link = {
    componentId: "monitor",
    enabled: monitor.enabled ?? true,
    status: monitor.status,
    frequencyMinutes: monitor.frequencyMinutes ?? 0,
    lastCheckAt: date(lastCheckAt),
    createdAt: date(monitor.createdAt),
    updatedAt: date(monitor.updatedAt),
  };
  return staleComponentIds([link], now).size > 0;
}
