/** @jest-environment node */

jest.mock("@/lib/session-security", () => ({ getClientIP: () => "1.2.3.4", UNKNOWN_CLIENT_IP: "unknown" }));
jest.mock("@/lib/logger/index", () => ({ createLogger: () => ({ warn: jest.fn() }) }));
jest.mock("./token", () => ({ hashHeartbeatToken: () => "h".repeat(64), isHeartbeatTokenFormat: () => false }));
jest.mock("./rate-limit", () => ({ checkHeartbeatRateLimit: jest.fn() }));
jest.mock("./ping", () => ({ recordHeartbeatPing: jest.fn() }));

import { handleHeartbeatPing, HEARTBEAT_MAX_BODY_BYTES } from "./ping-handler";

function chunked(bytes: number, headers?: Record<string, string>): Request {
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array(bytes));
      c.close();
    },
  });
  return new Request("http://localhost/api/heartbeat/x", {
    method: "POST",
    headers,
    body: stream,
    duplex: "half",
  } as RequestInit);
}

describe("handleHeartbeatPing body cap", () => {
  it("rejects an oversized body that has no Content-Length", async () => {
    const req = chunked(HEARTBEAT_MAX_BODY_BYTES + 1);
    expect(req.headers.get("content-length")).toBeNull();
    expect((await handleHeartbeatPing(req, "t", "ping")).status).toBe(413);
  });

  it("accepts a chunked body of exactly the cap", async () => {
    expect((await handleHeartbeatPing(chunked(HEARTBEAT_MAX_BODY_BYTES), "t", "ping")).status).toBe(200);
  });

  it("answers 200 for a GET with no body", async () => {
    const req = new Request("http://localhost/api/heartbeat/x");
    expect((await handleHeartbeatPing(req, "t", "ping")).status).toBe(200);
  });

  it("accepts a small chunked body", async () => {
    expect((await handleHeartbeatPing(chunked(100), "t", "ping")).status).toBe(200);
  });

  it("still rejects by declared Content-Length", async () => {
    const req = new Request("http://localhost/x", { method: "POST", headers: { "content-length": "20000" } });
    expect((await handleHeartbeatPing(req, "t", "ping")).status).toBe(413);
  });

  it("counts the bytes when Content-Length is garbled", async () => {
    const req = chunked(HEARTBEAT_MAX_BODY_BYTES + 1, { "content-length": "abc" });
    expect(req.headers.get("content-length")).toBe("abc");
    expect((await handleHeartbeatPing(req, "t", "ping")).status).toBe(413);
  });
});
