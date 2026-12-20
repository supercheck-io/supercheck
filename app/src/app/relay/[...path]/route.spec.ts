/** @jest-environment node */
const mockConfig = jest.fn();
const mockRelay = jest.fn(async () => new Response("ok"));
const mockClientIP = jest.fn();

jest.mock("@/lib/analytics/config", () => ({ getAnalyticsBrowserConfig: (...args: unknown[]) => mockConfig(...args) }));
jest.mock("@/lib/analytics/posthog-relay", () => ({ relay: (...args: unknown[]) => mockRelay(...(args as [])) }));
jest.mock("@/lib/session-security", () => ({ getClientIP: (...args: unknown[]) => mockClientIP(...args) }));

import { POST } from "./route";

const request = () => new Request("https://app.supercheck.io/relay/e/", { method: "POST", body: "x" });

describe("PostHog relay route", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockConfig.mockReturnValue({ key: "phc_x" });
  });

  it("answers 404 without contacting PostHog where analytics is off", async () => {
    mockConfig.mockReturnValue({});
    expect((await POST(request())).status).toBe(404);
    expect(mockRelay).not.toHaveBeenCalled();
  });

  it("relays with the trusted client IP, or none when it is unknown", async () => {
    mockClientIP.mockReturnValueOnce("203.0.113.9").mockReturnValueOnce("unknown");
    await POST(request());
    await POST(request());
    expect(mockRelay.mock.calls.map((call) => (call as unknown[])[1])).toEqual(["203.0.113.9", null]);
  });

  it("caps each IP at 120 a minute, and the shared unknown-IP bucket at 3000", async () => {
    // A fresh module, so other tests' requests do not count.
    let fresh: typeof POST = POST;
    await jest.isolateModulesAsync(async () => {
      fresh = (await import("./route")).POST;
    });
    const statuses = async (ip: string, n: number) => {
      mockClientIP.mockReturnValue(ip);
      const out: number[] = [];
      for (let i = 0; i < n; i++) out.push((await fresh(request())).status);
      return out;
    };
    const known = await statuses("198.51.100.7", 121);
    expect(known.slice(0, 120).every((s) => s === 200)).toBe(true);
    expect(known[120]).toBe(429);
    const shared = await statuses("unknown", 3001);
    expect(shared.slice(0, 3000).every((s) => s === 200)).toBe(true);
    expect(shared[3000]).toBe(429);
    // Another IP is unaffected, and the next minute starts fresh.
    expect(await statuses("203.0.113.50", 1)).toEqual([200]);
    const now = Date.now();
    jest.spyOn(Date, "now").mockReturnValue(now + 60_000);
    expect(await statuses("198.51.100.7", 1)).toEqual([200]);
    jest.restoreAllMocks();
  });
});
