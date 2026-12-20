/** @jest-environment node */
import { relay, relayTarget } from "./posthog-relay";

const url = (path: string) => new URL(`https://app.supercheck.io${path}`);

describe("relayTarget", () => {
  it("passes only the event upload, to PostHog EU", () => {
    expect(relayTarget("POST", url("/relay/e/?ip=0&ver=1"))).toBe("https://eu.i.posthog.com/e/?ip=0&ver=1");
    expect(relayTarget("POST", url("/relay/i/v0/e/?compression=gzip-js"))).toBe("https://eu.i.posthog.com/i/v0/e/?compression=gzip-js");
  });

  it.each([
    ["GET", "/relay/e/"],
    ["POST", "/relay/flags/?v=2"],
    ["POST", "/relay/s/"],
    ["GET", "/relay/static/recorder.js"],
    ["GET", "/relay/array/phc_abc123/config"],
    ["POST", "/relay/e%2F"],
    ["POST", "/relay/e/../api/"],
    ["POST", "/other/e/"],
  ])("refuses %s %s", (method, path) => {
    expect(relayTarget(method, url(path))).toBeNull();
  });
});

describe("relay", () => {
  const fetchMock = jest.fn();
  beforeEach(() => {
    fetchMock.mockReset().mockResolvedValue(new Response("{}", { status: 200, headers: { "content-type": "application/json", "set-cookie": "x=1" } }));
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it("forwards only content headers and the visitor IP, never cookies or credentials", async () => {
    const request = new Request("https://app.supercheck.io/relay/e/?ip=0", {
      method: "POST",
      body: "data",
      headers: { "content-type": "text/plain", cookie: "session=secret", authorization: "Bearer token", "user-agent": "UA", "x-forwarded-for": "6.6.6.6" },
    });
    const response = await relay(request, "203.0.113.9");

    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toBeNull();
    const [target, init] = fetchMock.mock.calls[0];
    expect(target).toBe("https://eu.i.posthog.com/e/?ip=0");
    const sent = init.headers as Headers;
    expect([...sent.keys()].sort()).toEqual(["content-type", "user-agent", "x-forwarded-for"]);
    expect(sent.get("x-forwarded-for")).toBe("203.0.113.9");
  });

  it("forwards a gzip body and its query unchanged", async () => {
    const gzip = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0x00, 0x7f]);
    await relay(new Request("https://app.supercheck.io/relay/e/?compression=gzip-js&ver=1.467.1", { method: "POST", body: gzip }), null);
    const [target, init] = fetchMock.mock.calls[0];
    expect(target).toBe("https://eu.i.posthog.com/e/?compression=gzip-js&ver=1.467.1");
    expect(Array.from(init.body as Uint8Array)).toEqual(Array.from(gzip));
  });

  it("answers 404 for other paths and 413 for oversized bodies without calling PostHog", async () => {
    expect((await relay(new Request("https://app.supercheck.io/relay/flags/", { method: "POST" }), null)).status).toBe(404);
    const big = new Request("https://app.supercheck.io/relay/e/", { method: "POST", body: "x".repeat(1_000_001) });
    expect((await relay(big, null)).status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("caps a streamed body that has no content-length", async () => {
    const chunk = new Uint8Array(400_000);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        if (sent > 10) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const request = new Request("https://app.supercheck.io/relay/e/", { method: "POST", body: stream, duplex: "half" } as RequestInit);
    expect(request.headers.get("content-length")).toBeNull();
    expect((await relay(request, null)).status).toBe(413);
    expect(sent).toBeLessThan(10);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers 502 when PostHog is unreachable", async () => {
    fetchMock.mockRejectedValue(new Error("down"));
    expect((await relay(new Request("https://app.supercheck.io/relay/e/", { method: "POST", body: "x" }), null)).status).toBe(502);
  });
});
