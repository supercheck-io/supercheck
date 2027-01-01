import { TableBadge, type TableBadgeTone } from "@/components/ui/table-badge";
import type { HealthState } from "@/lib/command-center/types";

const HEALTH: Record<HealthState, [string, TableBadgeTone]> = {
  healthy: ["Healthy", "success"], failing: ["Failing", "danger"], degraded: ["Degraded", "warning"], watching: ["Watching", "cyan"], planned: ["Planned", "purple"], unchecked: ["Not checked", "neutral"],
};

/** The state of a service, in the same words on the Command Center and the Services list. */
export function HealthBadge({ state, compact }: { state: HealthState; compact?: boolean }) {
  const [label, tone] = HEALTH[state];
  return <TableBadge tone={tone} compact={compact}>{label}</TableBadge>;
}
