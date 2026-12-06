import { isSelfHosted } from "@/lib/feature-flags";
import { RUN_CANCELLATION_MARKER } from "@/lib/run-cancellation-marker";

export const CLOUD_RUN_FAILURE_REASON =
  "The run failed without producing a report. Try again; if it keeps failing, contact support.";

// Messages the app itself writes for a run that ends without a report; none carries infrastructure detail.
// Matched exactly, never by substring: infrastructure text can contain words like "cancel".
const APP_FAILURE_MESSAGES = new Set([
  RUN_CANCELLATION_MARKER,
  "Execution cancelled by user",
  "Execution cancelled (exit code 137)",
  "Timed out waiting for the test report",
  "No valid test scripts found for the job.",
  "Failed to validate k6 script",
  "Unable to prepare k6 script for execution",
  "Failed to prepare test scripts",
  "Failed to process scheduled job",
  "k6 jobs require performance tests",
  "k6 jobs support exactly one performance test",
]);
const APP_FAILURE_PATTERNS = [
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
