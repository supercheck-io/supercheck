/** @jest-environment node */
const mockConfig = jest.fn();
const mockRelay = jest.fn(async () => new Response("ok"));
const mockClientIP = jest.fn();
const mockLimit = jest.fn(async () => ({ allowed: true }));

jest.mock("@/lib/analytics/config", () => ({ getAnalyticsBrowserConfig: (...args: unknown[]) => mockConfig(...args) }));
jest.mock("@/lib/analytics/posthog-relay", () => ({ relay: (...args: unknown[]) => mockRelay(...(args as [])) }));
jest.mock("@/lib/session-security", () => ({
  getClientIP: (...args: unknown[]) => mockClientIP(...args),
  checkAnalyticsRelayRateLimit: (...args: unknown[]) => mockLimit(...(args as [])),
}));

import { POST } from "./route";

const request = () => new Request("https://app.supercheck.io/relay/e/", { method: "POST", body: "x" });

describe("PostHog relay route", () => {
  beforeEach(() => jest.clearAllMocks());

  it("answers 404 without contacting PostHog where analytics is off", async () => {
    mockConfig.mockReturnValue({});
    expect((await POST(request())).status).toBe(404);
    expect(mockRelay).not.toHaveBeenCalled();
  });

  it("answers 429 past the per-IP limit without contacting PostHog", async () => {
    mockConfig.mockReturnValue({ key: "phc_x" });
    mockClientIP.mockReturnValue("203.0.113.9");
    mockLimit.mockResolvedValueOnce({ allowed: false } as never);
    expect((await POST(request())).status).toBe(429);
    expect(mockLimit).toHaveBeenCalledWith("203.0.113.9");
    expect(mockRelay).not.toHaveBeenCalled();
  });

  it("does not wait on a stalled rate-limit check, and still caps each IP then", async () => {
    mockConfig.mockReturnValue({ key: "phc_x" });
    mockClientIP.mockReturnValue("198.51.100.7");
    mockLimit.mockReturnValue(new Promise(() => {}) as never);
    jest.useFakeTimers({ doNotFake: ["Date"] });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 121; i++) {
        const pending = POST(request());
        await jest.advanceTimersByTimeAsync(500);
        statuses.push((await pending).status);
      }
      expect(statuses.slice(0, 120).every((status) => status === 200)).toBe(true);
      expect(statuses[120]).toBe(429);
    } finally {
      jest.useRealTimers();
      mockLimit.mockReset().mockResolvedValue({ allowed: true } as never);
    }
  });

  it("relays with the trusted client IP, or none when it is unknown", async () => {
    mockConfig.mockReturnValue({ key: "phc_x" });
    mockClientIP.mockReturnValueOnce("203.0.113.9").mockReturnValueOnce("unknown");
    await POST(request());
    await POST(request());
    expect(mockRelay.mock.calls.map((call) => (call as unknown[])[1])).toEqual(["203.0.113.9", null]);
  });
});
