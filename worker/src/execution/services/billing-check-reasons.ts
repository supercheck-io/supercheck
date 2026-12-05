/** Reasons that mean billing could not be checked (not that billing blocks the organization). */
export const BILLING_VERIFICATION_FAILED = 'Unable to verify';
export const BILLING_NOT_CONFIGURED =
  'Cloud billing enforcement is not configured';

/** True when a block reason means billing could not be checked, not that the organization hit a limit. */
export function isBillingCheckUnavailable(reason?: string): boolean {
  return (
    !!reason &&
    (reason.startsWith(BILLING_VERIFICATION_FAILED) ||
      reason === BILLING_NOT_CONFIGURED)
  );
}
