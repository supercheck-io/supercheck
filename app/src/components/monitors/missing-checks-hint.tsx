"use client";

import { ClockAlert } from "lucide-react";

import { TableBadge } from "@/components/ui/table-badge";
import { useNow } from "@/components/sre/incidents/incident-age";
import { useHydrated } from "@/hooks/use-hydrated";
import { isMissingChecks } from "@/lib/missing-checks";
import { formatPingAgo } from "./heartbeat-format";
import type { Monitor } from "./schema";

/** "No recent check. Last one 3h ago.", or null while checks arrive on time. */
export function missingChecksText(monitor: Monitor, now: number): string | null {
  const lastCheckAt = monitor.lastCheckAt ?? monitor.lastCheckedAt;
  if (!isMissingChecks(monitor, lastCheckAt, now)) return null;
  return lastCheckAt ? `No recent check. Last one ${formatPingAgo(new Date(lastCheckAt), now)}.` : "No check has run yet.";
}

/** Beside the status in the list, which is then old. Icon-only, like the maintenance chip, so the row keeps its height. */
export function MissingChecksChip({ monitor }: { monitor: Monitor }) {
  const hydrated = useHydrated();
  // Its own clock: the row of a monitor without checks never changes, so nothing else renders it again.
  const now = useNow();
  const text = hydrated ? missingChecksText(monitor, now) : null;
  if (!text) return null;
  return (
    <TableBadge tone="warning" compact className="px-1.5" role="img" aria-label={text} title={text} data-testid="monitor-missing-checks-chip">
      <ClockAlert aria-hidden="true" className="h-3.5 w-3.5" />
    </TableBadge>
  );
}
