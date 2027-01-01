/** @jest-environment node */
const mockEval = jest.fn();
let mockRedis: { eval: jest.Mock; zcard?: jest.Mock } | null = { eval: mockEval };
const mockLog = jest.fn();
jest.mock("@/lib/logger/index", () => {
  const log = (...args: unknown[]) => mockLog(...args);
  return { createLogger: () => ({ debug: log, info: log, warn: log, error: log }) };
});
jest.mock("@/lib/queue", () => ({ getRedisConnection: async () => mockRedis }));

import { checkAdminRateLimit, checkPasswordResetRateLimit, checkStatusPageAddressRateLimit } from "@/lib/session-security";

beforeEach(() => {
  mockEval.mockReset();
  mockRedis = { eval: mockEval };
});

describe("checkAdminRateLimit", () => {
  it("records and allows a request under the limit in one Redis script", async () => {
    mockEval.mockResolvedValue([1, ""]);
    await expect(checkAdminRateLimit("user-1", "billing_portal", 10, 600_000)).resolves.toEqual({ allowed: true });
    expect(mockEval).toHaveBeenCalledTimes(1);
    const [, keys, key, , , max, , ttl] = mockEval.mock.calls[0];
    expect([keys, key, max, ttl]).toEqual([1, "supercheck:session:ratelimit:admin:user-1:billing_portal", 10, 610]);
  });

  it("blocks at the limit and resets one window after the oldest request", async () => {
    mockEval.mockResolvedValue([0, "1000"]);
    await expect(checkAdminRateLimit("user-1", "billing_portal", 10, 600_000)).resolves.toEqual({ allowed: false, resetTime: 601_000 });
  });

  it("fails open when Redis is unavailable or errors", async () => {
    mockRedis = null;
    await expect(checkAdminRateLimit("user-1", "billing_portal", 10, 600_000)).resolves.toEqual({ allowed: true });
    mockRedis = { eval: mockEval };
    mockEval.mockRejectedValue(new Error("down"));
    await expect(checkAdminRateLimit("user-1", "billing_portal", 10, 600_000)).resolves.toEqual({ allowed: true });
  });

  it.each([["is away", null], ["fails", { eval: mockEval, zcard: mockEval }]])("logs the limit but not the email address when Redis %s", async (_what, redis) => {
    mockRedis = redis;
    mockEval.mockRejectedValue(new Error("down"));
    mockLog.mockClear();
    await checkPasswordResetRateLimit("person@example.com");
    expect(mockLog).toHaveBeenCalledWith(expect.objectContaining({ limit: "password-reset" }), expect.any(String));
    expect(JSON.stringify(mockLog.mock.calls)).not.toContain("person@");
  });

  // The shared client waits for as long as Redis is away; it does not fail.
  it("fails open when Redis does not answer", async () => {
    jest.useFakeTimers();
    const never = jest.fn(() => new Promise(() => {}));
    mockRedis = { eval: never, zcard: never };
    const result = checkPasswordResetRateLimit("a@example.com");
    await jest.advanceTimersByTimeAsync(5000);
    jest.useRealTimers();
    await expect(Promise.race([result, "still waiting"])).resolves.toMatchObject({ allowed: true });
    expect(never).toHaveBeenCalledTimes(2);
  });
});

it("limits how often status page addresses are checked and changed, each on its own", async () => {
  mockEval.mockResolvedValue([1, ""]);
  await checkStatusPageAddressRateLimit("check", "user-1");
  await checkStatusPageAddressRateLimit("change", "org-1");
  expect(mockEval.mock.calls.map(([, , key, , , max, , ttl]) => [key, max, ttl])).toEqual([
    ["supercheck:session:ratelimit:status-page-address-check:user-1", 60, 70],
    ["supercheck:session:ratelimit:status-page-address-change:org-1", 30, 3610],
  ]);
});
