/** @jest-environment node */
const mockGet = jest.fn();
const mockUpdate = jest.fn();
const mockRevoke = jest.fn();
const mockGetState = jest.fn();
const mockOthers = jest.fn(async (): Promise<Array<{ id: string; subscriptionId: string | null }>> => [{ id: "o2", subscriptionId: "sub_other" }]);
jest.mock("@/utils/db", () => ({ db: { select: () => ({ from: () => ({ where: () => mockOthers() }) }) } }));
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

  it("ends nothing when the customer has one that names no organization", async () => {
    mockGetState.mockResolvedValue({ active_subscriptions: [mine, { id: "sub_untagged", metadata: {} }] });
    await expect(cancelSubscriptionAtPeriodEnd(unstored)).rejects.toBeInstanceOf(BillingPreWriteError);
    await expect(revokeRemainingSubscription(unstored)).rejects.toBeInstanceOf(BillingCancellationError);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it("cancels neither of two of its own at request time, and ends both when it is purged", async () => {
    mockGetState.mockResolvedValue({ active_subscriptions: [mine, { ...mine, id: "sub_second" }] });
    await expect(cancelSubscriptionAtPeriodEnd(unstored)).rejects.toBeInstanceOf(BillingPreWriteError);
    expect(mockUpdate).not.toHaveBeenCalled();
    await revokeRemainingSubscription(unstored);
    expect(mockRevoke.mock.calls).toEqual([["sub_mine"], ["sub_second"]]);
  });

  it("ends its own subscription and leaves another organization's alone", async () => {
    mockGetState.mockResolvedValue({ active_subscriptions: [other, mine] });
    expect(await cancelSubscriptionAtPeriodEnd(unstored)).toEqual({ status: "cancelled", subscriptionId: "sub_mine" });
    expect(await revokeRemainingSubscription(unstored)).toEqual({ subscriptionId: "sub_mine" });
    expect(mockUpdate.mock.calls).toEqual([["sub_mine", { cancel_at_period_end: true }]]);
    expect(mockRevoke.mock.calls).toEqual([["sub_mine"]]);
  });
});

describe("an organization whose stored subscription was replaced without us hearing of it", () => {
  const gone = Object.assign(new Error("gone"), { statusCode: 404 });
  beforeEach(() => { mockRevoke.mockReset().mockRejectedValueOnce(gone).mockResolvedValue({}); });

  it("ends the replacement too, and nothing that is not its own", async () => {
    mockGetState.mockReset().mockResolvedValue({ active_subscriptions: [
      { id: "sub_1", metadata: { referenceId: "o1" } }, { id: "sub_2", metadata: { referenceId: "o1" } },
      { id: "sub_other", metadata: { referenceId: "o2" } },
    ] });
    await revokeRemainingSubscription(org);
    expect(mockRevoke.mock.calls).toEqual([["sub_1"], ["sub_2"]]);
  });

  it.each([
    ["names nothing", { id: "sub_x", metadata: {} }],
    ["names a person, as the oldest checkouts did", { id: "sub_x", metadata: { referenceId: "user_1" } }],
    ["is the stored one but names another organization", { id: "sub_1", metadata: { referenceId: "o2" } }],
    ["names it but is stored on another organization", { id: "sub_other", metadata: { referenceId: "o1" } }],
  ])("ends nothing and asks for help when a subscription %s", async (_label, subscription) => {
    mockGetState.mockReset().mockResolvedValue({ active_subscriptions: [subscription] });
    await expect(revokeRemainingSubscription(org)).rejects.toBeInstanceOf(BillingCancellationError);
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it("ends the stored one when it names a person", async () => {
    mockRevoke.mockReset().mockResolvedValue({});
    mockGetState.mockReset().mockResolvedValue({ active_subscriptions: [{ id: "sub_1", metadata: { referenceId: "user_1" } }] });
    await revokeRemainingSubscription(org);
    expect(mockRevoke.mock.calls).toEqual([["sub_1"]]);
  });

  it("is done when the customer is gone, and is tried again when the provider cannot say", async () => {
    mockGetState.mockReset().mockRejectedValueOnce(gone);
    await expect(revokeRemainingSubscription(org)).resolves.toEqual({ subscriptionId: "sub_1" });
    mockGetState.mockRejectedValueOnce(new Error("provider down"));
    await expect(revokeRemainingSubscription(org)).rejects.toBeInstanceOf(BillingCancellationError);
  });
});
