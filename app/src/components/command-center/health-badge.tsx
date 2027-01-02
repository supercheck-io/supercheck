import { TableBadge, type TableBadgeTone } from "@/components/ui/table-badge";
import type { HealthState, ServiceHealthState } from "@/lib/command-center/types";

const HEALTH: Record<HealthState, [string, TableBadgeTone]> = {
  healthy: ["Healthy", "success"], failing: ["Failing", "danger"], degraded: ["Degraded", "warning"], watching: ["Watching", "cyan"], planned: ["Planned", "purple"], unchecked: ["Not checked", "neutral"],
};

/** The state of a service, in the same words on the Command Center and the Services list. */
export function HealthBadge({ state, compact }: { state: ServiceHealthState; compact?: boolean }) {
  if (state === "unlinked") return <span className="whitespace-nowrap text-xs text-muted-foreground" title="Link a monitor to see this service's health">Nothing linked</span>;
  const [label, tone] = HEALTH[state];
  return <TableBadge tone={tone} compact={compact}>{label}</TableBadge>;
}
