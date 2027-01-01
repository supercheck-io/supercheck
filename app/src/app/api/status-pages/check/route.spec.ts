/** @jest-environment node */
const rows: { id: string; status: string }[] = [];
const mockDbSelect = jest.fn();
jest.mock("@/utils/db", () => ({
  db: { select: (...args: unknown[]) => (mockDbSelect(...args), { from: () => ({ where: () => ({ limit: async () => rows }) }) }) },
}));
jest.mock("@/db/schema", () => ({ statusPages: {} }));
const servedAt = jest.fn();
jest.mock("@/lib/status-pages/address-claim", () => ({ servedAt: (...args: unknown[]) => servedAt(...args) }));

const checkStatusPageLookupRateLimit = jest.fn(async () => ({ allowed: true }) as { allowed: boolean; resetTime?: number });
jest.mock("@/lib/session-security", () => ({
  checkStatusPageLookupRateLimit: (...args: unknown[]) => (checkStatusPageLookupRateLimit as (...a: unknown[]) => unknown)(...args),
  getClientIP: () => "203.0.113.5",
}));

import { NextRequest } from "next/server";
import { POST } from "./route";

describe("POST /api/status-pages/check", () => {
  it("returns 400 for a malformed JSON body", async () => {
    const req = new NextRequest("http://localhost/api/status-pages/check", {
      method: "POST",
      body: "{not json",
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid JSON body" });
  });

  it("answers a draft page exactly like a missing one", async () => {
    const check = async () => {
      const res = await POST(new NextRequest("http://localhost/api/status-pages/check", {
        method: "POST",
        body: JSON.stringify({ subdomain: "acme" }),
      }));
      return { status: res.status, body: await res.json() };
    };
    rows.length = 0;
    const missing = await check();
    rows.push({ id: "p1", status: "draft" });
    expect(await check()).toEqual(missing);
    expect(missing).toEqual({ status: 404, body: { error: "Status page not found" } });
    rows[0].status = "published";
    expect(await check()).toEqual({ status: 200, body: { status: "published" } });
  });

  it("returns 429 with Retry-After when the caller is over the limit, without querying", async () => {
    mockDbSelect.mockClear();
    checkStatusPageLookupRateLimit.mockResolvedValueOnce({ allowed: false, resetTime: Date.now() + 20_000 });
    rows.length = 0;
    rows.push({ id: "p1", status: "published" });
    const res = await POST(new NextRequest("http://localhost/api/status-pages/check", {
      method: "POST",
      body: JSON.stringify({ subdomain: "acme" }),
    }));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await res.json()).toEqual({ error: "Too many requests" });
    expect(mockDbSelect).not.toHaveBeenCalled();
  });
});
