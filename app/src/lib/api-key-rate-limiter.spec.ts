jest.mock("@/lib/queue", () => ({ getRedisConnection: jest.fn() }));

import { getRedisConnection } from "@/lib/queue";
import { apiKeyRateLimiter } from "./api-key-rate-limiter";

describe("ApiKeyRateLimiter", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("uses one Lua decision for remove, count, and add", async () => {
    jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    const evalMock = jest.fn().mockResolvedValue([1, 1, 950]);
    (getRedisConnection as jest.Mock).mockResolvedValue({ eval: evalMock });

    const result = await apiKeyRateLimiter.checkAndIncrement("key-1", {
      enabled: true,
      timeWindow: 60,
      maxRequests: 10,
    });

    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(9);
    expect(result.resetAt).toEqual(new Date(1_010_000));
    expect(evalMock).toHaveBeenCalledTimes(1);
    expect(evalMock.mock.calls[0][0]).toContain("ZREMRANGEBYSCORE");
    expect(evalMock.mock.calls[0][0]).toContain("ZADD");
  });

  it("charges a weighted request in one atomic call and passes the cost to the script", async () => {
    jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    const evalMock = jest.fn().mockResolvedValue([1, 7, 950]);
    (getRedisConnection as jest.Mock).mockResolvedValue({ eval: evalMock });
    const result = await apiKeyRateLimiter.checkAndIncrement("key-1", { enabled: true, timeWindow: 60, maxRequests: 10 }, 7);
    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(3);
    expect(evalMock).toHaveBeenCalledTimes(1);
    expect(evalMock.mock.calls[0][0]).toContain("currentCount + cost > maxRequests");
    expect(evalMock.mock.calls[0].at(-1)).toBe(7);
  });

  it("defaults to a cost of one and never charges less than one", async () => {
    jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    const evalMock = jest.fn().mockResolvedValue([1, 1, 950]);
    (getRedisConnection as jest.Mock).mockResolvedValue({ eval: evalMock });
    await apiKeyRateLimiter.checkAndIncrement("key-1", { enabled: true, timeWindow: 60, maxRequests: 10 });
    await apiKeyRateLimiter.checkAndIncrement("key-1", { enabled: true, timeWindow: 60, maxRequests: 10 }, 0);
    expect(evalMock.mock.calls.map((call) => call.at(-1))).toEqual([1, 1]);
  });

  it("uses the oldest request to calculate denied reset and retry headers", async () => {
    jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    (getRedisConnection as jest.Mock).mockResolvedValue({
      eval: jest.fn().mockResolvedValue([0, 10, 980]),
    });

    await expect(
      apiKeyRateLimiter.checkAndIncrement("key-1", {
        enabled: true,
        timeWindow: 60,
        maxRequests: 10,
      }),
    ).resolves.toMatchObject({
      allowed: false,
      retryAfter: 40,
      resetAt: new Date(1_040_000),
    });
  });

  it("fails closed when Redis is unavailable", async () => {
    (getRedisConnection as jest.Mock).mockRejectedValue(new Error("offline"));

    await expect(
      apiKeyRateLimiter.checkAndIncrement("key-1", {
        enabled: true,
        timeWindow: 60,
        maxRequests: 10,
      }),
    ).resolves.toMatchObject({ allowed: false, remaining: 0, retryAfter: 5 });
  });

  it("asks for a retry in seconds, not a whole window, when Redis is down", async () => {
    jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    (getRedisConnection as jest.Mock).mockRejectedValue(new Error("offline"));
    const check = (timeWindow: number) => apiKeyRateLimiter.checkAndIncrement("key-1", { enabled: true, timeWindow, maxRequests: 10 });
    expect(await check(86_400)).toMatchObject({ unavailable: true, retryAfter: 5, resetAt: new Date(1_005_000) });
    expect(await check(2)).toMatchObject({ retryAfter: 2 });
  });

  it("gives back one charge, and never fails the caller", async () => {
    const zpopmax = jest.fn();
    (getRedisConnection as jest.Mock).mockResolvedValue({ zpopmax });
    await apiKeyRateLimiter.refund("key-1");
    expect(zpopmax).toHaveBeenCalledWith(expect.stringMatching(/:key-1$/));
    (getRedisConnection as jest.Mock).mockRejectedValue(new Error("offline"));
    await expect(apiKeyRateLimiter.refund("key-1")).resolves.toBeUndefined();
  });

  it("bounds the wait for a connection too, and does not charge once it has answered", async () => {
    jest.useFakeTimers();
    try {
      const redis = { status: "ready", eval: jest.fn() };
      (getRedisConnection as jest.Mock).mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(redis), 5000)));
      const result = apiKeyRateLimiter.checkAndIncrement("key-1", { enabled: true, timeWindow: 60, maxRequests: 10 });
      const settled = jest.fn();
      void result.then(settled);
      await jest.advanceTimersByTimeAsync(2000);
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({ allowed: false, unavailable: true }));
      await jest.advanceTimersByTimeAsync(4000);
      expect(redis.eval).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it("charges several IDs in one call and names the one that refused", async () => {
    const evalMock = jest.fn().mockResolvedValue([0, 10, 950, 2]);
    (getRedisConnection as jest.Mock).mockResolvedValue({ eval: evalMock });
    const result = await apiKeyRateLimiter.checkAndIncrement(["a", "b"], { enabled: true, timeWindow: 60, maxRequests: 10 });
    expect(result).toMatchObject({ allowed: false, refusedIndex: 1 });
    expect(evalMock).toHaveBeenCalledTimes(1);
    expect(evalMock.mock.calls[0].slice(1, 4)).toEqual([2, expect.stringMatching(/:a$/), expect.stringMatching(/:b$/)]);
  });

  it.each([
    ["not connected", { status: "reconnecting", eval: jest.fn() }, 0],
    ["accepting commands but not answering", { status: "ready", eval: jest.fn(() => new Promise(() => {})) }, 1],
  ])("refuses instead of hanging when Redis is %s", async (_state, redis, calls) => {
    jest.useFakeTimers();
    try {
      (getRedisConnection as jest.Mock).mockResolvedValue(redis);
      const result = apiKeyRateLimiter.checkAndIncrement("key-1", { enabled: true, timeWindow: 60, maxRequests: 10 });
      await jest.advanceTimersByTimeAsync(2000);
      await expect(result).resolves.toMatchObject({ allowed: false, unavailable: true, retryAfter: 5 });
      expect(redis.eval).toHaveBeenCalledTimes(calls);
    } finally {
      jest.useRealTimers();
    }
  });
});
