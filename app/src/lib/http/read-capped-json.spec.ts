/** @jest-environment node */
import { NextResponse } from "next/server";
import { readJsonBody } from "./read-capped-json";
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

  it("answers 400 for a NUL character in any string or key when asked, which Postgres cannot store", async () => {
    for (const body of ['{"title":"a\\u0000b"}', '{"nested":{"list":["ok","\\u0000"]}}', '{"a\\u0000":1}']) {
      const refused = (await readJsonBody(new Request("http://localhost/x", { method: "POST", body }), 1024, { rejectNul: true })) as NextResponse;
      expect(refused.status).toBe(400);
      expect((await refused.json()).error).toBe("Text fields must not contain NUL characters");
      expect(await readJsonBody(new Request("http://localhost/x", { method: "POST", body }), 1024)).toHaveProperty("body");
    }
    expect(await readJsonBody(new Request("http://localhost/x", { method: "POST", body: '{"title":"plain"}' }), 1024, { rejectNul: true })).toEqual({ body: { title: "plain" } });
  });
});
