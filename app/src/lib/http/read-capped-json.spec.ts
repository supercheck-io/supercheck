/** @jest-environment node */
import { NextResponse } from "next/server";
import { DEFAULT_MAX_JSON_BODY_BYTES, readCappedJson, readJsonBody } from "./read-capped-json";
import { declaredOversizeRequest, jsonRequest, streamedOversizeRequest } from "@/lib/security/request-hardening.spec-helpers";

describe("readJsonBody", () => {
  it("returns the parsed body under the cap", async () => {
    expect(await readJsonBody(jsonRequest("/x", "POST", { a: 1 }), 1024)).toEqual({ body: { a: 1 } });
  });

  it("refuses a declared oversize body with 413", async () => {
    const res = await readJsonBody(declaredOversizeRequest("/x", "POST", 2048), 1024);
    expect((res as NextResponse).status).toBe(413);
  });

  it("refuses an oversize body with no Content-Length once the stream passes the cap", async () => {
    const res = await readJsonBody(streamedOversizeRequest("/x", "POST", 4096), 1024);
    expect((res as NextResponse).status).toBe(413);
  });

  it("answers 400 for invalid or empty JSON", async () => {
    const bad = new Request("http://localhost/x", { method: "POST", body: "{not json" });
    expect(((await readJsonBody(bad, 1024)) as NextResponse).status).toBe(400);
    expect(((await readJsonBody(new Request("http://localhost/x", { method: "POST" }), 1024)) as NextResponse).status).toBe(400);
  });

  it("accepts a body that starts with a UTF-8 byte-order mark", async () => {
    const res = await readJsonBody(new Request("http://localhost/x", { method: "POST", body: "\uFEFF{\"a\":1}" }), 1024);
    expect(res).toEqual({ body: { a: 1 } });
  });

  it("answers 400 for a NUL character in any string or key, which Postgres cannot store", async () => {
    for (const body of ['{"title":"a\\u0000b"}', '{"nested":{"list":["ok","\\u0000"]}}', '{"a\\u0000":1}']) {
      const refused = (await readJsonBody(new Request("http://localhost/x", { method: "POST", body }), 1024)) as NextResponse;
      expect(refused.status).toBe(400);
      expect((await refused.json()).error).toBe("Text fields must not contain NUL characters");
    }
    expect(await readJsonBody(new Request("http://localhost/x", { method: "POST", body: '{"title":"plain"}' }), 1024)).toEqual({ body: { title: "plain" } });
  });

  it("replaces NUL characters instead when the route asks for that", async () => {
    const request = new Request("http://localhost/x", { method: "POST", body: '{"evidence":[{"summary":"a\\u0000b"}]}' });
    expect(await readCappedJson(request, 1024, { nul: "replace" })).toEqual({ tooLarge: false, data: { evidence: [{ summary: "a\uFFFDb" }] } });
  });

  it("answers 400 with a clear message for a body that is valid JSON but not an object", async () => {
    for (const body of ["null", "[]", "[{\"a\":1}]", "5", "\"str\"", "true"]) {
      const res = (await readJsonBody(new Request("http://localhost/x", { method: "POST", body }), 1024)) as NextResponse;
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("Request body must be a JSON object");
    }
    const bad = (await readJsonBody(new Request("http://localhost/x", { method: "POST", body: "{not json" }), 1024)) as NextResponse;
    expect((await bad.json()).error).toBe("Invalid JSON body");
  });

  it("turns an empty body into {} only when the body is optional", async () => {
    expect(await readJsonBody(new Request("http://localhost/x", { method: "POST" }), 1024, { optional: true })).toEqual({ body: {} });
    const empty = (await readJsonBody(new Request("http://localhost/x", { method: "POST" }), 1024)) as NextResponse;
    expect((await empty.json()).error).toBe("Request body must be a JSON object");
    expect(((await readJsonBody(new Request("http://localhost/x", { method: "POST", body: "null" }), 1024, { optional: true })) as NextResponse).status).toBe(400);
  });

  it("names the limit in the 413 message and defaults to 1 MiB", async () => {
    const small = (await readJsonBody(declaredOversizeRequest("/x", "POST", 20 * 1024), 16 * 1024)) as NextResponse;
    expect((await small.json()).error).toBe("Request body too large: the limit is 16 KiB");
    const tiny = (await readJsonBody(declaredOversizeRequest("/x", "POST", 200), 100)) as NextResponse;
    expect((await tiny.json()).error).toBe("Request body too large: the limit is 100 bytes");
    expect(DEFAULT_MAX_JSON_BODY_BYTES).toBe(1024 * 1024);
    const big = (await readJsonBody(declaredOversizeRequest("/x", "POST", DEFAULT_MAX_JSON_BODY_BYTES + 1))) as NextResponse;
    expect(big.status).toBe(413);
    expect((await big.json()).error).toBe("Request body too large: the limit is 1 MiB");
    expect(await readJsonBody(jsonRequest("/x", "POST", { a: "x".repeat(64 * 1024) }))).toHaveProperty("body");
  });

  it("replaces half of an emoji, which the database cannot store in JSON, and keeps whole ones", async () => {
    const body = '{"cut":"bad \\ud83d half","whole":"\\ud83d\\ude00","nested":[{"cut":"\\ude00"}]}';
    const expected = { cut: "bad \uFFFD half", whole: "😀", nested: [{ cut: "\uFFFD" }] };
    for (const nul of [undefined, "replace"] as const) {
      expect(await readJsonBody(new Request("http://localhost/x", { method: "POST", body }), 1024, { nul })).toEqual({ body: expected });
    }
  });
});
