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

  it("relays without waiting on a stalled rate-limit check", async () => {
    mockConfig.mockReturnValue({ key: "phc_x" });
    mockClientIP.mockReturnValue("203.0.113.9");
    mockLimit.mockReturnValueOnce(new Promise(() => {}) as never);
    expect((await POST(request())).status).toBe(200);
    expect(mockRelay).toHaveBeenCalled();
  });

  it("relays with the trusted client IP, or none when it is unknown", async () => {
    mockConfig.mockReturnValue({ key: "phc_x" });
    mockClientIP.mockReturnValueOnce("203.0.113.9").mockReturnValueOnce("unknown");
    await POST(request());
    await POST(request());
    expect(mockRelay.mock.calls.map((call) => (call as unknown[])[1])).toEqual(["203.0.113.9", null]);
  });
});
