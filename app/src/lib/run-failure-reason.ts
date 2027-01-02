import { isSelfHosted } from "@/lib/feature-flags";
import { RUN_CANCELLATION_MARKER, WORKER_INTERRUPTED_ERROR } from "@/lib/run-cancellation-marker";
import {
  ExecutionQueueError,
  getExecutionQueueRunError,
  QUEUED_RUN_LOST_MESSAGE,
  QUEUED_RUN_UNREADABLE_MESSAGE,
  UNSERVED_QUEUE_RUN_MESSAGE,
  QUEUE_FAILED_MESSAGE,
  type ExecutionQueueErrorCode,
} from "@/lib/execution-errors";
import { workloadUnavailableMessage } from "@/lib/location-workload-message";
import { VARIABLES_UNRESOLVED_MESSAGE } from "@/lib/variable-resolution-error";

const QUEUE_ERROR_CODES: ExecutionQueueErrorCode[] = ["capacity_exceeded", "capacity_unavailable", "queue_unavailable", "agent_workers_pending"];
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const CLOUD_RUN_FAILURE_REASON =
  "The run failed without producing a report. Try again; if it keeps failing, contact support.";

// Messages the app itself writes for a run that ends without a report; none carries infrastructure detail.
// Matched exactly, never by substring: infrastructure text can contain words like "cancel".
const APP_FAILURE_MESSAGES = new Set([
  RUN_CANCELLATION_MARKER,
  WORKER_INTERRUPTED_ERROR,
  "Execution cancelled by user",
  "Execution cancelled (exit code 137)",
  "Timed out waiting for the test report",
  "No valid test scripts found for the job.",
  "The tests ended without writing a report. A script that calls process.exit() can cause this.", // worker NO_REPORT_ERROR
  "The report of this run is damaged or too large, so its result could not be read.", // worker REPORT_UNREADABLE_ERROR
  "k6's summary.json is damaged or too large (over 10 MB or 250,000 entries), so the result of this run could not be read.", // worker SUMMARY_UNREADABLE_ERROR
  "Failed to validate k6 script",
  "Unable to prepare k6 script for execution",
  "Failed to prepare test scripts",
  "Failed to process scheduled job",
  "k6 jobs require performance tests",
  "k6 jobs support exactly one performance test",
  "Invalid k6 script",
  // Written by the worker, which the app cannot import; copied from the named source files.
  "No valid test scripts found to execute for this job.", // worker/src/execution/services/execution.service.ts
  "The job was deleted while this run was in progress.", // K6_JOB_DELETED_RESULT, worker/src/k6/processors/k6-execution.processor.ts
  "Execution timed out - marked as stalled by automatic recovery", // STALLED_ERROR_MESSAGE, worker/src/execution/services/stalled-job-handler.service.ts
  "Execution capacity was full and the run could not be confirmed as not started, so it was not retried", // EXECUTION_QUOTA_UNCONFIRMED_ERROR, worker/src/common/security/container-executor.service.ts
  "The execution cluster stopped answering while the test was running", // CLUSTER_LOST_ERROR, worker/src/common/security/container-executor.service.ts
  "The files this run produced are larger than 100 MB, so its report could not be saved", // EXECUTION_OUTPUT_TOO_LARGE_ERROR, worker/src/common/security/container-executor.service.ts
  "k6 execution timed out before completion.", // worker/src/k6/processors/k6-execution.processor.ts
  "Execution capacity stayed full for 30 minutes; the run was not started", // worker/src/common/capacity-deferral.ts
  "Organization execution capacity stayed occupied; the run was not started", // worker/src/common/capacity-deferral.ts
  "Invalid k6 script detected for job execution",
  QUEUE_FAILED_MESSAGE,
  QUEUED_RUN_LOST_MESSAGE,
  QUEUED_RUN_UNREADABLE_MESSAGE,
  UNSERVED_QUEUE_RUN_MESSAGE,
  ...QUEUE_ERROR_CODES.map((code) => getExecutionQueueRunError(new ExecutionQueueError(code, ""))),
  ...(["monitor", "browser", "k6"] as const).map(workloadUnavailableMessage),
  // Fixed k6 validator sentences (lib/k6-validator.ts); its "Syntax error: ..." text carries transpiler output and is not listed.
  "Script must export a default function or configure options.scenarios with named exec functions.",
  "This script does not import any k6 modules. Switch to a Playwright-based test type to run browser or API scripts.",
  "Playwright modules are not supported in k6 performance scripts. Split Playwright tests into a Browser test.",
  "k6 does not support readFile(). Use open(getFile('KEY')) in init context, and wrap shared datasets in SharedArray when multiple VUs reuse them.",
  "The k6/browser module is not supported. Use Playwright tests for browser automation.",
]);
const APP_FAILURE_PATTERNS = [
  // Written when a job's script holds no test; carries the tests' own names (testsNotRunError, worker/src/execution/services/execution.service.ts).
  /^No test found in the script of: .+$/,
  // REPORT_UNREADABLE_ERROR after the count of failed tests (worker/src/execution/services/execution.service.ts).
  /^\d{1,9} failed\. The report of this run is damaged or too large, so its result could not be read\.$/,
  // Run timeout with its number only (worker/src/common/security/container-executor.service.ts).
  /^Execution timed out after \d+ms$/,
  // Worker variable resolution: keys only, never values (worker/src/common/services/variable-resolver.service.ts).
  /^Failed to securely resolve project variables(: (variable|secret) '[\w.-]+' could not be (resolved|decrypted)(; (variable|secret) '[\w.-]+' could not be (resolved|decrypted))*)?$/,
  // Variable keys only, never values (VariableResolutionError).
  new RegExp(`^${escape(VARIABLES_UNRESOLVED_MESSAGE)}(: [\\w.-]+(, [\\w.-]+)*)?$`),
  /^k6 option "[\w$.-]+" \(\d+(\.\d+)?(e[+-]?\d+)?\) exceeds the maximum of \d+ virtual users\.$/,
  /^k6 duration exceeds the maximum of \d+(\.\d+)? minutes\.$/,
  /^k6 scripts can only run when the test type is set to Performance\. Current type: "[\w-]*"\.$/,
  /^k6 does not support Node\.js module "[a-z_]+"\. Use k6 built-in modules instead\.$/,
  /^Test \S+ is not a performance test and cannot be executed in a k6 job$/,
  /^Test \S+ is a performance \(k6\) test and cannot be executed in a Playwright job\. Create a k6 job to run performance tests\.$/,
];

