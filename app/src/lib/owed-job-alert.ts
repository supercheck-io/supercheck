import { sql, type SQL } from "drizzle-orm";
import { runs } from "@/db/schema";
import { RUN_CANCELLATION_MARKER } from "@/lib/run-cancellation-marker";

/**
 * Job alerts are sent by the worker. A run that fails before it reaches one records the alert it owes on the run
 * itself, and the worker's stalled-run sweep sends it if the job asks for it. Key and shape: PendingJobAlert in
 * worker/src/execution/services/pending-job-alert.ts, which the app cannot import.
 */
export function owedJobAlert(finalStatus: "failed" | "error" = "failed") {
  return {
    pendingJobAlert: { finalStatus, durationSeconds: 0, totalTests: 1, passedTests: 0, withReason: true, dueAt: Math.floor(Date.now() / 1000) },
  };
}

/** The run's metadata plus the owed alert, for the update that fails it. A cancelled run, or one without a job, owes none. */
export function withOwedJobAlert(finalStatus?: "failed" | "error"): SQL {
  return sql`CASE WHEN ${runs.jobId} IS NULL OR ${runs.errorDetails} IS NOT DISTINCT FROM ${RUN_CANCELLATION_MARKER} THEN ${runs.metadata} ELSE coalesce(${runs.metadata}, '{}'::jsonb) || ${JSON.stringify(owedJobAlert(finalStatus))}::text::jsonb END`;
}
