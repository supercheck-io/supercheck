import {
  BILLING_NOT_CONFIGURED,
  isBillingCheckUnavailable,
  isSpendingLimitBlock,
  retryIfBillingCheckFailed,
} from './billing-check-reasons';

describe('billing check reasons', () => {
  it('sends the limit email only for the spending cap', () => {
    expect(
      isSpendingLimitBlock(
        'Monthly spending limit of $70.00 reached. Current spending: $70.00.',
      ),
    ).toBe(true);
    expect(isSpendingLimitBlock('An active subscription is required')).toBe(
      false,
    );
    expect(isSpendingLimitBlock('Monitor exceeds the current plan quota')).toBe(
      false,
    );
    expect(isSpendingLimitBlock(BILLING_NOT_CONFIGURED)).toBe(false);
    expect(isSpendingLimitBlock(undefined)).toBe(false);
  });

  it('tells an unavailable billing check apart from a block', () => {
    expect(
      isBillingCheckUnavailable(
        'Unable to verify the organization spending limit',
      ),
    ).toBe(true);
    expect(
      isBillingCheckUnavailable('An active subscription is required'),
    ).toBe(false);
  });
});

describe('retryIfBillingCheckFailed', () => {
  const failed = 'Unable to verify the organization spending limit';
  it('throws while attempts remain, so the queue retries a failed billing read', () => {
    expect(() =>
      retryIfBillingCheckFailed(
        { attemptsMade: 0, opts: { attempts: 3 } },
        failed,
      ),
    ).toThrow('Billing check unavailable; retrying');
  });
  it('lets the last attempt block as before', () => {
    expect(() =>
      retryIfBillingCheckFailed(
        { attemptsMade: 2, opts: { attempts: 3 } },
        failed,
      ),
    ).not.toThrow();
  });
  it('never retries a real limit or a missing configuration', () => {
    const job = { attemptsMade: 0, opts: { attempts: 3 } };
    expect(() =>
      retryIfBillingCheckFailed(
        job,
        'Monthly spending limit of $5.00 reached.',
      ),
    ).not.toThrow();
    expect(() =>
      retryIfBillingCheckFailed(
        job,
        'Cloud billing enforcement is not configured',
      ),
    ).not.toThrow();
  });
});
