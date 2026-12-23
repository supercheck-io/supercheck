import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { JobNotificationParams } from './job-notification.service';

/**
 * runs.metadata key holding the job alert still owed for a finished run. It is written in the same statement as
 * the final status and removed once the alert was handled, so a worker that dies in between leaves it behind and
 * the stalled-run sweep of any worker sends it.
 */
export const PENDING_JOB_ALERT_KEY = 'pendingJobAlert';
/** How long the worker holding the alert has before another one may take it over. */
const JOB_ALERT_LEASE_SECONDS = 5 * 60;
/** Takeovers per run, so an alert that crashes or fails every time cannot loop. */
export const JOB_ALERT_MAX_REDELIVERIES = 5;

export type PendingJobAlert = Pick<
  JobNotificationParams,
  'finalStatus' | 'durationSeconds' | 'jobType' | 'location' | 'hasReport'
> & {
  totalTests: number;
  passedTests: number;
  /** The alert quotes the run's error, which is read from the run itself instead of being stored twice. */
  withReason?: boolean;
};

/** `base` (a jsonb expression) plus the owed alert, due for takeover once the lease has passed. Pass 0 when no worker holds it. */
export function withPendingJobAlert(
  base: SQLWrapper,
  alert: PendingJobAlert | SQL,
  leaseSeconds = JOB_ALERT_LEASE_SECONDS,
): SQL {
  const fields =
    'finalStatus' in alert ? sql`${JSON.stringify(alert)}::text::jsonb` : alert;
  return sql`coalesce(${base}, '{}'::jsonb) || jsonb_build_object(${PENDING_JOB_ALERT_KEY}::text, ${fields} || jsonb_build_object('dueAt', extract(epoch from now()) + ${leaseSeconds}::int))`;
}
