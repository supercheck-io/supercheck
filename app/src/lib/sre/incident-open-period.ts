/**
 * Whether a finished run describes the closed outage, not the open one. The start decides: a run that began before the
 * reopen looked at the old outage, even when it finished after.
 */
export function beforeReopen(incident: { reopenedAt?: Date | null }, run: { createdAt: Date; completedAt?: Date | null } | null | undefined): boolean {
  return Boolean(incident.reopenedAt && run?.completedAt && run.createdAt < incident.reopenedAt);
}

/** When a run counts as started: at the request, but never before the reopen it already read. */
export function runStart(incident: { reopenedAt?: Date | null }, requestedAt: Date): Date {
  return incident.reopenedAt && incident.reopenedAt > requestedAt ? incident.reopenedAt : requestedAt;
}
