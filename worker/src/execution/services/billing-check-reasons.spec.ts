import {
  BILLING_NOT_CONFIGURED,
  isBillingCheckUnavailable,
  isSpendingLimitBlock,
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
