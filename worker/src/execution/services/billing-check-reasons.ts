/** Reasons that mean billing could not be checked (not that billing blocks the organization). */
export const BILLING_VERIFICATION_FAILED = 'Unable to verify';
export const BILLING_NOT_CONFIGURED =
  'Cloud billing enforcement is not configured';

/** True when a block reason means billing could not be checked, not that the organization hit a limit. */
/** Prefix of the hard-stop reason; only this block sends the spending-limit email. */
export const SPENDING_LIMIT_REACHED = 'Monthly spending limit of';

export function isSpendingLimitBlock(reason?: string): boolean {
  return !!reason && reason.startsWith(SPENDING_LIMIT_REACHED);
}

export function isBillingCheckUnavailable(reason?: string): boolean {
  return (
    !!reason &&
    (reason.startsWith(BILLING_VERIFICATION_FAILED) ||
      reason === BILLING_NOT_CONFIGURED)
  );
}