/**
 * The stored run error as users may see it. A run that ended without a report can carry text naming internal
 * infrastructure (addresses, cluster errors), so on Cloud it becomes a generic message unless the app wrote the
 * text itself; self-hosted users see their own infrastructure's text. A run with a report keeps its text (the
 * user's own test failure), and billing blocks carry user-facing text: both pass through.
 */
export function publicRunFailureReason(
  status: string | null | undefined,
  errorDetails: string | null | undefined,
  hasReport: boolean
): string | null {
  if (!errorDetails) return null;
  if (
    isSelfHosted() ||
    hasReport ||
    status?.toLowerCase() === "blocked" ||
    APP_FAILURE_MESSAGES.has(errorDetails) ||
    APP_FAILURE_PATTERNS.some((p) => p.test(errorDetails))
  ) {
    return errorDetails;
  }
  return CLOUD_RUN_FAILURE_REASON;
}

// The worker ends a k6 console log with its own error, which can name internal infrastructure.
const WORKER_ERROR_SECTION = "\n\n[stderr]\n";

/** A k6 console log as users and the AI provider may see it: on Cloud without the worker's own error. */
export function publicConsoleLog(log: string): string {
  const end = isSelfHosted() ? -1 : log.lastIndexOf(WORKER_ERROR_SECTION);
  return end === -1 ? log : log.slice(0, end);
}
