/** Reasons that mean billing could not be checked (not that billing blocks the organization). */
export const BILLING_VERIFICATION_FAILED = 'Unable to verify';
export const BILLING_NOT_CONFIGURED =
  'Cloud billing enforcement is not configured';

/** Prefix of the hard-stop reason; only this block sends the spending-limit email. */
export const SPENDING_LIMIT_REACHED = 'Monthly spending limit of';

export function isSpendingLimitBlock(reason?: string): boolean {
  return !!reason && reason.startsWith(SPENDING_LIMIT_REACHED);
}

/** True when a block reason means billing could not be checked, not that the organization hit a limit. */
export function isBillingCheckUnavailable(reason?: string): boolean {
  return (
    !!reason &&
    (reason.startsWith(BILLING_VERIFICATION_FAILED) ||
      reason === BILLING_NOT_CONFIGURED)
  );
}

/**
 * A billing read that failed (not a limit) while the job has attempts left: throw so the queue retries it,
 * instead of blocking the run for good over a brief database error. The last attempt blocks as before.
 */
export function retryIfBillingCheckFailed(
  job: { attemptsMade?: number; opts?: { attempts?: number } },
  reason?: string,
): void {
  if (
    !!reason &&
    reason.startsWith(BILLING_VERIFICATION_FAILED) &&
    (job.attemptsMade ?? 0) + 1 < (job.opts?.attempts ?? 1)
  )
    throw new Error(`Billing check unavailable; retrying (${reason})`);
}
