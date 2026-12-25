import { isSelfHostedEnvironment } from './runtime-mode';

/** Same text as CLOUD_RUN_FAILURE_REASON in app/src/lib/run-failure-reason.ts, which the run page shows. */
export const CLOUD_JOB_FAILURE_REASON =
  'The run failed without producing a report. Try again; if it keeps failing, contact support.';

// Messages the worker itself writes; none carries infrastructure detail. Matched exactly, never by substring.
// They mirror the worker entries of APP_FAILURE_MESSAGES in app/src/lib/run-failure-reason.ts.
const WORKER_FAILURE_MESSAGES = new Set([
  'Cancellation requested by user', // RUN_CANCELLATION_MARKER
  'No valid test scripts found to execute for this job.', // execution/services/execution.service.ts
  'The tests ended without writing a report. A script that calls process.exit() can cause this.', // NO_REPORT_ERROR, same file
  'The report of this run is damaged or too large, so its result could not be read.', // REPORT_UNREADABLE_ERROR, same file
  "k6's summary.json is damaged or too large (over 10 MB or 250,000 entries), so the result of this run could not be read.", // SUMMARY_UNREADABLE_ERROR, k6/services/k6-execution.service.ts
  'The job was deleted while this run was in progress.', // K6_JOB_DELETED_RESULT
  'Execution timed out - marked as stalled by automatic recovery', // stalled-job-handler.service.ts
  'Execution capacity was full and the run could not be confirmed as not started, so it was not retried', // EXECUTION_QUOTA_UNCONFIRMED_ERROR
  'The execution cluster stopped answering while the test was running', // CLUSTER_LOST_ERROR, common/security/container-executor.service.ts
  'The files this run produced are larger than 100 MB, so its report could not be saved', // EXECUTION_OUTPUT_TOO_LARGE_ERROR
  'k6 execution timed out before completion.', // k6/processors/k6-execution.processor.ts
  'Interrupted by worker restart', // WORKER_INTERRUPTED_ERROR
  'Execution capacity stayed full for 30 minutes; the run was not started', // common/capacity-deferral.ts
  'Organization execution capacity stayed occupied; the run was not started', // common/capacity-deferral.ts
  // Written by the app for a run that never reached a worker (its job-scheduler.ts and capacity-manager.ts).
  'No worker was available to run this execution; the run was not started',
  'The queued run payload was lost and the run was discarded',
  'The queued run could not be read and was discarded',
  'Failed to queue execution',
  'Execution queue capacity reached',
  'Execution queue temporarily unavailable',
  'Execution capacity service temporarily unavailable',
  'Agent tests need updated workers, and some workers still run an older version. Try again after the worker update finishes.',
  'Browser checks are not available in this region.',
  'Performance tests are not available in this region.',
  'Failed to prepare test scripts',
  'Failed to process scheduled job',
  'Unable to prepare k6 script for execution',
  'k6 jobs require performance tests',
  'k6 jobs support exactly one performance test',
]);
const WORKER_FAILURE_PATTERNS = [
  // The tests' own names (testsNotRunError, execution/services/execution.service.ts).
  /^No test found in the script of: .+$/,
  // REPORT_UNREADABLE_ERROR after the count of failed tests.
  /^\d{1,9} failed\. The report of this run is damaged or too large, so its result could not be read\.$/,
  /^Execution timed out after \d+ms$/,
  // Keys only, never values (common/services/variable-resolver.service.ts).
  /^Failed to securely resolve project variables(: (variable|secret) '[\w.-]+' could not be (resolved|decrypted)(; (variable|secret) '[\w.-]+' could not be (resolved|decrypted))*)?$/,
];

/**
 * The run error as a job-failure alert may carry it. Raw execution errors can name internal infrastructure
 * (addresses, cluster errors), so on Cloud anything the worker did not write itself becomes the generic reason
 * the run page shows; self-hosted users get their own infrastructure's text. A run with a report keeps its text
 * (the user's own test failure), as on the run page.
 */
export function publicJobFailureReason(
  errorMessage: string | null | undefined,
  hasReport = false,
): string | undefined {
  if (!errorMessage) return undefined;
  if (
    isSelfHostedEnvironment() ||
    hasReport ||
    WORKER_FAILURE_MESSAGES.has(errorMessage) ||
    WORKER_FAILURE_PATTERNS.some((p) => p.test(errorMessage))
  ) {
    return errorMessage;
  }
  return CLOUD_JOB_FAILURE_REASON;
}
