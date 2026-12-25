/** @jest-environment node */
import { NextRequest } from "next/server";

jest.mock("@/lib/deletion/org-state", () => ({ permissionDeniedResponse: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({
  requireAuth: jest.fn(),
  resolveProjectPermissionContext: jest.fn(),
  checkPermissionWithContext: jest.fn(),
}));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkSetupPersonaRateLimit: jest.fn() }));
jest.mock("@/lib/attribution-store", () => ({ saveUserAttribution: jest.fn() }));

import { PUT } from "./route";
import { requireAuth } from "@/lib/rbac/middleware";
import { checkSetupPersonaRateLimit } from "@/lib/sre/sre-rate-limiter";
import { saveUserAttribution } from "@/lib/attribution-store";

const req = (body: unknown, headers: Record<string, string> = {}) =>
  new NextRequest("http://localhost/api/me/heard-about", { method: "PUT", headers, body: typeof body === "string" ? body : JSON.stringify(body) });

beforeEach(() => {
  jest.clearAllMocks();
  (requireAuth as jest.Mock).mockResolvedValue({ userId: "u1" });
  (checkSetupPersonaRateLimit as jest.Mock).mockResolvedValue({ allowed: true, remaining: 1 });
});

describe("PUT /api/me/heard-about", () => {
  it("saves the answer for the session user only", async () => {
    const res = await PUT(req({ heardAbout: "linkedin" }));
    expect(res.status).toBe(200);
    expect(saveUserAttribution).toHaveBeenCalledWith("u1", { attribution: null, heardAbout: "linkedin" });
  });
  it("sanitizes tags again on the server and saves them without an answer", async () => {
    const res = await PUT(req({ attribution: { source: "X", campaign: "<b>", extra: "no" } }));
    expect(res.status).toBe(200);
    expect(saveUserAttribution).toHaveBeenCalledWith("u1", { attribution: { source: "x" }, heardAbout: undefined });
  });
  it("rejects a body with nothing valid to save", async () => {
    expect((await PUT(req({ attribution: { campaign: "<b>" } }))).status).toBe(400);
    expect((await PUT(req({}))).status).toBe(400);
  });
  it("rejects a cross-origin write", async () => {
    const res = await PUT(req({ heardAbout: "github" }, { origin: "https://evil.example" }));
    expect(res.status).toBe(403);
    expect(saveUserAttribution).not.toHaveBeenCalled();
  });
  it("rejects unknown answers, extra keys and bad JSON", async () => {
    expect((await PUT(req({ heardAbout: "tv" }))).status).toBe(400);
    expect((await PUT(req({ heardAbout: "x", userId: "u2" }))).status).toBe(400);
    expect((await PUT(req("{nope"))).status).toBe(400);
    expect(saveUserAttribution).not.toHaveBeenCalled();
  });
  it("401 anonymous or bearer, 429 limited, 500 on failure", async () => {
    (requireAuth as jest.Mock).mockRejectedValueOnce(new Error("Authentication required"));
    expect((await PUT(req({ heardAbout: "x" }))).status).toBe(401);
    expect((await PUT(req({ heardAbout: "x" }, { authorization: "Bearer t" }))).status).toBe(401);
    (checkSetupPersonaRateLimit as jest.Mock).mockResolvedValueOnce({ allowed: false, remaining: 0, resetTime: Date.now() + 1000 });
    expect((await PUT(req({ heardAbout: "x" }))).status).toBe(429);
    jest.spyOn(console, "error").mockImplementation(() => {});
    (saveUserAttribution as jest.Mock).mockRejectedValueOnce(new Error("db"));
    expect((await PUT(req({ heardAbout: "x" }))).status).toBe(500);
  });
});
