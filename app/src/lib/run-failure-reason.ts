import { isSelfHosted } from "@/lib/feature-flags";
import { RUN_CANCELLATION_MARKER } from "@/lib/run-cancellation-marker";

export const CLOUD_RUN_FAILURE_REASON =
  "The run could not start because the execution environment was unavailable. Try again; if it keeps failing, contact support.";

/**
 * The stored run error as users may see it. A run that ended without a report never started, and its text
 * can name internal infrastructure (addresses, cluster errors), so on Cloud it becomes a generic message;
 * self-hosted users see their own infrastructure's text. A run with a report keeps its text (the user's own
 * test failure), and billing blocks and cancellations carry user-facing text: both pass through.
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
    errorDetails === RUN_CANCELLATION_MARKER ||
    /cancel/i.test(errorDetails)
  ) {
    return errorDetails;
  }
  return CLOUD_RUN_FAILURE_REASON;
}
