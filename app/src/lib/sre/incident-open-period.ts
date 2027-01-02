/**
 * Whether a finished run describes the closed outage, not the open one. The start decides: a run that began before the
 * reopen looked at the old outage, even when it finished after.
 */
export function beforeReopen(incident: { reopenedAt?: Date | null }, run: { createdAt: Date; completedAt?: Date | null } | null | undefined): boolean {
  return Boolean(incident.reopenedAt && run?.completedAt && run.createdAt < incident.reopenedAt);
}

/** Whether the stored monitor, job and alert evidence is missing or only about the outage before a reopen. */
export function nativeEvidenceMissing(incident: { reopenedAt?: Date | null }, latestStoredAt: Date | string | null | undefined): boolean {
  return !latestStoredAt || Boolean(incident.reopenedAt && new Date(latestStoredAt) < incident.reopenedAt);
}

/** When a run counts as started: at the request, but never before the reopen it already read. */
export function runStart(incident: { reopenedAt?: Date | null }, requestedAt: Date): Date {
  return incident.reopenedAt && incident.reopenedAt > requestedAt ? incident.reopenedAt : requestedAt;
}
