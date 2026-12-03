/**
 * @jest-environment node
 *
 * POST /api/client-events: same-origin tunnel for browser error envelopes.
 */
jest.mock("@/lib/logger/index", () => ({ createLogger: () => ({ warn: jest.fn() }) }));

const OUR_DSN = "https://abc@o1.ingest.sentry.io/42";

describe("POST /api/client-events", () => {
  const originalEnv = process.env;
  const upstream = jest.fn();

  beforeEach(() => {
    jest.resetModules();
    process.env = { ...originalEnv, SENTRY_DSN: OUR_DSN, SELF_HOSTED: "false", APP_URL: "https://app.example.com" };
    upstream.mockReset().mockResolvedValue(new Response("{}", { status: 200 }));
    global.fetch = upstream;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  const envelope = (dsn: string, item = '{"type":"event"}\n{}') => `${JSON.stringify({ dsn })}\n${item}`;

  async function post(body: string, host = "app.example.com", headers: Record<string, string> = {}) {
    const { POST } = await import("./route");
    return POST(new Request("http://internal/api/client-events", { method: "POST", headers: { host, ...headers }, body }));
  }

  it("forwards our envelope to the configured project and returns its status", async () => {
    upstream.mockResolvedValue(new Response(null, { status: 429, headers: { "X-Sentry-Rate-Limits": "60::organization", "Retry-After": "60" } }));
    const body = envelope(OUR_DSN);
    const res = await post(body);
    expect(res.status).toBe(429);
    expect(res.headers.get("x-sentry-rate-limits")).toBe("60::organization");
    expect(res.headers.get("retry-after")).toBe("60");
    const [url, init] = upstream.mock.calls[0];
    expect(url).toBe("https://o1.ingest.sentry.io/api/42/envelope/");
    expect(new TextDecoder().decode(init.body)).toBe(body);
    expect(init.headers).not.toHaveProperty("cookie");
  });

  it("404s without forwarding when Sentry is off (self-hosted, no DSN, status host)", async () => {
    process.env.SELF_HOSTED = "true";
    expect((await post(envelope(OUR_DSN))).status).toBe(404);
    process.env.SELF_HOSTED = "false";
    delete process.env.SENTRY_DSN;
    expect((await post(envelope(OUR_DSN))).status).toBe(404);
    process.env.SENTRY_DSN = OUR_DSN;
    expect((await post(envelope(OUR_DSN), "status.customer.com")).status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("refuses envelopes for another host or project", async () => {
    expect((await post(envelope("https://abc@evil.example.com/42"))).status).toBe(404);
    expect((await post(envelope("https://abc@o1.ingest.sentry.io/43"))).status).toBe(404);
    expect((await post(envelope("https://other@o1.ingest.sentry.io/42"))).status).toBe(404);
    expect((await post("not json\n{}")).status).toBe(400);
    expect((await post('{"event_id":"1"}\n{}')).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("rejects oversized bodies", async () => {
    expect((await post(envelope(OUR_DSN, "x".repeat(2 * 1024 * 1024)))).status).toBe(413);
    expect((await post(envelope(OUR_DSN), "app.example.com", { "content-length": String(3 * 1024 * 1024) })).status).toBe(413);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("returns 502 when the ingest host is unreachable", async () => {
    upstream.mockRejectedValue(new Error("ECONNRESET"));
    expect((await post(envelope(OUR_DSN))).status).toBe(502);
  });
});
