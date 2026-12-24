/** Whether a run finished before the incident was last reopened: it then describes the closed outage, not the open one. */
export function beforeReopen(incident: { reopenedAt?: Date | null }, run: { completedAt?: Date | null } | null | undefined): boolean {
  return Boolean(incident.reopenedAt && run?.completedAt && run.completedAt < incident.reopenedAt);
}
