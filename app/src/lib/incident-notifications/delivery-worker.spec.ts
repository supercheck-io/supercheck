/** @jest-environment node */
import { DEFAULT_DELIVERY_RETENTION_DAYS, DELIVERY_BACKOFF_BASE_MS, MAX_DELIVERY_ATTEMPTS } from "./delivery-worker";

describe("delivery retention window", () => {
  it("is fixed at 30 days", () => {
    expect(DEFAULT_DELIVERY_RETENTION_DAYS).toBe(30);
  });
});

describe("delivery retry window", () => {
  it("keeps retrying a down subscriber endpoint for about half an hour", () => {
    // BullMQ exponential backoff waits base * 2^(n-1) after failed attempt n.
    let total = 0;
    for (let failed = 1; failed < MAX_DELIVERY_ATTEMPTS; failed++) total += DELIVERY_BACKOFF_BASE_MS * 2 ** (failed - 1);
    expect(total).toBeGreaterThanOrEqual(30 * 60_000);
  });
});
