export interface ComponentMonitorFreshness {
  componentId: string;
  enabled: boolean;
  status: string | null;
  frequencyMinutes: number;
  lastCheckAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

const MIN_STALE_MS = 15 * 60_000;

/**
 * When the last check came in. A monitor that waits for its first check counts from when that began: its creation, or
 * its resume, which is the write that set it to pending.
 * shortcut: any edit while it waits starts the wait again, store the resume time when that hides a real stop.
 */
export function checkedSince({ status, lastCheckAt, createdAt, updatedAt }: Pick<ComponentMonitorFreshness, "status" | "lastCheckAt" | "createdAt" | "updatedAt">): Date | null {
  if (status !== "pending") return lastCheckAt ?? createdAt;
  return [lastCheckAt, createdAt, updatedAt].reduce((latest, date) => (date && (!latest || date > latest) ? date : latest), null);
}

/**
 * Components whose every linked, running monitor has missed several checks, so the stored
 * status is stale. Uses only check times, so the public page never reveals why checks stopped.
 * Paused and disabled monitors are ignored.
 */
export function staleComponentIds(links: ComponentMonitorFreshness[], now = Date.now()): Set<string> {
  const fresh = new Set<string>();
  const stale = new Set<string>();
  for (const link of links) {
    // Paused and disabled monitors say nothing about freshness, either way.
    if (!link.enabled || link.status === "paused") continue;
    const since = checkedSince(link);
    if (!since) continue;
    const overdue = now - since.getTime() > Math.max(3 * link.frequencyMinutes * 60_000, MIN_STALE_MS);
    (overdue ? stale : fresh).add(link.componentId);
  }
  return new Set([...stale].filter((id) => !fresh.has(id)));
}
