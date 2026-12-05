/** @jest-environment node */
import { DEFAULT_DELIVERY_RETENTION_DAYS } from "./delivery-worker";

describe("delivery retention window", () => {
  it("is fixed at 30 days", () => {
    expect(DEFAULT_DELIVERY_RETENTION_DAYS).toBe(30);
  });
});
