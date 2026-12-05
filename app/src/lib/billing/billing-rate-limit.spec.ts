/** @jest-environment node */
const mockCheck = jest.fn();
jest.mock("@/lib/session-security", () => ({ checkAdminRateLimit: (...args: unknown[]) => mockCheck(...args) }));

import { billingRateLimitResponse } from "./billing-rate-limit";

describe("billingRateLimitResponse", () => {
  it("lets an allowed call through", async () => {
    mockCheck.mockResolvedValueOnce({ allowed: true });
    expect(await billingRateLimitResponse("user-1", "checkout")).toBeNull();
    expect(mockCheck).toHaveBeenCalledWith("user-1", "billing_checkout", 10, 600_000);
  });

  it("answers 429 with Retry-After once the user is over the limit", async () => {
    mockCheck.mockResolvedValueOnce({ allowed: false, resetTime: Date.now() + 90_000 });
    const response = await billingRateLimitResponse("user-1", "portal");
    expect(response?.status).toBe(429);
    expect(Number(response?.headers.get("Retry-After"))).toBeGreaterThanOrEqual(89);
  });
});
