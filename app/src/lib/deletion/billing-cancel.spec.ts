/** @jest-environment node */
const mockGet = jest.fn();
const mockUpdate = jest.fn();
const mockRevoke = jest.fn();
const mockGetState = jest.fn();
jest.mock("@/utils/db", () => ({ db: {} }));
jest.mock("@/lib/feature-flags", () => ({ isPolarEnabled: () => true, getPolarConfig: () => ({ accessToken: "t", server: "sandbox" }), isSelfHosted: () => false }));
jest.mock("@/lib/billing/polar-client", () => ({ createPolarClient: () => ({
  subscriptions: { get: (...a: unknown[]) => mockGet(...a), update: (...a: unknown[]) => mockUpdate(...a), revoke: (...a: unknown[]) => mockRevoke(...a) },
  customers: { getState: (...a: unknown[]) => mockGetState(...a) },
}) }));
import { BillingCancellationError, BillingPreWriteError, cancelSubscriptionAtPeriodEnd, revokeRemainingSubscription } from "./billing";

const org = { id: "o1", subscriptionId: "sub_1", polarCustomerId: "cus_1" };
beforeEach(() => { jest.clearAllMocks(); jest.spyOn(console, "error").mockImplementation(() => undefined); });

describe("cancelSubscriptionAtPeriodEnd failure kinds", () => {
  it("a failure while reading the subscription is a pre-write failure", async () => {
    mockGet.mockRejectedValue(new Error("provider down"));
    await expect(cancelSubscriptionAtPeriodEnd(org)).rejects.toBeInstanceOf(BillingPreWriteError);
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it("a failure of the change itself may have been applied, so it is not a pre-write failure", async () => {
    mockGet.mockResolvedValue({ cancel_at_period_end: false, status: "active" });
    mockUpdate.mockRejectedValue(new Error("timeout"));
    const error = await cancelSubscriptionAtPeriodEnd(org).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BillingCancellationError);
    expect(error).not.toBeInstanceOf(BillingPreWriteError);
  });
});

describe("an organization whose subscription id is not stored yet", () => {
  const unstored = { ...org, subscriptionId: null };
  const mine = { id: "sub_mine", metadata: { referenceId: "o1" } };
  const other = { id: "sub_other", metadata: { referenceId: "o2" } };
  beforeEach(() => {
    mockGet.mockReset().mockResolvedValue({ cancel_at_period_end: false, status: "active" });
    mockUpdate.mockReset().mockResolvedValue({});
    mockRevoke.mockReset().mockResolvedValue({});
  });

  it.each([
    ["one that names no organization", [mine, { id: "sub_untagged", metadata: {} }]],
    ["two of its own", [mine, { ...mine, id: "sub_second" }]],
  ])("ends nothing when the customer has %s", async (_name, active_subscriptions) => {
    mockGetState.mockResolvedValue({ active_subscriptions });
    await expect(cancelSubscriptionAtPeriodEnd(unstored)).rejects.toBeInstanceOf(BillingPreWriteError);
    await expect(revokeRemainingSubscription(unstored)).rejects.toBeInstanceOf(BillingCancellationError);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it("ends its own subscription and leaves another organization's alone", async () => {
    mockGetState.mockResolvedValue({ active_subscriptions: [other, mine] });
    expect(await cancelSubscriptionAtPeriodEnd(unstored)).toEqual({ status: "cancelled", subscriptionId: "sub_mine" });
    expect(await revokeRemainingSubscription(unstored)).toEqual({ subscriptionId: "sub_mine" });
    expect(mockUpdate.mock.calls).toEqual([["sub_mine", { cancel_at_period_end: true }]]);
    expect(mockRevoke.mock.calls).toEqual([["sub_mine"]]);
  });
});
